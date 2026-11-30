// Node P50: the check of list()'s arguments against what the maker sent, one implementation for the listing page and
// the tool's `maker request`. The page's cases are the client's own (client/test/draft.test.js, unchanged); here is the
// rule itself, argument by argument, on a request as the page sends it and on a draft as a maker writes one by hand:
// award amounts in either of common's two forms.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { LIST_MISMATCH_FIELDS, listMismatches } from '../src/listMismatches.js';

const KEY = `0x${'7c'.repeat(32)}`;
const keyBytes32 = (recipient) => {
  if (recipient !== 'age1maker') throw new TypeError('not a key');
  return KEY;
};
const REPO = 'https://github.com/acme/vault';
const COMMIT = '7f3a9c0d1e2b3a4c5d6e7f8091a2b3c4d5e6f708';
const sent = () => ({
  spec: {
    repo: REPO,
    baseCommit: COMMIT,
    stake: {
      awards: { LOW: '0', MEDIUM: '0.1 ETH', HIGH: '0.40 ETH', CRITICAL: '2 ETH' }, lowestClassCounted: 'MEDIUM', bondWei: '20000000000000000',
      fixWindowDays: 14, disputeWindowHours: 72, disclosureGraceHours: 48, revealWindowDays: 7, disclosureKey: 'age1maker', valueAtRiskUsd: 1250000,
    },
  },
  knownIssues: [{ id: `sha256:${'5a'.repeat(32)}` }],
  allowlist: ['0x70997970C51812dc3A010C7d01b50e0d17dc79C8'],
});
const list = () => ({
  params: {
    artifact: { kind: 0, repo: REPO, baseCommit: COMMIT, chainId: '0', addr: '0x0000000000000000000000000000000000000000' },
    disclosureKey: KEY.toUpperCase().replace(/^0X/, '0x'),
    awards: ['0', '100000000000000000', '400000000000000000', '2000000000000000000'],
    lowestClassCounted: 3, bondWei: '20000000000000000', fixWindow: 14 * 86400, disputeWindow: 72 * 3600, disclosureGrace: 48 * 3600, revealWindow: 7 * 86400,
    allowlist: ['0x70997970c51812dc3a010c7d01b50e0d17dc79c8'], valueAtRiskUsd: '1250000', oracle: { requestedClass: '133' },
  },
  knownIssueIds: [`0x${'5a'.repeat(32)}`],
});

test('arguments that are the request\'s differ nowhere, whatever the oracle settings, which are the site\'s', () => {
  assert.deepEqual(listMismatches(sent(), list(), keyBytes32), []);
  const other = list();
  other.params.oracle = { requestedClass: '1' };
  assert.deepEqual(listMismatches(sent(), other, keyBytes32), []);
});

test('each argument the rule covers is named when it differs, and only it', () => {
  const changes = {
    artifact: (l) => { l.params.artifact.repo = 'https://github.com/acme/other'; },
    disclosureKey: (l) => { l.params.disclosureKey = `0x${'11'.repeat(32)}`; },
    awards: (l) => { l.params.awards[1] = '1'; },
    lowestClassCounted: (l) => { l.params.lowestClassCounted = 4; },
    bondWei: (l) => { l.params.bondWei = '0'; },
    fixWindow: (l) => { l.params.fixWindow = 0; },
    disputeWindow: (l) => { l.params.disputeWindow = 86400; },
    disclosureGrace: (l) => { l.params.disclosureGrace = 0; },
    revealWindow: (l) => { l.params.revealWindow = 3 * 86400; },
    allowlist: (l) => { l.params.allowlist.push('0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC'); },
    valueAtRiskUsd: (l) => { l.params.valueAtRiskUsd = '0'; },
    knownIssueIds: (l) => { l.knownIssueIds = []; },
  };
  assert.deepEqual(Object.keys(changes), [...LIST_MISMATCH_FIELDS], 'a case for every argument the rule covers');
  for (const [field, change] of Object.entries(changes)) {
    const l = list();
    change(l);
    assert.deepEqual(listMismatches(sent(), l, keyBytes32), [field], field);
  }
  // each part of the artifact, and a contract's own
  for (const patch of [{ kind: 1 }, { baseCommit: 'f'.repeat(40) }, { chainId: '8453' }, { addr: '0x5F2a00000000000000000000000000000000c0DE' }]) {
    const l = list();
    Object.assign(l.params.artifact, patch);
    assert.deepEqual(listMismatches(sent(), l, keyBytes32), ['artifact'], JSON.stringify(patch));
  }
  const contract = sent();
  contract.spec.artifact = { kind: 'contract', address: '0x5f2a00000000000000000000000000000000c0de', chainId: 8453 };
  const c = list();
  c.params.artifact = { ...c.params.artifact, kind: 1, chainId: '8453', addr: '0x5F2a00000000000000000000000000000000c0DE' };
  assert.deepEqual(listMismatches(contract, c, keyBytes32), []);
  assert.deepEqual(listMismatches(contract, list(), keyBytes32), ['artifact']);
});

test('a key that does not decode, or arguments with a part missing, match nothing', () => {
  const unreadable = sent();
  unreadable.spec.stake.disclosureKey = 'AGE-SECRET-KEY-1NOTAPUBLICKEY';
  assert.deepEqual(listMismatches(unreadable, list(), keyBytes32), ['disclosureKey']);
  const bare = { params: {}, knownIssueIds: undefined };
  assert.deepEqual(listMismatches(sent(), bare, keyBytes32), [...LIST_MISMATCH_FIELDS]);
  // An array is compared item by item, and a scalar is never an array: text that only reads the same is no match.
  // list() could not encode any of these as the argument it stands for.
  const unlike = [
    ['awards', (l) => { l.params.awards = [l.params.awards.join()]; }],
    ['awards', (l) => { l.params.awards = l.params.awards.slice(0, 1); }],
    ['allowlist', (l) => { l.params.allowlist = [[l.params.allowlist[0]]]; }],
    ['knownIssueIds', (l) => { l.knownIssueIds = [[l.knownIssueIds[0]]]; }],
    ['bondWei', (l) => { l.params.bondWei = [l.params.bondWei]; }],
    ['fixWindow', (l) => { l.params.fixWindow = [l.params.fixWindow]; }],
    ['disclosureKey', (l) => { l.params.disclosureKey = [l.params.disclosureKey]; }],
    ['revealWindow', (l) => { l.params.revealWindow = '6048e2'; }],
    // a JSON number too large to be exact: 20000000000000001 reads as this too, so it is nobody's bond
    ['bondWei', (l) => { l.params.bondWei = 20000000000000000; }],
    ['awards', (l) => { l.params.awards[1] = 100000000000000000; }],
  ];
  // a known issue of the request with no id to compare is a mismatch, not a failure of the rule
  for (const issues of [[{}], [{ id: 5 }], [null]]) assert.deepEqual(listMismatches({ ...sent(), knownIssues: issues }, list(), keyBytes32), ['knownIssueIds']);
  // known issue ids are compared in the order answered: list() takes them ascending only, so any other order is a mismatch
  const two = { ...sent(), knownIssues: [{ id: `sha256:${'5a'.repeat(32)}` }, { id: `sha256:${'11'.repeat(32)}` }] };
  const ascending = [`0x${'11'.repeat(32)}`, `0x${'5a'.repeat(32)}`];
  assert.deepEqual(listMismatches(two, { ...list(), knownIssueIds: ascending }, keyBytes32), []);
  assert.deepEqual(listMismatches(two, { ...list(), knownIssueIds: [...ascending].reverse() }, keyBytes32), ['knownIssueIds']);
  for (const [field, change] of unlike) {
    const l = list();
    change(l);
    assert.deepEqual(listMismatches(sent(), l, keyBytes32), [field], field);
  }
});

test('an award is read as common writes amounts: wei as a decimal string, or ether with its unit; anything else matches nothing', () => {
  const inWei = sent();
  inWei.spec.stake.awards = { LOW: '0', MEDIUM: '100000000000000000', HIGH: '0.4 ETH', CRITICAL: '2.000000000000000000 ETH' };
  assert.deepEqual(listMismatches(inWei, list(), keyBytes32), []);
  for (const bad of ['2', '2 eth', '2.0000000000000000001 ETH', '-1 ETH', '', 2, undefined]) {
    const s = sent();
    s.spec.stake.awards.CRITICAL = bad;
    assert.deepEqual(listMismatches(s, list(), keyBytes32), ['awards'], String(bad));
  }
});

test('the package exports it, and the module holds nothing of node: the client bundles it', async () => {
  const exported = await import('@verdikta/stake-attestation-shared/list-mismatches');
  assert.equal(exported.listMismatches, listMismatches);
  assert.equal((await import('../src/index.js')).listMismatches, listMismatches);
  const source = fs.readFileSync(new URL('../src/listMismatches.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /\bimport\b|\brequire\(|\bBuffer\b|\bprocess\./);
});

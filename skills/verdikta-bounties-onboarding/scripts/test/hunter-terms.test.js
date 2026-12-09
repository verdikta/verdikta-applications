// Security review 2026-12-09, H5 (jury narrowed by excluded classes) and H6 (M = K): the terms are
// public on chain, so the skill shows them before a submit and needs the owner's flag for an open
// windowed bounty and for a narrowed jury.
import './_v2-deployment.js'; // synthetic v2 escrow: deployments.json holds placeholders until the deploy
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { Wallet, formatEther } from 'ethers';
import { runSubmit } from '../submit_to_bounty.js';
import { hunterTerms, reviewHunterTerms, unpackExcludedClasses, TERM_FLAGS } from '../_hunter-terms.js';
import { abi, iface, deployments, verifyTransaction } from '../_transaction-guards.js';

const ZERO = '0x0000000000000000000000000000000000000000';
const hunter = new Wallet('0x' + '11'.repeat(32)).address; // synthetic offline key, never funded
const other = '0x2222222222222222222222222222222222222222';
const cid = 'Qm' + 'a'.repeat(44), hunterCid = 'Qm' + 'b'.repeat(44), hash = '0x' + '1'.repeat(64), d = deployments.base;
const policy = { maxValueWei: '2000000000000000', maxTotalWei: '5000000000000000', maxGasLimit: '500000', maxFeePerGasWei: '2', maxPriorityFeePerGasWei: '1' };
const json = (x) => new Response(JSON.stringify(x), { headers: { 'content-type': 'application/json' } });
const log = (name, args) => ({ address: d.address, ...iface.encodeEventLog(iface.getEvent(name), args) });
const plain = { evaluationCid: cid, targetHunter: ZERO, creatorAssessmentWindowSize: 0n, bond: 0n, juryK: 6n, juryM: 5n, juryN: 4n, juryP: 3n, quota: 3n, forfeitLine: 1n };
const codes = (bounty, excludedPacked = 0n) => hunterTerms({ bounty, excludedPacked, formatEther }).terms.map((t) => t.code);

test('the shipped ABI has the views the terms are read from', () => {
  const names = new Set(abi.filter((e) => e.type === 'function').map((e) => e.name));
  assert.ok(names.has('excludedClasses') && names.has('getBounty'));
  const out = abi.find((e) => e.name === 'getBounty').outputs[0].components.map((c) => c.name);
  for (const field of ['juryK', 'juryM', 'juryN', 'forfeitLine', 'quota', 'bond', 'targetHunter', 'creatorAssessmentWindowSize']) assert.ok(out.includes(field), field);
});

test('excluded classes unpack as the escrow packs them', () => {
  assert.deepEqual(unpackExcludedClasses(0n), []);
  assert.deepEqual(unpackExcludedClasses((555n << 64n) | 777n), ['555', '777']);
  assert.deepEqual(unpackExcludedClasses((1n << 192n) | (2n << 128n) | (3n << 64n) | 4n), ['1', '2', '3', '4']);
});

test('each term appears exactly when the chain says so', () => {
  assert.deepEqual(codes(plain), []);
  assert.deepEqual(codes({ ...plain, creatorAssessmentWindowSize: 3600n }), ['CREATOR_TRUST_REQUIRED']);
  assert.deepEqual(codes({ ...plain, creatorAssessmentWindowSize: 3600n, targetHunter: hunter }), [], 'a targeted windowed bounty needs no trust');
  assert.deepEqual(codes({ ...plain, bond: 10n ** 16n }), ['BOND_FORFEIT_TO_CREATOR']);
  assert.deepEqual(codes(plain, 128n), ['JURY_NARROWED_BY_CREATOR']);
  assert.deepEqual(codes({ ...plain, juryM: 6n }), ['JURY_NEEDS_EVERY_COMMIT']);
  assert.deepEqual(codes({ ...plain, creatorAssessmentWindowSize: 900n, bond: 1n, juryM: 6n }, (128n << 64n) | 129n),
    ['CREATOR_TRUST_REQUIRED', 'BOND_FORFEIT_TO_CREATOR', 'JURY_NARROWED_BY_CREATOR', 'JURY_NEEDS_EVERY_COMMIT']);
  const { terms } = hunterTerms({ bounty: { ...plain, bond: 10n ** 16n }, excludedPacked: (128n << 64n) | 129n, formatEther });
  assert.match(terms[0].text, /HUNTER BOND 0\.01 ETH: a hard fail \(fewer than 1 of the 4 counted arbiters/);
  assert.match(terms[1].text, /class 128, 129 cannot be drawn/);
  assert.match(terms[1].text, /pays the bond above to the creator/);
});

test('the review prints every term and stops without the flag for creator trust or a narrowed jury; M = K and a bond are shown, not gated', () => {
  const run = (bounty, excludedPacked, flags = []) => {
    const out = [];
    const lines = reviewHunterTerms(hunterTerms({ bounty, excludedPacked, formatEther }), { hasFlag: (n) => flags.includes(n), jobId: '7', log: (l) => out.push(l) });
    assert.deepEqual(lines, out);
    return out.join('\n');
  };
  assert.match(run(plain, 0n), /BOUNTY 7 TERMS \(read from the escrow\): open, no creator window, jury K\/M\/N 6\/5\/4, pass quota Q 3, forfeit line R 1, no excluded classes\.\nNo creator-trust, bond, narrowed-jury or M = K term applies\./);
  assert.match(run({ ...plain, juryM: 6n, bond: 5n }, 0n), /BOND_FORFEIT_TO_CREATOR[\s\S]*JURY_NEEDS_EVERY_COMMIT: EVERY SEAT MUST COMMIT \(M = K = 6\)/);
  assert.throws(() => run({ ...plain, creatorAssessmentWindowSize: 900n }, 0n), /CREATOR_TRUST_REQUIRED \(--accept-creator-trust\).*Nothing was uploaded or signed/);
  assert.throws(() => run(plain, 128n), /JURY_NARROWED_BY_CREATOR \(--accept-narrowed-jury\)/);
  // one flag does not stand for the other
  assert.throws(() => run({ ...plain, creatorAssessmentWindowSize: 900n }, 128n, [TERM_FLAGS.CREATOR_TRUST_REQUIRED]), /JURY_NARROWED_BY_CREATOR/);
  assert.match(run({ ...plain, creatorAssessmentWindowSize: 900n }, 128n, Object.values(TERM_FLAGS)), /excluded classes 128/);
});

async function fixture(t, { bounty, excluded = 0n, flags = [], excludedFails = false }) {
  const dir = await mkdtemp(`${tmpdir()}/verdikta-terms-test-`); t.after(() => rm(dir, { recursive: true, force: true }));
  const file = `${dir}/result.txt`; await writeFile(file, 'test');
  const args = { jobId: '7', file: [file], state: `${dir}/state.json` };
  const sent = [], reviews = [], urls = [];
  const provider = { destroy() {}, getTransaction: async () => null, getTransactionReceipt: async () => null };
  const wallet = { address: hunter, connect() { return { ...this, provider }; } };
  const windowed = bounty.creatorAssessmentWindowSize > 0n;
  const lib = { arg: (n) => args[n] ?? null, argAll: (n) => args[n] || [], hasFlag: (n) => flags.includes(n), getNetwork: () => 'base', providerFor: () => provider, loadWallet: async () => wallet, loadApiKey: async () => 'mock',
    preflightDeployment: async () => d.address, loadSpendPolicy: async () => policy, isDryRun: () => false, confirmSpendOrExit: async (r) => reviews.push(r),
    sendTx: async (signer, method, tx, opts) => { verifyTransaction(tx, { network: 'base', method, args: opts.args, value: opts.exactValueWei ?? 0n, maxValueWei: policy.maxValueWei }); await opts.onSigned?.({ hash }); sent.push(method);
      return { status: 1, hash, logs: [log('SubmissionPrepared', [7, 0, hunter, other, 100n, cid])] }; } };
  const method = windowed ? 'prepareSubmission' : 'submitAndStart';
  const transaction = { to: d.address, chainId: d.chainId, value: windowed ? '0' : '123', data: iface.encodeFunctionData(method, [7, cid, hunterCid]) };
  const env = { baseUrl: 'https://mock.invalid', pause: async () => {},
    contract: () => ({ getBounty: async () => bounty, excludedClasses: async () => { if (excludedFails) throw new Error('RPC down'); return excluded; },
      isAcceptingSubmissions: async () => true, juryProblem: async () => '', getSubmission: async () => ({ hunter, hunterCid }), nextAction: async () => 'AWAIT_ORACLE', startValue: async () => 123n, requiredPrepay: async () => 100n }),
    fetchApi: async (url) => {
      urls.push(url);
      // the API record claims an ordinary bounty: the script must not take its word (review M14)
      if (url.endsWith('/7')) return json({ job: { jobId: 7, onChain: true, evaluationCid: cid, creatorTrustRequired: false, targetHunter: other, decisionSettings: { jury: { K: 6, M: 5 }, bond: '0' } } });
      if (url.endsWith('/validate')) return json({ valid: true });
      if (url.endsWith('/submit')) return json({ submission: { hunterCid } });
      if (url.endsWith('/prepare')) return json({ transaction });
      if (url.endsWith('/confirm')) return json({ success: true });
      throw Error(url);
    } };
  const touched = () => urls.some((u) => u.endsWith('/submit') || u.endsWith('/prepare'));
  return { lib, env, sent, reviews, touched, state: args.state };
}

test('submit stops before any upload on an open windowed bounty, and goes on with --accept-creator-trust', async (t) => {
  const bounty = { ...plain, creatorAssessmentWindowSize: 3600n };
  const refused = await fixture(t, { bounty });
  await assert.rejects(runSubmit(refused.lib, refused.env), /CREATOR_TRUST_REQUIRED \(--accept-creator-trust\)/);
  assert.equal(refused.touched(), false); assert.deepEqual(refused.sent, []);
  await assert.rejects(access(refused.state), 'no state file is written for a refused submit');
  const accepted = await fixture(t, { bounty, flags: ['accept-creator-trust'] });
  await runSubmit(accepted.lib, accepted.env);
  assert.deepEqual(accepted.sent, ['prepareSubmission']);
  assert.ok(accepted.reviews[0].some((l) => /CREATOR_TRUST_REQUIRED: REQUIRES TRUST IN THE CREATOR/.test(l)), 'the spend review carries the term');
  assert.equal(JSON.parse(await readFile(accepted.state)).submissionId, '0');
});

test('submit stops on a narrowed jury whatever the API says, and on an unreadable exclusion; --accept-narrowed-jury goes on', async (t) => {
  const refused = await fixture(t, { bounty: plain, excluded: (128n << 64n) | 129n });
  await assert.rejects(runSubmit(refused.lib, refused.env), /JURY_NARROWED_BY_CREATOR \(--accept-narrowed-jury\)/);
  assert.equal(refused.touched(), false); assert.deepEqual(refused.sent, []);
  const wrongFlag = await fixture(t, { bounty: plain, excluded: 128n, flags: ['accept-creator-trust', 'yes'] });
  await assert.rejects(runSubmit(wrongFlag.lib, wrongFlag.env), /JURY_NARROWED_BY_CREATOR/);
  const unread = await fixture(t, { bounty: plain, excludedFails: true });
  await assert.rejects(runSubmit(unread.lib, unread.env), /Cannot read the bounty's excluded classes.*RPC down/);
  assert.equal(unread.touched(), false);
  const accepted = await fixture(t, { bounty: { ...plain, bond: 23n }, excluded: 128n, flags: ['accept-narrowed-jury'] });
  await runSubmit(accepted.lib, accepted.env);
  assert.deepEqual(accepted.sent, ['submitAndStart']);
  assert.ok(accepted.reviews[0].some((l) => /JURY_NARROWED_BY_CREATOR/.test(l)) && accepted.reviews[0].some((l) => /BOND_FORFEIT_TO_CREATOR/.test(l)));
});

test('an ordinary bounty and an M = K bounty submit without a flag; M = K is in the review', async (t) => {
  const ordinary = await fixture(t, { bounty: plain });
  await runSubmit(ordinary.lib, ordinary.env);
  assert.deepEqual(ordinary.sent, ['submitAndStart']);
  const allSeats = await fixture(t, { bounty: { ...plain, juryM: 6n } });
  await runSubmit(allSeats.lib, allSeats.env);
  assert.deepEqual(allSeats.sent, ['submitAndStart']);
  assert.ok(allSeats.reviews[0].some((l) => /JURY_NEEDS_EVERY_COMMIT/.test(l)));
});

test('SKILL.md names both flags and the four terms', async () => {
  const skill = await readFile(new URL('../../SKILL.md', import.meta.url), 'utf8');
  for (const piece of ['--accept-creator-trust', '--accept-narrowed-jury', 'CREATOR_TRUST_REQUIRED', 'BOND_FORFEIT_TO_CREATOR', 'JURY_NARROWED_BY_CREATOR', 'JURY_NEEDS_EVERY_COMMIT', 'excludedClasses']) {
    assert.ok(skill.includes(piece), `SKILL.md does not mention ${piece}`);
  }
});

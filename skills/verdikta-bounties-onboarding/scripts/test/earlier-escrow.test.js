import './_v2-deployment.js'; // synthetic v2 escrow: deployments.json holds placeholders until the deploy
// VERDIKTA_ESCROW: an EARLIER reviewed escrow of the network (deployments.json `earlier`). A new aggregator means a new
// BountyEscrow beside the old one, with its own site and bounty ids; the old one's bounties still end there.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { getAddress, keccak256 } from 'ethers';
import { deployments, chooseEscrow, escrowAddress, escrowDeployment, reviewedApiOrigin, verifyDeploymentOnChain, verifyDeployment } from '../_transaction-guards.js';

const EARLIER = getAddress('0x' + 'ea'.repeat(20));
const OTHER = getAddress('0x' + 'cd'.repeat(20));
const CODE = '0xabcdef';
const entry = (extra = {}) => ({ address: EARLIER, codeHash: keccak256(CODE), observedAt: 'synthetic earlier deployment', docsUrl: 'https://earlier.bounties.example/api/docs', note: 'test', ...extra });

/** Runs fn with `earlier` on base, then puts base's record back exactly as it was. */
async function withEarlier(list, fn) {
  const d = deployments.base, saved = structuredClone(d);
  d.earlier = list;
  try { return await fn(d); } finally { for (const k of Object.keys(d)) delete d[k]; Object.assign(d, saved); }
}

test('the shipped record lists no earlier escrow', () => {
  const file = JSON.parse(readFileSync(new URL('../deployments.json', import.meta.url), 'utf8'));
  for (const d of Object.values(file)) assert.deepEqual(d.earlier, []);
});

test('unset or empty keeps the main escrow, and so does naming the main escrow', () => withEarlier([entry()], (d) => {
  const main = d.address;
  for (const v of [undefined, null, '', '  ', main, main.toLowerCase()]) assert.equal(chooseEscrow('base', v), d);
  assert.equal(escrowAddress('base'), getAddress(main));
  assert.equal(d.chosenEarlier, undefined);
}));

test('a listed earlier escrow replaces address, code hash and API origin in the record every check reads', () => withEarlier([entry()], async (d) => {
  const main = { address: d.address, codeHash: d.codeHash, docsUrl: d.docsUrl };
  assert.equal(chooseEscrow('base', EARLIER.toLowerCase()), d);
  assert.equal(escrowAddress('base'), EARLIER);
  assert.equal(escrowDeployment('base').codeHash, keccak256(CODE));
  assert.equal(reviewedApiOrigin('base'), 'https://earlier.bounties.example');
  assert.throws(() => reviewedApiOrigin('base', main.docsUrl.replace(/\/api\/docs$/, '')), /Use the reviewed network API origin https:\/\/earlier\.bounties\.example/);
  // on chain: the earlier escrow's own code hash, at its own address
  const asked = [];
  const provider = { getNetwork: async () => ({ chainId: 8453n }), getCode: async (a) => { asked.push(a); return CODE; } };
  assert.equal(await verifyDeploymentOnChain('base', provider), EARLIER);
  assert.deepEqual(asked, [EARLIER]);
  await assert.rejects(verifyDeploymentOnChain('base', { ...provider, getCode: async () => '0x1234' }), /bytecode drift/);
  // the site: its docs must name the earlier escrow, not the main one
  await assert.rejects(verifyDeployment('base', provider, { contract: { address: main.address, chainId: 8453 } }), /Live destination drift/);
  // the main record is kept, so it can be chosen back
  assert.equal(chooseEscrow('base', EARLIER), d);
  chooseEscrow('base', main.address);
  assert.equal(escrowAddress('base'), getAddress(main.address));
  assert.equal(d.codeHash, main.codeHash);
  assert.equal(d.docsUrl, main.docsUrl);
  assert.ok(d.earlier.some((x) => x.address === EARLIER));
}));

test('an address that is not reviewed is refused, and nothing changes', () => withEarlier([entry()], (d) => {
  const before = structuredClone(d);
  assert.throws(() => chooseEscrow('base', OTHER), new RegExp(`VERDIKTA_ESCROW ${OTHER} is not a reviewed BountyEscrow on base.*Nothing was read, signed or sent`));
  assert.throws(() => chooseEscrow('base', 'not-an-address'), /VERDIKTA_ESCROW is not an address/);
  assert.throws(() => chooseEscrow('nowhere', EARLIER), /Unsupported network/);
  assert.deepEqual(d, before);
}));

test('an earlier entry without a code hash or an https docs URL is refused', async () => {
  for (const bad of [{ codeHash: null }, { codeHash: '0x12' }, { docsUrl: null }, { docsUrl: 'http://earlier.example/api/docs' }, { docsUrl: 'https://earlier.example/' }]) {
    await withEarlier([entry(bad)], (d) => {
      const before = structuredClone(d);
      assert.throws(() => chooseEscrow('base', EARLIER), /no reviewed codeHash or docsUrl/);
      assert.deepEqual(d, before);
    });
  }
});

test('an earlier escrow of another contract version is left to the skill version made for it', () => withEarlier([entry({ escrowVersion: 1 })], () => {
  assert.throws(() => chooseEscrow('base', EARLIER), /BountyEscrow v1.*carries the v2 ABI/);
}));

test('getNetwork applies VERDIKTA_ESCROW before any script reads the record', async () => {
  const lib = await import('../_lib.js');
  const saved = { n: process.env.VERDIKTA_NETWORK, e: process.env.VERDIKTA_ESCROW };
  try {
    await withEarlier([entry()], () => {
      process.env.VERDIKTA_NETWORK = 'base';
      process.env.VERDIKTA_ESCROW = OTHER;
      assert.throws(() => lib.getNetwork(), /not a reviewed BountyEscrow on base/);
      process.env.VERDIKTA_ESCROW = EARLIER;
      assert.equal(lib.getNetwork(), 'base');
      assert.equal(escrowAddress('base'), EARLIER);
      assert.equal(lib.ESCROW.base, EARLIER);
      assert.equal(lib.reviewedApiOrigin('base'), 'https://earlier.bounties.example');
    });
  } finally {
    for (const [k, v] of [['VERDIKTA_NETWORK', saved.n], ['VERDIKTA_ESCROW', saved.e]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    lib.ESCROW.base = deployments.base.address ?? null;
  }
});

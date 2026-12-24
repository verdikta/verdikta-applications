// Direct mode (VERDIKTA_DIRECT=1): the escrow scripts with the website unreachable.
import './_v2-deployment.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { keccak256, Wallet, Transaction } from 'ethers';
import { deployments, iface } from '../_transaction-guards.js';
import { execute, preflightDeployment } from '../_executor.js';
const d = deployments.base;
const policy = { maxValueWei: '1000', maxTotalWei: '100000000', maxGasLimit: '3000000', maxFeePerGasWei: '2', maxPriorityFeePerGasWei: '1' };
function setup(code = '0x1234', chainId = 8453n) {
  let sent = 0;
  const provider = { getNetwork: async () => ({ chainId }), getCode: async () => code };
  const wallet = new Wallet('0x' + '11'.repeat(32)); // synthetic offline test key; never funded
  provider.broadcastTransaction = async (raw) => { sent++; return { hash: Transaction.from(raw).hash, wait: async () => ({ status: 1, logs: [] }) }; };
  const signer = { provider, estimateGas: async () => 100n, populateTransaction: async (tx) => ({ ...tx, nonce: 0 }), signTransaction: (tx) => wallet.signTransaction(tx), getAddress: async () => wallet.address };
  const tx = { to: d.address, chainId: 8453, value: '0', data: iface.encodeFunctionData('finalizeSubmission', [1, 2]) };
  return { provider, signer, tx, opts: { network: 'base', args: [1, 2], policy, confirm: async () => {} }, sent: () => sent };
}
const siteDown = async () => { throw new TypeError('fetch failed: ECONNREFUSED'); };
const origin = d.docsUrl.replace('/api/docs', '');

test('site down, default mode: every escrow script stops at the preflight (today)', async () => {
  const old = globalThis.fetch; globalThis.fetch = siteDown; delete process.env.VERDIKTA_DIRECT;
  try { await assert.rejects(preflightDeployment('base', setup().provider, origin), /fetch failed/); } finally { globalThis.fetch = old; }
});

test('site down, direct mode: finalize is checked, signed and broadcast with no website call', async () => {
  const old = globalThis.fetch; let calls = 0; globalThis.fetch = async (...a) => { calls++; return siteDown(...a); };
  process.env.VERDIKTA_DIRECT = '1';
  try {
    const f = setup();
    await preflightDeployment('base', f.provider, origin);
    await execute(f.signer, 'finalizeSubmission', f.tx, f.opts);
    assert.equal(f.sent(), 1);
    assert.equal(calls, 0);
    // the transaction guards still hold: wrong destination, wrong calldata
    await assert.rejects(execute(f.signer, 'finalizeSubmission', { ...f.tx, to: '0x' + '0'.repeat(40) }, f.opts));
    await assert.rejects(execute(f.signer, 'finalizeSubmission', { ...f.tx, data: iface.encodeFunctionData('closeExpiredBounty', [1]) }, f.opts));
    assert.equal(f.sent(), 1);
  } finally { globalThis.fetch = old; delete process.env.VERDIKTA_DIRECT; }
});

test('direct mode still refuses another contract at the address, another chain, and a placeholder deployment', async () => {
  process.env.VERDIKTA_DIRECT = '1';
  try {
    await assert.rejects(preflightDeployment('base', setup('0xdeadbeef').provider, origin), /bytecode drift/);
    await assert.rejects(preflightDeployment('base', setup('0x').provider, origin), /bytecode drift/);
    await assert.rejects(preflightDeployment('base', setup('0x1234', 84532n).provider, origin), /chain mismatch/);
    const { withPlaceholders } = await import('./_v2-deployment.js');
    await withPlaceholders(async () => { await assert.rejects(preflightDeployment('base', setup().provider, origin)); });
  } finally { delete process.env.VERDIKTA_DIRECT; }
});

test('direct mode: closeFailedRound keeps its 2.5M gas floor', async () => {
  process.env.VERDIKTA_DIRECT = '1';
  try {
    const f = setup();
    await preflightDeployment('base', f.provider, origin);
    const tx = { ...f.tx, data: iface.encodeFunctionData('closeFailedRound', [1, 2]) };
    const logs = []; const oldLog = console.log; console.log = (x) => logs.push(x);
    try { await execute(f.signer, 'closeFailedRound', tx, { ...f.opts, dryRun: true }); } finally { console.log = oldLog; }
    assert.equal(JSON.parse(logs[0]).gasLimit, '2500000');
  } finally { delete process.env.VERDIKTA_DIRECT; }
});

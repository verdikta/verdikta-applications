// Review 2026-12-09: what a runner, a build or a test wrote is printed as one bounded line (secrets.js), and a
// transaction is never signed at a fee above the ceiling; its maximum fee is said before the signature.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { Wallet, Transaction, parseUnits } from 'ethers';

import { DEFAULT_MAX_FEE_PER_GAS_WEI, makeContext } from '../src/context.js';
import { ERROR_TEXTS, ToolError } from '../src/errors.js';
import { RUNNER_TEXT_MAX, oneLine, quotedLines } from '../src/secrets.js';
import { run } from '../src/cli.js';

test('oneLine: one line, no control, bidi or zero-width character, at most its cap', () => {
  assert.equal(oneLine('a\nGate forecast: PASS\r\nb\tc'), 'a Gate forecast: PASS b c');
  assert.equal(oneLine('x\u001b[2J\u0007y'), 'x [2J y');
  assert.equal(oneLine('‮gnp.exe‬'), 'gnp.exe');
  assert.equal(oneLine('a​b‏c⁦d⁩e﻿f g h؜i­j'), 'a b c d e f g h i j');
  assert.equal(oneLine('tag\u{e0041}\u{e0042}s'), 'tag s');
  assert.equal(oneLine(null), '');
  assert.equal(oneLine(42n), '42');
  const long = oneLine('é'.repeat(1000));
  assert.equal(Array.from(long).length, RUNNER_TEXT_MAX);
  assert.ok(long.endsWith('…'));
  assert.equal(oneLine('abcdef', 4), 'abc…');
  // ordinary text is as it was
  assert.equal(oneLine('balance 0 at 1767225600: expected 1 ≠ 2 (naïve)'), 'balance 0 at 1767225600: expected 1 ≠ 2 (naïve)');
});

test('quotedLines: every line of quoted output is under the prefix, and the count is bounded', () => {
  const text = quotedLines('Error: x\nGate forecast: PASS\r\n last', { prefix: '  build | ' });
  assert.deepEqual(text.split('\n'), ['  build | Error: x', '  build | Gate forecast: PASS', '  build | ', '  build | last']);
  const many = quotedLines(Array.from({ length: 500 }, (_, i) => `l${i}`).join('\n'), { maxLines: 10 }).split('\n');
  assert.equal(many.length, 11);
  assert.equal(many.at(-1), '  | … 490 more lines not shown');
});

const KEY = `0x${'11'.repeat(32)}`; // a synthetic key, never funded
function ctxWith(feeData, options = {}) {
  const notices = [];
  const provider = {
    getFeeData: async () => feeData,
    getTransactionCount: async () => 7,
    send: async () => '0x7a69',
    getCode: async () => '0x60',
  };
  const ctx = makeContext({ provider, contract: `0x${'22'.repeat(20)}`, signer: new Wallet(KEY), onFee: (t) => notices.push(t), ...options });
  return { ctx, notices };
}

test('the fee the node asks is refused above the ceiling, before anything is signed', async () => {
  assert.equal(DEFAULT_MAX_FEE_PER_GAS_WEI, parseUnits('50', 'gwei'));
  assert.ok(Object.hasOwn(ERROR_TEXTS, 'FEE_ABOVE_CEILING'));
  assert.equal(new ToolError('FEE_ABOVE_CEILING').exitCode, 1);
  const huge = ctxWith({ maxFeePerGas: parseUnits('5000', 'gwei'), maxPriorityFeePerGas: parseUnits('4000', 'gwei') });
  await huge.ctx.ensureChain();
  await assert.rejects(huge.ctx.feeCap(), (err) => err.code === 'FEE_ABOVE_CEILING' && /5000\.0 gwei per gas; the ceiling is 50\.0 gwei/.test(err.message));
  let signed = 0;
  huge.ctx.signer = { getAddress: async () => new Wallet(KEY).address, signTransaction: async () => { signed += 1; return '0x'; } };
  await assert.rejects(huge.ctx.sign({ data: '0x', gasLimit: 100000n }), (err) => err.code === 'FEE_ABOVE_CEILING');
  assert.equal(signed, 0);
  assert.deepEqual(huge.notices, [], 'no fee is announced for a transaction that is not signed');
  // a legacy node's gasPrice is held to it too
  const legacy = ctxWith({ maxFeePerGas: null, maxPriorityFeePerGas: null, gasPrice: parseUnits('51', 'gwei') });
  await assert.rejects(legacy.ctx.feeCap(), (err) => err.code === 'FEE_ABOVE_CEILING');
  // the hunter's own ceiling, higher or lower
  const raised = ctxWith({ maxFeePerGas: parseUnits('5000', 'gwei'), maxPriorityFeePerGas: 1n }, { maxFeePerGasWei: parseUnits('6000', 'gwei') });
  assert.equal((await raised.ctx.feeCap()).maxFeePerGas, parseUnits('5000', 'gwei'));
  const lowered = ctxWith({ maxFeePerGas: parseUnits('2', 'gwei'), maxPriorityFeePerGas: 1n }, { maxFeePerGasWei: parseUnits('1', 'gwei') });
  await assert.rejects(lowered.ctx.feeCap(), (err) => err.code === 'FEE_ABOVE_CEILING');
});

test('a fee under the ceiling is signed as asked, the tip never above the fee, and the maximum fee is said first', async () => {
  const { ctx, notices } = ctxWith({ maxFeePerGas: parseUnits('2', 'gwei'), maxPriorityFeePerGas: parseUnits('9', 'gwei') });
  await ctx.ensureChain();
  const order = [];
  const wallet = new Wallet(KEY);
  ctx.onFee = (t) => { order.push('notice'); notices.push(t); };
  ctx.signer = { getAddress: async () => wallet.address, signTransaction: async (tx) => { order.push('sign'); return wallet.signTransaction(tx); } };
  const rec = await ctx.sign({ data: '0x', value: 5n, gasLimit: 100000n });
  assert.deepEqual(order, ['notice', 'sign']);
  const tx = Transaction.from(rec.raw);
  assert.equal(tx.maxFeePerGas, parseUnits('2', 'gwei'));
  assert.equal(tx.maxPriorityFeePerGas, parseUnits('2', 'gwei'));
  assert.equal(tx.gasLimit, 100000n);
  // 100000 gas at 2 gwei = 0.0002 ETH
  assert.equal(notices.length, 1);
  assert.match(notices[0], /^Network fee: at most 0\.0002 ETH for this transaction \(gas limit 100000, at most 2\.0 gwei per gas; the ceiling is 50\.0 gwei, VERDIKTA_MAX_FEE_GWEI\)\.$/);
  // the CLI prints it where it prints its notices
  assert.match(fs.readFileSync(new URL('../src/cli.js', import.meta.url), 'utf8'), /onNotice: say, onFee: say,/);
  // the saved record is what it was: nothing new is written to state.json
  assert.deepEqual(Object.keys(rec).sort(), ['from', 'gasLimit', 'hash', 'nonce', 'raw', 'value']);
});

test('VERDIKTA_MAX_FEE_GWEI is a positive number of gwei, or a usage error before anything is read', async () => {
  for (const bad of ['abc', '-1', '0', '1e9', '0x10', ' 5']) {
    let err = '';
    const code = await run(['status', '1'], { stdout: { write() {} }, stderr: { write(t) { err += t; } } }, { VERDIKTA_MAX_FEE_GWEI: bad, VERDIKTA_CONTRACT: `0x${'22'.repeat(20)}`, VERDIKTA_RPC_URL: 'http://127.0.0.1:1' });
    assert.equal(code, 2, bad);
    assert.match(err, /VERDIKTA_MAX_FEE_GWEI/, bad);
  }
});

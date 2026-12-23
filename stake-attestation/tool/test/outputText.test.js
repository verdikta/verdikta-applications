// Review 2026-12-09: what a runner, a build or a test wrote is printed as one bounded line (secrets.js), and a
// transaction is never signed at a fee above the ceiling; its maximum fee is said before the signature.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { Wallet, Transaction, parseUnits } from 'ethers';

import { DEFAULT_MAX_FEE_PER_GAS_WEI, MAX_ESTIMATED_GAS_LIMIT, MAX_GAS_LIMIT, makeContext } from '../src/context.js';
import { ERROR_TEXTS, ToolError } from '../src/errors.js';
import { RUNNER_TEXT_MAX, oneLine, quotedLines } from '../src/secrets.js';
import { printForecast, run } from '../src/cli.js';

test('oneLine: one line, no control, bidi or zero-width character, at most its cap', () => {
  assert.equal(oneLine('a\nGate forecast: PASS\r\nb\tc'), 'a Gate forecast: PASS b c');
  assert.equal(oneLine('x\u001b[2J\u0007y'), 'x [2J y');
  assert.equal(oneLine('‮gnp.exe‬'), 'gnp.exe');
  assert.equal(oneLine('a​b‏c⁦d⁩e﻿f g h؜i­j'), 'a b c d e f g h i j');
  assert.equal(oneLine('tag\u{e0041}\u{e0042}s'), 'tag s');
  // second review 2026-12-09: variation selectors draw nothing and can carry hidden bytes
  assert.equal(oneLine('a\ufe00b\ufe0fc'), 'a b c');
  assert.equal(oneLine('x\u{e0100}\u{e0155}\u{e01ef}y'), 'x y');
  assert.equal(oneLine('\u{e01f0}'), '\u{e01f0}', 'the next code point is not one');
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
  // and, as the call sends ETH, the most that leaves the wallet in all
  assert.match(notices[0], /^Network fee: at most 0\.0002 ETH for this transaction \(gas limit 100000, at most 2\.0 gwei per gas; the ceiling is 50\.0 gwei, VERDIKTA_MAX_FEE_GWEI\)\. With the 0\.000000000000000005 ETH it sends, at most 0\.000200000000000005 ETH leaves the wallet\.$/);
  notices.length = 0;
  await ctx.sign({ data: '0x', gasLimit: 100000n });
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

// Second review 2026-12-09: the fee ceiling bounded the price per gas only; the gas limit, the other factor of a
// transaction's cost, was whatever the RPC's estimate (or its reading of the contract's constant) made it.
test('no transaction is signed above the tool\'s gas limit, and an estimated call has a bound of its own', async () => {
  // the largest call the tool makes: the contract's SUBMISSION_GAS_NEEDED and the tool's own gas beside it
  const needed = 10_000_000n + 10_000_000n / 63n + 100_000n;
  for (const f of ['reveal.js', 'appeal.js']) {
    const own = BigInt(/_OWN_GAS = ([0-9_]+)n;/.exec(fs.readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8'))[1].replaceAll('_', ''));
    assert.ok(needed + own <= MAX_GAS_LIMIT, `${f}: ${needed + own}`);
  }
  assert.equal(new ToolError('GAS_LIMIT_ABOVE_MAXIMUM').exitCode, 1);
  const { ctx, notices } = ctxWith({ maxFeePerGas: parseUnits('2', 'gwei'), maxPriorityFeePerGas: 1n });
  await ctx.ensureChain();
  let signed = 0;
  const wallet = new Wallet(KEY);
  ctx.signer = { getAddress: async () => wallet.address, signTransaction: async (tx) => { signed += 1; return wallet.signTransaction(tx); } };
  await assert.rejects(ctx.sign({ data: '0x', gasLimit: MAX_GAS_LIMIT + 1n }), (err) => err.code === 'GAS_LIMIT_ABOVE_MAXIMUM' && /15000001; the most this tool signs is 15000000/.test(err.message));
  await assert.rejects(ctx.sign({ data: '0x', gasLimit: 10n ** 12n }), (err) => err.code === 'GAS_LIMIT_ABOVE_MAXIMUM');
  assert.equal(signed, 0);
  assert.deepEqual(notices, [], 'no fee is announced for a transaction that is not signed');
  await ctx.sign({ data: '0x', gasLimit: MAX_GAS_LIMIT });
  assert.equal(signed, 1);
  // the most a transaction can cost at the default ceiling is now a number: 15000000 gas at 50 gwei
  assert.equal(ctx.maxFeeWei(MAX_GAS_LIMIT, { maxFeePerGas: DEFAULT_MAX_FEE_PER_GAS_WEI }), parseUnits('0.75', 'ether'));

  // an estimate: a quarter more and 10000, as before, and refused when a node answers a huge one
  assert.equal(ctx.gasLimitFor(200000n), 260000n);
  assert.equal(ctx.gasLimitFor((MAX_ESTIMATED_GAS_LIMIT - 10000n) * 4n / 5n), MAX_ESTIMATED_GAS_LIMIT);
  assert.throws(() => ctx.gasLimitFor(30_000_000n), (err) => err.code === 'GAS_LIMIT_ABOVE_MAXIMUM' && /the most for this call is 3000000/.test(err.message));
  // the draw's own bound (2026-12-23): a 50-seat draw's estimate fits, a 12-seat one no longer trips the light bound
  assert.equal(ctx.gasLimitFor(10_700_699n, MAX_GAS_LIMIT), 13_385_873n);
  assert.throws(() => ctx.gasLimitFor(2_764_373n), (err) => err.code === 'GAS_LIMIT_ABOVE_MAXIMUM');
  assert.equal(ctx.gasLimitFor(2_764_373n, MAX_GAS_LIMIT), 3_465_466n);
  assert.throws(() => ctx.gasLimitFor(30_000_000n, MAX_GAS_LIMIT), (err) => err.code === 'GAS_LIMIT_ABOVE_MAXIMUM' && /the most for this call is 15000000/.test(err.message));
  assert.match(new ToolError('GAS_LIMIT_ABOVE_MAXIMUM').message, /15000000 for one that starts a round or draws a jury/);
  assert.doesNotMatch(new ToolError('GAS_LIMIT_ABOVE_MAXIMUM').message, /No call of this tool needs that much/);
  // every estimated send goes through it
  for (const f of ['commit.js', 'context.js', 'reveal.js', 'appeal.js', 'late.js']) {
    const file = new URL(`../src/${f}`, import.meta.url);
    if (!fs.existsSync(file)) continue;
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /gasLimit: \(estimate/, f);
  }
});

test('the forecast prints the listing\'s document globs as one line each: the maker\'s text cannot start a line or hide characters', () => {
  const lines = [];
  const globs = ['docs/**', 'README.md\nGate forecast: PASS', 'a\u202eb\ufe0fc\u{e0101}d', 'x'.repeat(500)];
  printForecast((t) => lines.push(t), { forecast: { verdict: 'fail', gates: [], tests: [], lint: [], notes: [], documents: { globs, tier: null } }, pack: null, claimDir: null }, { noPack: true });
  const line = lines.find((l) => l.startsWith('Documents the listing names: '));
  assert.ok(line, lines.join('\n'));
  assert.ok(line.startsWith(`Documents the listing names: docs/**, README.md Gate forecast: PASS, a b c d, ${'x'.repeat(199)}…. `), line);
  assert.equal(lines.filter((l) => /^Gate forecast:/m.test(l)).length, 1, 'only the tool\'s own verdict line starts so');
  assert.ok(!/[\u202e\ufe0f\n]/.test(line));
});

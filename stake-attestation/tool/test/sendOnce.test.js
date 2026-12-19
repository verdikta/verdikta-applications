// Node P57: the send-once rule's own cases (src/sendOnce.js), on a node the test answers for: how a record is judged at
// the finalized block, when a new payment may be signed, and the ledger that keeps every record with its fate.
// maker.open.test.js runs the rule end to end on the in-process chain.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { judge, LEDGER_FILE, openLedger, quietNonce, sendSaved, settleKey, signOnce } from '../src/sendOnce.js';

const H = (n) => `0x${n.toString(16).padStart(64, '0')}`;
const FROM = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';

/** A folder's state folder in memory. */
function memWs(initial = null) {
  const files = new Map(initial === null ? [] : [[LEDGER_FILE, Buffer.from(initial)]]);
  return { files, readOptional: (n) => files.get(n) ?? null, write: (n, b) => files.set(n, Buffer.from(b)) };
}

/**
 * A node: `blocks` by number (their hashes), `receipts` and `txs` by hash, and the wallet's count of transactions at
 * each tag or block number (`counts(tag)`).
 */
function node({ blocks = {}, receipts = {}, txs = {}, counts = () => 0 } = {}) {
  const sent = [];
  const provider = {
    getTransactionReceipt: async (h) => receipts[h] ?? null,
    getTransaction: async (h) => txs[h] ?? null,
    getBlock: async (n) => (blocks[n] ? { number: n, hash: blocks[n] } : null),
    getTransactionCount: async (_a, tag) => counts(tag),
  };
  const ctx = {
    provider,
    rpc: (fn) => fn(),
    now: () => 0,
    broadcast: async (rec) => { sent.push(rec.hash); },
    sign: async ({ nonce }) => ({ hash: H(900 + nonce), raw: '0x02', nonce, from: FROM, value: '0', gasLimit: '21000' }),
  };
  return { ctx, sent };
}

const rec = (over = {}) => ({ key: 'k', what: {}, hash: H(1), raw: '0x02', nonce: 7, from: FROM, value: '0', gasLimit: '21000', signedAt: 'x', fate: null, ...over });
const FIN = { number: 100, hash: H(100) };

test('a record is settled only at the finalized block: mined or reverted there in the final chain, or replaced there', async () => {
  // mined below the finalized block, in the block the final chain holds
  for (const [status, kind] of [[1, 'mined'], [0, 'reverted']]) {
    const { ctx } = node({ blocks: { 90: H(90) }, receipts: { [H(1)]: { blockNumber: 90, blockHash: H(90), status } } });
    assert.deepEqual(await judge(ctx, rec(), FIN), { fate: { kind, block: 90, blockHash: H(90) } });
  }
  // a receipt of a block the final chain does not hold: not settled
  const stale = node({ blocks: { 90: H(91) }, receipts: { [H(1)]: { blockNumber: 90, blockHash: H(90), status: 1 } } });
  assert.equal((await judge(stale.ctx, rec(), FIN)).live, true);
  // mined above the finalized block: not settled, the receipt said
  const above = node({ receipts: { [H(1)]: { blockNumber: 101, blockHash: H(101), status: 1 } }, counts: (t) => (t === 100 ? 7 : 8) });
  assert.deepEqual(await judge(above.ctx, rec(), FIN), { live: true, receipt: { blockNumber: 101, blockHash: H(101), status: 1 } });
  // its nonce used in the final chain and no receipt or transaction of its own: replaced
  const replaced = node({ counts: (t) => (t === 100 ? 8 : 8) });
  assert.deepEqual(await judge(replaced.ctx, rec(), FIN), { fate: { kind: 'replaced', block: 100, blockHash: H(100) } });
  // the node knows the transaction in a final block but serves no receipt: not decided on
  const noReceipt = node({ txs: { [H(1)]: { blockNumber: 99 } }, counts: () => 8 });
  assert.equal((await judge(noReceipt.ctx, rec(), FIN)).live, true);
  // its nonce used only above the finalized block: not settled, whoever used it
  const later = node({ counts: (t) => (t === 100 ? 7 : 8) });
  assert.equal((await judge(later.ctx, rec(), FIN)).live, true);
  // a fate once written is final
  assert.deepEqual(await judge(node().ctx, rec({ fate: { kind: 'mined', block: 1, blockHash: H(1) } }), FIN), { fate: { kind: 'mined', block: 1, blockHash: H(1) } });
});

test('a new payment is signed only while the wallet has nothing that is not final, at that count', async () => {
  const quiet = node({ counts: () => 5 });
  assert.equal(await quietNonce(quiet.ctx, FROM, FIN), 5);
  for (const counts of [(t) => (t === 'pending' ? 6 : 5), (t) => (t === 100 ? 4 : 5), (t) => (t === 'latest' ? 6 : 5)]) {
    await assert.rejects(quietNonce(node({ counts }).ctx, FROM, FIN), (e) => e.code === 'WALLET_NOT_FINAL' && e.exitCode === 4);
  }
});

test('the ledger: every record kept with its fate, nothing written by a run that may not send, and a second payment refused while one is outstanding or paid', async () => {
  const ws = memWs();
  const { ctx } = node({ counts: () => 7 });
  const ledger = openLedger(ws, { write: true });
  const first = await signOnce(ctx, ledger, 'k', { fn: 'fund' }, { data: '0x', gasLimit: 21000n, nonce: 7 });
  assert.equal(JSON.parse(ws.files.get(LEDGER_FILE)).records.length, 1, 'saved before it is returned');
  await assert.rejects(signOnce(ctx, ledger, 'k', {}, { data: '0x', gasLimit: 21000n, nonce: 8 }), (e) => e.code === 'INTERNAL', 'one outstanding');
  ledger.settle([[first, { kind: 'replaced', block: 1, blockHash: H(1) }]]);
  const second = await signOnce(ctx, ledger, 'k', {}, { data: '0x', gasLimit: 21000n, nonce: 8 });
  ledger.settle([[second, { kind: 'mined', block: 2, blockHash: H(2) }]]);
  ledger.settle([[second, { kind: 'replaced', block: 3, blockHash: H(3) }]]);
  assert.equal(second.fate.kind, 'mined', 'a fate is never changed');
  await assert.rejects(signOnce(ctx, ledger, 'k', {}, { data: '0x', gasLimit: 21000n, nonce: 9 }), (e) => e.code === 'INTERNAL', 'one paid');
  // another key is another payment
  await signOnce(ctx, ledger, 'other', {}, { data: '0x', gasLimit: 21000n, nonce: 9 });
  assert.deepEqual(JSON.parse(ws.files.get(LEDGER_FILE)).records.map((r) => [r.key, r.fate?.kind ?? null]), [['k', 'replaced'], ['k', 'mined'], ['other', null]]);
  // read only: fates are judged and kept in memory, never written
  const saved = ws.files.get(LEDGER_FILE);
  const readOnly = openLedger(ws, { write: false });
  readOnly.settle([[readOnly.records('other')[0], { kind: 'mined', block: 4, blockHash: H(4) }]]);
  assert.ok(ws.files.get(LEDGER_FILE).equals(saved));
  assert.throws(() => readOnly.add(rec()), (e) => e.code === 'INTERNAL');
});

test('a ledger that is not the tool\'s, or that breaks the rule, is refused, and nothing in it is changed', async () => {
  for (const text of ['not json', '{}', '{"version":2,"records":[]}', JSON.stringify({ version: 1, records: [{ key: 'k' }] })]) {
    assert.throws(() => openLedger(memWs(text), { write: true }), (e) => e.code === 'LEDGER_INVALID', text);
  }
  // two outstanding for one key, or two paid
  const two = (fates) => JSON.stringify({ version: 1, records: fates.map((fate, i) => rec({ hash: H(i + 1), nonce: 7 + i, fate })) });
  const live = node({ counts: () => 7 });
  await assert.rejects(settleKey(live.ctx, openLedger(memWs(two([null, null])), { write: true }), 'k', FIN), (e) => e.code === 'LEDGER_INVALID');
  const paid = { kind: 'mined', block: 1, blockHash: H(1) };
  await assert.rejects(settleKey(live.ctx, openLedger(memWs(two([paid, paid])), { write: true }), 'k', FIN), (e) => e.code === 'LEDGER_INVALID');
});

test('saved bytes go out again only while the chain has neither them nor their nonce used', async () => {
  for (const [what, opts, expect] of [
    ['not mined, its nonce next', { counts: () => 7 }, true],
    ['mined', { receipts: { [H(1)]: { blockNumber: 5, blockHash: H(5), status: 1 } }, counts: () => 8 }, false],
    ['its nonce used by another', { counts: () => 8 }, false],
    ['its nonce ahead of the wallet', { counts: () => 6 }, false],
  ]) {
    const { ctx, sent } = node(opts);
    assert.equal(await sendSaved(ctx, rec()), expect, what);
    assert.equal(sent.length, expect ? 1 : 0, what);
  }
});

test('R1-F6: a ledger whose records break the rule once judged is refused with nothing written', async () => {
  // two outstanding records of one key, both mined and paid in final blocks
  const text = JSON.stringify({ version: 1, records: [rec({ hash: H(1), nonce: 7 }), rec({ hash: H(2), nonce: 8 })] });
  const ws = memWs(text);
  const { ctx } = node({ blocks: { 90: H(90), 91: H(91) }, receipts: { [H(1)]: { blockNumber: 90, blockHash: H(90), status: 1 }, [H(2)]: { blockNumber: 91, blockHash: H(91), status: 1 } } });
  await assert.rejects(settleKey(ctx, openLedger(ws, { write: true }), 'k', FIN), (e) => e.code === 'LEDGER_INVALID');
  assert.equal(ws.files.get(LEDGER_FILE).toString(), text, 'byte for byte');
  // a record after a paid one
  const after = JSON.stringify({ version: 1, records: [rec({ hash: H(1), nonce: 7, fate: { kind: 'mined', block: 90, blockHash: H(90) } }), rec({ hash: H(2), nonce: 8, fate: { kind: 'reverted', block: 91, blockHash: H(91) } })] });
  await assert.rejects(settleKey(ctx, openLedger(memWs(after), { write: true }), 'k', FIN), (e) => e.code === 'LEDGER_INVALID');
});

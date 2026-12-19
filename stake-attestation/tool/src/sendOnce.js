// The send-once rule for payments (node P57, issue #258; owner decision 2026-11-29: the tool pays only on final
// state). A payment the contract cannot tell from a second one (an opening at a listing fee of 0, every top-up) must
// never be paid twice, through a run that stops, a run again, a transaction given up and mined after all, or a block
// that is replaced. The rule:
//
//   - A payment is signed once, and its signed bytes and what it pays for are saved in the folder's ledger before
//     anything is sent. A later run sends those same bytes, never a new signature, while they can still be mined.
//   - A payment is settled only by the chain's finalized block: mined there (paid, or reverted: it paid nothing), or
//     dead there, its nonce used by another transaction. A block above the finalized one can be replaced, and a
//     transaction a node dropped can come back from another node's pool, so nothing short of that settles one.
//   - A new signature for the same payment is made only when every one signed before it is settled and none paid:
//     each of those can then never be mined. So at most one payment of a key is ever outstanding, and at most one pays.
//   - Nothing new is signed while any transaction of the wallet is not final: its count of transactions must be the
//     same at the finalized block, the newest and the node's pending view, and that count is the new nonce. A
//     transaction of the wallet in flight, of this folder's or sent from elsewhere, is waited for: the state the
//     payment is decided on, read at the finalized block, is then the state the payment meets.
//   - Every record stays in the ledger with its fate: none is erased.
//
// What this does not cover, and says so: a node that has dropped a transaction and serves no receipt for a final
// block's (the tool then waits, and never decides on it); another program that sends from the wallet after a payment
// is signed (the wallet is the tool's own while a payment is outstanding); a transaction underpriced for good (it is
// sent again as it is, and the chain settles it only once its nonce is used).
import { fail, ToolError } from './errors.js';

/** The ledger's file, in the folder's own state folder (workspace.js: 0600 in 0700, written atomically). */
export const LEDGER_FILE = 'payments.json';

const HASH = /^0x[0-9a-f]{64}$/;
const isRecord = (r) => r && typeof r === 'object' && typeof r.key === 'string' && HASH.test(r.hash ?? '') && typeof r.raw === 'string' && Number.isSafeInteger(r.nonce) && typeof r.from === 'string';

/**
 * The folder's ledger of signed payments. Records are added, and their final fates written, never removed. Nothing is
 * written unless `write`: a run that may not send anything changes nothing in the folder.
 */
export function openLedger(ws, { write }) {
  const bytes = ws.readOptional(LEDGER_FILE);
  let doc = { version: 1, records: [] };
  if (bytes !== null) {
    try {
      doc = JSON.parse(bytes.toString('utf8'));
    } catch {
      doc = null;
    }
    if (!doc || doc.version !== 1 || !Array.isArray(doc.records) || !doc.records.every(isRecord)) throw fail('LEDGER_INVALID');
  }
  const save = () => {
    if (!write) throw fail('INTERNAL', 'The ledger is written only by a run that may send.');
    ws.write(LEDGER_FILE, Buffer.from(`${JSON.stringify(doc, null, 2)}\n`));
  };
  return {
    records: (key) => doc.records.filter((r) => r.key === key),
    all: () => [...doc.records],
    /** Saves a record before its bytes go anywhere. */
    add(record) {
      doc.records.push(record);
      save();
    },
    /** Writes final fates, once each: a fate is never changed after. One write for all of them. */
    settle(fates) {
      let changed = false;
      for (const [record, fate] of fates) {
        if (record.fate) continue;
        record.fate = fate;
        changed = true;
      }
      if (changed && write) save();
    },
  };
}

const countAt = (ctx, from, tag) => ctx.rpc(() => ctx.provider.getTransactionCount(from, tag));

/**
 * Where one record stands, by the finalized block `fin`: { fate } once it is settled there (mined, reverted, or
 * replaced: its nonce used by another transaction), else { live, receipt } with the receipt of a block above `fin`, if any.
 */
export async function judge(ctx, rec, fin) {
  if (rec.fate) return { fate: rec.fate };
  const receipt = await ctx.rpc(() => ctx.provider.getTransactionReceipt(rec.hash));
  if (receipt && receipt.blockNumber <= fin.number) {
    // below the finalized block: settled, if the final chain holds that block; a node still serving a receipt of a
    // replaced block is asked again later
    const canonical = await ctx.rpc(() => ctx.provider.getBlock(receipt.blockNumber));
    if (canonical?.hash?.toLowerCase() === String(receipt.blockHash).toLowerCase()) {
      return { fate: { kind: receipt.status === 1 ? 'mined' : 'reverted', block: receipt.blockNumber, blockHash: canonical.hash.toLowerCase() } };
    }
    return { live: true, receipt: null };
  }
  if (!receipt && (await countAt(ctx, rec.from, fin.number)) > rec.nonce) {
    // its nonce is used in the final chain, and not by it: asked twice, by its receipt and by the transaction itself
    const tx = await ctx.rpc(() => ctx.provider.getTransaction(rec.hash));
    if (!tx || tx.blockNumber === null || tx.blockNumber === undefined || tx.blockNumber > fin.number) {
      return { fate: { kind: 'replaced', block: fin.number, blockHash: fin.hash } };
    }
    // the node knows it in a final block and serves no receipt yet: mined, its outcome not read yet; waited for
    return { live: true, receipt: null, inFinalBlock: true };
  }
  return { live: true, receipt };
}

/**
 * The records of `key`, each judged at `fin`: { paid, live, receipt, inFinalBlock, records }. `paid` is the one that was
 * mined and paid, `live` the one not settled yet; at most one of each, by the rule. The fates judged are written to the
 * ledger only once the key is seen to keep the rule with them, so a ledger that breaks it is left as it was.
 * @throws {ToolError} LEDGER_INVALID when the ledger breaks the rule (two outstanding, two paid, or one signed after a
 *   paid one)
 */
export async function settleKey(ctx, ledger, key, fin) {
  const records = ledger.records(key);
  const judged = [];
  for (const rec of records) judged.push([rec, await judge(ctx, rec, fin)]);
  const paid = judged.filter(([, j]) => j.fate?.kind === 'mined');
  const live = judged.filter(([, j]) => !j.fate);
  if (paid.length > 1) throw fail('LEDGER_INVALID', `Two payments of ${key} were mined.`);
  if (live.length > 1) throw fail('LEDGER_INVALID', `Two payments of ${key} are outstanding.`);
  // a record is signed only after every earlier one is settled and none paid: none comes after a paid one
  const paidAt = records.indexOf(paid[0]?.[0]);
  if (paidAt !== -1 && paidAt !== records.length - 1) throw fail('LEDGER_INVALID', `A payment of ${key} was signed after one that paid.`);
  ledger.settle(judged.filter(([rec, j]) => j.fate && !rec.fate).map(([rec, j]) => [rec, j.fate]));
  const [rec, j] = live[0] ?? [null, null];
  return { paid: paid[0]?.[0] ?? null, live: rec, receipt: j?.receipt ?? null, inFinalBlock: j?.inFinalBlock === true, records };
}

/**
 * The nonce a new payment is signed at: the wallet's count of transactions, when it is the same at the finalized block,
 * the newest and the node's pending view. Otherwise a transaction of the wallet is not final, and nothing new is signed.
 * @throws {ToolError} WALLET_NOT_FINAL
 */
export async function quietNonce(ctx, from, fin) {
  const [final, latest, pending] = [await countAt(ctx, from, fin.number), await countAt(ctx, from, 'latest'), await countAt(ctx, from, 'pending')];
  if (final === latest && latest === pending) return final;
  throw fail('WALLET_NOT_FINAL', `It has ${final} transactions at the finalized block, ${latest} at the newest and ${pending} pending.`);
}

/**
 * Signs a new payment of `key` at `nonce` and saves it in the ledger, before anything is sent. Refused, with nothing
 * signed, unless every earlier record of the key is settled and none paid: the rule, held here as well as by callers.
 * @param {object} what - what it pays for, saved with it (strings and numbers only)
 * @returns {Promise<object>} the record
 */
export async function signOnce(ctx, ledger, key, what, { data, value = 0n, gasLimit, nonce, fee }) {
  for (const rec of ledger.records(key)) {
    if (!rec.fate || rec.fate.kind === 'mined') throw fail('INTERNAL', `A payment of ${key} is outstanding or paid: no second one is signed.`);
  }
  const signed = await ctx.sign({ data, value, gasLimit, nonce, fee });
  const rec = { key, what, hash: signed.hash.toLowerCase(), raw: signed.raw, nonce: signed.nonce, from: signed.from, value: signed.value, gasLimit: signed.gasLimit, signedAt: new Date(ctx.now()).toISOString(), fate: null };
  ledger.add(rec);
  return rec;
}

/**
 * Sends an outstanding record's own bytes, if the chain does not have them: only while its nonce is the wallet's next at
 * the newest block. A node that says it has them already is no failure (context.js broadcast). `before` is asked only
 * when they are about to go out, and may refuse it by throwing.
 */
export async function sendSaved(ctx, rec, { before } = {}) {
  const receipt = await ctx.rpc(() => ctx.provider.getTransactionReceipt(rec.hash));
  if (receipt) return false;
  if ((await countAt(ctx, rec.from, 'latest')) !== rec.nonce) return false;
  await before?.(rec);
  await ctx.broadcast(rec);
  return true;
}

/** Whether an error is the tool's own pending kind: a run again goes on from what is saved. */
export const isPending = (err) => err instanceof ToolError && (err.code === 'WALLET_NOT_FINAL' || err.code === 'TX_PENDING');

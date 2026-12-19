// The maker's upkeep (node P51): renew, top-up, hold, roll-forward, close and withdraw, on a listing folder whose
// listing is on the chain (listing.js). Each says what it will do and what it costs before anything is signed, and
// sends nothing without `acknowledge` (--yes). Each says it is done only once what it did is in the chain's finalized
// block: until then it ends still pending (exit 4), and the same command run again goes on.
//
// Two kinds of call:
//   - Payments: renew() and a top-up (fund() with no fee). The contract takes a second of either as readily as the
//     first, so both go through the send-once rule (../sendOnce.js), as maker open's payments do: decided at the
//     finalized block, signed once and saved before they are sent, settled only in a final block, never paid twice
//     for one key. The key is what the command line names, so that the same command pays once, whatever stops it and
//     however often it is run again:
//       renew:   the end of the paid period it extends (--expect-paid-until), which every renewal moves later and
//                nothing else moves after the opening. A run whose value the listing no longer has is refused: a
//                renewal sent from elsewhere meanwhile is never paid for twice.
//       top-up:  which top-up of the listing it is, counted by this folder (--nth): 1 for the first, and the next only
//                once every earlier one has paid. An escrow and an amount owed come back to the same values after
//                every award that empties the escrow, so those could not tell one top-up from the next.
//   - Calls that move none of the maker's funds: hold(), rollForward(), close() and withdraw(). The contract refuses a
//     second of the first three, and withdraw() pays the wallet what it is owed, so the chain is the resume: each
//     reads the listing, and sends only what the newest block does not show done. Nothing is sent while a
//     transaction of the wallet is not mined (WALLET_BUSY): that one may be this call, sent by a run that stopped.
//
// The folder's listing is held to the folder's arguments at every block it is read at (listing.js readOurs).
import { formatEther } from 'ethers';

import { fail } from '../errors.js';
import { blocksAt } from '../settlement.js';
import { isPending, openLedger, quietNonce, sendSaved, settleKey, signOnce } from '../sendOnce.js';
import { openListingFolder, readDraft } from './folder.js';
import { folderListingId, folderState, readOurs, readyFolder, stateOf } from './listing.js';

/** The longest a run waits with --wait: a transaction's block takes about 20 minutes on Base to be final. */
export const UPKEEP_WAIT_MAX_MS = 30 * 60 * 1000;
const POLL_MS = 15_000;
const RENEWABLE = Object.freeze(['Open', 'Depleted']);
const FUNDABLE = Object.freeze(['Open', 'Depleted', 'Rolled']);
const ROLLABLE = RENEWABLE;
const eth = (wei) => `${formatEther(wei)} ETH`;
const when = (s) => new Date(Number(s) * 1000).toISOString().replace(/\.000Z$/, 'Z');
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const renewKey = (listingId, paidUntil) => `renew:${listingId}:${paidUntil}`;
const topUpKey = (listingId, nth) => `top-up:${listingId}:${nth}`;

/**
 * The folder held for the run, its listing found. The saved answer is held to the draft as maker open holds it
 * (listing.js readyFolder). The draft is read and the disclosure key file is not: the private half may be kept
 * elsewhere while the listing is looked after. Nothing is made in a folder with no request. The time given to wait
 * runs from the call.
 */
async function onListing(ctx, o, run) {
  const until = untilOf(ctx, o);
  const maker = await ctx.hunterAddress();
  await ctx.ensureChain();
  const ws = openListingFolder(o.listingDir);
  folderState(ctx, ws, maker);
  const draft = readDraft(o.listingDir);
  return ws.withLock(async () => {
    const { terms } = readyFolder(ctx, ws, draft, maker);
    const listingId = await folderListingId(ctx, ws, terms);
    if (listingId === null) throw fail('NOT_LISTED');
    return run(runOf(o, until, { ws, maker, terms, listingId }));
  });
}

const untilOf = (ctx, o) => ctx.now() + Math.min(UPKEEP_WAIT_MAX_MS, o.maxWaitMs ?? UPKEEP_WAIT_MAX_MS);

function runOf(o, until, f) {
  return { ...f, acknowledge: o.acknowledge === true, wait: o.wait === true, until, base: { listingDir: o.listingDir, maker: f.maker, ...(f.listingId !== undefined ? { listingId: f.listingId } : {}) } };
}

const pendingOf = (f, fin, { what, tx = null, minedIn = null }) => ({ ...f.base, status: 'pending', pending: true, waitingFor: what, tx, minedIn, finalized: fin.number });

/**
 * A payment on the send-once rule. `p.key` is its key in the ledger: null when the run was not given what makes it, and
 * then the terms are said and the run asks for it. `p.decide(fin, ledger)` reads the listing at the finalized block and
 * the newest one: { due: { value, data, what } } when the payment is due at both, { pending: { what } } while the two
 * differ in what it is decided on, or { refuse } with the refusal. `p.terms(w, live)` is what is said before anything
 * goes out: of the payment due, or of the folder's own outstanding one, `live`, with what a new one would send now,
 * `p.quote(fin)`.
 */
async function pay(ctx, f, p) {
  const poll = ctx.pollMs ?? POLL_MS;
  let said = false;
  let saidValue = null; // what this run said it sends: the only value it signs
  let saidW = null; // what this run's terms were said of: a payment's other terms are held to it (sameTerms)
  let signed = false;
  const resent = new Set();
  for (;;) {
    const fin = await ctx.finalizedBlock();
    // a run that names no key only says the terms: it writes nothing, fates included
    const ledger = openLedger(f.ws, { write: f.acknowledge && p.key !== null });
    // the folder's records of this kind, held to the rule before any fate is written or any record sent (top-up: none
    // recorded past the next)
    await p.check?.(fin);
    const s = p.key === null ? null : await settleKey(ctx, ledger, p.key, fin);
    if (s?.paid) return p.done(s.paid, fin);
    const w = s?.live
      ? { pending: { rec: s.live, receipt: s.receipt, what: s.inFinalBlock ? `the receipt of this folder's ${p.name}, in a final block` : `this folder's ${p.name}` } }
      : await p.decide(fin, ledger);
    if (!said) {
      said = true;
      // with a payment of the folder's outstanding, what a new one would send now is said too: it is signed in this
      // run if that one is settled and paid nothing
      saidValue = w.due?.value ?? (w.refuse ? null : await p.quote(fin));
      saidW = w;
      ctx.notice(p.terms(w, s?.live ?? null, saidValue));
      if (w.refuse) throw w.refuse;
      if (p.key === null) throw fail('NEEDS_ACKNOWLEDGEMENT', p.missing);
      if (!f.acknowledge) throw fail('NEEDS_ACKNOWLEDGEMENT');
    }
    if (w.refuse) throw w.refuse;
    if (w.pending) {
      // the folder's own bytes go out again if no node has them, once a run, and are looked at again at once; nothing
      // else is signed. Without --wait the run ends here, still pending.
      const rec = w.pending.rec ?? null;
      if (rec && !resent.has(rec.hash)) {
        resent.add(rec.hash);
        // a saved payment goes out again only while this command would still sign it (dispute: within its fee bound,
        // with the keeper driving rounds): asked only when its bytes are about to go out, so a payment mined already is
        // followed to its final block whatever is asked now; else nothing is sent, and the run says why
        if (await sendSaved(ctx, rec, { before: p.mayResend })) {
          await ctx.step(`${p.verb}:resent`);
          continue;
        }
      }
      if (!f.wait || ctx.now() + poll >= f.until) return pendingOf(f, fin, { what: w.pending.what, tx: rec?.hash ?? null, minedIn: w.pending.receipt?.blockNumber ?? null });
      await ctx.sleep(poll);
      continue;
    }
    if (signed) {
      const last = ledger.records(p.key).at(-1);
      throw fail('PAYMENT_UNPAID', `Transaction ${last?.hash}, signed in this run, ${last?.fate?.kind === 'reverted' ? 'reverted' : 'lost its nonce to another transaction'} in block ${last?.fate?.block}. Nothing more was signed in this run: find out why, then run the same command again.`);
    }
    if (w.due.value !== saidValue) throw fail('TERMS_CHANGED', `It would send ${eth(w.due.value)}; this run said ${saidValue === null ? 'no amount' : eth(saidValue)}. Nothing was signed: run the same command again to see the terms.`);
    // and what else the terms said of it (top-up: how it splits), as it is now
    const differs = p.sameTerms?.(saidW, w);
    if (differs) throw fail('TERMS_CHANGED', `${differs} Nothing was signed: run the same command again to see the terms.`);
    // nothing is signed past the time given to wait: looked at here, and again just before the wallet signs
    const timeOver = () => f.wait && ctx.now() >= f.until;
    if (timeOver()) return pendingOf(f, fin, { what: p.name });
    let nonce;
    try {
      nonce = await quietNonce(ctx, f.maker, fin);
    } catch (err) {
      // a transaction of the wallet that is not final: waited for like the folder's own
      if (!isPending(err) || !f.wait || ctx.now() + poll >= f.until) throw err;
      await ctx.sleep(poll);
      continue;
    }
    const { data, value, what } = w.due;
    // its gas when an estimate cannot give it (a dispute's request needs SUBMISSION_GAS_NEEDED, past the bound for an
    // estimated call), with a dry run that names a refusal; then what is made only for a payment about to be signed (a
    // dispute's statement, pinned and so public), once every check that can refuse it has passed
    const gasLimit = p.gas ? await p.gas({ data, value }) : ctx.gasLimitFor(await ctx.estimate({ data, value }));
    // the fee under the ceiling and the balance for it, before anything is made public for this payment
    const price = await ctx.feeCap();
    if (await ctx.rpc(() => ctx.provider.getBalance(f.maker)) < value + gasLimit * price.maxFeePerGas) throw fail('INSUFFICIENT_FUNDS', `${p.name} needs ${eth(value)} and its gas.`);
    if (p.prepare) {
      // nothing is made public past the time given to wait; and what decides the payment is read again after it
      if (timeOver()) return pendingOf(f, fin, { what: p.name });
      if (await p.prepare(w.due, { timeOver }) === false) return pendingOf(f, fin, { what: p.name });
      const again = await p.decide(fin, ledger);
      if (again.refuse) throw again.refuse;
      if (!again.due || again.due.value !== value) continue;
    }
    // the last read before the signature is above this check: the wallet signs with the fee read there
    if (timeOver()) return pendingOf(f, fin, { what: p.name });
    signed = true;
    const rec = await signOnce(ctx, ledger, p.key, what, { data, value, gasLimit, nonce, fee: price });
    await ctx.step(`${p.verb}:signed`);
    await ctx.broadcast(rec);
    await ctx.step(`${p.verb}:sent`);
    // looked at again at once: on a chain whose blocks are final as soon as they are mined, it is done in this run
  }
}

/**
 * A call that moves none of the maker's funds. `c.decide(fin)` reads the chain: { done } once what the call does is
 * in the finalized block, { pending: { what } } while it is in the newest block only, { due: { data } }, or { refuse }.
 * A run sends one call at most, and is done only once that call's own block is final too. Nothing is signed past the
 * time given to wait, and the run waits for its call within that time: it never waits longer than it was given.
 */
async function call(ctx, f, c) {
  const poll = ctx.pollMs ?? POLL_MS;
  const timeOver = () => f.wait && ctx.now() >= f.until;
  let said = false;
  let sent = null; // this run's call: { hash, nonce, block, receipt } once it is mined
  for (;;) {
    const fin = await ctx.finalizedBlock();
    if (sent) {
      // read again on every look: a receipt of a block that was replaced is no receipt
      const receipt = await ctx.rpc(() => ctx.provider.getTransactionReceipt(sent.hash));
      if (receipt && receipt.status !== 1) throw fail('CONTRACT_REFUSED', `Transaction ${sent.hash} reverted.`);
      Object.assign(sent, { block: receipt?.blockNumber ?? null, receipt: receipt ?? null });
    }
    const w = await c.decide(fin);
    if (w.done && (!sent || await finalReceipt(ctx, sent, fin))) return c.done(w.done, fin, sent);
    if (w.refuse) throw w.refuse;
    if (w.pending || w.done || sent) {
      const what = w.pending?.what ?? `${c.name}, sent by this run, to be ${sent?.receipt ? 'in a final block' : 'mined'}`;
      if (!f.wait || ctx.now() + poll >= f.until) return pendingOf(f, fin, { what, tx: sent?.hash ?? null, minedIn: sent?.block ?? null });
      await ctx.sleep(poll);
      continue;
    }
    if (!said) {
      said = true;
      ctx.notice(c.terms(w.due));
      // a value the command must name, as its terms give it (release: the head of the queue)
      if (c.missing) throw fail('NEEDS_ACKNOWLEDGEMENT', c.missing);
      if (!f.acknowledge) throw fail('NEEDS_ACKNOWLEDGEMENT');
    }
    if (timeOver()) return pendingOf(f, fin, { what: c.name });
    // a transaction of this wallet not mined yet may be this call, sent by a run that stopped
    const [latest, pending] = [await ctx.rpc(() => ctx.provider.getTransactionCount(f.maker, 'latest')), await ctx.rpc(() => ctx.provider.getTransactionCount(f.maker, 'pending'))];
    if (pending > latest) {
      if (!f.wait || ctx.now() + poll >= f.until) throw fail('WALLET_BUSY');
      await ctx.sleep(poll);
      continue;
    }
    const gasLimit = ctx.gasLimitFor(await ctx.estimate({ data: w.due.data }));
    const fee = await ctx.feeCap();
    // what the terms said, read once more after the reads above (release: the head of the queue)
    await c.recheck?.(w.due);
    // the last read before the signature is above this check: the wallet signs with the fee read there
    if (timeOver()) return pendingOf(f, fin, { what: c.name });
    const rec = await ctx.sign({ data: w.due.data, gasLimit, nonce: latest, fee });
    await ctx.step(`${c.verb}:signed`);
    await ctx.broadcast(rec);
    await ctx.step(`${c.verb}:sent`);
    sent = { hash: rec.hash, nonce: rec.nonce, block: null, receipt: null };
    // looked at again at once: on a chain whose blocks are final as soon as they are mined, it is done in this run
  }
}

/** The folder's listing at the finalized block, or null when that block does not have it yet (its list() is not final). */
async function readFinal(ctx, terms, id, fin) {
  try {
    return await readOurs(ctx, terms, id, fin.number);
  } catch (err) {
    if (err.code === 'CONTRACT_REFUSED') return null;
    throw err;
  }
}

/** Whether this run's call has a receipt in a block at or below the finalized one, and that block is the final chain's. */
async function finalReceipt(ctx, sent, fin) {
  if (!sent.receipt || sent.block > fin.number) return false;
  const block = await ctx.rpc(() => ctx.provider.getBlock(sent.block));
  return block?.hash?.toLowerCase() === String(sent.receipt.blockHash).toLowerCase();
}

/** The events of the contract's in a receipt, by name. */
const eventsIn = (ctx, receipt, name) => receipt.logs.filter((x) => same(x.address, ctx.contract)).map((x) => ctx.parseLog(x)).filter((e) => e?.name === name);

/** What the listing's state says of a listing on hold, and of one that takes no commit for another reason. */
const notes = (l, heldAt) => [
  ...(heldAt !== 0n ? [`It is on hold since ${when(heldAt)}: it takes no commit, whatever is paid, until a roll forward or a close ends it.`] : []),
  ...(stateOf(l) === 'Depleted' ? ['It is Depleted: it takes no commit until a top-up brings its escrow back to the top award, with nothing owed.'] : []),
];

/**
 * renew(): another paid period for the listing fee. Keyed by the end of the period it extends, which the command names
 * (`expectPaidUntil`): the terms say it, and a run without it says the terms and asks for it.
 * @param {{ listingDir: string, acknowledge?: boolean, wait?: boolean, maxWaitMs?: number, expectPaidUntil?: bigint|null }} o
 */
export async function runRenew(ctx, o) {
  const expect = o.expectPaidUntil ?? null;
  if (expect !== null && (typeof expect !== 'bigint' || expect < 0n)) throw fail('USAGE', '--expect-paid-until is a whole number of seconds.');
  return onListing(ctx, o, async (f) => {
    const id = f.listingId;
    const period = await ctx.read('LISTING_PERIOD');
    return pay(ctx, f, {
      verb: 'renew',
      name: 'renewal',
      key: expect === null ? null : renewKey(id, expect),
      missing: 'Run it again with --expect-paid-until, the end of the paid period its terms say, and --yes.',
      async decide(fin) {
        const at = { blockTag: fin.number };
        const lf = await readOurs(ctx, f.terms, id, fin.number);
        const [ln, feeF, feeN, heldAt, now] = [await readOurs(ctx, f.terms, id), await ctx.read('listingFeeWei', [], at), await ctx.read('listingFeeWei'), await ctx.read('heldAt', [id]), await ctx.chainTime()];
        const view = { l: lf, feeWei: feeF, heldAt, now };
        if (!RENEWABLE.includes(stateOf(lf))) return { view, refuse: fail('LISTING_STATE', `Listing ${id} is ${stateOf(lf)} at the finalized block: renew takes an Open or a Depleted listing.`) };
        if (expect !== null && lf.fundedUntil !== expect) return { view, refuse: fail('TERMS_CHANGED', `Listing ${id} is paid until ${lf.fundedUntil} (${when(lf.fundedUntil)}) at the finalized block, not ${expect}: a renewal was sent meanwhile, from this folder or elsewhere. Nothing was signed.`) };
        if (stateOf(ln) !== stateOf(lf) || ln.fundedUntil !== lf.fundedUntil || feeN !== feeF) return { view, pending: { what: `listing ${id}'s paid period or the listing fee, which the newest block has otherwise than the finalized one` } };
        return { view, due: { value: feeF, data: ctx.encode('renew', [id]), what: { fn: 'renew', listingId: String(id), feeWei: String(feeF), paidUntil: String(lf.fundedUntil) } } };
      },
      quote: (fin) => ctx.read('listingFeeWei', [], { blockTag: fin.number }),
      terms(w, live, quote) {
        if (live) return `This folder's renewal of listing ${id}, transaction ${live.hash}, is signed already, for a fee of ${eth(BigInt(live.what.feeWei))}: it goes out again as it is, and no other is signed while it can still be mined. If it is settled and pays nothing, a renewal at the listing fee read now, ${eth(quote)}, is signed in its place.`;
        const { l, feeWei, heldAt, now } = w.view;
        const lapsed = l.fundedUntil !== 0n && now >= l.fundedUntil;
        return [
          `Listing ${id}, ${stateOf(l)}, this folder's: paid until ${when(l.fundedUntil)} (${l.fundedUntil}), at the finalized block.${lapsed ? ' That time has passed: the listing takes no commit until it is renewed.' : ''}`,
          ...notes(l, heldAt),
          `renew(${id}) sends the listing fee, read from the contract: ${eth(feeWei)}. It is not returned.`,
          lapsed ? `The paid period then runs ${Number(period) / 86400} days from the block that mines it: the time since ${when(l.fundedUntil)} is not bought.` : `It adds ${Number(period) / 86400} days: paid until ${when(l.fundedUntil + period)}.`,
          `With --expect-paid-until ${l.fundedUntil} and --yes, this signs and sends it once: the same command run again pays nothing more. Another renewal after this one names the end of the period this one buys.`,
        ].join('\n');
      },
      async done(rec, fin) {
        const l = await readOurs(ctx, f.terms, id, fin.number);
        return { ...f.base, status: 'renewed', pending: false, tx: rec.hash, feeWei: BigInt(rec.value), fundedUntil: l.fundedUntil, state: stateOf(l), finalized: fin.number };
      },
    });
  });
}

/**
 * The folder's top-ups of a listing, judged at `fin`: how many paid, in order from the first, and the one outstanding.
 * @throws {ToolError} LEDGER_INVALID when one is recorded past the next
 */
async function topUps(ctx, ledger, listingId, fin) {
  let paid = 0;
  for (;;) {
    const s = await settleKey(ctx, ledger, topUpKey(listingId, paid + 1), fin);
    if (s.paid) {
      paid += 1;
      continue;
    }
    const prefix = `top-up:${listingId}:`;
    const past = ledger.all().filter((r) => r.key.startsWith(prefix) && Number(r.key.slice(prefix.length)) > paid + 1);
    if (past.length) throw fail('LEDGER_INVALID', `It holds top-up ${past[0].key.slice(prefix.length)} of listing ${listingId}, and ${paid + 1} did not pay.`);
    return { paid, live: s.live, receipt: s.receipt };
  }
}

/** What a top-up of `amount` does to the listing, as ClaimLogic.topUp does it. */
function topUpEffect(l, amount) {
  const toOwed = amount < l.owedWei ? amount : l.owedWei;
  const escrowAfter = l.escrowWei + amount - toOwed;
  const top = l.awards[3];
  const reopens = stateOf(l) === 'Depleted' && toOwed === l.owedWei && escrowAfter >= top;
  const toReopen = l.owedWei + (top > l.escrowWei ? top - l.escrowWei : 0n);
  return { toOwed, toEscrow: amount - toOwed, escrowAfter, reopens, toReopen };
}

/**
 * A top-up: fund(listingId, 0) on an Open, a Depleted or a Rolled listing, for `amountWei`. Keyed by which top-up of the
 * listing it is, counted by this folder (`nth`): the terms say the next one, and a run without it says the terms and
 * asks for it.
 * @param {{ listingDir: string, amountWei: bigint, nth?: number|null, acknowledge?: boolean, wait?: boolean, maxWaitMs?: number }} o
 */
export async function runTopUp(ctx, o) {
  const amount = o.amountWei;
  const nth = o.nth ?? null;
  if (typeof amount !== 'bigint' || amount <= 0n) throw fail('USAGE', 'top-up needs --amount-wei, a whole number of wei above 0.');
  if (nth !== null && (!Number.isSafeInteger(nth) || nth < 1)) throw fail('USAGE', '--nth is a whole number from 1.');
  return onListing(ctx, o, async (f) => {
    const id = f.listingId;
    return pay(ctx, f, {
      verb: 'top-up',
      name: 'top-up',
      key: nth === null ? null : topUpKey(id, nth),
      missing: 'Run it again with --nth, the number its terms give this top-up, and --yes.',
      // judged with a ledger that writes nothing, so a ledger that breaks the count is refused as it is
      check: (fin) => topUps(ctx, openLedger(f.ws, { write: false }), id, fin),
      // the split the terms said (to what is owed, to the escrow, whether it reopens) is the one the top-up meets
      sameTerms(said, now) {
        const [a, b] = [said?.view?.l, now.view.l];
        if (a && a.escrowWei === b.escrowWei && a.owedWei === b.owedWei && a.state === b.state) return null;
        return `Listing ${id}'s escrow, debt or state at the finalized block is not what this run's terms said of it.`;
      },
      async decide(fin, ledger) {
        const lf = await readOurs(ctx, f.terms, id, fin.number);
        const [ln, heldAt] = [await readOurs(ctx, f.terms, id), await ctx.read('heldAt', [id])];
        const count = await topUps(ctx, ledger, id, fin);
        const view = { l: lf, heldAt, next: count.paid + 1 };
        if (!FUNDABLE.includes(stateOf(lf))) return { view, refuse: fail('LISTING_STATE', `Listing ${id} is ${stateOf(lf)} at the finalized block: a top-up takes an Open, a Depleted or a Rolled listing.`) };
        // an earlier top-up outstanding is followed by its own command, whose terms say what it sends; this one sends
        // nothing of it and signs nothing
        if (count.live) return { view: { ...view, outstanding: count.live }, refuse: fail('PAYMENT_OUTSTANDING', `This folder's top-up ${count.paid + 1} of listing ${id}, transaction ${count.live.hash}, for ${eth(BigInt(count.live.value))}, is not settled in a final block: run top-up with --nth ${count.paid + 1} to follow it. Nothing was signed or sent.`) };
        if (nth !== null && nth !== count.paid + 1) return { view, refuse: fail('TERMS_CHANGED', `This folder's top-ups of listing ${id}: ${count.paid} paid, and the next is ${count.paid + 1}, not ${nth}. Nothing was signed.`) };
        // the state decides whether fund() is a top-up at all, and the escrow and what is owed what it does: the newest
        // block must have the ones the finalized has, so the terms said are the ones the top-up meets
        if (stateOf(ln) !== stateOf(lf) || ln.escrowWei !== lf.escrowWei || ln.owedWei !== lf.owedWei) return { view, pending: { what: `listing ${id}'s state, escrow or amount owed, which the newest block has otherwise than the finalized one` } };
        return { view, due: { value: amount, data: ctx.encode('fund', [id, 0n]), what: { fn: 'fund', listingId: String(id), nth: String(count.paid + 1), amountWei: String(amount), escrowWei: String(lf.escrowWei), owedWei: String(lf.owedWei) } } };
      },
      quote: () => amount,
      terms(w, live) {
        if (live) return `This folder's top-up ${live.what.nth} of listing ${id}, transaction ${live.hash}, is signed already, for ${eth(BigInt(live.value))}: it goes out again as it is, and no other is signed while it can still be mined. If it is settled and pays nothing, one of ${eth(amount)} is signed in its place.`;
        const { l, heldAt, next, outstanding } = w.view;
        if (outstanding) return `This folder's top-up ${next} of listing ${id}, transaction ${outstanding.hash}, for ${eth(BigInt(outstanding.value))}, is signed already and not settled in a final block. No other top-up is signed until it has paid; its own command, with --nth ${next}, follows it.`;
        const e = topUpEffect(l, amount);
        const state = stateOf(l);
        return [
          `Listing ${id}, ${state}, this folder's, at the finalized block: escrow ${eth(l.escrowWei)}, owed to hunters ${eth(l.owedWei)}, top award ${eth(l.awards[3])}.`,
          ...notes(l, heldAt),
          `This would be this folder's top-up ${next} of the listing: fund(${id}, 0) sends ${eth(amount)}. It pays what is owed first, in commit order (${eth(e.toOwed)}), and escrows the rest (${eth(e.toEscrow)}): escrow ${eth(e.escrowAfter)}.`,
          ...(state === 'Depleted' ? [e.reopens ? 'That reopens the listing.' : `That leaves it Depleted: ${eth(e.toReopen)} in all reopens it.`] : []),
          ...(state === 'Rolled' ? ['The listing stays Rolled: it takes no commit, and its escrow pays the claims still settling against it.'] : []),
          'The escrow stays yours, less what awards and confirmations take, and what is left comes back when the listing is closed.',
          `With --nth ${next} and --yes, this signs and sends it once: the same command run again pays nothing more. The top-up after it is --nth ${next + 1}, with its own terms.`,
        ].join('\n');
      },
      async done(rec, fin) {
        const l = await readOurs(ctx, f.terms, id, fin.number);
        if (rec.value !== String(amount)) ctx.notice(`This folder's top-up ${nth} of listing ${id} sent ${eth(BigInt(rec.value))}, not ${eth(amount)}.`);
        return { ...f.base, status: 'topped-up', pending: false, nth, tx: rec.hash, amountWei: BigInt(rec.value), escrowWei: l.escrowWei, owedWei: l.owedWei, state: stateOf(l), finalized: fin.number };
      },
    });
  });
}

/**
 * hold(): no commit on the listing from its block on; late claims only. One-way: it ends in a roll forward or a close.
 * @param {{ listingDir: string, acknowledge?: boolean, wait?: boolean, maxWaitMs?: number }} o
 */
export async function runHold(ctx, o) {
  return onListing(ctx, o, (f) => {
    const id = f.listingId;
    return call(ctx, f, {
      verb: 'hold',
      name: 'the hold',
      async decide(fin) {
        const ln = await readOurs(ctx, f.terms, id);
        const [heldNow, heldFinal] = [await ctx.read('heldAt', [id]), await ctx.read('heldAt', [id], { blockTag: fin.number })];
        if (heldNow !== 0n) return heldFinal !== 0n ? { done: { heldAt: heldFinal } } : { pending: { what: `the hold of listing ${id}, mined, to show in a final block` } };
        if (heldFinal !== 0n) return { pending: { what: `listing ${id}, held at the finalized block and ${stateOf(ln)} at the newest` } };
        if (!RENEWABLE.includes(stateOf(ln))) return { refuse: fail('LISTING_STATE', `Listing ${id} is ${stateOf(ln)}: hold takes an Open or a Depleted listing.`) };
        return { due: { data: ctx.encode('hold', [id]), l: ln } };
      },
      terms: ({ l }) => [
        `Listing ${id}, ${stateOf(l)}, this folder's: ${f.terms.list.params.artifact.repo} at ${f.terms.list.params.artifact.baseCommit}, pending claims ${l.pendingClaims}, escrow ${eth(l.escrowWei)}.`,
        `hold(${id}) stops new commits on it from its block on: it takes late claims only, which pay no award. It cannot be undone: it ends in a roll forward to the fixed version, or in a close. The claims committed before it keep their windows, their place in the order and their awards from the escrow. Cost: gas.`,
        'Push the fix only once this says the hold is final.',
      ].join('\n'),
      done: ({ heldAt }, fin, sent) => ({ ...f.base, status: 'held', pending: false, heldAt, tx: sent?.hash ?? null, finalized: fin.number }),
    });
  });
}

/**
 * rollForward(): the stake moves to the fixed version, the listing of the folder `successorDir`, which must be Open.
 * @param {{ listingDir: string, successorDir: string, acknowledge?: boolean, wait?: boolean, maxWaitMs?: number }} o
 */
export async function runRollForward(ctx, o) {
  if (typeof o.successorDir !== 'string' || !o.successorDir) throw fail('USAGE', 'roll-forward needs --successor, the fixed version\'s listing folder.');
  return onListing(ctx, o, async (f) => {
    const id = f.listingId;
    // the successor's folder is read, never written: it is held to the same chain, contract and wallet
    const sws = openListingFolder(o.successorDir);
    folderState(ctx, sws, f.maker);
    const s = readyFolder(ctx, sws, readDraft(o.successorDir), f.maker);
    const sid = await folderListingId(ctx, sws, s.terms);
    if (sid === null) throw fail('BAD_SUCCESSOR', 'The successor\'s folder has no listing on the chain: open it first.');
    const a = f.terms.list.params.artifact;
    const b = s.terms.list.params.artifact;
    return call(ctx, { ...f, base: { ...f.base, successorId: sid } }, {
      verb: 'roll-forward',
      name: 'the roll forward',
      async decide(fin) {
        const ln = await readOurs(ctx, f.terms, id);
        if (stateOf(ln) === 'Rolled') {
          const lf = await readFinal(ctx, f.terms, id, fin);
          if (ln.successor !== sid) return { refuse: fail('LISTING_CHANGED', `Listing ${id} rolled forward to listing ${ln.successor}, not to the successor's ${sid}.`) };
          return lf && stateOf(lf) === 'Rolled' && lf.successor === sid ? { done: { l: lf } } : { pending: { what: `the roll forward of listing ${id}, mined, to show in a final block` } };
        }
        if (!ROLLABLE.includes(stateOf(ln))) return { refuse: fail('LISTING_STATE', `Listing ${id} is ${stateOf(ln)}: roll-forward takes an Open or a Depleted listing.`) };
        const sl = await readOurs(ctx, s.terms, sid);
        const [held, excluded] = [await ctx.read('heldAt', [sid]), await ctx.read('excludedClasses', [sid])];
        const why = [
          ...(sid === id ? ['it is this listing'] : []),
          ...(stateOf(sl) !== 'Open' ? [`it is ${stateOf(sl)}, not Open`] : []),
          ...(sl.predecessor !== 0n ? [`it is the successor of listing ${sl.predecessor} already`] : []),
          ...(held !== 0n ? ['it is on hold'] : []),
          ...(excluded !== 0n ? ['it excludes arbiter classes, and the site counts no such listing'] : []),
          ...(Number(a.kind) !== Number(b.kind) || a.repo !== b.repo ? [`it is of ${b.repo}, not of ${a.repo}`] : []),
          ...(same(a.baseCommit, b.baseCommit) ? ['it is at the same commit'] : []),
        ];
        if (why.length) return { refuse: fail('BAD_SUCCESSOR', `Listing ${sid}: ${why.join('; ')}.`) };
        return { due: { data: ctx.encode('rollForward', [id, sid]), l: ln, sl } };
      },
      terms: ({ l, sl }) => [
        `Listing ${id}, ${stateOf(l)}, this folder's (${a.repo} at ${a.baseCommit}), rolls forward to listing ${sid}, Open, the successor folder's (${b.repo} at ${b.baseCommit}), with escrow ${eth(sl.escrowWei)}.`,
        `rollForward(${id}, ${sid}) makes listing ${id} Rolled: it takes no commit, and each claim disclosed on it by then may be revealed at once. A claim committed before it is still paid from its escrow (${eth(l.escrowWei)}, pending claims ${l.pendingClaims}): leave that funded until the last of them is settled or expired, then close it. It cannot be undone. Cost: gas.`,
      ].join('\n'),
      done: ({ l }, fin, sent) => ({ ...f.base, successorId: sid, status: 'rolled', pending: false, rolledAt: l.rolledAt, tx: sent?.hash ?? null, finalized: fin.number }),
    });
  });
}

/**
 * close(): the listing ends and its escrow comes back to the wallet. Refused while a claim is pending or an award owed.
 * @param {{ listingDir: string, acknowledge?: boolean, wait?: boolean, maxWaitMs?: number }} o
 */
export async function runClose(ctx, o) {
  return onListing(ctx, o, (f) => {
    const id = f.listingId;
    return call(ctx, f, {
      verb: 'close',
      name: 'the close',
      async decide(fin) {
        const ln = await readOurs(ctx, f.terms, id);
        const lf = await readFinal(ctx, f.terms, id, fin);
        if (!lf) return { pending: { what: `listing ${id}, which the finalized block does not have yet` } };
        if (stateOf(ln) === 'Closed') return stateOf(lf) === 'Closed' ? { done: { l: lf } } : { pending: { what: `the close of listing ${id}, mined, to show in a final block` } };
        if (ln.pendingClaims > 0n) return { refuse: fail('CLAIMS_PENDING', `Listing ${id} has ${ln.pendingClaims} claim${ln.pendingClaims === 1n ? '' : 's'} pending.`) };
        if (ln.owedWei > 0n) return { refuse: fail('AMOUNT_OWED', `Listing ${id} owes hunters ${eth(ln.owedWei)}.`) };
        return { due: { data: ctx.encode('close', [id]), l: ln } };
      },
      terms: ({ l }) => [
        `Listing ${id}, ${stateOf(l)}, this folder's: no claim pending, nothing owed, escrow ${eth(l.escrowWei)}.`,
        `close(${id}) ends the listing and sends its escrow back to this wallet (${eth(l.escrowWei)} now; a payment the contract cannot push waits in withdrawable, for maker withdraw). It cannot be undone: the listing takes late claims only from then on, and none if it never opened. The version may be listed anew. Cost: gas.`,
      ].join('\n'),
      async done({ l }, fin, sent) {
        const closed = sent ? eventsIn(ctx, sent.receipt, 'Closed')[0] : await closedEvent(ctx, id, l.closedAt, fin);
        const withdrawableWei = await ctx.read('withdrawable', [f.maker]);
        return { ...f.base, status: 'closed', pending: false, closedAt: l.closedAt, escrowReturnedWei: closed ? closed.args.amountReturned : null, withdrawableWei, tx: sent?.hash ?? null, finalized: fin.number };
      },
    });
  });
}

/**
 * withdraw(): pays this wallet what the contract holds for it (withdrawable). A listing folder names the wallet, the
 * chain and the contract; its request need not be ready.
 * @param {{ listingDir: string, acknowledge?: boolean, wait?: boolean, maxWaitMs?: number }} o
 */
export async function runWithdraw(ctx, o) {
  const until = untilOf(ctx, o);
  const maker = await ctx.hunterAddress();
  await ctx.ensureChain();
  const ws = openListingFolder(o.listingDir);
  folderState(ctx, ws, maker);
  return ws.withLock(() => {
    folderState(ctx, ws, maker);
    const f = runOf(o, until, { ws, maker });
    return call(ctx, f, {
      verb: 'withdraw',
      name: 'the withdrawal',
      async decide(fin) {
        const [now, final] = [await ctx.read('withdrawable', [maker]), await ctx.read('withdrawable', [maker], { blockTag: fin.number })];
        if (now === 0n) {
          // nothing left: done only once no transaction of the wallet is above the finalized block, since a withdrawal
          // of a credit the finalized block does not have leaves both at 0
          const [atFinal, atNewest] = [await ctx.rpc(() => ctx.provider.getTransactionCount(maker, fin.number)), await ctx.rpc(() => ctx.provider.getTransactionCount(maker, 'latest'))];
          return final === 0n && atFinal === atNewest ? { done: {} } : { pending: { what: 'a transaction of this wallet, which may be a withdrawal, to be in a final block' } };
        }
        return { due: { data: ctx.encode('withdraw', []), amountWei: now } };
      },
      terms: ({ amountWei }) => `withdraw() pays this wallet, ${maker}, what the contract holds for it: ${eth(amountWei)} now, whatever listing or claim it came from. Cost: gas.`,
      done(_, fin, sent) {
        const ev = sent ? eventsIn(ctx, sent.receipt, 'Withdrawn')[0] : null;
        return { ...f.base, status: sent ? 'withdrawn' : 'nothing', pending: false, amountWei: ev ? ev.args.amount : 0n, tx: sent?.hash ?? null, finalized: fin.number };
      },
    });
  });
}

/**
 * The listing's Closed event, found in the blocks of its closedAt (settlement.js blocksAt), at or below the finalized
 * block: what a close sent by an earlier run returned. Null when it cannot be read: said as unknown, never guessed.
 */
async function closedEvent(ctx, listingId, closedAt, fin) {
  try {
    const head = await ctx.rpc(() => ctx.provider.getBlock(fin.number));
    const blocks = await blocksAt(ctx, Number(closedAt), { number: fin.number, timestamp: Number(head.timestamp) });
    if (!blocks) return null;
    const logs = await ctx.rpc(() => ctx.provider.getLogs({ address: ctx.contract, topics: ctx.topics('Closed', [listingId]), ...blocks }));
    return logs.map((x) => ctx.parseLog(x)).find((e) => e?.name === 'Closed') ?? null;
  } catch {
    return null;
  }
}

export { renewKey, topUpKey, topUps, topUpEffect, RENEWABLE, FUNDABLE, onListing, pay, call, eventsIn };

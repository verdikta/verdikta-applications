// maker open (node P57, issue #258): list() and the opening fund(), from a listing folder whose request is ready, on the
// send-once rule (../sendOnce.js). The owner's decision (2026-11-29): the tool pays only on final state. So open sends
// list(), waits until that block is final (about 20 minutes on Base), and only then signs and sends the opening fund().
// It works at any listing fee, 0 included: the payment is not kept single by fund()'s expected fee, which cannot tell a
// second payment from the first at a fee of 0, but by the rule.
//
// What else holds, on every run:
//   - The saved answer is held together, and its arguments of list() to the draft by the rule the listing page uses,
//     the disclosure key above all and the jury of the draft's class with it (folder.js listDiffers): a mismatch is
//     LIST_MISMATCH, and nothing is signed. The rest of the draft is held to the request by its digest (DRAFT_CHANGED).
//   - The listing it funds is the one its own list() made, read from that transaction's receipt once its block is
//     final, or a listing of this wallet that stores every argument of this folder's list(), encoded again from the
//     chain. Its state, its excluded classes and its fee are read at the finalized block, and the fee at the newest
//     block too: a fee that is changing is waited for.
//   - The terms (what list() stores, the fee, the escrow, the total) are said before anything is sent, and nothing is
//     signed or sent without `acknowledge`. A run without it changes nothing in the folder. The fee a run signs is the
//     fee it said.
//   - The escrow is the top award unless --escrow-wei names more, and it is fixed once a fund() is signed: a run again
//     sends that one, for that escrow, or none.
import { formatEther } from 'ethers';

import { LISTING_STATES } from '../abi.js';
import { fail } from '../errors.js';
import { isPending, openLedger, quietNonce, sendSaved, settleKey, signOnce } from '../sendOnce.js';
import { heldDraft, listDiffers, loadListingState, requestBody, requestDigest } from './folder.js';
import { artifactHashOf, readyAnswer } from './request.js';

/** The longest a run waits with --wait: a list() and a fund(), each to its final block, take about 40 minutes on Base. */
export const OPEN_WAIT_MAX_MS = 30 * 60 * 1000;
const POLL_MS = 15_000;
/** What the opening fund() may cost in gas, for the balance check before list(): list()'s own gas is estimated. */
const FUND_GAS_ALLOWANCE = 300_000n;
const CLASSES = Object.freeze(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']);
const eth = (wei) => `${formatEther(wei)} ETH`;
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const stateOf = (l) => LISTING_STATES[Number(l.state)];

/**
 * The terms list() stores, the fee, the escrow and the total, as they are said before anything is sent. With `signed`,
 * an outstanding fund() of the folder's, what that transaction sends is said: it is what goes out again, whatever the
 * fee quoted now.
 */
function terms({ list, key, maker, artifactHash, feeWei, escrowWei, signed = null }) {
  const p = list.params;
  const a = p.artifact;
  const o = p.oracle;
  const days = (s) => Number(s) / 86400;
  const hours = (s) => Number(s) / 3600;
  return [
    `Listing terms the chain will store, for maker ${maker}:`,
    `  Artifact: ${Number(a.kind) === 1 ? `the contract ${a.addr} on chain ${a.chainId}, built from ` : ''}${a.repo} at ${a.baseCommit} (artifact hash ${artifactHash})`,
    `  Disclosure key: ${key.recipient} (${key.bytes32}), this folder's`,
    `  Awards: ${CLASSES.map((c, i) => `${c} ${eth(p.awards[i])}`).join(', ')}; lowest class counted: ${CLASSES[Number(p.lowestClassCounted) - 2] ?? p.lowestClassCounted}`,
    `  Bond ${eth(p.bondWei)} per claim. Fix window ${days(p.fixWindow)} days, disclosure grace ${hours(p.disclosureGrace)} hours, reveal window ${days(p.revealWindow)} days, dispute window ${hours(p.disputeWindow)} hours`,
    `  ${p.allowlist.length ? `Invited hunters: ${p.allowlist.length}` : 'Open to every hunter'}. Known issues: ${list.knownIssueIds.length}. Value at risk declared: ${p.valueAtRiskUsd} USD`,
    `  Listing archive ${list.listingCid}, dispute archive ${list.disputeCid}`,
    `  Jury: ${o.jury.K} drawn, ${o.jury.M} promoted, ${o.jury.N} counted, ${o.jury.P} averaged, ${o.jury.timeout} s a round${o.withBeacons ? ', with a beacon stage' : ''}`,
    `  The site's oracle settings: class ${o.requestedClass}, oracle fee at most ${eth(o.maxOracleFee)}, ${eth(o.disputeMaxOracleFee)} for a dispute panel, fee floor ${eth(o.minOracleFee)}`,
    `Listing fee, read from the contract now: ${eth(feeWei)}`,
    ...(signed ? [
      `This folder's opening fund(), transaction ${signed.hash}, is signed already, for a fee of ${eth(BigInt(signed.what.feeWei))} and an escrow of ${eth(BigInt(signed.what.escrowWei))}: it sends ${eth(BigInt(signed.value))} in all if it is mined. It goes out again as it is, and no other is signed while it can still be mined.`,
    ] : [
      `Escrow: ${eth(escrowWei)}. It pays awards, and what is left comes back when the listing is closed.`,
      `Total the opening fund() sends: ${eth(feeWei + escrowWei)}`,
    ]),
  ].join('\n');
}

export async function runOpen(ctx, { listingDir, acknowledge = false, wait = false, maxWaitMs = OPEN_WAIT_MAX_MS, escrowWei = null }) {
  const until = ctx.now() + Math.min(OPEN_WAIT_MAX_MS, maxWaitMs);
  const maker = await ctx.hunterAddress();
  const { ws, key, draft } = heldDraft(ctx, listingDir);
  await ctx.ensureChain();
  if (escrowWei !== null && (typeof escrowWei !== 'bigint' || escrowWei <= 0n)) throw fail('USAGE', '--escrow-wei is a whole number of wei above 0.');

  return ws.withLock(async () => {
    const state = loadListingState(ctx, ws, maker);
    const req = state.request;
    if (req?.stage !== 'ready') throw fail('LISTING_NOT_READY');
    const { list } = readyAnswer(ctx, ws, req, maker);
    if (requestDigest(requestBody(draft, maker)) !== req.digest) throw fail('DRAFT_CHANGED');
    const differs = listDiffers(draft, list);
    if (differs.length) throw fail('LIST_MISMATCH', `They differ in: ${differs.join(', ')}.`);
    const listData = ctx.encode('list', [list.params, list.listingCid, list.disputeCid, list.knownIssueIds]);
    const artifactHash = artifactHashOf(list.params.artifact).toLowerCase();
    const top = BigInt(list.params.awards[3]);

    /** Whether a listing on the chain is this folder's: this wallet's, and storing every argument of its list(). */
    const isOurs = (l) => {
      const stored = { artifact: { ...list.params.artifact, kind: l.artifactKind, chainId: l.artifactChainId, addr: l.artifactAddress }, disclosureKey: l.disclosureKey, awards: [...l.awards], lowestClassCounted: l.lowestClassCounted, bondWei: l.bondWei, fixWindow: l.fixWindow, disputeWindow: l.disputeWindow, disclosureGrace: l.disclosureGrace, revealWindow: l.revealWindow, allowlist: [...l.allowlist], valueAtRiskUsd: l.valueAtRiskUsd, oracle: l.oracle };
      return same(l.maker, maker) && same(l.artifactHash, artifactHash) && ctx.encode('list', [stored, l.listingCid, l.disputeCid, [...l.knownIssueIds]]) === listData;
    };
    const at = (fin) => ({ blockTag: fin.number });
    const readAt = (name, args, fin) => ctx.read(name, args, at(fin));
    /** The Listed event of this wallet in a receipt, or undefined. */
    const listedIn = (receipt) => receipt.logs.filter((x) => same(x.address, ctx.contract)).map((x) => ctx.parseLog(x)).find((e) => e?.name === 'Listed' && same(e.args.maker, maker));

    /**
     * Where the folder stands at the finalized block `fin`, from the ledger and the chain: { done } once the listing is
     * open, { pending } while a transaction of the folder's is not final, else what is due next: { due: 'list' } or
     * { due: 'fund', listingId, fee }. Final fates are written to the ledger only by a run that may send.
     */
    async function where(fin, ledger) {
      const listed = await settleKey(ctx, ledger, 'open:list', fin);
      // A folder holds one listing: once it has signed a fund() for one, that listing is its own, whatever became of it
      // after, and no other is looked for. A listing it found and paid, then closed, is not listed and paid again.
      const fundIds = [...new Set(ledger.all().filter((r) => r.key.startsWith('open:fund:')).map((r) => r.key.slice('open:fund:'.length)))];
      if (fundIds.length > 1 || (fundIds.length && !/^[1-9][0-9]*$/.test(fundIds[0]))) throw fail('LEDGER_INVALID', 'It holds fund() records of more than one listing.');
      const bound = fundIds.length ? BigInt(fundIds[0]) : null;
      let listingId = null;
      let note = null;
      if (listed.paid) {
        const receipt = await ctx.rpc(() => ctx.provider.getTransactionReceipt(listed.paid.hash));
        const log = receipt ? listedIn(receipt) : null;
        if (!log) throw fail('RPC_UNAVAILABLE', `The receipt of this folder's list(), transaction ${listed.paid.hash}, final at block ${listed.paid.fate.block}, cannot be read.`);
        listingId = log.args.listingId;
        if (bound !== null && bound !== listingId) throw fail('LEDGER_INVALID', `It holds a fund() of listing ${bound}, and its list() made listing ${listingId}.`);
      } else if (listed.live) {
        return { pending: { rec: listed.live, receipt: listed.receipt, what: 'list()' } };
      } else if (bound !== null) {
        listingId = bound;
      } else {
        // none of this folder's list() mined: a listing of these arguments by this wallet, made before or elsewhere, is it
        const [found, foundNow] = [await readAt('activeListingOf', [artifactHash, maker], fin), await ctx.read('activeListingOf', [artifactHash, maker])];
        if (found === 0n && foundNow !== 0n) return { pending: { rec: null, what: `listing ${foundNow} of this wallet, which is not final yet` } };
        if (found === 0n) return { due: 'list' };
        const l = await readAt('getListing', [found], fin);
        if (!isOurs(l)) throw fail('ALREADY_LISTED', `Listing ${found}, ${stateOf(l)}, lists this version with other terms. Close it before this folder's are listed.`);
        listingId = found;
        note = `Listing ${found} stores this folder's arguments and was not listed by this folder's record: it is taken as this folder's.`;
      }
      const l = await readAt('getListing', [listingId], fin);
      if (!isOurs(l)) throw fail('LISTING_CHANGED', `Listing ${listingId} does not store this folder's arguments.`);
      const fundKey = `open:fund:${listingId}`;
      const funded = await settleKey(ctx, ledger, fundKey, fin);
      const s = stateOf(l);
      if (s !== 'Listed') {
        if (s === 'Closed' && l.openedAt === 0n) throw fail('LISTING_CHANGED', `Listing ${listingId} was closed before it was opened.`);
        // the folder's fund() in a final block whose receipt the node does not serve yet: it may be what opened it
        if (funded.live && funded.inFinalBlock) return { pending: { rec: funded.live, receipt: null, what: 'the receipt of the opening fund(), in a final block', listingId }, listingId, note };
        return { done: { listingId, l, paid: funded.paid, live: funded.live, note } };
      }
      if (funded.paid) throw fail('RPC_UNAVAILABLE', `Listing ${listingId} reads Listed at the finalized block, and this folder's fund() as mined there.`);
      if (funded.live) return { pending: { rec: funded.live, receipt: funded.receipt, what: 'the opening fund()', listingId }, listingId, note };
      // the payment is due if it still is at the newest block too, and its fee is not changing
      const [nowL, feeFinal, feeNow, excluded] = [await ctx.read('getListing', [listingId]), await readAt('feeDue', [listingId], fin), await ctx.read('feeDue', [listingId]), await readAt('excludedClasses', [listingId], fin)];
      if (excluded !== 0n) throw fail('CLASSES_EXCLUDED', `Listing ${listingId} excludes arbiter classes (${excluded}); the site counts no such listing, and the exclusion would be fixed by the opening. Nothing was signed: tell your human.`);
      if (stateOf(nowL) !== 'Listed') return { pending: { rec: null, what: `listing ${listingId}, ${stateOf(nowL)} at the newest block, which is not final yet` }, listingId };
      if (feeFinal !== feeNow) return { pending: { rec: null, what: `the listing fee, ${eth(feeNow)} at the newest block and ${eth(feeFinal)} at the finalized one` }, listingId };
      return { due: 'fund', listingId, fee: feeFinal, note };
    }

    const result = (extra) => ({ listingDir, maker, artifactHash, ...extra });
    const pendingResult = (p, fin) => result({ status: 'pending', pending: true, waitingFor: p.what, tx: p.rec?.hash ?? null, minedIn: p.receipt?.blockNumber ?? null, finalized: fin.number, ...(p.listingId !== undefined ? { listingId: p.listingId } : {}) });
    /** The escrow: the first fund() the folder signed fixed it, whatever became of that one; before it, --escrow-wei or the top award. */
    const escrowOf = (ledger) => {
      const first = ledger.all().find((r) => r.key.startsWith('open:fund:'));
      return first ? BigInt(first.what.escrowWei) : escrowWei ?? top;
    };
    let said = null; // the fee this run said, which is the only fee it signs
    const resent = new Set(); // the saved transactions this run has sent again
    const signedNow = new Set(); // the payments this run has signed: one each, and none again if that one paid nothing

    for (;;) {
      const fin = await ctx.finalizedBlock();
      const ledger = openLedger(ws, { write: acknowledge });
      const w = await where(fin, ledger);
      if (w.done) {
        const { listingId, l, paid, live, note } = w.done;
        if (note) ctx.notice(note);
        if (live) throw fail('PAYMENT_OUTSTANDING', `Listing ${listingId} is open, and not by this folder's fund(), transaction ${live.hash}, which is not settled and may still be mined: at a listing fee of 0 it would top the listing up. Nothing was sent. Tell your human: only a transaction of the wallet at nonce ${live.nonce} ends it.`);
        if (!paid) ctx.notice(`Listing ${listingId} is open already, and not by a payment of this folder's.`);
        return result({ status: 'opened', pending: false, listingId, state: stateOf(l), fundTx: paid?.hash ?? null, feeWei: paid ? BigInt(paid.what.feeWei) : 0n, escrowWei: l.escrowWei, fundedUntil: l.fundedUntil, finalized: fin.number });
      }
      if (w.note) ctx.notice(w.note);
      const listingId = w.listingId ?? null;
      const escrow = escrowOf(ledger);
      if (escrowWei !== null && escrowWei !== escrow) throw fail('ESCROW_SIGNED', `This folder signed a fund() for an escrow of ${eth(escrow)}.`);
      if (escrow < top) throw fail('ESCROW_BELOW_TOP_AWARD', `The top award is ${eth(top)}.`);
      if (said === null) {
        // the terms, said once a run, before anything goes out
        const fee = w.due === 'fund' ? w.fee : await ctx.read(listingId === null ? 'listingFeeWei' : 'feeDue', listingId === null ? [] : [listingId]);
        const signed = w.pending?.rec && w.pending.rec.key.startsWith('open:fund:') ? w.pending.rec : null;
        ctx.notice(terms({ list, key, maker, artifactHash, feeWei: fee, escrowWei: escrow, signed }));
        ctx.notice(w.pending ? `Waiting for ${w.pending.what}${w.pending.rec ? `, transaction ${w.pending.rec.hash}` : ''}, to be final: nothing new is signed until it is.`
          : w.due === 'list' ? 'With --yes this sends list(), waits until its block is final, then sends the opening fund().'
            : `With --yes this sends the opening fund() of listing ${listingId}.`);
        said = fee;
        if (!acknowledge) throw fail('NEEDS_ACKNOWLEDGEMENT');
      }
      if (w.pending) {
        // the folder's own bytes go out again if no node has them, once a run, and are looked at again at once (on a
        // chain whose blocks are final when mined, that settles them); nothing else is signed. Without --wait the run
        // ends here, still pending; with it, it looks again until its time is over.
        const rec = w.pending.rec;
        if (rec && !resent.has(rec.hash)) {
          resent.add(rec.hash);
          if (await sendSaved(ctx, rec)) {
            await ctx.step('open:resent');
            continue;
          }
        }
        if (!wait || ctx.now() + (ctx.pollMs ?? POLL_MS) >= until) return pendingResult(w.pending, fin);
        await ctx.sleep(ctx.pollMs ?? POLL_MS);
        continue;
      }
      const payKey = w.due === 'list' ? 'open:list' : `open:fund:${listingId}`;
      if (signedNow.has(payKey)) {
        const last = ledger.records(payKey).at(-1);
        throw fail('PAYMENT_UNPAID', `Transaction ${last?.hash}, signed in this run, ${last?.fate?.kind === 'reverted' ? 'reverted' : 'lost its nonce to another transaction'} in block ${last?.fate?.block}. Nothing more was signed in this run: find out why, then run open again.`);
      }
      // nothing is signed past the time given to wait: looked at here, and again just before the wallet signs
      const timeOver = () => wait && ctx.now() >= until;
      const notYet = () => pendingResult({ rec: null, what: w.due === 'list' ? 'list()' : 'the opening fund()', listingId: listingId ?? undefined }, fin);
      if (timeOver()) return notYet();
      let nonce;
      try {
        nonce = await quietNonce(ctx, maker, fin);
      } catch (err) {
        // a transaction of the wallet that is not final: waited for like the folder's own
        if (!isPending(err) || !wait || ctx.now() + (ctx.pollMs ?? POLL_MS) >= until) throw err;
        await ctx.sleep(ctx.pollMs ?? POLL_MS);
        continue;
      }
      if (w.due === 'list') {
        // list() stores up to 256 known issues and 64 invited hunters, past the bound for an estimated call: the estimate
        // and a quarter more, held to the most this tool signs for any call (context.js MAX_GAS_LIMIT)
        const gasLimit = ((await ctx.estimate({ data: listData })) * 5n) / 4n + 10000n;
        // a wallet that cannot pay for both is told before the first, so no listing is left waiting for its payment
        const price = await ctx.feeCap();
        if (await ctx.rpc(() => ctx.provider.getBalance(maker)) < said + escrow + (gasLimit + FUND_GAS_ALLOWANCE) * price.maxFeePerGas) throw fail('INSUFFICIENT_FUNDS', 'list() and the opening fund() together need the fee, the escrow and their gas.');
        if (timeOver()) return notYet();
        signedNow.add(payKey);
        const rec = await signOnce(ctx, ledger, 'open:list', { fn: 'list', artifactHash }, { data: listData, gasLimit, nonce });
        await ctx.step('open:list-signed');
        await ctx.broadcast(rec);
        await ctx.step('open:list-sent');
      } else {
        if (w.fee !== said) throw fail('FEE_CHANGED', `It is ${eth(w.fee)} now; this run said ${eth(said)}. Nothing was signed: run open again to see the terms.`);
        const value = w.fee + escrow;
        const data = ctx.encode('fund', [listingId, w.fee]);
        const price = await ctx.feeCap();
        if (await ctx.rpc(() => ctx.provider.getBalance(maker)) < value + FUND_GAS_ALLOWANCE * price.maxFeePerGas) throw fail('INSUFFICIENT_FUNDS', `Listing ${listingId} is listed and not yet open: fund() needs ${eth(value)} and its gas.`);
        const gasLimit = ctx.gasLimitFor(await ctx.estimate({ data, value }));
        if (timeOver()) return notYet();
        signedNow.add(payKey);
        const rec = await signOnce(ctx, ledger, `open:fund:${listingId}`, { fn: 'fund', listingId: String(listingId), feeWei: String(w.fee), escrowWei: String(escrow) }, { data, value, gasLimit, nonce });
        await ctx.step('open:fund-signed');
        await ctx.broadcast(rec);
        await ctx.step('open:fund-sent');
      }
      // what was just sent is looked at again at once: on a chain whose blocks are final as soon as they are mined
      // (a local node), list() and the opening fund() go out in one run
    }
  });
}

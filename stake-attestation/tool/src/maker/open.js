// maker open (node P50): list() and the opening fund(), which the listing page sends through the wallet, from a
// folder. A caller of the contract has to make the page's checks itself, so this makes them, and a process can stop
// between any two lines. The rules that make that harmless:
//
//   - The saved arguments of list() are checked against the draft on every run, before anything else, by the rule the
//     page uses (the shared package's listMismatches): the disclosure key above all, as the bytes list() stores, so
//     no site can list a key or terms of its own. The rest of the draft (the scope, the documents, the commands) is
//     held to the request the two archives were built from, by its digest. The draft's key is the folder's, too.
//   - What the folder recorded is read again from the chain on every run, never taken from the record: a block that
//     held a transaction can be replaced. A listing counts as this folder's only if it stores every argument of
//     this folder's list(), encoded again from what the chain holds.
//   - Nothing is signed or sent without `acknowledge` (--yes), saved transactions included, and the terms are said
//     before anything goes out.
//   - A signed fund() is outstanding until the chain has used its nonce: mined, or taken by another transaction. No
//     node's view of a pool is asked. While it is outstanding it stays saved, its escrow is the folder's and the
//     terms show it. Its bytes go out again only while they are exactly the payment due (this listing, the fee due
//     now, that escrow), and only at the wallet's next nonce, as the chain had it where the listing was read and as
//     it has it now. If it is no longer the payment due, another is signed in its place at the same nonce and for
//     the same escrow, so only one of the two can be mined, and the first one's hash is kept.
//   - The result names a transaction of the folder's only for what its receipt shows it did: Listed for its list(),
//     Opened for its fund(). A fund() mined on a listing that was open is a top-up, and is said as that.
//   - A wallet that already lists this version gets that listing named, and no second one.
//   - Each transaction is signed once, at the wallet's next nonce as the chain has it, and saved before it is sent. A
//     run again sends those bytes at that nonce or reads their receipt. Nothing new is signed while a transaction of
//     the wallet is not mined: it may be this payment, sent from elsewhere, and with a listing fee of 0 the contract
//     would take a second one as a top-up.
//   - Just before the payment the listing is read again, with feeDue() and the wallet's nonce at the same block:
//     still Listed and still this folder's. The fee read there is the fee the terms named, or nothing is signed, and
//     it goes in as fund()'s expectedFeeWei. A listing found Open is not paid: it is opened already.
import { Transaction, formatEther } from 'ethers';
import { listMismatches } from '@verdikta/stake-attestation-shared/list-mismatches';

import { LISTING_STATES } from '../abi.js';
import { codeReview } from '../common.js';
import { fail } from '../errors.js';
import { heldDraft, keyBytes32, loadListingState, readSaved, requestBody, requestDigest } from './folder.js';

/** What the opening fund() may cost in gas, for the balance checks: list()'s own gas is estimated. */
const FUND_GAS_ALLOWANCE = 300_000n;
const CLASSES = Object.freeze(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']);
const eth = (wei) => `${formatEther(wei)} ETH`;
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

/** The draft with the windows it leaves out, as @verdikta/common defaults them: what the site's arguments are held to. */
function sentOf(draft) {
  let eff;
  try {
    eff = codeReview.effectiveStake(draft.spec);
  } catch {
    eff = draft.spec.stake; // an amount common cannot read: the rule names it
  }
  const windows = Object.fromEntries(['fixWindowDays', 'disputeWindowHours', 'disclosureGraceHours', 'revealWindowDays'].map((k) => [k, eff[k]]));
  return { ...draft, spec: { ...draft.spec, stake: { ...draft.spec.stake, ...windows } } };
}

/** The terms list() will store, the fee, the escrow and the total, as they are said before anything is sent. */
function openNotice({ list, key, maker, artifactHash, feeWei, escrowWei, standing }) {
  const p = list.params;
  const a = p.artifact;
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
    `  Oracle settings, the site's: class ${p.oracle.requestedClass}, oracle fee at most ${eth(p.oracle.maxOracleFee)}, ${eth(p.oracle.disputeMaxOracleFee)} for a dispute panel, estimated base cost ${eth(p.oracle.estimatedBaseCost)}, alpha ${p.oracle.alpha}, fee-based scaling at most ${p.oracle.maxFeeBasedScaling}`,
    `Listing fee, read from the contract now: ${eth(feeWei)}`,
    `Escrow: ${eth(escrowWei)}. It pays awards, and what is left comes back when the listing is closed.`,
    `Total this sends: ${eth(feeWei + escrowWei)}, in the opening fund()`,
    standing,
  ].join('\n');
}

export async function runOpen(ctx, { listingDir, acknowledge = false, escrowWei = null }) {
  const maker = await ctx.hunterAddress();
  const { ws, key, draft } = heldDraft(ctx, listingDir);
  await ctx.ensureChain();

  return ws.withLock(async () => {
    const state = loadListingState(ctx, ws, maker);
    if (state.request?.stage !== 'ready') throw fail('LISTING_NOT_READY');
    const list = readSaved(ws, 'list.json');
    // The page's check, on every run: the arguments are the draft's, the disclosure key as the bytes list() stores.
    const differing = listMismatches(sentOf(draft), list, keyBytes32);
    if (differing.length || !same(list.params.disclosureKey, key.bytes32)) throw fail('LIST_MISMATCH', `They differ in: ${differing.join(', ') || 'disclosureKey'}.`);
    // And the rest of the draft, which list() does not store but the two archives were built from.
    if (requestDigest(requestBody(draft, maker)) !== state.request.digest) throw fail('DRAFT_CHANGED');
    let listData;
    let top;
    try {
      listData = ctx.encode('list', [list.params, list.listingCid, list.disputeCid, list.knownIssueIds]);
      top = BigInt(list.params.awards[3]);
    } catch {
      throw fail('LIST_ARGUMENTS_INVALID');
    }
    const artifactHash = await ctx.read('artifactHashOf', [list.params.artifact]);

    let open = state.open ?? { stage: 'new', listingId: null, listTx: null, fundTx: null };
    const save = (next) => {
      state.open = open = next;
      ws.saveState(state);
    };
    const unlisted = () => ({ ...open, stage: 'new', listingId: null, listTx: null, fundTx: null });
    /** The saved fund() is let go: the chain has used its nonce, so it can pay nothing more. */
    const unpaid = () => ({ ...open, stage: 'listed', fundTx: null });
    const receiptOf = (rec) => ctx.rpc(() => ctx.provider.getTransactionReceipt(rec.hash));
    /** The contract's events in a receipt, parsed. */
    const eventsOf = (receipt) => receipt.logs.filter((x) => same(x.address, ctx.contract)).map((x) => ctx.parseLog(x)).filter(Boolean);
    const stateOf = (l) => LISTING_STATES[Number(l.state)];
    /** Whether a listing on the chain stores every argument of this folder's list(): they are encoded again from it. */
    const isOurs = (l) => {
      const stored = { artifact: { ...list.params.artifact, kind: l.artifactKind, chainId: l.artifactChainId, addr: l.artifactAddress }, disclosureKey: l.disclosureKey, awards: [...l.awards], lowestClassCounted: l.lowestClassCounted, bondWei: l.bondWei, fixWindow: l.fixWindow, disputeWindow: l.disputeWindow, disclosureGrace: l.disclosureGrace, revealWindow: l.revealWindow, allowlist: [...l.allowlist], valueAtRiskUsd: l.valueAtRiskUsd, oracle: [...l.oracle] };
      return same(l.maker, maker) && same(l.artifactHash, artifactHash) && ctx.encode('list', [stored, l.listingCid, l.disputeCid, [...l.knownIssueIds]]) === listData;
    };
    /** The listing of that id as the chain has it, at `at`, if it is this folder's; else null. */
    const listingOf = async (id, at) => {
      try {
        const l = await ctx.read('getListing', [id], at);
        return isOurs(l) ? l : null;
      } catch (err) {
        if (err.code === 'CONTRACT_REFUSED') return null;
        throw err;
      }
    };
    /** The Listed event of this wallet in a mined list()'s receipt, or undefined. */
    const listedBy = (receipt) => eventsOf(receipt).find((e) => e.name === 'Listed' && same(e.args.maker, maker));
    /** This wallet's listing of this version, and whether it stores this folder's arguments. */
    const activeListing = async () => {
      const id = await ctx.read('activeListingOf', [artifactHash, maker]);
      if (id === 0n) return null;
      const l = await ctx.read('getListing', [id]);
      return { id, state: stateOf(l), ours: isOurs(l) };
    };
    const alreadyListed = (found) => fail('ALREADY_LISTED', `Listing ${found.id}, ${found.state}. ${found.state === 'Listed' ? 'It is not open yet: its own page on the site funds it.' : 'Close it before this version is listed again.'}`);
    const countAt = (tag) => ctx.rpc(() => ctx.provider.getTransactionCount(maker, tag));
    /** The wallet's next nonce at `blockTag`. Refused while a transaction of the wallet is not mined. */
    const freeNonce = async (blockTag) => {
      const [count, pending] = await Promise.all([countAt(blockTag), countAt('pending')]);
      if (pending !== count) throw fail('WALLET_BUSY');
      return count;
    };
    const ahead = (rec, next) => fail('WALLET_BUSY', `Transaction ${rec.hash} of this folder is signed at nonce ${rec.nonce}, and the wallet's next is ${next}: it goes out once the transactions before it are mined.`);
    /**
     * Sends saved bytes again. They go out only at the wallet's next nonce: as the chain had it at `blockTag`, where the
     * caller read what they depend on, and as it has it now, by one more read. Behind it, the chain says what became
     * of them. Ahead of it they stay saved and unsent: waiting in a pool, they could follow another opening of the
     * listing as a top-up.
     */
    const sendSaved = async (rec, blockTag = 'latest') => {
      if (!(await receiptOf(rec))) {
        const then = await countAt(blockTag);
        const next = await countAt('latest');
        if (then < rec.nonce || next < rec.nonce) throw ahead(rec, Math.min(then, next));
        if (then === rec.nonce && next === rec.nonce) await ctx.broadcast(rec);
      }
      return ctx.waitMined(rec);
    };
    /**
     * A listing found open, or further along in its life: nothing is due. What this folder's transactions did is read
     * from their receipts, once each, on every run: the list() that made the listing (Listed), and of every fund()
     * the folder signed, which opened it (Opened) and which the contract took as a top-up. The record names neither.
     * @param {object} [seen] a receipt this run has just waited for, by its transaction's hash
     */
    const opened = async (l, seen = {}) => {
      if (l.openedAt === 0n) throw fail('LISTING_CHANGED', `Listing ${open.listingId}, ${stateOf(l)}: it was closed before it was ever opened.`);
      const mine = (e) => String(e.args.listingId) === open.listingId;
      const listReceipt = open.listTx ? await receiptOf(open.listTx) : null;
      const listed = listReceipt?.status === 1 && eventsOf(listReceipt).some((e) => e.name === 'Listed' && mine(e));
      let paid = null;
      for (const rec of [open.fundTx, ...(open.retired ?? [])].filter(Boolean)) {
        const receipt = seen[rec.hash] ?? await receiptOf(rec);
        if (receipt?.status !== 1) continue;
        if (eventsOf(receipt).some((e) => e.name === 'Opened' && mine(e))) paid = rec;
        else ctx.notice(`This folder's fund(), transaction ${rec.hash}, was mined once the listing was open: the contract took it as a top-up of the escrow.`);
      }
      if (!paid) ctx.notice(`Listing ${open.listingId} is open already, and not by a payment of this folder's.`);
      if (open.stage !== 'opened') save({ ...open, stage: 'opened' });
      return { listingId: BigInt(open.listingId), state: stateOf(l), maker, artifactHash, listTx: listed ? open.listTx.hash : null, fundTx: paid?.hash ?? null, feeWei: BigInt(paid?.feeWei ?? 0), escrowWei: l.escrowWei, fundedUntil: l.fundedUntil };
    };

    // Where the folder stands, by the chain as it is now. These are reads: nothing is sent before the terms are said.
    if (open.listTx && Transaction.from(open.listTx.raw).data !== listData) throw fail('LIST_ARGUMENTS_INVALID', 'They are not the arguments of the list() this folder signed.');
    let l = open.listingId ? await listingOf(open.listingId) : null;
    // not there (any more): its list() goes out again below, and a saved fund() is held to the listing that makes
    if (open.listingId && !l) save({ ...open, stage: open.listTx ? 'list-signed' : 'new', listingId: null });
    if (!open.listingId && open.listTx) {
      const receipt = await receiptOf(open.listTx);
      const log = receipt?.status === 1 ? listedBy(receipt) : null;
      if (receipt && !log) {
        const { hash } = open.listTx;
        save(unlisted());
        throw fail('LIST_REVERTED', `Transaction ${hash}.`);
      }
      if (log) {
        save({ ...open, stage: 'listed', listingId: String(log.args.listingId) });
        await ctx.step('open:listed');
        l = await listingOf(open.listingId);
        if (!l) throw fail('LISTING_CHANGED', `Listing ${open.listingId}.`);
      }
    }
    if (l && stateOf(l) !== 'Listed') return opened(l);

    // A fund() an earlier run signed, on a listing that is Listed. Its nonce settles it: once the chain has used that,
    // it reverted or lost it to another transaction, and paid nothing; until then it is outstanding, and stays saved.
    if (l && open.fundTx) {
      const used = (await countAt('latest')) > open.fundTx.nonce;
      // a nonce just used may be its own, with a receipt the node is slow to show: waitMined gives it that time
      const receipt = used ? (await ctx.waitMined(open.fundTx)).receipt ?? null : await receiptOf(open.fundTx);
      if (receipt?.status === 1) throw fail('RPC_UNAVAILABLE', `Listing ${open.listingId} reads as not open, and its fund() as mined.`);
      if (used || receipt) {
        ctx.notice(`This folder's fund(), transaction ${open.fundTx.hash}, ${receipt ? 'reverted' : 'lost its nonce to another transaction'}: it paid nothing.`);
        save(unpaid());
      }
    }
    // The escrow: while a fund() of this folder is outstanding, the one it was signed for, and no other. Once the
    // chain has settled that one, its escrow is what a run without --escrow takes, and --escrow may name another.
    const kept = open.escrowWei === undefined ? null : BigInt(open.escrowWei);
    if (open.fundTx && escrowWei !== null && escrowWei !== kept) throw fail('ESCROW_SIGNED', `Its escrow is ${eth(kept)}.`);
    const escrow = open.fundTx ? kept : escrowWei ?? kept ?? top;
    if (escrow < top) throw fail('ESCROW_BELOW_TOP_AWARD', `The top award is ${eth(top)}.`);
    const due = l ? await ctx.read('feeDue', [open.listingId]) : await ctx.read('listingFeeWei');
    /** Whether the saved fund() is exactly the payment due: fund(this listing, `fee`), the fee and the escrow its value. */
    const savedFundIsDue = (fee) => {
      const tx = Transaction.from(open.fundTx.raw);
      return same(tx.to, ctx.contract) && tx.data === ctx.encode('fund', [open.listingId, fee]) && tx.value === fee + escrow;
    };

    // The terms, said on every run that may send something, before any of it goes out.
    const standing = l && open.fundTx && savedFundIsDue(due) ? `list() is done: listing ${open.listingId}. Its fund() was signed here before (transaction ${open.fundTx.hash}): with --yes this sends it again if the chain has not got it, and signs no second one.`
      : l && open.fundTx ? `list() is done: listing ${open.listingId}. A fund() was signed here before (transaction ${open.fundTx.hash}), and is not the payment due now: with --yes this signs another in its place, at the same nonce and for the same escrow, so that only one of the two can be mined.`
      : l ? `list() is done: listing ${open.listingId}. With --yes this sends the opening fund().`
        : open.listTx ? `list() was signed here before (transaction ${open.listTx.hash}). With --yes this sends it again if the chain has not got it, then the opening fund().`
          : 'With --yes this sends list(), then the opening fund().';
    ctx.notice(openNotice({ list, key, maker, artifactHash, feeWei: due, escrowWei: escrow, standing }));
    if (!acknowledge) throw fail('NEEDS_ACKNOWLEDGEMENT');

    if (!l) {
      let outcome;
      if (open.listTx) outcome = await sendSaved(open.listTx);
      else {
        const found = await activeListing();
        if (found) throw alreadyListed(found);
        const estimate = await ctx.estimate({ data: listData });
        const gasLimit = (estimate * 5n) / 4n + 10000n;
        // a wallet that cannot pay for both is told before the first, so no listing is left waiting for its payment
        const price = await ctx.feeCap();
        if (await ctx.rpc(() => ctx.provider.getBalance(maker)) < due + escrow + (gasLimit + FUND_GAS_ALLOWANCE) * price.maxFeePerGas) throw fail('INSUFFICIENT_FUNDS', 'list() and the opening fund() together need the fee, the escrow and their gas.');
        const rec = await ctx.sign({ data: listData, gasLimit, nonce: await freeNonce('latest') });
        save({ ...open, stage: 'list-signed', listTx: rec });
        await ctx.step('open:list-signed');
        await ctx.broadcast(rec);
        await ctx.step('open:list-sent');
        outcome = await ctx.waitMined(rec);
      }
      const log = outcome.receipt?.status === 1 ? listedBy(outcome.receipt) : null;
      if (!log) {
        // its nonce went to something else, or it reverted: the listing it meant to make is this wallet's listing of
        // the version if that stores these arguments, else there is none of this folder's
        const { hash } = open.listTx;
        const found = outcome.gone ? await activeListing() : null;
        save(found?.ours ? { ...open, stage: 'listed', listingId: String(found.id), listTx: null } : unlisted());
        if (found && !found.ours) throw alreadyListed(found);
        if (!found) throw fail('LIST_REVERTED', `Transaction ${hash}.`);
      } else {
        save({ ...open, stage: 'listed', listingId: String(log.args.listingId) });
        await ctx.step('open:listed');
      }
    }

    // The payment: the listing, the fee and the wallet's nonce at one block, read through a raw eth_blockNumber so
    // that it is not older than the list() just mined.
    const blockTag = Number(await ctx.rpc(() => ctx.provider.send('eth_blockNumber', [])));
    const [now, fee] = await Promise.all([listingOf(open.listingId, { blockTag }), ctx.read('feeDue', [open.listingId], { blockTag })]);
    if (!now || !['Listed', 'Open'].includes(stateOf(now))) throw fail('LISTING_CHANGED', `Listing ${open.listingId}${now ? `, ${stateOf(now)}` : ''}.`);
    if (stateOf(now) === 'Open') return opened(now);
    if (fee !== due) throw fail('FEE_CHANGED', `It is ${eth(fee)} now, not ${eth(due)}. Listing ${open.listingId} is listed and not yet open.`);
    let outcome;
    const before = open.fundTx;
    // The saved fund() is held to the listing as it is at this block, which may be one this run has just listed again.
    if (before && savedFundIsDue(fee)) outcome = await sendSaved(before, blockTag);
    else {
      const value = due + escrow;
      const data = ctx.encode('fund', [open.listingId, due]);
      // A new signature. In the place of an outstanding fund() it is at that one's nonce, which must be the wallet's
      // next at this block, so that only one of the two can be mined. With none outstanding it is at the wallet's
      // next, and only while nothing of the wallet's is pending.
      const then = before ? await countAt(blockTag) : null;
      if (before && then < before.nonce) throw ahead(before, then);
      if (before && then > before.nonce) throw fail('WALLET_BUSY', `The nonce of this folder's fund(), transaction ${before.hash}, was used as this run went on: run open again to read what became of it.`);
      const nonce = before ? before.nonce : await freeNonce(blockTag);
      const price = await ctx.feeCap();
      if (await ctx.rpc(() => ctx.provider.getBalance(maker)) < value + FUND_GAS_ALLOWANCE * price.maxFeePerGas) throw fail('INSUFFICIENT_FUNDS', `Listing ${open.listingId} is listed and not yet open: fund() needs ${eth(value)} and its gas.`);
      const estimate = await ctx.estimate({ data, value });
      const rec = await ctx.sign({ data, value, gasLimit: (estimate * 5n) / 4n + 10000n, nonce });
      save({ ...open, stage: 'fund-signed', fundTx: { ...rec, feeWei: String(due) }, escrowWei: String(escrow), ...(before ? { retired: [...(open.retired ?? []), { hash: before.hash, feeWei: before.feeWei }] } : {}) });
      await ctx.step('open:fund-signed');
      await ctx.broadcast(rec);
      await ctx.step('open:fund-sent');
      outcome = await ctx.waitMined(rec);
    }
    if (outcome.receipt?.status !== 1) {
      const { hash } = open.fundTx;
      save(unpaid());
      throw fail('FUND_REVERTED', `Transaction ${hash}. Listing ${open.listingId}.`);
    }
    save({ ...open, stage: 'opened' });
    await ctx.step('open:opened');
    // the listing as it is at the block that holds the payment: a node can serve that block and still lag behind it
    return opened(await ctx.read('getListing', [open.listingId], { blockTag: outcome.receipt.blockNumber }), { [open.fundTx.hash]: outcome.receipt });
  });
}

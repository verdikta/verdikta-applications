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
//   - An opening is sent only at a listing fee above 0. Its fund() names that fee as expectedFeeWei, and once a
//     listing is open its fee due is 0, so the contract refuses any second fund() this tool signed, in any order and
//     after any replaced block: none of them can be taken as a top-up. At a fee of 0 the contract could not tell,
//     and the tool sends nothing (ZERO_FEE_OPENING). What follows saves gas and says what happened; it is not what
//     keeps a second payment out.
//   - The folder signs one fund(), and while that one is outstanding it signs no other. It is outstanding until the
//     chain has used its nonce: mined, or taken by another transaction. No node's view of a pool is asked. While it
//     is outstanding it stays saved through everything, a listing that is gone included, and its escrow is the
//     folder's. Its bytes go out again only while they are exactly the payment due (this listing, the fee due now,
//     that escrow) and their nonce is the wallet's next. If they are not, they are never sent: one no node was ever
//     offered is let go, and for one that was, nothing is signed in its place until the chain has settled it.
//   - The result names a transaction of the folder's only for what its receipt shows it did: Listed for its list(),
//     Opened for its fund(). One that paid into another listing ends that run, and each one after it (FUND_ELSEWHERE).
//   - A wallet that already lists this version gets that listing named, and no second one.
//   - Each transaction is signed once, at the wallet's next nonce as the chain has it, saved before it is sent, and
//     sent only if the wallet's nonce is still its own. Nothing new is signed while a transaction of the wallet is
//     not mined: it may be this payment, sent from elsewhere.
//   - Just before the payment the listing is read again, with feeDue() and the wallet's nonce, at one block, whose
//     hash is read before and after: still Listed and still this folder's. The fee read there is the fee the terms
//     named, or nothing is signed, and it goes in as fund()'s expectedFeeWei. A listing found Open is not paid.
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
    /** The listing is gone, or was never made. The fund() the folder signed is no part of that: its nonce settles it. */
    const unlisted = () => ({ ...open, stage: 'new', listingId: null, listTx: null });
    /** The saved fund() is let go: the chain has used its nonce, so it can pay nothing more. */
    const unpaid = () => ({ ...open, stage: open.listingId ? 'listed' : open.stage, fundTx: null });
    const receiptOf = (rec) => ctx.rpc(() => ctx.provider.getTransactionReceipt(rec.hash));
    const countAt = (tag) => ctx.rpc(() => ctx.provider.getTransactionCount(maker, tag));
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
    /**
     * What a mined fund() did, by its receipt's events: it opened this folder's listing; the contract took it as a
     * top-up of it; it reverted; or it paid into another listing, which it names.
     */
    const didOf = (receipt) => {
      if (receipt.status !== 1) return 'reverted: it paid nothing';
      const of = (name) => eventsOf(receipt).filter((e) => e.name === name);
      const here = (e) => String(e.args.listingId) === open.listingId;
      if (of('Opened').some(here)) return 'opened';
      if (of('Funded').some(here)) return 'was mined once the listing was open: the contract took it as a top-up of the escrow';
      // it paid into another listing: nothing else is signed for this folder, on this run or a later one
      throw fail('FUND_ELSEWHERE', `Transaction ${open.fundTx.hash}, into listing ${of('Funded')[0]?.args.listingId ?? 'unknown'}.`);
    };
    /** This wallet's listing of this version, and whether it stores this folder's arguments. */
    const activeListing = async () => {
      const id = await ctx.read('activeListingOf', [artifactHash, maker]);
      if (id === 0n) return null;
      const l = await ctx.read('getListing', [id]);
      return { id, state: stateOf(l), ours: isOurs(l) };
    };
    const alreadyListed = (found) => fail('ALREADY_LISTED', `Listing ${found.id}, ${found.state}. ${found.state === 'Listed' ? 'It is not open yet: its own page on the site funds it.' : 'Close it before this version is listed again.'}`);
    const ahead = (rec, next) => fail('WALLET_BUSY', `Transaction ${rec.hash} of this folder is signed at nonce ${rec.nonce}, and the wallet's next is ${next}: it goes out once the transactions before it are mined.`);
    /**
     * Sends signed bytes, a first time or again, if the chain has not got them: only at the wallet's next nonce, by a
     * read made here. Behind it, the chain says what became of them. Ahead of it they stay saved and unsent: waiting
     * in a pool, they would go out in an order this run has not read. `first` runs just before a node is asked.
     */
    const offer = async (rec, first) => {
      if (await receiptOf(rec)) return;
      const next = await countAt('latest');
      if (next < rec.nonce) throw ahead(rec, next);
      if (next !== rec.nonce) return;
      first?.();
      await ctx.broadcast(rec);
    };
    /**
     * A listing found open, or further along in its life: nothing is due. What this folder's transactions did is read
     * from their receipts on every run: the list() that made the listing (Listed), and whether its fund() opened it
     * (Opened). The record names neither.
     * @param {object} [seen] a receipt this run has just waited for, by its transaction's hash
     */
    const opened = async (l, seen = {}) => {
      if (l.openedAt === 0n) throw fail('LISTING_CHANGED', `Listing ${open.listingId}, ${stateOf(l)}: it was closed before it was ever opened.`);
      const listReceipt = open.listTx ? await receiptOf(open.listTx) : null;
      const listed = listReceipt?.status === 1 && String(listedBy(listReceipt)?.args.listingId) === open.listingId;
      const fundReceipt = open.fundTx ? seen[open.fundTx.hash] ?? await receiptOf(open.fundTx) : null;
      const did = fundReceipt ? didOf(fundReceipt) : null;
      if (did && did !== 'opened') ctx.notice(`This folder's fund(), transaction ${open.fundTx.hash}, ${did}.`);
      if (did !== 'opened') ctx.notice(`Listing ${open.listingId} is open already, and not by a payment of this folder's.`);
      if (open.stage !== 'opened') save({ ...open, stage: 'opened' });
      return { listingId: BigInt(open.listingId), state: stateOf(l), maker, artifactHash, listTx: listed ? open.listTx.hash : null, fundTx: did === 'opened' ? open.fundTx.hash : null, feeWei: did === 'opened' ? BigInt(open.fundTx.feeWei) : 0n, escrowWei: l.escrowWei, fundedUntil: l.fundedUntil };
    };

    // Where the folder stands, by the chain as it is now. These are reads: nothing is sent before the terms are said.
    if (open.listTx && Transaction.from(open.listTx.raw).data !== listData) throw fail('LIST_ARGUMENTS_INVALID', 'They are not the arguments of the list() this folder signed.');
    let l = open.listingId ? await listingOf(open.listingId) : null;
    // not there (any more): its list() goes out again below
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

    // The fund() an earlier run signed, while no listing of the folder's is open. Its nonce settles it: once the chain
    // has used that, it is said what it did and let go. Until then it is outstanding, and stays saved.
    if (open.fundTx) {
      const used = (await countAt('latest')) > open.fundTx.nonce;
      // a nonce just used may be its own, with a receipt the node is slow to show: waitMined gives it that time
      const receipt = used ? (await ctx.waitMined(open.fundTx)).receipt ?? null : await receiptOf(open.fundTx);
      const did = receipt ? didOf(receipt) : 'lost its nonce to another transaction: it paid nothing';
      if (did === 'opened') throw fail('RPC_UNAVAILABLE', `Listing ${open.listingId} reads as not open, and its fund() as the one that opened it.`);
      if (used || receipt) {
        ctx.notice(`This folder's fund(), transaction ${open.fundTx.hash}, ${did}.`);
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
    if (due === 0n) throw fail('ZERO_FEE_OPENING');
    /**
     * Holds the outstanding fund() to the payment due: fund(this listing, `fee`), the fee and the escrow its value.
     * One that is not is never sent. If no node was ever offered it, it is in no pool: it is let go, and null comes
     * back. If one was, it may still be mined, and nothing is signed in its place: why not comes back, to be said.
     */
    const holdSavedFund = (fee) => {
      const tx = Transaction.from(open.fundTx.raw);
      if (same(tx.to, ctx.contract) && tx.data === ctx.encode('fund', [open.listingId, fee]) && tx.value === fee + escrow) return null;
      if (open.fundTx.offered) return `This folder's fund(), transaction ${open.fundTx.hash}, is not the payment due now: the listing fee, or the listing, is not the one it was signed for. It is not sent again, and no other is signed while it can still be mined. The chain settles it once the wallet's nonce ${open.fundTx.nonce} is used. Then run open again.`;
      ctx.notice(`This folder's fund(), transaction ${open.fundTx.hash}, is not the payment due now and was never sent: it is let go.`);
      save(unpaid());
      return null;
    };
    const blocked = l && open.fundTx ? holdSavedFund(due) : null;

    // The terms, said on every run that may send something, before any of it goes out.
    const standing = blocked ? `list() is done: listing ${open.listingId}. With --yes this sends nothing yet. ${blocked}`
      : l && open.fundTx ? `list() is done: listing ${open.listingId}. Its fund() was signed here before (transaction ${open.fundTx.hash}): with --yes this sends it again if the chain has not got it, and signs no second one.`
      : l ? `list() is done: listing ${open.listingId}. With --yes this sends the opening fund().`
        : open.listTx ? `list() was signed here before (transaction ${open.listTx.hash}). With --yes this sends it again if the chain has not got it, then the opening fund().`
          : 'With --yes this sends list(), then the opening fund().';
    ctx.notice(openNotice({ list, key, maker, artifactHash, feeWei: due, escrowWei: escrow, standing }));
    if (!acknowledge) throw fail('NEEDS_ACKNOWLEDGEMENT');

    if (!l) {
      if (!open.listTx) {
        const found = await activeListing();
        if (found) throw alreadyListed(found);
        const estimate = await ctx.estimate({ data: listData });
        const gasLimit = (estimate * 5n) / 4n + 10000n;
        // a wallet that cannot pay for both is told before the first, so no listing is left waiting for its payment
        const price = await ctx.feeCap();
        if (await ctx.rpc(() => ctx.provider.getBalance(maker)) < due + escrow + (gasLimit + FUND_GAS_ALLOWANCE) * price.maxFeePerGas) throw fail('INSUFFICIENT_FUNDS', 'list() and the opening fund() together need the fee, the escrow and their gas.');
        const [count, pending] = [await countAt('latest'), await countAt('pending')];
        if (pending !== count) throw fail('WALLET_BUSY');
        save({ ...open, stage: 'list-signed', listTx: await ctx.sign({ data: listData, gasLimit, nonce: count }) });
        await ctx.step('open:list-signed');
      }
      await offer(open.listTx);
      await ctx.step('open:list-sent');
      const outcome = await ctx.waitMined(open.listTx);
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

    // The payment. The listing, the fee and the wallet's nonce are read at one block, and that block's hash before
    // and after them: a block replaced between the reads would let them disagree, and they are not taken then.
    const head = await ctx.rpc(() => ctx.provider.getBlock('latest'));
    const blockTag = head.number;
    const [now, fee, count] = await Promise.all([listingOf(open.listingId, { blockTag }), ctx.read('feeDue', [open.listingId], { blockTag }), countAt(blockTag)]);
    if ((await ctx.rpc(() => ctx.provider.getBlock(blockTag)))?.hash !== head.hash) throw fail('RPC_UNAVAILABLE', 'The block the listing was read at was replaced as it was read. Nothing was sent.');
    if (!now || !['Listed', 'Open'].includes(stateOf(now))) throw fail('LISTING_CHANGED', `Listing ${open.listingId}${now ? `, ${stateOf(now)}` : ''}.`);
    if (stateOf(now) === 'Open') return opened(now);
    if (fee !== due) throw fail('FEE_CHANGED', `It is ${eth(fee)} now, not ${eth(due)}. Listing ${open.listingId} is listed and not yet open.`);
    // the outstanding fund(), held to the listing as it is at this block, which may be one just listed again: it goes
    // out only at the wallet's nonce there
    const held = open.fundTx ? holdSavedFund(fee) : null;
    if (held) throw fail('WALLET_BUSY', held);
    if (open.fundTx) {
      if (count < open.fundTx.nonce) throw ahead(open.fundTx, count);
    } else {
      // a new fund(): at the wallet's nonce at this block, and only while nothing of the wallet's is pending
      if ((await countAt('pending')) !== count) throw fail('WALLET_BUSY');
      const value = due + escrow;
      const data = ctx.encode('fund', [open.listingId, due]);
      const price = await ctx.feeCap();
      if (await ctx.rpc(() => ctx.provider.getBalance(maker)) < value + FUND_GAS_ALLOWANCE * price.maxFeePerGas) throw fail('INSUFFICIENT_FUNDS', `Listing ${open.listingId} is listed and not yet open: fund() needs ${eth(value)} and its gas.`);
      const estimate = await ctx.estimate({ data, value });
      const rec = await ctx.sign({ data, value, gasLimit: (estimate * 5n) / 4n + 10000n, nonce: count });
      save({ ...open, stage: 'fund-signed', fundTx: { ...rec, feeWei: String(due) }, escrowWei: String(escrow) });
      await ctx.step('open:fund-signed');
    }
    // sent only if its nonce is the wallet's at that block and still is; past it, the chain says what became of it.
    // That a node may have been offered it is saved first: one never offered is in no pool.
    if (count === open.fundTx.nonce) await offer(open.fundTx, () => open.fundTx.offered || save({ ...open, fundTx: { ...open.fundTx, offered: true } }));
    await ctx.step('open:fund-sent');
    const outcome = await ctx.waitMined(open.fundTx);
    if (outcome.receipt?.status !== 1) {
      const { hash } = open.fundTx;
      save(unpaid());
      // its nonce went to another transaction: if that one opened the listing, from elsewhere, the listing is open
      const after = outcome.gone ? await listingOf(open.listingId) : null;
      if (after && stateOf(after) === 'Open') return opened(after);
      throw fail('FUND_REVERTED', `Transaction ${hash}. Listing ${open.listingId}.`);
    }
    // The listing as it is at the block that holds the payment: a node can serve that block and still lag behind it.
    // An id that is no longer this folder's listing there went to another one in a replaced block, the payment too.
    const paid = await listingOf(open.listingId, { blockTag: outcome.receipt.blockNumber });
    if (!paid) throw fail('FUND_ELSEWHERE', `Transaction ${open.fundTx.hash}, into listing ${open.listingId}.`);
    save({ ...open, stage: 'opened' });
    await ctx.step('open:opened');
    return opened(paid, { [open.fundTx.hash]: outcome.receipt });
  });
}

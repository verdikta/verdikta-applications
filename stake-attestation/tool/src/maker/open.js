// maker open (node P50): list() and the opening fund(), which the listing page sends through the wallet, from a
// folder. A caller of the contract has to make the page's checks itself, so this makes them, and a process can stop
// between any two lines. The rules that make that harmless:
//
//   - The saved arguments of list() are checked against the draft on every run, before anything else, by the rule the
//     page uses (the shared package's listMismatches): the disclosure key above all, as the bytes list() stores, so
//     no site can list a key or terms of its own. The draft's key is the folder's, too.
//   - Nothing is signed or sent without `acknowledge` (--yes), saved transactions included: the run reads where the
//     folder stands, prints the terms, the live fee, the escrow and the total, and stops.
//   - A wallet that already lists this version gets that listing named, and no second one (the contract would refuse
//     it: one listing of a version per maker until it is closed).
//   - Each transaction is signed once and saved before it is sent, so a run again sends those bytes at that nonce or
//     reads their receipt: list() is signed again only once its nonce is proven used with no listing made, and fund()
//     only while the listing is still Listed.
//   - Just before the payment the listing is read again, with feeDue() at the same block: still Listed, this wallet's,
//     the same artifact, the same top award, this folder's key. The fee read there is the fee the terms named, or
//     nothing is signed, and it goes in as fund()'s expectedFeeWei, so an opening that lands first makes this one
//     revert ("fee changed") and never a second payment. A listing found Open is not paid: it is opened already.
import { formatEther } from 'ethers';
import { listMismatches } from '@verdikta/stake-attestation-shared/list-mismatches';

import { LISTING_STATES } from '../abi.js';
import { codeReview } from '../common.js';
import { fail } from '../errors.js';
import { holdDraftToKey, keyBytes32, loadListingState, openListingFolder, readDraft, readFolderKey, readSaved } from './folder.js';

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
    `  Oracle settings, the site's: class ${p.oracle?.requestedClass}, oracle fee at most ${eth(p.oracle?.maxOracleFee ?? 0)}, ${eth(p.oracle?.disputeMaxOracleFee ?? 0)} for a dispute panel`,
    `Listing fee, read from the contract now: ${eth(feeWei)}`,
    `Escrow: ${eth(escrowWei)}. It pays awards, and what is left comes back when the listing is closed.`,
    `Total this sends: ${eth(feeWei + escrowWei)}, in the opening fund()`,
    standing,
  ].join('\n');
}

export async function runOpen(ctx, { listingDir, acknowledge = false, escrowWei = null }) {
  const maker = await ctx.hunterAddress();
  const ws = openListingFolder(listingDir);
  const key = readFolderKey(ctx, ws);
  const draft = readDraft(listingDir);
  holdDraftToKey(draft, key);
  await ctx.ensureChain();

  return ws.withLock(async () => {
    const state = loadListingState(ctx, ws, maker);
    if (state.request?.stage !== 'ready') throw fail('LISTING_NOT_READY');
    const list = readSaved(ws, 'list.json');
    // The page's check, on every run: the arguments are the draft's, the disclosure key as the bytes list() stores.
    const differing = listMismatches(sentOf(draft), list, keyBytes32);
    if (differing.length || !same(list.params.disclosureKey, key.bytes32)) throw fail('LIST_MISMATCH', `They differ in: ${differing.join(', ') || 'disclosureKey'}.`);
    let listData;
    let top;
    try {
      listData = ctx.encode('list', [list.params, list.listingCid, list.disputeCid, list.knownIssueIds]);
      top = BigInt(list.params.awards[3]);
    } catch {
      throw fail('LIST_ARGUMENTS_INVALID');
    }
    const escrow = escrowWei ?? top;
    if (escrow < top) throw fail('ESCROW_BELOW_TOP_AWARD', `The top award is ${eth(top)}.`);
    const artifactHash = await ctx.read('artifactHashOf', [list.params.artifact]);

    let open = state.open ?? { stage: 'new', listingId: null, listTx: null, fundTx: null };
    const save = (next) => {
      state.open = open = next;
      ws.saveState(state);
    };
    /** The listing as the chain has it, as a result. */
    const resultOf = async () => {
      const l = await ctx.readSettled('getListing', [open.listingId]);
      return { listingId: BigInt(open.listingId), state: LISTING_STATES[Number(l.state)], maker, artifactHash, listTx: open.listTx?.hash ?? null, fundTx: open.fundTx?.hash ?? null, feeWei: BigInt(open.feeWei ?? 0), escrowWei: l.escrowWei, fundedUntil: l.fundedUntil };
    };
    /**
     * The listing this folder made, read: 'Listed' or 'Open' when it is still this wallet's listing of this artifact
     * with this top award and this folder's key; anything else is refused, and nothing is paid into it.
     */
    const stateOf = (l) => {
      const name = LISTING_STATES[Number(l.state)];
      const ours = same(l.maker, maker) && same(l.artifactHash, artifactHash) && l.awards[3] === top && same(l.disclosureKey, key.bytes32);
      if (!ours || !['Listed', 'Open'].includes(name)) throw fail('LISTING_CHANGED', `Listing ${open.listingId}, ${name ?? 'in a state this tool does not know'}.`);
      return name;
    };
    /** Opened already, by this folder's fund() or from elsewhere: no opening payment is due, and none is made. */
    const openedElsewhere = () => {
      ctx.notice(`Listing ${open.listingId} is open already: this run paid nothing into it.`);
      save({ ...open, stage: 'opened', fundTx: null, feeWei: undefined });
      return resultOf();
    };
    /**
     * A saved transaction's fate. Without --yes it is only read. With --yes it is sent again if the chain has not got
     * it and its nonce is still free, and waited for. Its nonce is what keeps it from paying twice: only this wallet
     * can fund the listing, and anything else the wallet sent since has taken that nonce or a later one.
     */
    const fateOf = async (rec) => (acknowledge ? ctx.settleSaved(rec) : { receipt: await ctx.rpc(() => ctx.provider.getTransactionReceipt(rec.hash)) });
    /** This wallet's listing of this version, if it is the one this folder's arguments make. */
    const adoptable = async () => {
      const active = await ctx.read('activeListingOf', [artifactHash, maker]);
      if (active === 0n) return null;
      const l = await ctx.read('getListing', [active]);
      return { id: active, state: LISTING_STATES[Number(l.state)], ours: l.listingCid === list.listingCid && l.disputeCid === list.disputeCid && same(l.disclosureKey, key.bytes32) };
    };
    /** The Listed event of this wallet in a mined list()'s receipt, or undefined. */
    const listedIn = (receipt) => receipt.logs.filter((l) => same(l.address, ctx.contract)).map((l) => ctx.parseLog(l)).find((e) => e?.name === 'Listed' && same(e.args.maker, maker));
    const alreadyListed = (found) => fail('ALREADY_LISTED', `Listing ${found.id}, ${found.state}. ${found.state === 'Listed' ? 'It is not open yet: its own page on the site funds it.' : 'Close it before this version is listed again.'}`);

    // list(), if a run before this one signed it
    if (open.listTx?.raw) {
      const { receipt, gone } = await fateOf(open.listTx);
      if (receipt?.status === 1) {
        const log = listedIn(receipt);
        if (!log) throw fail('LIST_REVERTED', `Transaction ${open.listTx.hash} made no listing.`);
        save({ ...open, stage: 'listed', listingId: String(log.args.listingId), listTx: { hash: open.listTx.hash } });
        await ctx.step('open:listed');
      } else if (receipt) {
        const hash = open.listTx.hash;
        save({ ...open, stage: 'new', listTx: null });
        throw fail('LIST_REVERTED', `Transaction ${hash}.`);
      } else if (gone) {
        // its nonce went to something else: the listing it meant to make is this wallet's listing of the version, or none
        const found = await adoptable();
        save(found?.ours ? { ...open, stage: 'listed', listingId: String(found.id), listTx: null } : { ...open, stage: 'new', listTx: null });
        if (found && !found.ours) throw alreadyListed(found);
      }
    }
    // fund(), if a run before this one signed it
    if (open.fundTx?.raw) {
      const { receipt, gone } = await fateOf(open.fundTx);
      if (receipt?.status === 1) {
        save({ ...open, stage: 'opened', fundTx: { hash: open.fundTx.hash } });
        await ctx.step('open:opened');
      } else if (receipt || gone) {
        const hash = open.fundTx.hash;
        save({ ...open, stage: 'listed', fundTx: null });
        if (receipt) throw fail('FUND_REVERTED', `Transaction ${hash}. Listing ${open.listingId}.`);
      }
    }
    if (open.stage === 'opened') return resultOf();
    if (open.listingId && stateOf(await ctx.read('getListing', [open.listingId])) === 'Open') return openedElsewhere();

    // The terms, said on every run that may send something, with the fee as the contract has it now.
    const feeWei = open.listingId ? await ctx.read('feeDue', [open.listingId]) : await ctx.read('listingFeeWei');
    const standing = open.listingId ? `list() is done: listing ${open.listingId}. With --yes this sends the opening fund().`
      : open.listTx ? `list() was signed here before (transaction ${open.listTx.hash}). With --yes this sends it again if the chain has not got it, then the opening fund(). It never signs a second list() while that one can still be mined.`
        : 'With --yes this sends list(), then the opening fund().';
    ctx.notice(openNotice({ list, key, maker, artifactHash, feeWei, escrowWei: escrow, standing }));
    if (!acknowledge) throw fail('NEEDS_ACKNOWLEDGEMENT');

    if (!open.listingId) {
      const found = await adoptable();
      if (found) throw alreadyListed(found);
      const estimate = await ctx.estimate({ data: listData });
      const gasLimit = (estimate * 5n) / 4n + 10000n;
      // a wallet that cannot pay for both is told before the first, so no listing is left waiting for its payment
      const price = await ctx.feeCap();
      if (await ctx.rpc(() => ctx.provider.getBalance(maker)) < feeWei + escrow + (gasLimit + FUND_GAS_ALLOWANCE) * price.maxFeePerGas) throw fail('INSUFFICIENT_FUNDS', 'list() and the opening fund() together need the fee, the escrow and their gas.');
      const rec = await ctx.sign({ data: listData, gasLimit });
      save({ ...open, stage: 'list-signed', listTx: rec });
      await ctx.step('open:list-signed');
      await ctx.broadcast(rec);
      await ctx.step('open:list-sent');
      const { receipt, gone } = await ctx.waitMined(rec);
      const log = receipt?.status === 1 ? listedIn(receipt) : null;
      if (gone) throw fail('RPC_UNAVAILABLE', 'The list transaction was replaced before it was mined: run open again.');
      if (!log) {
        save({ ...open, stage: 'new', listTx: null });
        throw fail('LIST_REVERTED', `Transaction ${rec.hash}.`);
      }
      save({ ...open, stage: 'listed', listingId: String(log.args.listingId), listTx: { hash: rec.hash } });
      await ctx.step('open:listed');
    }

    // The payment: the listing and the fee at one block, read through a raw eth_blockNumber so that it is not older
    // than the list() just mined.
    const id = BigInt(open.listingId);
    const blockTag = Number(await ctx.rpc(() => ctx.provider.send('eth_blockNumber', [])));
    const [l, due] = await Promise.all([ctx.read('getListing', [id], { blockTag }), ctx.read('feeDue', [id], { blockTag })]);
    if (stateOf(l) === 'Open') return openedElsewhere();
    if (due !== feeWei) throw fail('FEE_CHANGED', `It is ${eth(due)} now, not ${eth(feeWei)}. Listing ${id} is listed and not yet open.`);
    const value = due + escrow;
    const fundData = ctx.encode('fund', [id, due]);
    const price = await ctx.feeCap();
    if (await ctx.rpc(() => ctx.provider.getBalance(maker)) < value + FUND_GAS_ALLOWANCE * price.maxFeePerGas) throw fail('INSUFFICIENT_FUNDS', `Listing ${id} is listed and not yet open: fund() needs ${eth(value)} and its gas.`);
    const estimate = await ctx.estimate({ data: fundData, value });
    const rec = await ctx.sign({ data: fundData, value, gasLimit: (estimate * 5n) / 4n + 10000n });
    save({ ...open, stage: 'fund-signed', fundTx: rec, feeWei: String(due) });
    await ctx.step('open:fund-signed');
    await ctx.broadcast(rec);
    await ctx.step('open:fund-sent');
    const mined = await ctx.waitMined(rec);
    if (mined.gone) throw fail('RPC_UNAVAILABLE', 'The fund transaction was replaced before it was mined: run open again.');
    if (mined.receipt.status !== 1) {
      save({ ...open, stage: 'listed', fundTx: null });
      throw fail('FUND_REVERTED', `Transaction ${rec.hash}. Listing ${id}.`);
    }
    save({ ...open, stage: 'opened', fundTx: { hash: rec.hash } });
    await ctx.step('open:opened');
    return resultOf();
  });
}

// keep: the calls that move a claim on and that anyone may send. The site's keeper sends them (server/src/site/
// keeper.js); with the site away nobody does, and then a claim nobody can advance keeps its bond and stops every later
// claim's reveal, a round's unspent prepay stays in its wallet, and a round of the v2 aggregator stops at a step nobody
// is paid to take on time. Each verb is one call, sent only when its dry run passes now, so a call that would revert
// costs nothing: the contract's refusal is NOT_READY. None of them moves funds by its caller: the contract's record
// says who is paid. promote is the one that pays its caller (the aggregator's reward for it), and withdraw-rewards
// collects that.
//
//   expire, confirm, recover      on StakeAttestation: expire(claimId), confirm(claimId), recoverLeftoverEth(wallet)
//   close-commits, promote,       on the claim's listing's aggregator (the contract's aggregatorOf: a listing keeps the
//                                 one it was listed with), for the round the claim has open
//   settle-round                  (the lens's openRound): closeCommits, promote, settle
//   withdraw-rewards              on the aggregator new listings take, or with a listing on that listing's:
//                                 withdrawEth, this wallet's credit there
//
// finalize, the claim's own settle and the draw are claim's (claim.js); this file adds what claim never sent.
import { Interface, ZeroAddress } from 'ethers';

import { AGGREGATOR_ABI, CLAIM_STATES, DISPUTE_KINDS, DISPUTE_RESULTS, EXPIRIES, ROUND_PHASES } from './abi.js';
import { MAX_GAS_LIMIT } from './context.js';
import { fail, revertReasonOf } from './errors.js';
import { claimIdOf } from './status.js';

const aggregatorIface = new Interface(AGGREGATOR_ABI);
const ZERO_ID = /^0x0{64}$/;

/** The verbs, each with the call it sends. The round's steps go to the aggregator; the others to the contract. */
export const KEEP_VERBS = Object.freeze({
  expire: 'expire',
  confirm: 'confirm',
  recover: 'recoverLeftoverEth',
  'close-commits': 'closeCommits',
  promote: 'promote',
  'settle-round': 'settle',
  'withdraw-rewards': 'withdrawEth',
});

/** The verbs that take no claim. */
export const KEEP_WITHOUT_CLAIM = Object.freeze(['withdraw-rewards']);

// The aggregator answers with custom errors, which carry no text: the name, when it is one of these, is said.
function aggregatorRefusal(err) {
  const data = [err?.data, err?.info?.error?.data, err?.error?.data, err?.revert?.data].find((d) => typeof d === 'string' && /^0x[0-9a-fA-F]{8}/.test(d));
  if (!data) return null;
  try {
    const parsed = aggregatorIface.parseError(data);
    return parsed ? `The aggregator answered ${parsed.name}.` : null;
  } catch {
    return null;
  }
}

/**
 * A dry run of one call from this wallet, at the latest block. A revert is NOT_READY, with the contract's own reason
 * when it is one of its strings, or the aggregator's error by name; a node that does not answer is RPC_UNAVAILABLE.
 */
async function mustPass(ctx, { to, data }) {
  const from = await ctx.hunterAddress();
  const refusal = await ctx.rpc(async () => {
    try {
      await ctx.provider.call({ from, to, data });
      return null;
    } catch (err) {
      if (err?.code !== 'CALL_EXCEPTION') throw err;
      return { detail: revertReasonOf(err) ?? aggregatorRefusal(err) ?? 'The call would revert now.' };
    }
  });
  if (refusal) throw fail('NOT_READY', refusal.detail);
}

async function send(ctx, { to, data, maxGasLimit }) {
  await mustPass(ctx, { to, data });
  try {
    return await ctx.sendSimple({ to, data, ...(maxGasLimit ? { maxGasLimit } : {}) });
  } catch (err) {
    // someone else's transaction got there between the dry run and this one
    if (err.code === 'CONTRACT_REFUSED') throw fail('NOT_READY', err.detail);
    throw err;
  }
}

async function start(ctx) {
  const wallet = await ctx.hunterAddress();
  await ctx.ensureChain();
  return wallet;
}

async function claimNow(ctx, claimId) {
  const claim = await ctx.readSettled('getClaim', [claimId]);
  return { claim, state: CLAIM_STATES[Number(await ctx.read('claimState', [claimId]))] };
}

/** expire(claimId): a claim nobody can advance any more. Its bond and prepay go where the contract's rules say. */
export async function runExpire(ctx, o) {
  await start(ctx);
  const claimId = claimIdOf(o);
  const { hash } = await send(ctx, { to: ctx.contract, data: ctx.encode('expire', [claimId]) });
  const { claim, state } = await claimNow(ctx, claimId);
  return { action: 'expire', tx: hash, claimId, state, expiry: state === 'Expired' ? EXPIRIES[Number(claim.expiry)] : null };
}

/** confirm(claimId): starts the dispute panel's confirmation of a judged claim, paid from the listing's escrow. */
export async function runConfirm(ctx, o) {
  await start(ctx);
  const claimId = claimIdOf(o);
  // it starts a round, which the contract sends with its own fixed gas: the bound of a call that does (context.js)
  const { hash } = await send(ctx, { to: ctx.contract, data: ctx.encode('confirm', [claimId]), maxGasLimit: MAX_GAS_LIMIT });
  const { claim, state } = await claimNow(ctx, claimId);
  return {
    action: 'confirm', tx: hash, claimId, state,
    disputeKind: DISPUTE_KINDS[Number(claim.disputeKind)], dispute: DISPUTE_RESULTS[Number(claim.dispute)],
  };
}

/**
 * recoverLeftoverEth(wallet) for each wallet of the claim that has something to give back (its claim round's and its
 * dispute-panel round's): the unspent prepay goes to whoever funded the round. NOT_READY when neither has.
 */
export async function runRecover(ctx, o) {
  await start(ctx);
  const claimId = claimIdOf(o);
  const { claim } = await claimNow(ctx, claimId);
  const wallets = [claim.evalWallet, claim.disputeWallet].filter((w) => w && w !== ZeroAddress);
  const sent = [];
  let refusal = null;
  for (const wallet of wallets) {
    try {
      const { hash } = await send(ctx, { to: ctx.contract, data: ctx.encode('recoverLeftoverEth', [wallet]) });
      sent.push({ wallet, tx: hash });
    } catch (err) {
      if (err.code !== 'NOT_READY') throw err;
      refusal ??= err;
    }
  }
  if (sent.length === 0) throw refusal ?? fail('NOT_READY', 'The claim has no round\'s wallet yet.');
  return { action: 'recover', claimId, sent };
}

/** One step of the round the claim has open, sent to the aggregator: closeCommits, promote or settle. */
async function roundStep(ctx, o, verb) {
  const wallet = await start(ctx);
  const claimId = claimIdOf(o);
  const open = await ctx.read('openRound', [claimId]);
  if (ZERO_ID.test(String(open.requestId))) throw fail('NOT_READY', 'The claim has no round open at the aggregator.');
  const aggregator = await ctx.aggregatorOfClaim(claimId);
  const to = await aggregator.getAddress();
  const data = aggregatorIface.encodeFunctionData(KEEP_VERBS[verb], [open.requestId]);
  // promote sends the reveal requests and settle scores the whole jury: their gas grows with the jury, as the draw's
  const { hash } = await send(ctx, { to, data, maxGasLimit: verb === 'close-commits' ? undefined : MAX_GAS_LIMIT });
  const info = await ctx.rpc(() => aggregator.getRoundInfo(open.requestId));
  const out = { action: verb, tx: hash, claimId, requestId: open.requestId, phase: ROUND_PHASES[Number(info.phase)] };
  // promote pays its caller at the aggregator: said, so the caller knows to collect it
  if (verb === 'promote') out.rewardsWei = await ctx.rpc(() => aggregator.ethOwed(wallet));
  return out;
}

export const runCloseCommits = (ctx, o) => roundStep(ctx, o, 'close-commits');
export const runPromote = (ctx, o) => roundStep(ctx, o, 'promote');
export const runSettleRound = (ctx, o) => roundStep(ctx, o, 'settle-round');

/**
 * withdrawEth at an aggregator: this wallet's credit there (promote's rewards). The aggregator new listings take, or
 * with `o.listingId` that listing's (a listing keeps the aggregator it was listed with).
 */
export async function runWithdrawRewards(ctx, o = {}) {
  const wallet = await start(ctx);
  const aggregator = await ctx.aggregator(o.listingId ?? null);
  const amount = await ctx.rpc(() => aggregator.ethOwed(wallet));
  if (amount === 0n) throw fail('NOTHING_TO_WITHDRAW');
  const to = await aggregator.getAddress();
  const { hash } = await send(ctx, { to, data: aggregatorIface.encodeFunctionData('withdrawEth', []) });
  return { action: 'withdraw-rewards', tx: hash, amountWei: amount, aggregator: to };
}

const RUN = Object.freeze({
  expire: runExpire,
  confirm: runConfirm,
  recover: runRecover,
  'close-commits': runCloseCommits,
  promote: runPromote,
  'settle-round': runSettleRound,
  'withdraw-rewards': runWithdrawRewards,
});

/** @param {string} verb one of KEEP_VERBS @param {{ claimId?: bigint, claimDir?: string }} [o] */
export function runKeep(ctx, verb, o = {}) {
  if (!Object.hasOwn(RUN, verb)) throw fail('USAGE', 'keep takes one of its verbs.');
  return RUN[verb](ctx, o);
}

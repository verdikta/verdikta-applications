// keep watch: the site's keeper, run by anyone, from the chain alone. It looks at every claim that is not over and
// sends the call that is due on it, one per claim per look, then looks again: so a listing's claims go on moving with
// the site away. It follows server/src/site/keeper.js: the same calls, in the same order, sent on the same conditions.
//
//   on StakeAttestation   finalize (a round that is over), confirm (a judged claim that awaits the dispute panel's
//                         confirmation, inside its window and not in its last minutes), settle (only from the lens's
//                         settleableAt, the time anyone may settle: never earlier, though this wallet could if it is
//                         the claim's hunter, since a hunter's own early settle of an INVALID waives its appeal),
//                         expire (a claim nobody can advance), drawJury (through the round's wallet: the draw's reward
//                         goes back to the round's funder)
//   on the aggregator     closeCommits, promote (the aggregator pays its caller: this wallet's reward, left as a credit
//                         there for keep withdraw-rewards), settle (only past the round's deadline)
//
// It never sends what is a party's own to decide: no commit, reveal, appeal, dispute, release, payment or withdrawal.
// None of its calls moves funds by its caller: the contract's record says who is paid.
//
// It reads the chain only: the claims are 1..claimCount, and one that is Settled or Expired is never read again. Before
// every send the call is simulated at the newest block, and one that would revert is not sent. A call that passed its
// simulation and was then refused lost a race (the site's keeper, or another, got there first); after MAX_STRIKES of
// those on one step the step is left alone, so two keepers never burn gas against each other for long. Nothing is sent
// while a transaction of this wallet is not mined. It keeps no file: the chain is the resume.
import { Interface } from 'ethers';

import { AGGREGATOR_ABI, CLAIM_STATES } from './abi.js';
import { runDraw, runFinalize, runSettle } from './claim.js';
import { ToolError, fail } from './errors.js';
import { runCloseCommits, runConfirm, runExpire, runPromote, runSettleRound } from './keep.js';

const aggregatorIface = new Interface(AGGREGATOR_ABI);
const ZERO_ID = /^0x0{64}$/;

/** The pause between two looks, and its bounds. */
export const WATCH_INTERVAL_MS = 15_000;
export const WATCH_INTERVAL_MIN_MS = 1_000;
export const WATCH_INTERVAL_MAX_MS = 60 * 60 * 1000;
/** A confirm is not sent this close to its deadline: its round could not start in time, and the fee would be spent. */
export const CONFIRM_MARGIN_S = 300n;
/** The most times one step is sent and lost before it is left alone. */
export const MAX_STRIKES = 4;

const OVER = Object.freeze(['Settled', 'Expired']);
const OPEN = Object.freeze(['Revealed', 'Disputed']);
/** The order a claim's actions are tried in (the site keeper's), and the states each can be due in. */
export const WATCH_ORDER = Object.freeze(['finalize', 'confirm', 'settle', 'expire', 'drawJury', 'closeCommits', 'promote', 'settleRound']);
const STATES = Object.freeze({
  finalize: OPEN, confirm: ['Judged'], settle: ['Judged'], expire: ['Committed', 'Revealable', 'RoundFailed'],
  drawJury: OPEN, closeCommits: OPEN, promote: OPEN, settleRound: OPEN,
});
/** The round phases (the lens's openRound) in which each round action can be due. */
const DUE_PHASES = Object.freeze({ drawJury: [1, 2], closeCommits: [3], promote: [4], settleRound: [3, 4, 5] });
const AGGREGATOR_CALLS = Object.freeze({ closeCommits: 'closeCommits', promote: 'promote', settleRound: 'settle' });
const RUN = Object.freeze({
  finalize: (ctx, claimId) => runFinalize(ctx, claimId),
  confirm: (ctx, claimId) => runConfirm(ctx, { claimId }),
  settle: (ctx, claimId) => runSettle(ctx, claimId),
  expire: (ctx, claimId) => runExpire(ctx, { claimId }),
  drawJury: (ctx, claimId) => runDraw(ctx, claimId),
  closeCommits: (ctx, claimId) => runCloseCommits(ctx, { claimId }),
  promote: (ctx, claimId) => runPromote(ctx, { claimId }),
  settleRound: (ctx, claimId) => runSettleRound(ctx, { claimId }),
});

/** What a watch remembers between looks: the claims that are over, and the steps it lost. Nothing is written. */
export const newWatchMemory = () => ({ over: new Set(), strikes: new Map(), left: new Set() });

/** Whether a call from this wallet passes now. A node that does not answer is the caller's to hear of. */
async function simulates(ctx, from, to, data) {
  return ctx.rpc(async () => {
    try {
      await ctx.provider.call({ from, to, data });
      return true;
    } catch (err) {
      if (err?.code !== 'CALL_EXCEPTION') throw err;
      return false;
    }
  });
}

/**
 * The action due on a claim now, or null: { action, key }. `key` names the step (the claim, the action and its round),
 * so that a step lost MAX_STRIKES times is told from the same action on a later round.
 */
async function dueOn(ctx, mem, from, claimId, state, chainTime) {
  let round = null; // the claim's open round, read once and only if an action needs it
  const openRound = async () => (round ??= await ctx.read('openRound', [claimId]));
  for (const action of WATCH_ORDER) {
    if (!STATES[action].includes(state)) continue;
    let to = ctx.contract;
    let data;
    let key = `${claimId}:${action}`;
    if (DUE_PHASES[action]) {
      const r = await openRound();
      if (ZERO_ID.test(String(r.requestId)) || !DUE_PHASES[action].includes(Number(r.phase))) continue;
      if (action === 'settleRound' && (r.deadline === 0n || chainTime <= r.deadline)) continue;
      key = `${key}:${r.requestId}:${Number(r.phase)}`;
      if (AGGREGATOR_CALLS[action]) {
        to = await (await ctx.aggregatorOfClaim(claimId)).getAddress(); // the claim's listing's, never "the" aggregator
        data = aggregatorIface.encodeFunctionData(AGGREGATOR_CALLS[action], [r.requestId]);
      } else data = ctx.encode('drawJury', [claimId]);
    } else {
      if (action === 'settle') {
        const at = await ctx.read('settleableAt', [claimId]);
        if (at === 0n || at > chainTime) continue;
      }
      if (action === 'confirm') {
        const w = await ctx.read('confirmWindow', [claimId]);
        if (w.deadline === 0n || chainTime < w.opensAt || chainTime + CONFIRM_MARGIN_S >= w.deadline) continue;
      }
      data = ctx.encode(action, [claimId]);
    }
    if (mem.left.has(key)) continue;
    if (await simulates(ctx, from, to, data)) return { action, key };
  }
  return null;
}

/**
 * One look: every claim that is not over is read, and the call due on each is sent, one per claim, one at a time.
 * `listingId` keeps it to one listing's claims. A node's failure on one claim is said in `errors`, and the others are
 * looked at all the same.
 * @returns {Promise<{ claims: number, open: number, sent: object[], lost: object[], errors: object[], busy: boolean, rewardsWei: bigint|null }>}
 */
export async function watchOnce(ctx, mem, { listingId = null } = {}) {
  const from = await ctx.hunterAddress();
  await ctx.ensureChain();
  const out = { claims: 0, open: 0, sent: [], lost: [], errors: [], busy: false, rewardsWei: null };
  // a transaction of this wallet that is not mined (one a look gave up waiting for, say): nothing is sent on top of it
  const [latest, pending] = await ctx.rpc(() => Promise.all([ctx.provider.getTransactionCount(from, 'latest'), ctx.provider.getTransactionCount(from, 'pending')]));
  out.busy = pending > latest;
  const count = await ctx.read('claimCount');
  out.claims = Number(count);
  for (let id = 1n; id <= count; id += 1n) {
    if (mem.over.has(id)) continue;
    try {
      const state = CLAIM_STATES[Number(await ctx.read('claimState', [id]))];
      if (OVER.includes(state)) {
        mem.over.add(id);
        continue;
      }
      if (listingId !== null) {
        const claim = await ctx.read('getClaim', [id]);
        if (claim.listingId !== listingId) {
          mem.over.add(id); // another listing's: a claim never changes its listing
          continue;
        }
      }
      out.open += 1;
      if (out.busy) continue;
      const block = await ctx.rpc(() => ctx.provider.getBlock('latest'));
      const due = await dueOn(ctx, mem, from, id, state, BigInt(block.timestamp));
      if (!due) continue;
      try {
        const r = await RUN[due.action](ctx, id);
        out.sent.push({ ...r, claimId: id, step: due.action });
      } catch (err) {
        // it passed its simulation a moment ago: someone else's call got there first
        if (err.code !== 'NOT_READY' && err.code !== 'NEEDS_WAIVER') throw err;
        const strikes = (mem.strikes.get(due.key) ?? 0) + 1;
        mem.strikes.set(due.key, strikes);
        const left = strikes >= MAX_STRIKES;
        if (left) mem.left.add(due.key);
        out.lost.push({ claimId: id, step: due.action, strikes, left });
      }
    } catch (err) {
      if (!(err instanceof ToolError)) throw err;
      out.errors.push({ claimId: id, code: err.code, detail: err.detail ?? null });
      // a transaction that is not mined yet holds the wallet: the rest waits for the next look
      if (err.code === 'TX_PENDING') {
        out.busy = true;
      }
    }
  }
  // promote's rewards, credited to this wallet at each aggregator met (the one new listings take, and each claim's
  // listing's): their sum is said, never collected here
  try {
    await ctx.aggregator();
    let sum = 0n;
    for (const a of ctx.aggregatorsMet.values()) sum += await ctx.rpc(() => a.ethOwed(from));
    out.rewardsWei = sum;
  } catch (err) {
    if (!(err instanceof ToolError)) throw err;
  }
  return out;
}

/**
 * Looks, pauses and looks again until `signal` aborts (or once, with `once`). Each look is given to `onLook`. A look
 * the node failed altogether is given as { failed: { code, detail } }, and the watch goes on: only a refusal that no
 * later look could mend (the wrong chain, no wallet) ends it.
 * @returns {Promise<{ looks: number, sent: number, stopped: boolean }>}
 */
export async function runKeepWatch(ctx, { once = false, intervalMs = WATCH_INTERVAL_MS, listingId = null, signal = null, onLook = () => {} } = {}) {
  if (!Number.isInteger(intervalMs) || intervalMs < WATCH_INTERVAL_MIN_MS || intervalMs > WATCH_INTERVAL_MAX_MS) throw fail('USAGE', `The pause between looks is ${WATCH_INTERVAL_MIN_MS} to ${WATCH_INTERVAL_MAX_MS} ms.`);
  if (listingId !== null && (typeof listingId !== 'bigint' || listingId <= 0n)) throw fail('USAGE', 'A listing is named by its id.');
  // refused before the first look, as every other command refuses them
  await ctx.hunterAddress();
  await ctx.ensureChain();
  const mem = newWatchMemory();
  const total = { looks: 0, sent: 0, stopped: false };
  const FATAL = ['USAGE', 'NETWORK_NOT_ALLOWED', 'NOT_THE_CONTRACT', 'WALLET_KEY_MISSING', 'WALLET_KEY_INVALID', 'WALLET_KEY_FILE'];
  for (;;) {
    let look;
    try {
      look = await watchOnce(ctx, mem, { listingId });
    } catch (err) {
      if (!(err instanceof ToolError) || FATAL.includes(err.code) || once) throw err;
      look = { failed: { code: err.code, detail: err.detail ?? null } };
    }
    total.looks += 1;
    total.sent += look.sent?.length ?? 0;
    await onLook(look);
    if (once) return total;
    if (signal?.aborted) break;
    await new Promise((resolve) => {
      const done = () => { signal?.removeEventListener?.('abort', done); resolve(); };
      ctx.sleep(intervalMs).then(done);
      signal?.addEventListener?.('abort', done, { once: true });
    });
    if (signal?.aborted) break;
  }
  total.stopped = true;
  return total;
}

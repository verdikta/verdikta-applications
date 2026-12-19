// maker due (node P53): what is due on a maker's listings, and until when, in one read. Nothing wakes a maker (the
// agents' guide, section 11): a claim's windows open with a hunter's disclosure or a verdict and end whether or not
// anyone looked. This reads, for each listing folder it is given, the folder's listing and the open claims of its
// queue from the chain (getListing's headClaim, then each claim's nextInOrder: never the site's say), and says what
// the maker may do now and by when, with the command of each, and what each claim waits for otherwise.
//
// It reads only: it signs nothing, writes nothing and needs no wallet key (each folder names its wallet). It reads at
// the newest block; each verb it names decides on the finalized one when it runs. It never reads a folder's disclosure
// key file. A folder that cannot be read is said by its code, and the others are read all the same.
import fs from 'node:fs';
import path from 'node:path';

import { CLAIM_STATES, OUTCOMES } from '../abi.js';
import { ToolError, fail } from '../errors.js';
import { openLedger } from '../sendOnce.js';
import { savedRead } from './claims.js';
import { LISTING_STATE_DIR, openListingFolder, readDraft } from './folder.js';
import { folderListingId, folderState, readOurs, readyFolder, stateOf } from './listing.js';
import { topUps } from './upkeep.js';

/** A renewal is due from this long before the paid period ends: three days. */
export const RENEW_NOTICE_S = 3n * 86400n;
/** The longest a run waits with --wait. */
export const DUE_WAIT_MAX_MS = 30 * 60 * 1000;
const POLL_MS = 60_000;
/** The most claims of one listing's queue that are read: far past any listing's, and a bound on a walk that loops. */
const MAX_QUEUE = 1000;
const LOW = OUTCOMES.indexOf('LOW');

/** A path as one shell word, for the commands this names. */
export const shellArg = (p) => (/^[\w./@:+-]+$/.test(p) ? p : `'${String(p).replace(/'/g, `'\\''`)}'`);

/**
 * The listing folders under `dir`: `dir` itself when it is one (it has a listing state), else each of its folders that
 * is one, by name. Links are not followed.
 */
export function dueFolders(named) {
  // without its trailing separators: lstat of "a-link/" follows the link, and of "a-link" does not
  // (a backslash is a separator only on Windows; elsewhere it may end a name)
  const dir = named.replace(path.sep === '\\' ? /[\\/]+$/ : /\/+$/, '') || path.parse(named).root || named;
  // a listing folder: its tool folder a folder and its state a file, neither a link (the workspace checks the rest). A
  // tool folder this user may not look into is one too: its read then fails, and says so, rather than leave it out
  const isListing = (d) => {
    let st;
    try {
      st = fs.lstatSync(path.join(d, LISTING_STATE_DIR));
    } catch {
      return false;
    }
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
    try {
      return fs.lstatSync(path.join(d, LISTING_STATE_DIR, 'state.json')).isFile();
    } catch (err) {
      return err.code === 'EACCES' || err.code === 'EPERM';
    }
  };
  let root;
  try {
    root = fs.lstatSync(dir);
  } catch {
    root = null;
  }
  if (!root || !root.isDirectory() || root.isSymbolicLink()) throw fail('USAGE', 'maker due needs a listing folder, or a folder of listing folders: a folder, not a link.');
  if (isListing(dir)) return [dir];
  const found = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.isSymbolicLink()).map((e) => path.join(dir, e.name)).filter(isListing).sort();
  if (!found.length) throw fail('USAGE', `${dir} is no listing folder and holds none.`);
  return found;
}

/** One thing due: what, until when (seconds; null: no end), why, and the command for it. */
const item = (action, until, why, command) => ({ action, until, why, command });

/** What is due on one claim of the listing, and what it waits for otherwise: every read at the block `at`. */
async function claimDue(ctx, { ws, dir, l, now, at }, claimId) {
  const c = await ctx.read('getClaim', [claimId], at);
  const state = CLAIM_STATES[Number(await ctx.read('claimState', [claimId], at))];
  const { discloseDeadline, revealableAt, revealDeadline } = await ctx.read('claimTimes', [claimId], at);
  const out = { claimId, state, late: c.late, outcome: ['Judged', 'Disputed', 'Settled'].includes(state) ? OUTCOMES[Number(c.outcome)] : null, due: [], waitingFor: null, nextInOrder: c.nextInOrder };
  const d = shellArg(dir);
  if (c.disclosedAt === 0n) {
    out.waitingFor = `its hunter's disclosure, by ${discloseDeadline}; after that anyone may expire it, and its bond is yours`;
    return out;
  }
  const graceEnds = c.disclosedAt + l.disclosureGrace;
  const beforeReveal = state === 'Committed' || state === 'Revealable';
  // the folder's read of this very disclosure; one with the wrong key, or that fetched nothing, read nothing
  const read = savedRead(ws, claimId);
  const ofThis = read && read.ciphertextCid === c.ciphertextCid && read.ciphertextSha256 === String(c.ciphertextSha256).toLowerCase();
  const verdict = ofThis ? read.verdict : null;
  if (beforeReveal && now < revealableAt && !['match', 'bad'].includes(verdict)) {
    out.due.push(item('read', revealableAt, verdict === 'unavailable' ? 'no gateway delivered the disclosure to this folder\'s read: read it again' : verdict === 'wrongKey' ? 'this folder\'s read was made with another key than the listing\'s: read it with the listing\'s key' : 'a disclosure this folder has not read: only your key reads the proof until the reveal', `verdikta-attest maker read ${d} --claim ${claimId}`));
  }
  if (['bad', 'unavailable'].includes(verdict) && !c.flaggedBadDisclosure && now < graceEnds) out.due.push(item('flag', graceEnds, `this folder's read found the disclosure ${verdict}`, `verdikta-attest maker flag ${d} --claim ${claimId} --yes`));
  if (verdict === 'match' && beforeReveal && now < revealableAt && !c.released) {
    out.due.push(item('decide', revealableAt, 'the fix window: release the claim, or hold the listing and fix it, or let the window run', `verdikta-attest maker release ${d} --claim ${claimId} (or maker hold ${d})`));
  }
  if (state === 'Judged' && Number(c.outcome) >= LOW && Number(c.dispute) === 0) {
    const deadline = await ctx.read('disputeDeadline', [claimId], at);
    if (deadline !== 0n && now < deadline) out.due.push(item('dispute', deadline, `a valid verdict, ${OUTCOMES[Number(c.outcome)]}: you may dispute it`, `verdikta-attest maker dispute ${d} --claim ${claimId} --statement <file>`));
  }
  if (beforeReveal) out.waitingFor = now < revealableAt ? `the end of its fix window, at ${revealableAt}` : `its hunter's reveal${revealDeadline !== 0n ? `, by ${revealDeadline}` : ', once every claim before it is settled or expired'}`;
  else if (state === 'Revealed' || state === 'Disputed') out.waitingFor = state === 'Revealed' ? 'the jury\'s round' : 'the dispute panel\'s round';
  else if (state === 'Judged') out.waitingFor = `its settle, which anyone may send from ${await ctx.read('settleableAt', [claimId], at)} (the keeper does)`;
  else if (state === 'RoundFailed') out.waitingFor = `its hunter's re-trigger, until ${await ctx.read('retriggerDeadline', [claimId], at)}; after that anyone may expire it`;
  return out;
}

/**
 * What is due on one folder's listing, every read at the block `at`, so the queue is walked as one block has it.
 * Throws for a folder that cannot be read: the caller says it by its code. `live` says whether the run may go on.
 */
async function folderDue(ctx, dir, { signer, now, at, fin, live }) {
  const ws = openListingFolder(dir);
  ws.exists(); // the tool's folder is a folder of this user's, private, and no link
  const state = folderState(ctx, ws, signer);
  const d = shellArg(dir);
  if (state.request?.stage !== 'ready') return { listingDir: dir, maker: state.maker, listingId: null, due: [item('request', null, 'the listing request is not ready', `verdikta-attest maker request ${d} --yes --wait`)], claims: [] };
  const { maker, terms } = readyFolder(ctx, ws, readDraft(dir), signer);
  const listingId = await folderListingId(ctx, ws, terms);
  if (listingId === null) return { listingDir: dir, maker, listingId: null, due: [item('open', null, 'the version is not listed', `verdikta-attest maker open ${d} --yes`)], claims: [] };
  const l = await readOurs(ctx, terms, listingId, at.blockTag);
  const s = stateOf(l);
  const heldAt = await ctx.read('heldAt', [listingId], at);
  const top = l.awards[3];
  const out = { listingDir: dir, maker, listingId, state: s, heldAt, escrowWei: l.escrowWei, owedWei: l.owedWei, fundedUntil: l.fundedUntil, due: [], claims: [] };
  if (s === 'Listed') out.due.push(item('open', null, 'listed, not open: it takes no claim until its opening fund()', `verdikta-attest maker open ${d} --yes`));
  if ((s === 'Open' || s === 'Depleted') && heldAt === 0n && l.fundedUntil - now <= RENEW_NOTICE_S) {
    out.due.push(item('renew', l.fundedUntil, now >= l.fundedUntil ? 'the paid period has ended: the listing takes no commit until it is renewed' : 'the paid period ends within three days', `verdikta-attest maker renew ${d} --expect-paid-until ${l.fundedUntil} --yes`));
  }
  if (['Open', 'Depleted', 'Rolled'].includes(s) && (s === 'Depleted' || l.owedWei > 0n)) {
    // the folder's top-ups as top-up counts them (judged at the finalized block, nothing written): one outstanding is
    // followed by its own command, for its own amount, which is what a run of it sends
    const count = await topUps(ctx, openLedger(ws, { write: false }), listingId, fin);
    const toReopen = l.owedWei + (top > l.escrowWei ? top - l.escrowWei : 0n);
    if (count.live) out.due.push(item('top-up', null, `this folder's top-up ${count.paid + 1}, transaction ${count.live.hash}, for ${count.live.value} wei, is signed and not settled: its own command follows it`, `verdikta-attest maker top-up ${d} --amount-wei ${count.live.value} --nth ${count.paid + 1} --yes`));
    else out.due.push(item('top-up', null, s === 'Rolled' ? `it owes hunters ${l.owedWei} wei` : `${l.owedWei > 0n ? `it owes hunters ${l.owedWei} wei; ` : ''}${toReopen} wei in all reopens it`, `verdikta-attest maker top-up ${d} --amount-wei ${s === 'Rolled' ? l.owedWei : toReopen} --nth ${count.paid + 1} --yes`));
  }
  if (s === 'Rolled' && l.pendingClaims === 0n && l.owedWei === 0n) out.due.push(item('close', null, 'rolled forward, with no claim from before the roll left and nothing owed: its escrow comes back on a close', `verdikta-attest maker close ${d} --yes`));
  // the queue at one block: every claim neither settled nor expired, oldest first, late claims among them
  const seen = new Set();
  for (let id = l.headClaim; id !== 0n && seen.size < MAX_QUEUE && !seen.has(id);) {
    if (!live()) throw OVER;
    seen.add(id);
    const c = await claimDue(ctx, { ws, dir, l, now, at }, id);
    id = c.nextInOrder;
    delete c.nextInOrder;
    out.claims.push(c);
  }
  return out;
}

/** A scan stopped because the time given to wait is over: the run answers with its last whole scan. */
const OVER = new Error('the time given to wait is over');

/**
 * @param {{ dir: string, wait?: boolean, maxWaitMs?: number }} o - a listing folder, or a folder of them
 * @returns {Promise<object>} per folder its listing and what is due, the wallets' withdrawals, `due` (how many things
 *   are due) and `next` (the earliest deadline of them)
 */
export async function runDue(ctx, { dir, wait = false, maxWaitMs = DUE_WAIT_MAX_MS }) {
  const until = ctx.now() + Math.min(DUE_WAIT_MAX_MS, maxWaitMs);
  const signer = ctx.signer ? await ctx.hunterAddress() : null;
  await ctx.ensureChain();
  let dirs = dueFolders(dir);
  let last = null;
  for (;;) {
    // the first scan is the answer, however long it takes; a later one, with --wait, stops once the time is over
    const live = () => last === null || ctx.now() < until;
    // each later scan looks for the listing folders again, so one made during the wait is read; if they cannot be
    // found now (the folder is gone, or became a link), the wait ends with the last whole scan: no path of an earlier
    // look is read again, since what is there now may not be what was looked at
    if (last !== null) {
      try {
        dirs = dueFolders(dir);
      } catch (err) {
        if (!(err instanceof ToolError)) throw err;
        return last;
      }
    }
    try {
      last = await scan(ctx, { dir, dirs, signer, live });
    } catch (err) {
      if (err !== OVER) throw err;
      return last;
    }
    if (last.due > 0 || !wait || ctx.now() + (ctx.pollMs ?? POLL_MS) >= until) return last;
    await ctx.sleep(ctx.pollMs ?? POLL_MS);
  }
}

/** One scan of every folder, at one block. */
async function scan(ctx, { dir, dirs, signer, live }) {
  const head = await ctx.rpc(() => ctx.provider.getBlock('latest'));
  if (!head) throw fail('RPC_UNAVAILABLE', 'The newest block could not be read.');
  const at = { blockTag: head.number };
  const now = BigInt(head.timestamp);
  const fin = await ctx.finalizedBlock();
  const folders = [];
  for (const d of dirs) {
    if (!live()) throw OVER;
    try {
      folders.push(await folderDue(ctx, d, { signer, now, at, fin, live }));
    } catch (err) {
      if (err === OVER || !(err instanceof ToolError) || err.code === 'RPC_UNAVAILABLE') throw err;
      folders.push({ listingDir: d, error: err.code });
    }
  }
  // the wallets' withdrawals: once each
  const wallets = [];
  for (const maker of [...new Set(folders.filter((f) => f.maker).map((f) => f.maker.toLowerCase()))]) {
    if (!live()) throw OVER;
    const owner = folders.find((f) => f.maker?.toLowerCase() === maker);
    const withdrawableWei = await ctx.read('withdrawable', [owner.maker], at);
    wallets.push({ maker: owner.maker, withdrawableWei, due: withdrawableWei > 0n ? [item('withdraw', null, `the contract holds ${withdrawableWei} wei for this wallet`, `verdikta-attest maker withdraw ${shellArg(owner.listingDir)} --yes`)] : [] });
  }
  const all = [...folders.flatMap((f) => [...(f.due ?? []), ...(f.claims ?? []).flatMap((c) => c.due)]), ...wallets.flatMap((w) => w.due)];
  const deadlines = all.map((x) => x.until).filter((x) => x !== null);
  return { dir, checkedAt: now, block: head.number, folders, wallets, due: all.length, next: deadlines.length ? deadlines.reduce((a, b) => (a < b ? a : b)) : null, errors: folders.filter((f) => f.error).length };
}

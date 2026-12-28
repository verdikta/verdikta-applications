// The maker's claim verbs (node P52): read, flag, release and dispute, on a listing folder whose listing is on the
// chain (listing.js). A claim is named by its id, and refused unless it is a claim on the folder's listing.
//
//   - read reads a disclosed proof as the site's check page does (client/src/lib/check.js), in its order: the folder's
//     key is the listing's; the ciphertext, fetched within the page's bounds (a minute, 64 mebibytes); its sha256; its
//     decryption with the folder's key; the archive's sha256. The proof is a stranger's: no byte of it is printed, and
//     nothing decrypted is written anywhere but the folder's own private folder (.verdikta-listing/, 0600 in 0700):
//     the archive and its members, each under the claim's id. What the read found is saved there too, for flag.
//   - flag sends flagBadDisclosure only for a claim the folder's own read found bad or unavailable, inside the grace.
//   - release sends release only inside the fix window, and only for the head of the queue the command names, which
//     its terms give: whether the hunter may reveal at once depends on it.
//   - dispute pins the maker's statement through the site and pays the live dispute fee, on the send-once rule, once a
//     claim: never more than the --max-fee-wei the command names, and only while the site's keeper drives rounds.
//
// flag and release move no funds, and the contract refuses a second of either: they go through upkeep.js's call(),
// whose resume is the chain. dispute is a payment, through pay() and sendOnce.js. Each is done only once what it sent
// is in a final block.
import fs from 'node:fs';
import { formatEther } from 'ethers';
import { readZipMember, zipDirectory } from '@verdikta/stake-attestation-shared/zip-read';

import { CLAIM_STATES, OUTCOMES } from '../abi.js';
import { pinVerified } from '../commit.js';
import { codeReview } from '../common.js';
import { fail, revertReasonOf } from '../errors.js';
import { gatewayGet, rawCid, sha256Hex0x } from '../ipfs.js';
import { openListingFolder, readDraft, readFolderKey } from './folder.js';
import { folderListingId, folderState, readOurs, readyFolder } from './listing.js';
import { codeOf, holdSiteToChain, signIn, siteCall } from './site.js';
import { call, onListing, pay } from './upkeep.js';

/** The check page's bounds on a ciphertext (client/src/lib/ipfs.js): 64 mebibytes, within a minute. */
export const CIPHERTEXT_MAX_BYTES = 64 * 1024 * 1024;
export const GATEWAY_TIMEOUT_MS = 60_000;
/** The first line of a binary age file: the only form the check page reads, and this. */
export const AGE_VERSION_LINE = 'age-encryption.org/v1';
/** The archive's members the hunter's tool writes and a maker reads (section 6 of the guide). */
export const PROOF_MEMBERS = Object.freeze([codeReview.FINDING_FILE, codeReview.REPORT_FILE, codeReview.POC_PATCH_FILE, codeReview.FIX_PATCH_FILE]);
const MEMBER_MAX_BYTES = 32 * 1024 * 1024;
/** A dispute's own work before the round's request, on top of SUBMISSION_GAS_NEEDED; only the gas used is paid. */
const DISPUTE_OWN_GAS = 2_000_000n;
export const PIN_DISPUTE = 'pin-dispute';
const FLAGGABLE = Object.freeze(['bad', 'unavailable']);
/** An age identity, the private half of a disclosure key, in any letter case: never in a statement. */
const AGE_IDENTITY = /AGE-SECRET-KEY-1/i;
const eth = (wei) => `${formatEther(wei)} ETH`;
const when = (s) => new Date(Number(s) * 1000).toISOString().replace(/\.000Z$/, 'Z');
const hash0x = (v) => String(v).toLowerCase();

/** The folder's files of a claim, all in its own private folder. */
export const claimFile = (claimId, what) => `claim-${claimId}-${what}`;

function claimIdOf(value) {
  if (typeof value !== 'bigint' || value <= 0n) throw fail('USAGE', '--claim is a claim id, a whole number from 1.');
  return value;
}

/**
 * The claim, read at `blockTag` (the newest block when undefined), when it is a claim on the folder's listing.
 * @throws {ToolError} CLAIM_NOT_ON_LISTING
 */
async function claimOn(ctx, listingId, claimId, blockTag) {
  if (claimId > await ctx.read('claimCount')) throw fail('CLAIM_NOT_ON_LISTING', `There is no claim ${claimId}.`);
  const c = await ctx.read('getClaim', [claimId], blockTag === undefined ? {} : { blockTag });
  if (c.listingId !== listingId) throw fail('CLAIM_NOT_ON_LISTING', `Claim ${claimId} is on listing ${c.listingId}; this folder's is ${listingId}.`);
  return c;
}

/** The recipients of an age file's header: its lines before the one that begins "---" that begin "-> ". */
export function recipientsOf(bytes) {
  const head = Buffer.from(bytes.subarray(0, Math.min(bytes.length, 64 * 1024))).toString('latin1');
  const lines = head.split('\n');
  const end = lines.findIndex((l) => l.startsWith('---'));
  return (end === -1 ? lines : lines.slice(0, end)).filter((l) => l.startsWith('-> ')).length;
}

/** The folder's saved read of a claim, or null. */
export function savedRead(ws, claimId) {
  const bytes = ws.readOptional(claimFile(claimId, 'read.json'));
  if (bytes === null) return null;
  try {
    const r = JSON.parse(bytes.toString('utf8'));
    return r && typeof r === 'object' && r.claimId === String(claimId) ? r : null;
  } catch {
    return null;
  }
}

/**
 * maker read: a disclosed proof, checked in the check page's order, and saved in the folder. It needs no wallet: the
 * folder names it. It reads the folder's disclosure key, whose private half goes to the decryption and the scrubber
 * alone.
 * @param {{ listingDir: string, claimId: bigint }} o
 * @returns {Promise<object>} verdict: match, bad (failedAt: ciphertext, binary, decrypt or plaintext) or unavailable
 *   (failedAt: fetch); the files saved, by path, with their sizes and hashes; never their contents
 */
export async function runRead(ctx, { listingDir, claimId: given }) {
  const claimId = claimIdOf(given);
  if (!ctx.gateway) throw fail('USAGE', 'maker read needs an IPFS gateway: --gateway or VERDIKTA_IPFS_GATEWAY.');
  const signer = ctx.signer ? await ctx.hunterAddress() : null;
  await ctx.ensureChain();
  const ws = openListingFolder(listingDir);
  folderState(ctx, ws, signer);
  const draft = readDraft(listingDir);
  return ws.withLock(async () => {
    const { maker, terms } = readyFolder(ctx, ws, draft, signer);
    const listingId = await folderListingId(ctx, ws, terms);
    if (listingId === null) throw fail('NOT_LISTED');
    const c = await claimOn(ctx, listingId, claimId);
    if (c.disclosedAt === 0n || !c.ciphertextCid) throw fail('CLAIM_NOT_DISCLOSED', `Claim ${claimId} is not disclosed yet.`);
    const l = await readOurs(ctx, terms, listingId);
    const base = { listingDir, maker, listingId, claimId, ciphertextCid: c.ciphertextCid, ciphertextSha256: hash0x(c.ciphertextSha256), archiveHash: hash0x(c.archiveHash), graceEnds: c.disclosedAt + l.disclosureGrace, flagged: c.flaggedBadDisclosure };
    const save = (r) => {
      ws.write(claimFile(claimId, 'read.json'), Buffer.from(`${JSON.stringify({ version: 1, ...r, claimId: String(claimId), listingId: String(listingId), graceEnds: String(r.graceEnds), readAt: new Date(ctx.now()).toISOString() }, null, 2)}\n`));
      return r;
    };
    const verdict = (v, failedAt, reason, extra = {}) => save({ ...base, verdict: v, failedAt, reason, recipients: null, files: [], ...extra });

    // key: the folder's is the listing's, or the mistake is the folder's and nothing is fetched
    let identity = null;
    const key = readFolderKey(ctx, ws, (id) => { identity = id; });
    if (key.bytes32.toLowerCase() !== hash0x(l.disclosureKey)) {
      verdict('wrongKey', 'key', null);
      throw fail('WRONG_KEY', `This folder's key is ${key.recipient}; listing ${listingId} names ${l.disclosureKey}.`);
    }
    // fetch, within the page's bounds
    let ciphertext;
    try {
      ciphertext = await gatewayGet(ctx.gateway, c.ciphertextCid, { maxBytes: CIPHERTEXT_MAX_BYTES, timeoutMs: GATEWAY_TIMEOUT_MS, fetchImpl: ctx.fetch });
    } catch (err) {
      return verdict('unavailable', 'fetch', ['unreachable', 'unavailable', 'too-large', 'not-a-cid'].includes(err?.why) ? err.why : 'unavailable');
    }
    // the ciphertext's hash
    if (sha256Hex0x(ciphertext) !== base.ciphertextSha256) return verdict('bad', 'ciphertext', 'CIPHERTEXT_HASH_DIFFERS', { actualCiphertextSha256: sha256Hex0x(ciphertext) });
    // a binary age file alone, as the page reads it
    const recipients = recipientsOf(ciphertext);
    if (ciphertext.subarray(0, AGE_VERSION_LINE.length + 1).toString('latin1') !== `${AGE_VERSION_LINE}\n`) return verdict('bad', 'binary', 'NOT_BINARY_AGE', { recipients });
    // the decryption, with the folder's key
    let plaintext;
    try {
      plaintext = Buffer.from(codeReview.decryptDisclosure(new Uint8Array(ciphertext), identity));
    } catch (err) {
      return verdict('bad', 'decrypt', codeOf(err?.code, 'DECRYPT_FAILED'), { recipients });
    } finally {
      identity = null;
    }
    // the archive's hash
    if (sha256Hex0x(plaintext) !== base.archiveHash) return verdict('bad', 'plaintext', 'ARCHIVE_HASH_DIFFERS', { recipients, actualArchiveHash: sha256Hex0x(plaintext) });
    // a match: the archive and its members, in the folder's own private folder, under the claim's id
    const files = [];
    const keep = (name, bytes) => {
      ws.write(name, bytes);
      files.push({ name, path: `${ws.dir}/${name}`, bytes: bytes.length, sha256: sha256Hex0x(bytes) });
    };
    keep(claimFile(claimId, 'archive.zip'), plaintext);
    // every member read first, then written: an archive one of whose members cannot be read leaves none of them
    let members;
    let others = 0;
    try {
      const entries = zipDirectory(plaintext);
      members = PROOF_MEMBERS.filter((m) => entries.has(m)).map((m) => [m, Buffer.from(readZipMember(plaintext, entries.get(m), MEMBER_MAX_BYTES))]);
      others = [...entries.keys()].filter((n) => !PROOF_MEMBERS.includes(n)).length;
    } catch {
      return verdict('match', null, 'ARCHIVE_UNREADABLE', { recipients, files });
    }
    for (const [member, bytes] of members) keep(claimFile(claimId, member), bytes);
    return verdict('match', null, null, { recipients, files, otherMembers: others });
  });
}

/**
 * maker flag: flagBadDisclosure(claimId), for a claim the folder's own read found bad or unavailable, inside the
 * disclosure grace. Done once the flag is in a final block.
 * @param {{ listingDir: string, claimId: bigint, acknowledge?: boolean, wait?: boolean, maxWaitMs?: number }} o
 */
export async function runFlag(ctx, o) {
  const claimId = claimIdOf(o.claimId);
  return onListing(ctx, o, async (f) => {
    const id = f.listingId;
    await claimOn(ctx, id, claimId);
    return call(ctx, { ...f, base: { ...f.base, claimId } }, {
      verb: 'flag',
      name: 'the flag',
      async decide(fin) {
        const [cn, cf] = [await claimOn(ctx, id, claimId), await claimOn(ctx, id, claimId, fin.number).catch(() => null)];
        if (cn.flaggedBadDisclosure) return cf?.flaggedBadDisclosure ? { done: {} } : { pending: { what: `the flag of claim ${claimId}, mined, to show in a final block` } };
        if (cn.disclosedAt === 0n) return { refuse: fail('CLAIM_NOT_DISCLOSED', `Claim ${claimId} is not disclosed yet.`) };
        const read = savedRead(f.ws, claimId);
        if (!read || !FLAGGABLE.includes(read.verdict) || read.ciphertextSha256 !== hash0x(cn.ciphertextSha256) || read.ciphertextCid !== cn.ciphertextCid) {
          return { refuse: fail('FLAG_NOT_FOUND_BAD', read ? `This folder's read of claim ${claimId} found it ${read.verdict}.` : `This folder has no read of claim ${claimId}: maker read reads it.`) };
        }
        const l = await readOurs(ctx, f.terms, id);
        const graceEnds = cn.disclosedAt + l.disclosureGrace;
        if (await ctx.chainTime() >= graceEnds) return { refuse: fail('GRACE_OVER', `Claim ${claimId}'s disclosure grace ended at ${when(graceEnds)}.`) };
        return { due: { data: ctx.encode('flagBadDisclosure', [claimId]), read, graceEnds } };
      },
      terms: ({ read, graceEnds }) => [
        `Claim ${claimId} on listing ${id}, this folder's: its read here found the disclosure ${read.verdict}, at the step ${read.failedAt} (${read.reason}).`,
        `flagBadDisclosure(${claimId}) puts on the record that the disclosed copy did not decrypt or did not match. It is a statement, not a verdict: the claim goes on, and the arbiters' check of the disclosure at the reveal decides. Once a claim, before ${when(graceEnds)}. It cannot be undone. Cost: gas.`,
      ].join('\n'),
      done: (_, fin, sent) => ({ ...f.base, claimId, status: 'flagged', pending: false, tx: sent?.hash ?? null, finalized: fin.number }),
    });
  });
}

/**
 * maker release: release(claimId), inside the fix window. `expectHead` is the head of the listing's queue its terms
 * gave: a run without it says the terms and asks for it, and a run whose head has moved is refused. Done once the
 * release is in a final block.
 * @param {{ listingDir: string, claimId: bigint, expectHead?: bigint|null, acknowledge?: boolean, wait?: boolean, maxWaitMs?: number }} o
 */
export async function runRelease(ctx, o) {
  const claimId = claimIdOf(o.claimId);
  const expect = o.expectHead ?? null;
  if (expect !== null && (typeof expect !== 'bigint' || expect < 0n)) throw fail('USAGE', '--expect-head is a claim id.');
  return onListing(ctx, o, async (f) => {
    const id = f.listingId;
    await claimOn(ctx, id, claimId);
    return call(ctx, { ...f, base: { ...f.base, claimId } }, {
      verb: 'release',
      name: 'the release',
      missing: expect === null ? 'Run it again with --expect-head, the head of the queue its terms say, and --yes.' : null,
      async decide(fin) {
        const [cn, cf] = [await claimOn(ctx, id, claimId), await claimOn(ctx, id, claimId, fin.number).catch(() => null)];
        if (cn.released) return cf?.released ? { done: {} } : { pending: { what: `the release of claim ${claimId}, mined, to show in a final block` } };
        if (cn.disclosedAt === 0n) return { refuse: fail('CLAIM_NOT_DISCLOSED', `Claim ${claimId} is not disclosed yet.`) };
        const { revealableAt } = await ctx.read('claimTimes', [claimId]);
        if (await ctx.chainTime() >= revealableAt) return { refuse: fail('NOT_IN_FIX_WINDOW', `Claim ${claimId}'s fix window ended at ${when(revealableAt)}.`) };
        const head = (await readOurs(ctx, f.terms, id)).headClaim;
        if (expect !== null && head !== expect) return { refuse: fail('TERMS_CHANGED', `The head of listing ${id}'s queue is claim ${head}, not ${expect}. Nothing was sent.`) };
        return { due: { data: ctx.encode('release', [claimId]), head, revealableAt } };
      },
      async recheck({ head }) {
        // the head read once more, after the reads that come before a signature
        const now = (await readOurs(ctx, f.terms, id)).headClaim;
        if (now !== head) throw fail('TERMS_CHANGED', `The head of listing ${id}'s queue moved to claim ${now} while the release was made ready. Nothing was sent.`);
      },
      terms: ({ head, revealableAt }) => [
        `Claim ${claimId} on listing ${id}, this folder's: disclosed, its fix window open until ${when(revealableAt)}.`,
        `release(${claimId}) ends its fix window now, and the record says released. ${head === claimId ? 'It heads the listing\'s queue: its hunter may reveal at once.' : `Claim ${head} heads the listing's queue: this one reveals once every claim before it is settled or expired.`} It cannot be undone. Cost: gas.`,
        `With --expect-head ${head} and --yes, this sends it once.`,
      ].join('\n'),
      done: (_, fin, sent) => ({ ...f.base, claimId, status: 'released', pending: false, tx: sent?.hash ?? null, finalized: fin.number }),
    });
  });
}

/**
 * The maker's statement, from a file: UTF-8 text, not blank, at most MAX_DISPUTE_STATEMENT_BYTES, read as a regular
 * file only.
 * @throws {ToolError} STATEMENT_INVALID
 */
export function readStatement(file) {
  let bytes;
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.size > codeReview.MAX_DISPUTE_STATEMENT_BYTES) throw new Error('size');
    bytes = fs.readFileSync(file);
  } catch {
    throw fail('STATEMENT_INVALID', `It is a regular file of at most ${codeReview.MAX_DISPUTE_STATEMENT_BYTES} bytes.`);
  }
  statementText(bytes);
  return Buffer.from(bytes);
}

/**
 * The statement's text: UTF-8, not blank, at most MAX_DISPUTE_STATEMENT_BYTES. What is pinned is this text, whose
 * bytes are the statement's, so the CID the site answers can be held to them.
 * @throws {ToolError} STATEMENT_INVALID
 */
export function statementText(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length > codeReview.MAX_DISPUTE_STATEMENT_BYTES) throw fail('STATEMENT_INVALID', `It is at most ${codeReview.MAX_DISPUTE_STATEMENT_BYTES} bytes.`);
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw fail('STATEMENT_INVALID', 'It is not UTF-8 text.');
  }
  if (!text.trim() || !Buffer.from(text, 'utf8').equals(bytes)) throw fail('STATEMENT_INVALID', 'It is blank, or not text whose bytes are the file\'s.');
  return text;
}

/**
 * Whether a statement holds a secret: an age identity (the private half of a disclosure key), or a value this run
 * keeps out of every output (the wallet's key, a token: the scrubber's), or the wallet's own key. A statement is
 * published: none goes out with one.
 */
function holdsSecret(ctx, text) {
  if (AGE_IDENTITY.test(text)) return true;
  if (typeof ctx.scrub === 'function' && ctx.scrub(text) !== text) return true;
  const key = typeof ctx.signer?.privateKey === 'string' ? ctx.signer.privateKey.replace(/^0x/, '').toLowerCase() : null;
  return key !== null && text.toLowerCase().includes(key);
}

/**
 * The site's keeper drives rounds: enabled, rounds on, no error (GET /api/status, section 11 of the guide), in an answer
 * that names this tool's chain and contract: a keeper of another deployment drives none of this one's rounds.
 */
async function keeperDrives(ctx, own = false) {
  // --own-keeper: the maker said the round's steps are theirs to send, and the site is not asked
  if (own) return { drives: true, own: true, enabled: false, rounds: false, error: null };
  const { status, json } = await siteCall(ctx, 'status');
  const ours = status === 200 && String(json.chainId) === String(ctx.chainId()) && typeof json.contract === 'string' && json.contract.toLowerCase() === ctx.contract.toLowerCase();
  const k = ours && json.keeper && typeof json.keeper === 'object' ? json.keeper : null;
  return { drives: Boolean(k) && k.enabled === true && k.rounds === true && k.error === null, enabled: k?.enabled === true, rounds: k?.rounds === true, error: k ? codeOf(k.error, k.error === null ? '' : 'UNNAMED') || null : ours ? 'NO_KEEPER_STATE' : 'OTHER_DEPLOYMENT' };
}

/**
 * maker dispute: the maker's statement pinned through the site, and dispute(claimId, statementCid) for the live dispute
 * fee, on the send-once rule (one dispute a claim). `maxFeeWei` is the most the maker agreed to pay: a run without it
 * says the terms and asks for it, and nothing is pinned or paid. Done once the dispute is in a final block.
 * `ownKeeper` (2026-12-28) is the same without the site: the statement is pinned with the tool's own pinner and read
 * back through the gateway, and the site's keeper is not asked, since the maker said the round's steps are theirs to send.
 * @param {{ listingDir: string, claimId: bigint, statement: Buffer, maxFeeWei?: bigint|null, acknowledge?: boolean, wait?: boolean, maxWaitMs?: number }} o
 */
export async function runDispute(ctx, o) {
  const claimId = claimIdOf(o.claimId);
  const maxFee = o.maxFeeWei ?? null;
  if (maxFee !== null && (typeof maxFee !== 'bigint' || maxFee <= 0n)) throw fail('USAGE', '--max-fee-wei is a whole number of wei above 0.');
  if (!Buffer.isBuffer(o.statement) || o.statement.length === 0) throw fail('USAGE', 'dispute needs --statement, a file of the maker\'s statement.');
  const statement = o.statement;
  const text = statementText(statement);
  if (holdsSecret(ctx, text)) throw fail('STATEMENT_HOLDS_SECRET');
  const statementCid = rawCid(statement);
  const own = o.ownKeeper === true;
  if (own && !ctx.pinner) throw fail('USAGE', 'dispute with --own-keeper pins the statement itself: it needs VERDIKTA_PIN_BACKEND.');
  if (own && !ctx.gateway) throw fail('USAGE', 'dispute with --own-keeper reads the pinned statement back: it needs VERDIKTA_IPFS_GATEWAY.');
  return onListing(ctx, o, async (f) => {
    const id = f.listingId;
    await claimOn(ctx, id, claimId);
    if (!own) await holdSiteToChain(ctx);
    return pay(ctx, { ...f, base: { ...f.base, claimId } }, {
      verb: 'dispute',
      name: 'dispute',
      key: maxFee === null ? null : `dispute:${claimId}`,
      missing: 'Run it again with --max-fee-wei, the most you agree to pay, at least the fee its terms say, and --yes.',
      quote: (fin) => ctx.read('disputeFee', [id], { blockTag: fin.number }),
      async mayResend(rec) {
        // the saved dispute goes out again only within this command's fee bound, and while the keeper drives rounds
        if (maxFee !== null && BigInt(rec.value) > maxFee) throw fail('FEE_ABOVE_AGREED', `This folder's saved dispute, transaction ${rec.hash}, pays ${eth(BigInt(rec.value))}; the command agrees to ${eth(maxFee)}. It was not sent again.`);
        const keeper = await keeperDrives(ctx, own);
        if (!keeper.drives) throw fail('KEEPER_NOT_DRIVING', `GET /api/status says keeper.enabled ${keeper.enabled}, keeper.rounds ${keeper.rounds}, keeper.error ${keeper.error ?? 'null'}. This folder's saved dispute, transaction ${rec.hash}, was not sent again.`);
      },
      async decide(fin) {
        const at = { blockTag: fin.number };
        // a claim the finalized block does not have yet is waited for, as a judgement it does not have yet is
        let cf;
        try {
          cf = await claimOn(ctx, id, claimId, fin.number);
        } catch (err) {
          if (err.code !== 'CONTRACT_REFUSED') throw err;
          return { view: { c: await claimOn(ctx, id, claimId), state: 'not final', deadline: 0n, fee: await ctx.read('disputeFee', [id], at), keeper: await keeperDrives(ctx, own) }, pending: { what: `claim ${claimId}, which the finalized block does not have yet` } };
        }
        const [state, deadline, deadlineNow, feeF, feeN, now, keeper] = [CLAIM_STATES[Number(await ctx.read('claimState', [claimId], at))], await ctx.read('disputeDeadline', [claimId], at), await ctx.read('disputeDeadline', [claimId]), await ctx.read('disputeFee', [id], at), await ctx.read('disputeFee', [id]), await ctx.chainTime(), await keeperDrives(ctx, own)];
        const view = { c: cf, state, deadline, fee: feeF, keeper };
        if (Number(cf.dispute) !== 0) return { view, refuse: fail('CLAIM_DISPUTED', `Claim ${claimId} has a round of the dispute panel already, and not by a payment of this folder's. Nothing was sent.`) };
        // a judgement the newest block has and the finalized one not yet is waited for, not refused
        if (deadline === 0n && deadlineNow !== 0n) return { view, pending: { what: `claim ${claimId}'s judgement, which the newest block has and the finalized one not yet` } };
        if (deadline === 0n || now >= deadline) return { view, refuse: fail('NOT_DISPUTABLE', `Claim ${claimId} is ${state}${state === 'Judged' ? ` ${OUTCOMES[Number(cf.outcome)]}` : ''}: a dispute takes a judged valid outcome inside its dispute window.`) };
        if (!keeper.drives) return { view, refuse: fail('KEEPER_NOT_DRIVING', `GET /api/status says keeper.enabled ${keeper.enabled}, keeper.rounds ${keeper.rounds}, keeper.error ${keeper.error ?? 'null'}.`) };
        if (maxFee !== null && feeF > maxFee) return { view, refuse: fail('FEE_ABOVE_AGREED', `The dispute fee is ${eth(feeF)}; the command agrees to ${eth(maxFee)}. Nothing was paid.`) };
        if (deadlineNow !== deadline || feeN !== feeF) return { view, pending: { what: `claim ${claimId}'s dispute deadline or the dispute fee, which the newest block has otherwise than the finalized one` } };
        return { view, due: { value: feeF, data: ctx.encode('dispute', [claimId, statementCid]), what: { fn: 'dispute', claimId: String(claimId), feeWei: String(feeF), statementCid } } };
      },
      terms(w, live, quote) {
        if (live) return `This folder's dispute of claim ${claimId}, transaction ${live.hash}, is signed already, for a fee of ${eth(BigInt(live.value))} and the statement ${live.what.statementCid}: it goes out again as it is, and no other is signed while it can still be mined. If it is settled and pays nothing, one for the fee read now, ${eth(quote)}, is signed in its place.`;
        const { c, state, deadline, fee, keeper } = w.view;
        return [
          `Claim ${claimId} on listing ${id}, this folder's: ${state}${state === 'Judged' ? ` ${OUTCOMES[Number(c.outcome)]}` : ''}, its dispute window open until ${deadline === 0n ? '-' : when(deadline)}.`,
          keeper.own
            ? `The site's keeper is not asked (--own-keeper). A dispute's round needs the steps a keeper sends after it: the draw, the round's steps at the aggregator, finalize and settle. They are yours to send, or your keeper's; if none is sent, the fee is spent and the first verdict stands.`
            : `The site's keeper: enabled ${keeper.enabled}, rounds ${keeper.rounds}, error ${keeper.error ?? 'null'}. A dispute's round needs the steps the keeper sends after it.`,
          `The statement: ${statement.length} bytes, sha256 ${sha256Hex0x(statement)}, CID ${statementCid}. It is pinned ${keeper.own ? 'with this tool\'s pin target' : 'through the site'}, which makes it public, and only with --yes.`,
          `dispute(${claimId}, ${statementCid}) sends the dispute fee, read from the contract: ${eth(fee)}. The dispute panel judges the claim again, and its verdict is final; what its round does not spend comes back to this wallet.`,
          `With --max-fee-wei ${fee} (or more) and --yes, this pins the statement and pays the fee once: the same command run again pays nothing more.`,
        ].join('\n');
      },
      async prepare(_due, { timeOver }) {
        // the statement goes out only for a payment about to be signed, after its dry run; a pin this folder made for
        // the same bytes is used. Nothing is signed in or posted once the time given to wait is over: false, pending
        const saved = f.ws.readOptional(claimFile(claimId, 'statement.json'));
        let pinned = null;
        try {
          pinned = saved ? JSON.parse(saved.toString('utf8')) : null;
        } catch { /* pinned again */ }
        if (pinned?.cid !== statementCid && own) {
          if (timeOver()) return false;
          // the tool's own pin: uploaded, the CID held to these bytes, and read back through the gateway before anything is paid
          const cid = await pinVerified(ctx, statement, sha256Hex0x(statement), { name: 'statement.txt' });
          if (cid !== statementCid) throw fail('PIN_CID_MISMATCH', `${cid}. The statement's CID is ${statementCid}; nothing was paid.`);
          f.ws.write(claimFile(claimId, 'statement.json'), Buffer.from(`${JSON.stringify({ claimId: String(claimId), cid: statementCid, bytes: statement.length, sha256: sha256Hex0x(statement) }, null, 2)}\n`));
          f.ws.write(claimFile(claimId, 'statement.txt'), statement);
          ctx.notice(`The statement is pinned with this tool's pin target, and is public from now on: ${statementCid}.`);
          await ctx.step('dispute:pinned');
        } else if (pinned?.cid !== statementCid) {
          const asked = await siteCall(ctx, 'statementChallenge', { id: String(claimId), body: {} });
          if (asked.status !== 200) throw fail('SITE_REFUSED', `The statement's sign-in was refused: ${asked.status}${codeOf(asked.json.error, '') && `, ${codeOf(asked.json.error)}`}. Nothing was paid.`);
          const over = new Error('time over');
          let auth;
          try {
            auth = await signIn(ctx, asked.json, { action: PIN_DISPUTE, resource: `claim:${claimId}`, hold: () => { if (timeOver()) throw over; } });
          } catch (err) {
            if (err === over) return false;
            throw err;
          }
          if (timeOver()) return false;
          const got = await siteCall(ctx, 'statement', { id: String(claimId), body: { ...auth, statement: text } });
          if (got.status !== 200) throw fail('SITE_REFUSED', `The statement was not pinned: ${got.status}${codeOf(got.json.error, '') && `, ${codeOf(got.json.error)}`}. Nothing was paid.`);
          // the CID is checked against this run's own bytes before anything is paid, as the site's page checks it
          if (got.json.cid !== statementCid || got.json.sha256 !== sha256Hex0x(statement) || got.json.bytes !== statement.length) throw fail('PIN_MISMATCH', `The site answered ${typeof got.json.cid === 'string' && /^[a-z0-9]{1,100}$/.test(got.json.cid) ? got.json.cid : 'another answer'}; the statement's CID is ${statementCid}. Nothing was paid.`);
          f.ws.write(claimFile(claimId, 'statement.json'), Buffer.from(`${JSON.stringify({ claimId: String(claimId), cid: statementCid, bytes: statement.length, sha256: sha256Hex0x(statement) }, null, 2)}\n`));
          f.ws.write(claimFile(claimId, 'statement.txt'), statement);
          ctx.notice(`The statement is pinned through the site, and is public from now on: ${statementCid}.`);
          await ctx.step('dispute:pinned');
        }
        return true;
      },
      async gas({ data, value }) {
        // the round's request needs SUBMISSION_GAS_NEEDED after the dispute's own work: more than an estimate is held
        // to (context.js), so the limit is set, and a dry run with it names any refusal before anything is signed
        const gasLimit = (await ctx.read('SUBMISSION_GAS_NEEDED')) + DISPUTE_OWN_GAS;
        // the request goes to the aggregator uncaught, so its refusal reverts with a reason that is not the
        // contract's: still a refusal, said without the node's text (as appeal.js does)
        await ctx.rpc(async () => {
          try {
            return await ctx.provider.call({ from: f.maker, to: ctx.contract, data, value, gasLimit });
          } catch (err) {
            if (err?.code === 'CALL_EXCEPTION' && !revertReasonOf(err)) throw fail('DISPUTE_REFUSED', 'The request was refused before any round started. Nothing was signed.');
            throw err;
          }
        }).catch((err) => {
          if (err.code === 'CONTRACT_REFUSED') throw fail('DISPUTE_REFUSED', `${err.detail} Nothing was signed.`);
          throw err;
        });
        return gasLimit;
      },
      async done(rec, fin) {
        const c = await claimOn(ctx, id, claimId, fin.number);
        return { ...f.base, claimId, status: 'disputed', pending: false, tx: rec.hash, feeWei: BigInt(rec.value), statementCid: rec.what.statementCid, state: CLAIM_STATES[Number(await ctx.read('claimState', [claimId], { blockTag: fin.number }))], disputeRequestId: c.disputeRequestId, finalized: fin.number };
      },
    });
  });
}


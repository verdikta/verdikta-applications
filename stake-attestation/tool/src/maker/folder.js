// A maker's listing folder (node P50). The maker writes the draft in it: code_review.json, and known_issues.json,
// allowlist.json, deployment_proof.json and jury_class.json when the listing has them. The tool keeps its own files under
// <listing-dir>/.verdikta-listing/, as a claim folder has .verdikta-claim/ (workspace.js: mode 0700, each file 0600,
// measured on every read, written atomically): disclosure-key.txt, the pair in age-keygen's format, whose private
// half is in that file and nowhere else (no output, no error, no log and no other file here ever holds it, but for
// the temporary name the same bytes have while that file is written);
// state.json, where the folder stands (the request's id and stage); request.json,
// what the wallet signed for; view.json, the site's answer once the listing is ready; validation-report.json and
// list.json, the builder's report and the arguments of list() from that answer; scan.json, the baseline scan.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isAddress } from 'ethers';
import { disclosureRecipientOf } from '@verdikta/stake-attestation-shared/disclosure-key';
import { DEFAULT_LISTING_CLASS, LISTING_CLASSES, listingOracleOf } from '@verdikta/stake-attestation-shared/class-presets';
import { listMismatches } from '@verdikta/stake-attestation-shared/list-mismatches';

import { codeReview } from '../common.js';
import { fail, ToolError } from '../errors.js';
import { openWorkspace } from '../workspace.js';

export const LISTING_STATE_DIR = '.verdikta-listing';
export const KEY_FILE = 'disclosure-key.txt';
/** The draft's files, by what each is in the request. */
export const DRAFT_FILES = Object.freeze({ spec: 'code_review.json', knownIssues: 'known_issues.json', allowlist: 'allowlist.json', deploymentProof: 'deployment_proof.json', juryClass: 'jury_class.json' });
/** The site takes a request of at most this many bytes (server/src/app.js): no draft file is read past it. */
const DRAFT_MAX_BYTES = 1024 * 1024;
const IDENTITY_LINE = /^AGE-SECRET-KEY-1[0-9A-Z]+$/;

export const openListingFolder = (listingDir) => openWorkspace(listingDir, LISTING_STATE_DIR);

const hex32 = (bytes) => `0x${Buffer.from(bytes).toString('hex')}`;

/** A disclosure key as list() stores it, from any form common reads; null for anything else, a private key included. */
export function keyBytes32(key) {
  try {
    return hex32(codeReview.parseDisclosureKey(key));
  } catch {
    return null;
  }
}

/** The public half in both forms the site shows: the age recipient a draft names, and the bytes32 list() stores. */
const formsOf = (bytes32) => ({ recipient: disclosureRecipientOf(bytes32), bytes32 });

/**
 * maker keygen: the pair, made by @verdikta/common, its private half written to a file of its own that is never
 * replaced. What comes back holds the public half only.
 */
export async function runKeygen({ listingDir }) {
  try {
    fs.mkdirSync(listingDir, { recursive: true });
  } catch {
    throw fail('FILE_ERROR', 'The listing folder could not be made.');
  }
  const ws = openListingFolder(listingDir);
  return ws.withLock(async () => {
    // measured first: a key someone else can read is refused as it is, and a key that is there is kept. Its public
    // half is said, so that nobody has to open the file for it.
    const there = () => fail('DISCLOSURE_KEY_EXISTS', `Its public half is ${Object.values(readFolderKey({ secret() {} }, ws)).join(' (')}), in ${ws.dir}.`);
    if (ws.readOptional(KEY_FILE) !== null) throw there();
    const pair = codeReview.generateDisclosureKeyPair();
    const created = new Date().toISOString().replace(/\.[0-9]{3}Z$/, 'Z');
    try {
      ws.write(KEY_FILE, Buffer.from(`# created: ${created}\n# public key: ${pair.recipient}\n${pair.identity}\n`), { exclusive: true });
    } catch (err) {
      throw err.code === 'FILE_EXISTS' ? there() : err;
    }
    return { listingDir, keyFile: path.join(ws.dir, KEY_FILE), ...formsOf(keyBytes32(pair.recipient)) };
  });
}

/**
 * The folder's key: the public half of the private half in its file, never the line that names it. The private half
 * stays in this function, but for the scrubber, which is told of it so that no output could carry it.
 * @param {(identity: string) => void} [seen] - given the private half, for a check made here and nowhere kept
 * @returns {{ recipient: string, bytes32: string }}
 */
export function readFolderKey(ctx, ws, seen) {
  if (!ws.exists()) throw fail('DISCLOSURE_KEY_MISSING');
  const bytes = ws.readOptional(KEY_FILE);
  if (bytes === null) throw fail('DISCLOSURE_KEY_MISSING');
  const identity = bytes.toString('utf8').split(/\r?\n/).map((l) => l.trim()).find((l) => IDENTITY_LINE.test(l));
  if (!identity) throw fail('DISCLOSURE_KEY_INVALID');
  ctx.secret(identity);
  let bytes32 = null;
  try {
    bytes32 = keyBytes32(codeReview.disclosureRecipient(identity));
  } catch { /* said below, by a text that cannot quote the line */ }
  if (bytes32 === null) throw fail('DISCLOSURE_KEY_INVALID');
  seen?.(identity);
  return formsOf(bytes32);
}

/**
 * One of the draft's files, parsed. It goes to the site, so it is read only as a regular file of this folder, never
 * through a link to one elsewhere, and never past the size a request may have: measured on the open file.
 */
function readJson(listingDir, name, { required = false, refuse = () => {} } = {}) {
  let fd;
  let bytes;
  try {
    fd = fs.openSync(path.join(listingDir, name), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > DRAFT_MAX_BYTES) throw fail('DRAFT_INVALID', `${name} is not a file of at most ${DRAFT_MAX_BYTES} bytes.`);
    bytes = Buffer.alloc(st.size);
    if (fs.readSync(fd, bytes, 0, st.size, 0) !== st.size) throw new Error('changed while it was read');
  } catch (err) {
    if (err.code === 'DRAFT_INVALID') throw err;
    if (err.code === 'ENOENT' && !required) return undefined;
    throw fail('DRAFT_INVALID', err.code === 'ENOENT' ? `The folder has no ${name}.` : `${name} could not be read: it must be a file in the folder, not a link.`);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  let value;
  try {
    value = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw fail('DRAFT_INVALID', `${name} is not JSON.`);
  }
  refuse(bytes, value, name);
  return value;
}

const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/**
 * The draft as the maker wrote it. Only its shape is read here: what a listing may say is the site's to check, with
 * @verdikta/common, and it answers with the issues it finds.
 * The jury class is read against the classes a listing may pick, since the tool compares the jury the site answers
 * with that class's (listDiffers).
 * @returns {{ spec: object, knownIssues?: object[], allowlist: string[], deploymentProof?: object, juryClass?: string }}
 */
export function readDraft(listingDir, refuse) {
  const spec = readJson(listingDir, DRAFT_FILES.spec, { required: true, refuse });
  const knownIssues = readJson(listingDir, DRAFT_FILES.knownIssues, { refuse });
  const allowlist = readJson(listingDir, DRAFT_FILES.allowlist, { refuse }) ?? [];
  const deploymentProof = readJson(listingDir, DRAFT_FILES.deploymentProof, { refuse });
  const juryClass = readJson(listingDir, DRAFT_FILES.juryClass, { refuse });
  if (juryClass !== undefined && !LISTING_CLASSES.includes(juryClass)) throw fail('DRAFT_INVALID', `${DRAFT_FILES.juryClass} is not one of ${LISTING_CLASSES.map((c) => JSON.stringify(c)).join(', ')}.`);
  if (!isObject(spec) || !isObject(spec.stake)) throw fail('DRAFT_INVALID', `${DRAFT_FILES.spec} is not a draft with a stake block.`);
  if (knownIssues !== undefined && !Array.isArray(knownIssues)) throw fail('DRAFT_INVALID', `${DRAFT_FILES.knownIssues} is not a list.`);
  if (!Array.isArray(allowlist) || allowlist.some((a) => typeof a !== 'string')) throw fail('DRAFT_INVALID', `${DRAFT_FILES.allowlist} is not a list of addresses.`);
  if (deploymentProof !== undefined && !isObject(deploymentProof)) throw fail('DRAFT_INVALID', `${DRAFT_FILES.deploymentProof} is not an object.`);
  return { spec, ...(knownIssues ? { knownIssues } : {}), allowlist, ...(deploymentProof ? { deploymentProof } : {}), ...(juryClass ? { juryClass } : {}) };
}

/**
 * Refuses a draft whose disclosure key is not the folder's, naming both, before anything else is asked: a listing
 * whose proofs this folder cannot read is the mistake that costs most. Only a key that decodes as a public key is
 * ever repeated, so a private key written there by mistake is not.
 */
function holdDraftToKey(draft, key) {
  const named = keyBytes32(draft.spec.stake.disclosureKey);
  if (named === key.bytes32) return;
  throw fail('DISCLOSURE_KEY_MISMATCH', `The draft names ${named ? formsOf(named).recipient : 'no key this tool can read'}; this folder's key is ${key.recipient}.`);
}

/**
 * The folder's key and its draft, the one held to the other. Nothing here leaves this machine: request starts with
 * it, and the CLI calls it before it asks the chain anything.
 */
export function heldDraft(ctx, listingDir) {
  const ws = openListingFolder(listingDir);
  // the draft goes to the site, and its listing is published: no file of it may hold the folder's private half
  let refuse;
  const key = readFolderKey(ctx, ws, (identity) => {
    // in the file as it is written and in what is sent, the file read and written out again, in any letter case
    refuse = (bytes, value, name) => {
      const holds = (text) => text.toLowerCase().includes(identity.toLowerCase());
      if (holds(bytes.toString('utf8')) || holds(JSON.stringify(value))) throw fail('DRAFT_HOLDS_PRIVATE_KEY', `It is in ${name}.`);
    };
  });
  const draft = readDraft(listingDir, refuse);
  holdDraftToKey(draft, key);
  return { ws, key, draft };
}

/** The body of POST /api/listings, less its signature: the draft, with this wallet as its maker, in the server's order. */
export const requestBody = (draft, maker) => ({ spec: draft.spec, ...(draft.knownIssues ? { knownIssues: draft.knownIssues } : {}), allowlist: draft.allowlist, ...(draft.juryClass ? { juryClass: draft.juryClass } : {}), maker, ...(draft.deploymentProof ? { deploymentProof: draft.deploymentProof } : {}) });

/**
 * Where the arguments of list() the site answered differ from the draft, by the rule the listing page uses before it
 * asks the wallet anything (the shared package's listMismatches): the names of those that differ, none when they are
 * the draft's. The windows a draft leaves out are @verdikta/common's defaults, as the site fills them in. The jury is
 * compared too, with the one of the draft's class (the site's default when it names none), which the page leaves to
 * the person who reads it: an agent has no one to show it to.
 */
export function listDiffers(draft, list) {
  let stake;
  try {
    stake = codeReview.effectiveStake(draft.spec);
  } catch {
    stake = draft.spec.stake; // an amount common cannot read: the rule names it
  }
  const windows = Object.fromEntries(['fixWindowDays', 'disputeWindowHours', 'disclosureGraceHours', 'revealWindowDays'].map((k) => [k, stake[k]]));
  return listMismatches({ ...draft, spec: { ...draft.spec, stake: { ...draft.spec.stake, ...windows } } }, list, keyBytes32, listingOracleOf(draft.juryClass ?? DEFAULT_LISTING_CLASS));
}

/** The SHA-256 the site names in the sign-in it asks for: of the request as it is sent, less its signature. */
export const requestDigest = (body) => crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex');

/** The folder's state, held to this chain, contract and wallet: a folder of another's is refused. */
export function loadListingState(ctx, ws, maker) {
  const saved = ws.loadState();
  // the wallet a saved state names is an address in its one form, for every verb: anything else is no state of this tool's
  if (saved && (typeof saved.maker !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(saved.maker) || !isAddress(saved.maker))) throw fail('STATE_INVALID');
  const state = saved ?? { version: 1, chainId: String(ctx.chainId()), contract: ctx.contract, maker, request: null };
  if (state.chainId !== String(ctx.chainId()) || String(state.contract).toLowerCase() !== ctx.contract.toLowerCase() || String(state.maker).toLowerCase() !== maker.toLowerCase()) throw fail('STATE_MISMATCH');
  return state;
}

/** A file of the tool's, or null if it is not there. One that is there and cannot be read, at the open or after it, is FILE_ERROR. */
export function readBytes(ws, name) {
  try {
    return ws.readOptional(name);
  } catch (err) {
    throw err instanceof ToolError ? err : fail('FILE_ERROR', `${name} could not be read`);
  }
}

/**
 * A saved JSON file of the folder's answer, an object; one that is missing, spoiled or anything else is said as that.
 * A file that is there and could not be read is another matter: that failure stops the run, with nothing removed.
 */
export function readSaved(ws, name) {
  const bytes = readBytes(ws, name);
  let value = null;
  try {
    value = JSON.parse(bytes);
  } catch { /* spoiled */ }
  if (!isObject(value)) throw fail('SAVED_ANSWER_CHANGED', `${name} is missing or cannot be read.`);
  return value;
}

export const saveJson = (ws, name, value) => ws.write(name, Buffer.from(`${JSON.stringify(value, null, 2)}\n`));

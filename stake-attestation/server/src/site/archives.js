// What a feed entry takes from its listing archive (design §15: the image and the scope): the
// archive is fetched by the listingCid the chain stores and its code_review.json is read straight from
// the ZIP's central directory and never extracted: the archive is the maker's, so the download, the
// directory and each member read are all held to byte caps (zipRead.js). An archive whose CID is the
// raw sha2-256 form must hash to it. What it says is kept in the store by CID (content addressed, so a
// read never goes stale); a fetch that failed is retried with a backoff, never-tried CIDs first with part of each run
// kept for retries, a bounded number of times once its listings ended (refreshArchives). The archive is trusted for a
// listing's image and scope only when it is that listing (src/control/counting.js, per listing, since
// two listings may name one CID).
//
// Node P20: it also gives the listing's document globs (stake.documents), so a hunter sees where its requirements
// are said to be written: none when it names none. An answer stored before they were read is read again, and kept
// as it was while that read fails: its signature and terms were checked, and a gateway that fails says nothing
// against them. Until then its documents are not known (null), never shown as none.
//
// Node P9: reading it also answers "did the builder sign this listing", with the check the hunter
// tool reuses (shared/src/builderSignature.js), under the trust the arbiters apply here: production's
// trusted-builder set, or under dev trust only the keys this site's own signing step made.
import { readSignedListing } from '@verdikta/stake-attestation-shared/builder-signature';
import { documentGlobs } from '@verdikta/stake-attestation-shared/stake-documents';

import { DEFAULT_IPFS_GATEWAYS, codeReview } from '../common.js';
import { disclosureKeyBytes32, signedTerms } from '../listing/listParams.js';
import { isRawSha256Cid, rawCid } from '../pinning/cid.js';

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
/** JSON with every object's keys in order: what an answer says, whatever order it was stored in. */
const canonical = (v) => JSON.stringify(v, (_k, x) => (isObject(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x));
/** An answer's facts but its documents and their read's backoff: what a read again for documents must leave as they were. */
const factsOf = ({ documents: _d, documentsAttempts: _a, documentsRetryAt: _r, ...facts }) => canonical(facts);
const RETRY_MAX_MS = 6 * 3600_000;
const MAX_PER_SYNC = 8;
/** Of a run's reads, those kept for the retries waiting longest when never-tried CIDs would fill it. */
export const RETRY_RESERVED = 4;
/** Failed reads of one CID before it drops to one attempt per FINAL_RETRY_MS (a listing still staked). */
export const MAX_ATTEMPTS = 10;
export const FINAL_RETRY_MS = 24 * 3600_000;
/** Reads of a CID whose listings all ended before it is given up. */
export const ENDED_MAX_ATTEMPTS = 3;

async function readCapped(response, maxBytes) {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) throw new Error(`the archive is larger than ${maxBytes} bytes`);
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > maxBytes) throw new Error(`the archive is larger than ${maxBytes} bytes`);
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

/**
 * The production fetcher: GET <gateway>/ipfs/<cid> on the operator's gateways (SA_IPFS_GATEWAYS)
 * and then @verdikta/common's (the library owns the gateway order), each with a timeout and a
 * byte cap that stops the download, since the CID is the maker's to choose. A raw sha2-256 CID's
 * bytes must hash to it; another gateway is tried when they do not.
 */
export function createGatewayFetcher({ gateways, timeoutMs, maxBytes }, logger = quiet, { fetch = globalThis.fetch } = {}) {
  const order = [...new Set([...gateways, ...DEFAULT_IPFS_GATEWAYS].map((g) => g.replace(/\/+$/, '')))];
  return async (cid) => {
    if (!/^[0-9A-Za-z]{1,100}$/.test(cid)) throw new Error('not a CID');
    let last = 'no gateway answered';
    for (const gateway of order) {
      try {
        const response = await fetch(`${gateway}/ipfs/${cid}`, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: 'application/octet-stream, application/zip, */*' } });
        if (!response.ok) {
          last = `${new URL(gateway).host} answered HTTP ${response.status}`;
          continue;
        }
        const bytes = await readCapped(response, maxBytes);
        if (isRawSha256Cid(cid) && rawCid(bytes) !== cid) {
          last = `${new URL(gateway).host} answered bytes that are not ${cid}`;
          continue;
        }
        return bytes;
      } catch (err) {
        last = `${new URL(gateway).host}: ${err?.name === 'TimeoutError' ? 'timed out' : String(err?.message ?? err).slice(0, 120)}`;
        if (/larger than/.test(last)) throw new Error(last);
      }
    }
    logger.debug?.(`feed: no gateway served ${cid}: ${last}`);
    throw new Error(last);
  };
}

/**
 * What an archive says and whether the builder signed it, from its bytes.
 * @param {Buffer} bytes
 * @param {string} listingCid
 * @param {{ maxBytes?: number, devKeys?: object[] }} [o]
 * @returns {{ ok: true, repo: string, baseCommit: string, artifact: object, disclosureKey: string, image: string|null, platform: string|null, scope: object, documents: string[], terms: object, signed: object } | { ok: false, error: string }}
 */
export function readListingArchive(bytes, listingCid, { maxBytes = Infinity, devKeys = null } = {}) {
  if (bytes.length > maxBytes) return { ok: false, error: 'ARCHIVE_TOO_LARGE' };
  if (isRawSha256Cid(listingCid) && rawCid(bytes) !== listingCid) return { ok: false, error: 'ARCHIVE_NOT_CID' };
  const read = readSignedListing(bytes, { codeReview, devKeys });
  if (!read.spec) return { ok: false, error: read.reason };
  const { spec } = read;
  let disclosureKey;
  let terms;
  try {
    disclosureKey = disclosureKeyBytes32(spec.stake.disclosureKey);
    terms = signedTerms(spec, read.knownIssues);
  } catch {
    return { ok: false, error: 'ARCHIVE_INVALID' };
  }
  const scope = { include: [...spec.stake.scope.include], exclude: [...(spec.stake.scope.exclude ?? [])] };
  return {
    ok: true,
    repo: spec.repo,
    baseCommit: spec.baseCommit,
    artifact: spec.artifact ?? { kind: 'repo' },
    disclosureKey,
    image: spec.env?.image ?? null,
    platform: spec.env?.platform ?? null,
    scope,
    documents: documentGlobs(spec).filter((g) => typeof g === 'string'),
    terms,
    signed: read.signed ? { ok: true, role: read.role, filesSha256: read.filesSha256, keyId: read.keyId, trust: read.trust, issuedAt: read.issuedAt } : { ok: false },
  };
}

/** Negatives that say nothing of the archive itself, whatever the CID: nothing came, or what came was not it. */
const NEVER_FINAL = new Set(['ARCHIVE_UNAVAILABLE', 'ARCHIVE_NOT_CID']);
/** Whether a CID's bytes are checked against it here: only the raw sha2-256 form is. */
const verifiable = (cid) => isRawSha256Cid(cid);

/**
 * Whether a stored answer needs no read now, and if it needs one, when it fell due (0: never tried).
 *  - no answer: due, never tried;
 *  - ok, signed, documents read: final. Without documents (stored before node P20): read again, on its own backoff;
 *  - a negative with a retry time: due at that time;
 *  - a negative with none: final when it gave up, or when the bytes were checked against the CID (a raw sha2-256 CID:
 *    what they say is what the archive says). For any other CID a gateway's bytes are unchecked, so one answer that is
 *    not an archive (an error page with HTTP 200, another file) says nothing about the listing: it is read again
 *    (review 2026-12-09, "one wrong gateway answer stored as final"). An answer stored as final before that is too.
 */
function dueAt(known, cid, t) {
  if (!known) return 0;
  if (known.ok) {
    if (!known.signed) return 0;
    if (Array.isArray(known.documents)) return null;
    return (known.documentsRetryAt ?? 0) <= t ? (known.documentsRetryAt ?? 0) : null;
  }
  if (known.gaveUp) return null; // only while no live listing names the CID: refreshArchives reads it again when one does
  if (typeof known.retryAt === 'number') return known.retryAt <= t ? known.retryAt : null;
  return verifiable(cid) && !NEVER_FINAL.has(known.error) ? null : 0;
}

/**
 * Reads the archives of the listings given (listing and dispute: a listing counts with both) that the
 * store has no answer for yet or whose wait is over, at most MAX_PER_SYNC per call. It runs beside the
 * indexer (site/index.js), never inside a sync.
 *
 * Order (review 2026-12-09, M16: junk listings must not starve an honest one): the CIDs never tried
 * first, those of listings still staked before those of listings that ended; then the retries, the one
 * waiting longest first, as evidence.js and keepContent.js do. Chain order is never the order: a
 * listing opened today is read before yesterday's failures are tried again. RETRY_RESERVED reads of each
 * run go to the retries when there are that many due, so new listings arriving every run cannot hold
 * every retry back either.
 *
 * A read that fails is stored with its next attempt, counted from when it failed, doubling up to
 * RETRY_MAX_MS. After MAX_ATTEMPTS failures a CID of a listing still staked is tried once per
 * FINAL_RETRY_MS; the CID of a listing that ended (closed or rolled forward, with no other listing
 * naming it) is tried ENDED_MAX_ATTEMPTS times and then given up: nobody can stake on, or claim
 * against, a listing that ended, and its maker no longer has a reason to keep the archive pinned. Given
 * up holds only while no live listing names the CID: when one does it is read as if never tried.
 * @param {object} o
 * @param {(cid: string) => Promise<Buffer>} o.fetchArchive
 * @param {import('./store.js').StateStore} o.store
 * @param {{ listingCid: string, disputeCid: string, artifact: object, closed?: boolean, rolled?: boolean }[]} o.listings
 * @param {() => number} o.now - the clock, ms
 * @param {number} o.maxBytes
 * @param {number} o.retryMs - the first wait after a failure (doubling per failure)
 * @param {() => object[]} [o.devKeys] - the dev keys that count here
 */
export async function refreshArchives({ fetchArchive, store, listings, now, maxBytes, retryMs, logger, devKeys = () => null }) {
  // a CID is "ended" only when every listing that names it has ended
  const live = new Map();
  for (const l of listings) {
    const ended = Boolean(l.closed || l.rolled);
    for (const cid of [l.listingCid, l.disputeCid]) live.set(cid, Boolean(live.get(cid)) || !ended);
  }
  const t = now();
  const fresh = [];
  const retries = [];
  for (const cid of live.keys()) {
    const known = store.state.archives[cid];
    // Given up (its listings had all ended) and a live listing names it now: due as if never tried, and its count
    // starts again below. Without this a relisting of the same CIDs, or a listing whose CIDs a stranger named in a
    // listing it closed during gateway trouble, stayed unread for good (review 2026-12-09, second round).
    const revived = Boolean(known && !known.ok && known.gaveUp && live.get(cid));
    const at = revived ? 0 : dueAt(known, cid, t);
    if (at === null) continue;
    if (!known || revived) fresh.push({ cid, at, tier: live.get(cid) ? 0 : 1 });
    else retries.push({ cid, at });
  }
  fresh.sort((a, b) => a.tier - b.tier);
  retries.sort((a, b) => a.at - b.at);
  // Never-tried first, but not the whole run while retries wait: a steady stream of new listings would otherwise
  // starve every retry (an honest listing whose first read failed before its pin had spread).
  const freshTaken = Math.min(fresh.length, MAX_PER_SYNC - Math.min(retries.length, RETRY_RESERVED));
  const due = [...fresh.slice(0, freshTaken), ...retries.slice(0, MAX_PER_SYNC - freshTaken)];

  for (const { cid } of due) {
    const stored = store.state.archives[cid];
    // a given-up answer a live listing names again counts as no answer: attempts from one
    const known = stored && !stored.ok && stored.gaveUp ? undefined : stored;
    // an answer from before the builder's signature was read is read again, and one from before its documents were
    // (node P20), so a listing that names them is never shown as naming none; that one with a backoff of its own
    const refreshing = Boolean(known?.ok && known.signed && !Array.isArray(known.documents));
    let result;
    // A read again for documents keeps the stored answer as it was unless it reads the same facts, with documents: a
    // gateway that fails, or answers bytes that are not that archive (a CID that is not raw sha2-256 is not checked
    // against them), says nothing against what was checked. The listing still counts, its documents stay unknown,
    // and the read is tried again after a backoff of its own.
    const keep = (why) => {
      const attempts = (known.documentsAttempts ?? 0) + 1;
      const delay = attempts > MAX_ATTEMPTS ? FINAL_RETRY_MS : Math.min(RETRY_MAX_MS, retryMs * 2 ** (attempts - 1));
      logger.warn(`feed: listing archive ${cid} could not be read again for its documents (${why}); kept as it was, retry in ${Math.round(delay / 1000)} s`);
      return { ...known, documentsAttempts: attempts, documentsRetryAt: now() + delay };
    };
    // A negative that is not final: its attempt count, and when (or whether) it is tried again.
    const failed = (error, why) => {
      const attempts = (known && !known.ok ? known.attempts ?? 0 : 0) + 1;
      if (!live.get(cid) && attempts >= ENDED_MAX_ATTEMPTS) {
        logger.warn(`feed: listing archive ${cid} (${why}) is given up after ${attempts} attempts: its listing has ended`);
        return { ok: false, error, attempts, gaveUp: true };
      }
      const delay = attempts >= MAX_ATTEMPTS ? FINAL_RETRY_MS : Math.min(RETRY_MAX_MS, retryMs * 2 ** (attempts - 1));
      logger.warn(`feed: listing archive ${cid} ${why}; retry in ${Math.round(delay / 1000)} s`);
      return { ok: false, error, attempts, retryAt: now() + delay };
    };
    try {
      const bytes = Buffer.from(await fetchArchive(cid));
      result = readListingArchive(bytes, cid, { maxBytes, devKeys: devKeys() });
      if (refreshing && !(result.ok && factsOf(result) === factsOf(known))) result = keep(result.ok ? 'the answer read other facts' : result.error);
      // bytes nobody checked against the CID, and they are not this listing's archive: not final
      else if (!result.ok && (!verifiable(cid) || NEVER_FINAL.has(result.error))) result = failed(result.error, `was answered with bytes that read ${result.error}, and its CID does not let them be checked`);
    } catch (err) {
      if (refreshing) result = keep(String(err?.message ?? err).slice(0, 200));
      else result = failed('ARCHIVE_UNAVAILABLE', `could not be fetched (${String(err?.message ?? err).slice(0, 200)})`);
    }
    if (!store.locked) return; // the site closed while this fetch ran
    store.transact((s) => {
      s.archives[cid] = result;
    });
  }
}

/**
 * A feed entry's archive fields: the store's answer for its CID, trusted only if the archive is
 * the listing the chain stores (none yet: unavailable).
 * @param {object|undefined} known - store.state.archives[listingCid]
 * @param {{ artifact: { repo: string, baseCommit: string }, disclosureKey: string }} listing - on-chain
 */
export function archiveFields(known, listing) {
  const none = (error) => ({ image: null, scope: null, documents: null, archive: { ok: false, error } });
  if (!known) return none('ARCHIVE_UNAVAILABLE');
  if (!known.ok) return none(known.error);
  if (known.repo !== listing.artifact.repo || known.baseCommit !== listing.artifact.baseCommit || known.disclosureKey !== listing.disclosureKey.toLowerCase()) {
    return none('ARCHIVE_MISMATCH');
  }
  // documents not yet read from an answer stored before they were: unknown, never none
  return { image: known.image, scope: known.scope, documents: Array.isArray(known.documents) ? known.documents : null, archive: { ok: true } };
}

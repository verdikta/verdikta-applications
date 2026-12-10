// The justifications the record reads (node P10; src/record/integrity.js counts from the answers). A
// justification is untrusted text from IPFS: anyone who gets a CID recorded chooses it. So only a settled
// DUPLICATE's upload is ever fetched, the download and the reader are both held to byte caps, a run reads
// a limited number, and what is kept is the outcome of the read: known check names and a settlement in
// its writer's form, never other text from the upload. It runs beside the indexer (site/index.js), one run at a time and never inside a sync or a
// request. Answers are kept by CID: a CID names its content, so a reorg cannot hand one claim another's
// answer, and an answer is final.
//
// A read that fails is "could not read": a gateway down, a file over the cap, or an answer with no
// justification in it (a gateway's error can answer 200, as a page or as JSON). It is tried again with a
// backoff, counted from the failure, up to a cap, and until then the claim is a plain DUPLICATE, never an
// integrity failure. An upload with a justification is read, and final (under a CID that names its bytes' hash): it either has an integrity block
// in the writer's form or says `other`, with the settlement and the known checks its block states, so
// arbiters that differ can be told from arbiters that agree. A gateway's bytes are checked against the CID only when it names
// their hash (createGatewayFetcher): a dag-pb CID's aren't, so an answer under one, `other` or `integrity`, is read
// again a few times before it is final (UNCHECKED_CONFIRMATIONS below).
import { MAX_JUSTIFICATION_UPLOAD_BYTES, integrityFailureOf, justificationCidsOf, readExecutionEvidence } from '@verdikta/stake-attestation-shared';

import { codeReview } from '../common.js';
import { isSettledDuplicate } from '../record/integrity.js';
import { isRawSha256Cid } from '../pinning/cid.js';
import { createGatewayFetcher } from './archives.js';

export const MAX_FETCHES_PER_RUN = 8;
const RETRY_MAX_MS = 6 * 3600_000;

/**
 * Review 2026-12-09 ("one wrong gateway answer stored as final"): an upload that says `other` under a CID that is not
 * raw sha2-256 was answered by a gateway whose bytes nothing here can check, and a wrong answer (another file with a
 * `justification` in it) would hide an integrity failure for good. Such an answer is used at once, and read again
 * with a backoff until it has been read the same UNCHECKED_CONFIRMATIONS times, or UNCHECKED_MAX_REREADS reads have
 * failed or differed. An answer under a raw sha2-256 CID is final at once: the fetcher checked its bytes.
 *
 * Second review 2026-12-09: the same holds in the other direction. An `integrity` reading under such a CID was final
 * at once, so one wrong answer (any file whose `justification` carries an integrity block) marked a plain DUPLICATE
 * as a failed integrity check for good. Both readings now need the same confirmation; neither direction is more
 * to be believed from bytes nobody checked. One stored as final before is read again, within the same bounds.
 */
export const UNCHECKED_CONFIRMATIONS = 3;
export const UNCHECKED_MAX_REREADS = 6;
const unconfirmed = (reading, cid) => Boolean(reading?.says) && !isRawSha256Cid(cid)
  && (reading.confirmations ?? 1) < UNCHECKED_CONFIRMATIONS && (reading.rereads ?? 0) < UNCHECKED_MAX_REREADS;
const sameReading = (a, b) => a.says === b.says && (a.settlement ?? null) === (b.settlement ?? null) && String(a.checks) === String(b.checks);

/** The production fetcher: the feed's gateways and timeout, the download stopped at the upload's cap. */
export const createJustificationFetcher = ({ gateways, timeoutMs }, logger, options) => createGatewayFetcher({ gateways, timeoutMs, maxBytes: MAX_JUSTIFICATION_UPLOAD_BYTES }, logger, options);

/**
 * What an upload says of integrity.
 * @param {Buffer} bytes
 * @returns {{ says: 'integrity', checks: string[] } | { says: 'other', settlement: string|null, checks: string[]|null } | null}
 *   `settlement` and `checks`: what the block states, as the reader for a person takes it, each known name
 *   once, or null for no block; null: it could not be read
 */
export function readUpload(bytes) {
  if (bytes.length > MAX_JUSTIFICATION_UPLOAD_BYTES) return null;
  let upload;
  try {
    upload = JSON.parse(bytes.toString('utf8'));
  } catch {
    return null;
  }
  const justification = upload?.justification;
  if (typeof justification !== 'string') return null;
  const integrityChecks = codeReview.INTEGRITY_CHECKS;
  const checks = integrityFailureOf(justification, { integrityChecks });
  if (checks) return { says: 'integrity', checks };
  const block = readExecutionEvidence(justification, { integrityChecks });
  const stated = block?.integrityFailedChecks;
  // as a set, in common's order: at most one entry per check, whatever the upload repeats
  return { says: 'other', settlement: block?.settlement ?? null, checks: stated ? integrityChecks.filter((check) => stated.includes(check)) : null };
}

/**
 * Reads the justifications of the settled duplicates given that have no answer yet or whose wait is
 * over: at most MAX_FETCHES_PER_RUN, the ones never asked first, then the ones waiting longest.
 * @param {object} o
 * @param {(cid: string) => Promise<Buffer>} o.fetchJustification
 * @param {import('./store.js').StateStore} o.store
 * @param {Iterable<object>} o.claims - the projection's claims
 * @param {() => number} o.now - the clock, ms
 * @param {number} o.retryMs - the first wait after a failure (doubling per failure)
 * @param {object} o.logger
 */
export async function refreshEvidence({ fetchJustification, store, claims, now, retryMs, logger }) {
  const wanted = new Set();
  for (const claim of claims) {
    if (isSettledDuplicate(claim)) for (const cid of justificationCidsOf(claim.justificationCid) ?? []) wanted.add(cid);
  }
  const known = store.state.evidence ?? {};
  const t = now();
  const due = [...wanted]
    .filter((cid) => !known[cid] || ((known[cid].unread || unconfirmed(known[cid], cid)) && (known[cid].nextAt ?? 0) <= t))
    // the ones never asked first, then the ones waiting longest (an answer stored before confirmations has no time: 0)
    .sort((a, b) => (known[a] ? 1 : 0) - (known[b] ? 1 : 0) || (known[a]?.nextAt ?? 0) - (known[b]?.nextAt ?? 0));
  for (const cid of due.slice(0, MAX_FETCHES_PER_RUN)) {
    const before = known[cid];
    let reading = null;
    let why = 'no justification in it, or over the cap';
    try {
      reading = readUpload(Buffer.from(await fetchJustification(cid)));
    } catch (err) {
      why = String(err?.message ?? err).slice(0, 200);
    }
    if (!store.locked) return; // the site closed while this read ran
    const backoff = (n) => Math.min(RETRY_MAX_MS, retryMs * 2 ** (n - 1));
    if (before?.says) {
      // A read again of an answer (`other` or `integrity`) that could not be checked against its CID. The same answer again confirms it; a
      // different one replaces it and is confirmed in its turn; a read that fails leaves the stored answer as it was.
      // Both are bounded, so one CID costs at most a fixed number of fetches.
      if (reading && sameReading(reading, before)) {
        reading = { ...before, confirmations: (before.confirmations ?? 1) + 1 };
      } else if (reading) {
        logger.warn(`record: justification ${cid} read differently on a second read (its CID does not let a gateway's bytes be checked); the newer answer is kept`);
        reading = { ...reading, confirmations: 1, rereads: (before.rereads ?? 0) + 1 };
      } else {
        reading = { ...before, rereads: (before.rereads ?? 0) + 1 };
        logger.warn(`record: justification ${cid} could not be read again (${why})`);
      }
      const tries = (reading.confirmations ?? 1) + (reading.rereads ?? 0);
      if (unconfirmed(reading, cid)) reading.nextAt = now() + backoff(tries);
      else delete reading.nextAt;
    } else if (!reading) {
      const attempts = (before?.attempts ?? 0) + 1;
      const delay = backoff(attempts);
      reading = { unread: true, attempts, nextAt: now() + delay };
      logger.warn(`record: justification ${cid} could not be read (${why}); retry in ${Math.round(delay / 1000)} s`);
    } else if (unconfirmed({ ...reading, confirmations: 1 }, cid)) {
      reading = { ...reading, confirmations: 1, nextAt: now() + backoff(1) };
    }
    store.transact((s) => {
      s.evidence ??= {};
      s.evidence[cid] = reading;
    });
  }
}

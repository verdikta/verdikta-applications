/**
 * Archive Shape Validator
 *
 * Shape-checks a hunter-supplied submission (bCID) archive BEFORE it is used
 * in a prepareSubmission transaction, or flagged after the fact on confirm.
 *
 * This checks structure only (readable ZIP, manifest.json present and valid,
 * primary file present/JSON/query length) — never business content. See
 * verdikta-arbiter external-adapter/doc/MANIFEST_SPECIFICATION.md, section
 * "Submitted-work (bCID) archives", for the full spec this mirrors.
 *
 * Written to fix https://github.com/verdikta/verdikta-applications/issues/34:
 * three hunter-pinned archives (bounties 57, 58, 59) were malformed in three
 * different ways, each one only discovered after the evaluation prepay was
 * already spent and every arbiter aborted.
 */

const { openZip, readEntry } = require('./safeZip');
const logger = require('./logger');
const { config } = require('../config');
const { MAX_FILE_SIZE } = require('./validation');
const { QUERY_MIN_CHARS, BCID_QUERY_MAX_CHARS } = require('@verdikta/common');


// Hunter (bCID) archives: the arbiters' cap stays at 10,000 even though the
// bounty's own evaluation query may be up to 32,000 (@verdikta/common 1.8.0).
const MIN_QUERY_LEN = QUERY_MIN_CHARS;
const MAX_QUERY_LEN = BCID_QUERY_MAX_CHARS;

// Same bare-CID rule the contract enforces ("bad hunterCid"); also keeps the
// value from smuggling a path or query string into the gateway URL.
const BARE_CID_RE = /^[A-Za-z0-9]{46,100}$/;

// The arbiters download at most this many bytes of one archive (@verdikta/common ipfs.maxBytes, the
// verdikta-arbiter external adapter's default). A larger archive fails every honest arbiter's fetch
// ("IPFS response exceeds maxBytes"), an error no arbiter commits on: the submission can never be
// evaluated, and in a round where any slot still commits, every honest juror is charged the no-commit
// penalty (sec6 e2e: an 80 MiB submission the site accepted blocked four honest arbiters).
const ARBITER_MAX_DOWNLOAD_BYTES = 64 * 1024 * 1024;

// POST /:jobId/submit accepts up to 10 work-product files of MAX_FILE_SIZE each (up to 11 x
// MAX_FILE_SIZE as an archive), but no archive may exceed what the arbiters download: the routes that
// build an archive refuse a larger one before pinning, and /submit/prepare refuses a larger hunterCid.
// Larger downloads are cut off.
const MAX_ARCHIVE_BYTES = Math.min(11 * MAX_FILE_SIZE, ARBITER_MAX_DOWNLOAD_BYTES);

// manifest.json and the primary query are small JSON files (the query itself is
// capped at BCID_QUERY_MAX_CHARS). Entries declaring more than this are never inflated,
// which also bounds zip-bomb expansion (adm-zip caps output at the declared size).
const MAX_JSON_ENTRY_BYTES = 1024 * 1024;

// The arbiters' default work limits for one archive (verdikta-arbiter external-adapter
// utils/workBudget.js: EA_MAX_ARCHIVE_ENTRIES, EA_MAX_EXTRACTED_BYTES). An archive over them is judged
// a malformed submission without an AI call (the first outcome, DONT_FUND: a hard fail, the bond to
// the creator), so the site refuses it before the prepay. Read from the central directory: no entry
// is inflated here.
const ARBITER_MAX_ENTRIES = 2000;
const ARBITER_MAX_EXTRACTED_BYTES = 256 * 1024 * 1024;

const DEFAULT_PER_GATEWAY_TIMEOUT_MS = 15000;
const DEFAULT_TOTAL_TIMEOUT_MS = 40000;

// Same shape `createHunterSubmissionCIDArchive` (utils/archiveGenerator.js)
// produces via POST /:jobId/submit — the reference for what "conforming"
// means, quoted back to callers so they can fix their own archive.
const CONFORMING_SHAPE_EXAMPLE = {
  version: '1.0',
  name: 'submittedWork',
  primary: { filename: 'primary_query.json' },
  additional: [
    { name: 'content', type: 'utf8/file', filename: 'submission.md', description: 'The submitted work product' },
  ],
};

// The same list every server-side IPFS read uses (also /diagnose's probe).
function gatewayList() {
  return config.ipfsReadGateways;
}

function tooLargeError(bytes) {
  const err = new Error(`Archive exceeds ${MAX_ARCHIVE_BYTES} bytes${bytes ? ` (got at least ${bytes})` : ''}, the most an arbiter downloads.`);
  err.tooLarge = true;
  err.code = 'TOO_LARGE';   // as safeZip's TooLargeError, so either test recognises it
  return err;
}

// Read a fetch Response body into a Buffer, aborting once it passes maxBytes.
async function readBodyCapped(res, maxBytes) {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    try { await res.body?.cancel?.(); } catch (_) { /* ignore */ }
    throw tooLargeError(declared);
  }
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      try { await reader.cancel(); } catch (_) { /* ignore */ }
      throw tooLargeError(total);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, total);
}

/**
 * Fetch raw bytes for a CID via the configured gateways, then public ones.
 * Binary-safe (unlike routes/ipfsRoutes.js's fetchWithFallback, which reads
 * `.text()` and would corrupt a ZIP). Stops at an overall deadline so callers
 * stay inside their own client/proxy timeouts.
 *
 * Throws with `.gatewayFailure = true` when no gateway delivered the bytes in
 * time — callers must NOT treat that as "malformed". Throws with
 * `.tooLarge = true` when the archive exceeds MAX_ARCHIVE_BYTES.
 *
 * @param {string} cid
 * @param {{ perGatewayTimeoutMs?: number, totalTimeoutMs?: number, maxBytes?: number }} [opts]
 * @returns {Promise<Buffer>}
 */
async function fetchArchiveBuffer(cid, opts = {}) {
  const {
    perGatewayTimeoutMs = DEFAULT_PER_GATEWAY_TIMEOUT_MS,
    totalTimeoutMs = DEFAULT_TOTAL_TIMEOUT_MS,
    maxBytes = MAX_ARCHIVE_BYTES,
  } = opts;
  if (!BARE_CID_RE.test(String(cid))) throw new Error('not a bare IPFS CID');   // never part of a gateway URL
  const deadline = Date.now() + totalTimeoutMs;
  let lastErr = null;
  for (const gateway of gatewayList()) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      lastErr = new Error(`overall ${totalTimeoutMs}ms deadline reached`);
      break;
    }
    // When the overall deadline is nearer than the per-gateway timeout, this attempt
    // gets the rest of the budget; if it then times out, the deadline is reached.
    const attemptMs = Math.min(perGatewayTimeoutMs, remaining);
    const attemptEndsAtDeadline = attemptMs === remaining;
    try {
      const res = await fetch(`${gateway}/ipfs/${cid}`, {
        signal: AbortSignal.timeout(attemptMs),
        headers: { 'User-Agent': 'Verdikta-Bounty-Server/1.0', Accept: 'application/octet-stream, */*' },
      });
      if (!res.ok) {
        try { await res.body?.cancel?.(); } catch (_) { /* ignore */ }
        lastErr = new Error(`gateway ${gateway} -> HTTP ${res.status}`);
        continue;
      }
      const buffer = await readBodyCapped(res, maxBytes);
      logger.debug('[archiveShapeValidator] fetched archive', { cid, gateway, bytes: buffer.length });
      return buffer;
    } catch (e) {
      // Too large on one gateway is too large on all: do not download it again from the next.
      if (e && (e.tooLarge || e.code === 'TOO_LARGE')) throw e;
      lastErr = e;
      logger.debug('[archiveShapeValidator] gateway failed', { cid, gateway, error: e.message });
      if (attemptEndsAtDeadline && e && e.name === 'TimeoutError') {
        // Do not re-read the clock here: the abort timer can fire a millisecond before
        // Date.now() reaches the deadline, which would start one more (1 ms) attempt.
        lastErr = new Error(`overall ${totalTimeoutMs}ms deadline reached`);
        break;
      }
    }
  }
  const err = new Error(`Failed to fetch CID ${cid} from all gateways: ${lastErr ? lastErr.message : 'unknown error'}`);
  err.gatewayFailure = true;
  throw err;
}

// Parse a small JSON entry without inflating anything that declares itself
// larger than MAX_JSON_ENTRY_BYTES. An empty entry is reported as not-JSON
// without inflating it (it declares no content).
function readJsonEntry(entry) {
  const size = entry.header.size;
  if (size > MAX_JSON_ENTRY_BYTES) return { ok: false, reason: 'too-large', size };
  if (!size) return { ok: false, reason: 'not-json' };
  try {
    return { ok: true, value: JSON.parse(readEntry(entry, MAX_JSON_ENTRY_BYTES, { checkCrc: true }).toString('utf8')) };
  } catch (e) {
    return { ok: false, reason: 'not-json' };
  }
}

/**
 * Shape-check an in-memory archive buffer.
 * @param {Buffer} buffer
 * @returns {{ ok: true } | { ok: false, check: string, message: string }}
 */
function validateArchiveShape(buffer) {
  let zip;
  try {
    // Reads the end record first and refuses an archive that declares more entries than the
    // arbiters accept, before adm-zip builds an object per declared record (safeZip.js).
    zip = openZip(buffer, { maxEntries: ARBITER_MAX_ENTRIES });
  } catch (e) {
    if (e && (e.reason === 'too-many-entries' || e.reason === 'directory-too-large')) {
      return {
        ok: false,
        check: 'over-arbiter-limits',
        message: `The ${e.message}; arbiters accept at most ${ARBITER_MAX_ENTRIES} entries and ` +
          `${ARBITER_MAX_EXTRACTED_BYTES} bytes, and judge a larger archive malformed (DONT_FUND).`,
      };
    }
    if (e && (e.reason === 'name-too-long' || e.reason === 'too-deep')) {
      return {
        ok: false,
        check: 'over-arbiter-limits',
        message: `The ${e.message}; entry paths are limited to 1024 bytes (255 a component) and a bounded depth, ` +
          'and arbiters judge an archive past their path limits malformed (DONT_FUND).',
      };
    }
    return { ok: false, check: 'not-a-zip', message: 'Archive is not a readable ZIP file.' };
  }

  const entries = zip.getEntries();
  const declared = entries.reduce((sum, e) => sum + (Number(e.header.size) || 0), 0);
  if (entries.length > ARBITER_MAX_ENTRIES || declared > ARBITER_MAX_EXTRACTED_BYTES) {
    return {
      ok: false,
      check: 'over-arbiter-limits',
      message: `The archive has ${entries.length} entries and inflates to ${declared} bytes; arbiters accept at most ` +
        `${ARBITER_MAX_ENTRIES} entries and ${ARBITER_MAX_EXTRACTED_BYTES} bytes, and judge a larger archive malformed (DONT_FUND).`,
    };
  }

  const manifestEntry = zip.getEntry('manifest.json');
  if (!manifestEntry) {
    return { ok: false, check: 'manifest-missing', message: 'manifest.json not found at the archive root.' };
  }

  const manifestRead = readJsonEntry(manifestEntry);
  if (!manifestRead.ok && manifestRead.reason === 'too-large') {
    return {
      ok: false,
      check: 'manifest-too-large',
      message: `manifest.json is ${manifestRead.size} bytes uncompressed; the limit is ${MAX_JSON_ENTRY_BYTES}.`,
    };
  }
  if (!manifestRead.ok || !manifestRead.value || typeof manifestRead.value !== 'object') {
    return { ok: false, check: 'manifest-not-json', message: 'manifest.json is not a valid JSON object.' };
  }
  const manifest = manifestRead.value;

  if (manifest.name !== undefined && manifest.name !== 'submittedWork') {
    return {
      ok: false,
      check: 'manifest-wrong-name',
      message: `manifest.json "name" must be "submittedWork" or absent — got ${JSON.stringify(manifest.name)}.`,
    };
  }

  const primaryFilename = manifest.primary && manifest.primary.filename;
  if (!primaryFilename || typeof primaryFilename !== 'string') {
    return { ok: false, check: 'primary-missing', message: 'manifest.json is missing "primary.filename".' };
  }

  const primaryEntry = zip.getEntry(primaryFilename);
  if (!primaryEntry) {
    return {
      ok: false,
      check: 'primary-not-in-archive',
      message: `manifest.json "primary.filename" ("${primaryFilename}") is not present in the archive.`,
    };
  }

  const primaryRead = readJsonEntry(primaryEntry);
  if (!primaryRead.ok && primaryRead.reason === 'too-large') {
    return {
      ok: false,
      check: 'primary-too-large',
      message: `Primary file "${primaryFilename}" is ${primaryRead.size} bytes uncompressed; the limit is ${MAX_JSON_ENTRY_BYTES}.`,
    };
  }
  if (!primaryRead.ok) {
    return {
      ok: false,
      check: 'primary-not-json',
      message: `Primary file "${primaryFilename}" is not valid JSON — arbiters JSON-parse it directly.`,
    };
  }
  const primaryContent = primaryRead.value;

  const query = primaryContent && primaryContent.query;
  if (typeof query !== 'string' || query.length < MIN_QUERY_LEN || query.length > MAX_QUERY_LEN) {
    return {
      ok: false,
      check: 'primary-query-invalid',
      message: `Primary file's "query" must be a string between ${MIN_QUERY_LEN} and ${MAX_QUERY_LEN} characters — ` +
        (typeof query === 'string' ? `got ${query.length} characters.` : `got ${query === undefined ? 'no query field' : typeof query}.`),
    };
  }

  return { ok: true };
}

/**
 * Convenience: fetch + validate in one call. Distinguishes gateway failure
 * (network/availability — not the hunter's fault, `gatewayFailure: true`)
 * from a genuine shape failure. Never throws.
 * @param {string} cid
 * @param {{ perGatewayTimeoutMs?: number, totalTimeoutMs?: number, maxBytes?: number }} [opts]
 * @returns {Promise<{ ok: true } | { ok: false, check: string, message: string, gatewayFailure?: true }>}
 */
async function fetchAndValidateArchiveShape(cid, opts = {}) {
  if (!BARE_CID_RE.test(String(cid))) {
    return {
      ok: false,
      check: 'cid-invalid',
      message: 'hunterCid must be a bare IPFS CID: 46-100 alphanumeric characters, no path or delimiters.',
    };
  }
  let buffer;
  try {
    buffer = await fetchArchiveBuffer(cid, opts);
  } catch (e) {
    if (e && (e.tooLarge || e.code === 'TOO_LARGE')) {
      return { ok: false, check: 'archive-too-large', message: e.message };
    }
    return {
      ok: false,
      check: 'gateway-unreachable',
      message: e.message,
      gatewayFailure: true,
    };
  }
  return validateArchiveShape(buffer);
}

/**
 * The value stored as a submission record's `archiveShape`: "ok",
 * "malformed(<check>)", or "unknown" when the archive could not be fetched —
 * an unreachable gateway is never reported as malformed.
 * @param {{ ok: boolean, check?: string, gatewayFailure?: boolean }} result
 * @returns {string}
 */
function archiveShapeLabel(result) {
  if (!result || result.gatewayFailure) return 'unknown';
  return result.ok ? 'ok' : `malformed(${result.check})`;
}

module.exports = {
  ARBITER_MAX_DOWNLOAD_BYTES,
  ARBITER_MAX_ENTRIES,
  ARBITER_MAX_EXTRACTED_BYTES,
  validateArchiveShape,
  fetchArchiveBuffer,
  fetchAndValidateArchiveShape,
  archiveShapeLabel,
  CONFORMING_SHAPE_EXAMPLE,
  MAX_ARCHIVE_BYTES,
  MAX_JSON_ENTRY_BYTES,
};

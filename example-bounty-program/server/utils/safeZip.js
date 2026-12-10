/**
 * Bounded reads of untrusted archives and HTTP bodies.
 *
 * Every evaluation package (evaluationCid) and hunter archive (hunterCid) is chosen by
 * whoever calls createBounty / prepareSubmission on chain, and the server reads them on
 * its own (the sync's metadata heal) and for any API client. adm-zip's getData() first
 * allocates the entry's DECLARED size (Buffer.alloc(header.size)) and then inflates it:
 * a 1 MB zip whose manifest.json inflates to 1 GiB got this process OOM-killed. Read
 * entries through readEntry() instead: the declared size is checked, and the inflation
 * itself is capped (zlib maxOutputLength) whatever the headers claim.
 *
 * And open every such archive through openZip(), never `new AdmZip(buffer)`: adm-zip builds
 * one object per DECLARED central-directory record, so an "archive" that is only a central
 * directory (20,000 records in 1 MB, 100,000 in 4.7 MB) blocked this process for 5 to 21
 * seconds and took 180 to 720 MB of heap (review 2026-12-09, H4). openZip() reads the end
 * record first and refuses the archive before adm-zip sees it.
 */
const zlib = require('zlib');
const AdmZip = require('adm-zip');
const { crc32: admCrc32 } = require('adm-zip/util');

const crc32 = (data) => (typeof zlib.crc32 === 'function' ? zlib.crc32(data) : admCrc32(data)) >>> 0;

const DEFAULT_ENTRY_MAX_BYTES = Number(process.env.ZIP_ENTRY_MAX_BYTES) || 20 * 1024 * 1024;
const DEFAULT_BODY_MAX_BYTES = Number(process.env.IPFS_FETCH_MAX_BYTES) || 50 * 1024 * 1024;

class TooLargeError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TooLargeError';
    this.code = 'TOO_LARGE';
  }
}

// The arbiters' own limit (external adapter, evidenceBoundary maxArchiveEntries); an archive past
// it is judged malformed there, so nothing useful is lost by refusing it here.
const MAX_ZIP_ENTRIES = Number(process.env.ZIP_MAX_ENTRIES) || 2000;
const MAX_ZIP_DIRECTORY_BYTES = Number(process.env.ZIP_MAX_DIRECTORY_BYTES) || 1024 * 1024;
// Entry NAMES cost adm-zip more than their record count says (zipFile.js makeTemporaryFolders):
// for every name it builds each path prefix (`elements.slice(0, i + 1).join('/')`, quadratic in
// the name) and one more entry object per prefix that is not itself a record. One record named
// 20,000 slashes (a 20 KB archive) took 9 s and 390 MB (review 2026-12-09, second pass). So a
// name is bounded like the arbiters bound a path (1,024 bytes, 255 a component), its depth is
// bounded, and so is the depth summed over all records: at most SEGMENTS_PER_ENTRY x maxEntries
// objects are ever built, whatever the names are.
const MAX_ZIP_NAME_BYTES = 1024;
const MAX_ZIP_COMPONENT_BYTES = 255;
const MAX_ZIP_NAME_SEGMENTS = 64;
const ZIP_SEGMENTS_PER_ENTRY = 4;

const END_SIG = 0x06054b50;        // end of central directory, "PK\5\6"
const END_BYTES = 22;
const LOCATOR_SIG = 0x07064b50;    // zip64 locator, "PK\6\7"
const LOCATOR_BYTES = 20;
const ZIP64_SIG = 0x06064b50;      // zip64 end of central directory, "PK\6\6"
const ZIP64_BYTES = 56;
const RECORD_SIG = 0x02014b50;     // central directory record, "PK\1\2"
const RECORD_BYTES = 46;

/** An archive this server will not open. `reason` is one of the strings thrown below. */
class InvalidZipError extends Error {
  constructor(reason, message) {
    super(message);
    this.name = 'InvalidZipError';
    this.code = 'INVALID_ZIP';
    this.reason = reason;
  }
}

/**
 * The central directory an archive DECLARES, read from the raw bytes the way adm-zip 0.5.x finds
 * it (zipFile.js readMainHeader: backwards from the end, the classic end record first, a zip64
 * record when one sits before it), so what is checked here is what adm-zip would then act on.
 * Throws InvalidZipError('not-a-zip') when there is no end record.
 * @returns {{ entries: number, totalEntries: number, directoryBytes: number, directoryOffset: number, endOffset: number, zip64: boolean }}
 */
function readZipDirectory(buffer) {
  if (!Buffer.isBuffer(buffer)) throw new InvalidZipError('not-a-zip', 'archive is not a buffer');
  let i = buffer.length - END_BYTES;
  const max = Math.max(0, i - 0xffff);
  let n = max;
  let endOffset = -1;
  let zip64 = false;
  for (; i >= n; i--) {
    if (buffer[i] !== 0x50) continue;
    const sig = buffer.readUInt32LE(i);
    if (sig === END_SIG) { endOffset = i; zip64 = false; n = i - LOCATOR_BYTES; continue; }
    if (sig === LOCATOR_SIG) { n = max; continue; }
    if (sig === ZIP64_SIG) { endOffset = i; zip64 = true; break; }
  }
  if (endOffset < 0) throw new InvalidZipError('not-a-zip', 'archive has no end-of-central-directory record');
  const big = (at) => {
    const v = buffer.readBigUInt64LE(at);
    // Past 2^53 a count or offset is nonsense for a buffer; keep it a number that fails every limit.
    return v > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(v);
  };
  if (zip64) {
    if (endOffset + ZIP64_BYTES > buffer.length) throw new InvalidZipError('inconsistent', 'archive has a truncated zip64 end record');
    return {
      entries: big(endOffset + 24), totalEntries: big(endOffset + 32),
      directoryBytes: big(endOffset + 40), directoryOffset: big(endOffset + 48), endOffset, zip64,
    };
  }
  return {
    entries: buffer.readUInt16LE(endOffset + 8), totalEntries: buffer.readUInt16LE(endOffset + 10),
    directoryBytes: buffer.readUInt32LE(endOffset + 12), directoryOffset: buffer.readUInt32LE(endOffset + 16), endOffset, zip64,
  };
}

/**
 * Refuse, from the raw bytes and before adm-zip is constructed, an archive that declares more
 * than `maxEntries` records or a central directory over `maxDirectoryBytes`, or whose declared
 * counts do not match the bytes present (a directory that runs past the end record, fewer bytes
 * than the count needs, or records that are not records), or a record whose name is longer or
 * deeper than the limits above ('name-too-long', 'too-deep'; `maxTotalSegments` bounds the path
 * segments of all names together, by default 4 per allowed entry). Costs one pass over at most
 * `maxDirectoryBytes` of records. Returns readZipDirectory()'s result.
 */
function assertZipDirectory(buffer, { maxEntries = MAX_ZIP_ENTRIES, maxDirectoryBytes = MAX_ZIP_DIRECTORY_BYTES, maxTotalSegments } = {}) {
  const segmentLimit = Number.isFinite(maxTotalSegments) ? maxTotalSegments : ZIP_SEGMENTS_PER_ENTRY * maxEntries;
  const d = readZipDirectory(buffer);
  const declared = Math.max(d.entries, d.totalEntries);
  if (declared > maxEntries) {
    throw new InvalidZipError('too-many-entries', `archive declares ${declared} entries (limit ${maxEntries})`);
  }
  if (d.directoryBytes > maxDirectoryBytes) {
    throw new InvalidZipError('directory-too-large', `archive declares a ${d.directoryBytes}-byte central directory (limit ${maxDirectoryBytes})`);
  }
  if (d.entries !== d.totalEntries) {
    throw new InvalidZipError('inconsistent', 'archive is one part of a multi-part archive, or its entry counts disagree');
  }
  const end = d.directoryOffset + d.directoryBytes;
  if (end > d.endOffset || d.entries * RECORD_BYTES > d.directoryBytes) {
    throw new InvalidZipError('inconsistent', `archive declares ${d.entries} entries in a ${d.directoryBytes}-byte central directory at ${d.directoryOffset}, which its ${buffer.length} bytes do not hold`);
  }
  let at = d.directoryOffset;
  let totalSegments = 0;
  for (let k = 0; k < d.entries; k++) {
    if (at + RECORD_BYTES > end || buffer.readUInt32LE(at) !== RECORD_SIG) {
      throw new InvalidZipError('inconsistent', `archive declares ${d.entries} entries but its central directory holds ${k}`);
    }
    const nameBytes = buffer.readUInt16LE(at + 28);
    const nameStart = at + RECORD_BYTES;
    if (nameBytes > MAX_ZIP_NAME_BYTES) {
      throw new InvalidZipError('name-too-long', `archive entry ${k} has a ${nameBytes}-byte name (limit ${MAX_ZIP_NAME_BYTES})`);
    }
    if (nameStart + nameBytes > end) {
      throw new InvalidZipError('inconsistent', 'archive has a central directory record that runs past the directory');
    }
    // Segments as adm-zip will split them: on every '/' byte, empty ones included ("a//b" is three).
    let segments = 1;
    let component = 0;
    for (let i = nameStart; i < nameStart + nameBytes; i++) {
      if (buffer[i] === 0x2f) { segments++; component = 0; continue; }
      if (++component > MAX_ZIP_COMPONENT_BYTES) {
        throw new InvalidZipError('name-too-long', `archive entry ${k} has a path component over ${MAX_ZIP_COMPONENT_BYTES} bytes`);
      }
    }
    if (segments > MAX_ZIP_NAME_SEGMENTS) {
      throw new InvalidZipError('too-deep', `archive entry ${k} is ${segments} path segments deep (limit ${MAX_ZIP_NAME_SEGMENTS})`);
    }
    totalSegments += segments;
    if (totalSegments > segmentLimit) {
      throw new InvalidZipError('too-deep', `archive entry names hold over ${segmentLimit} path segments together`);
    }
    // adm-zip keeps its entries in a plain object keyed by name: this key would replace the
    // object's prototype with the entry, and getEntry('header') and the like would answer.
    if (nameBytes === 9 && buffer.toString('latin1', nameStart, nameStart + 9) === '__proto__') {
      throw new InvalidZipError('inconsistent', 'archive has an entry named __proto__');
    }
    at = nameStart + nameBytes + buffer.readUInt16LE(at + 30) + buffer.readUInt16LE(at + 32);
  }
  if (at > end) throw new InvalidZipError('inconsistent', 'archive has a central directory record that runs past the directory');
  return d;
}

// CIDs whose bytes were refused, so a route any anonymous client can call does not fetch and
// read the same bad package again on every request. Kept for a while, not for good: the bytes a
// gateway returned for a CID are not always the CID's bytes.
const BAD_ZIP_TTL_MS = Number(process.env.BAD_ZIP_TTL_MS) || 10 * 60 * 1000;
const BAD_ZIP_MAX = 1000;
const badZips = new Map();   // cid -> { reason, message, until }

function rememberBadZip(cid, error) {
  const key = typeof cid === 'string' ? cid.trim() : '';
  if (!key || key.length > 200 || !(error instanceof InvalidZipError)) return;
  badZips.delete(key);
  if (badZips.size >= BAD_ZIP_MAX) badZips.delete(badZips.keys().next().value);
  badZips.set(key, { reason: error.reason, message: error.message, until: Date.now() + BAD_ZIP_TTL_MS });
}

/** The InvalidZipError recorded for this CID a short while ago, or null. */
function knownBadZip(cid) {
  const key = typeof cid === 'string' ? cid.trim() : '';
  const hit = key ? badZips.get(key) : null;
  if (!hit) return null;
  if (hit.until <= Date.now()) { badZips.delete(key); return null; }
  return new InvalidZipError(hit.reason, hit.message);
}

/** Throw the InvalidZipError recorded for this CID, if any: call it before fetching the CID. */
function assertNotKnownBadZip(cid) {
  const error = knownBadZip(cid);
  if (error) throw error;
}

function clearBadZips() { badZips.clear(); }

/**
 * The only way this server opens an archive it did not build: an AdmZip over `buffer` with its
 * entries read, after assertZipDirectory(). Throws InvalidZipError (never adm-zip's own errors)
 * for anything it will not open; pass `cid` to have the refusal remembered (knownBadZip).
 * @param {Buffer} buffer
 * @param {{ cid?: string, maxEntries?: number, maxDirectoryBytes?: number }} [options]
 */
function openZip(buffer, options = {}) {
  const { cid, ...limits } = options || {};
  try {
    const bytes = Buffer.isBuffer(buffer) ? buffer
      : (buffer instanceof Uint8Array || buffer instanceof ArrayBuffer) ? Buffer.from(buffer) : null;
    if (!bytes) throw new InvalidZipError('not-a-zip', 'archive is not a buffer');
    assertZipDirectory(bytes, limits);
    let zip;
    try {
      zip = new AdmZip(bytes);
      zip.getEntries();
    } catch (e) {
      throw new InvalidZipError('not-a-zip', `archive is not a readable ZIP file: ${e && e.message ? e.message : e}`);
    }
    return zip;
  } catch (e) {
    if (cid) rememberBadZip(cid, e);
    throw e;
  }
}

/**
 * The entry's bytes, at most maxBytes of them; throws TooLargeError past that. The cap holds
 * whatever the entry declares: adm-zip's own getData() caps the inflation only when the declared
 * size is above 0, so an entry declaring 0 bytes inflates there without limit.
 * `checkCrc: true` also compares the bytes with the CRC-32 the central directory records, as
 * getData() did (it throws on a mismatch).
 */
function readEntry(entry, maxBytes = DEFAULT_ENTRY_MAX_BYTES, { checkCrc = false } = {}) {
  const data = readEntryBytes(entry, maxBytes);
  if (checkCrc && entry && !entry.isDirectory && data.length && crc32(data) !== (Number(entry.header && entry.header.crc) >>> 0)) {
    throw new Error(`zip entry ${entry.entryName} does not match its CRC-32`);
  }
  return data;
}

function readEntryBytes(entry, maxBytes) {
  if (!entry || entry.isDirectory) return Buffer.alloc(0);
  if (typeof entry.getCompressedData !== 'function') throw new Error('not a zip entry');
  const h = entry.header || {};
  if (h.encrypted) throw new Error(`zip entry ${entry.entryName} is encrypted`);
  if (Number(h.size) > maxBytes) {
    throw new TooLargeError(`zip entry ${entry.entryName} declares ${h.size} bytes (limit ${maxBytes})`);
  }
  const raw = entry.getCompressedData();
  if (h.method === 0) {
    if (raw.length > maxBytes) throw new TooLargeError(`zip entry ${entry.entryName} is over ${maxBytes} bytes`);
    return raw;
  }
  if (h.method === 8) {
    if (!raw.length) return Buffer.alloc(0);
    try {
      return zlib.inflateRawSync(raw, { maxOutputLength: maxBytes });
    } catch (e) {
      if (e && (e.code === 'ERR_BUFFER_TOO_LARGE' || e instanceof RangeError)) {
        throw new TooLargeError(`zip entry ${entry.entryName} inflates past ${maxBytes} bytes`);
      }
      throw e;
    }
  }
  throw new Error(`zip entry ${entry.entryName} uses unsupported compression method ${h.method}`);
}

/** readEntry() as UTF-8 text. */
function readEntryText(entry, maxBytes = DEFAULT_ENTRY_MAX_BYTES) {
  return readEntry(entry, maxBytes).toString('utf8');
}

/**
 * A fetch Response body as a Buffer, refusing more than maxBytes (Content-Length first,
 * then while streaming), so a huge CID cannot fill the heap.
 */
async function readBodyCapped(response, maxBytes = DEFAULT_BODY_MAX_BYTES) {
  const declared = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    try { await response.body?.cancel?.(); } catch { /* ignore */ }
    throw new TooLargeError(`response declares ${declared} bytes (limit ${maxBytes})`);
  }
  if (!response.body || typeof response.body.getReader !== 'function') {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.length > maxBytes) throw new TooLargeError(`response exceeds ${maxBytes} bytes`);
    return buf;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      try { await reader.cancel(); } catch { /* ignore */ }
      throw new TooLargeError(`response exceeds ${maxBytes} bytes`);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, total);
}

module.exports = {
  openZip,
  assertZipDirectory,
  readZipDirectory,
  knownBadZip,
  assertNotKnownBadZip,
  rememberBadZip,
  clearBadZips,
  InvalidZipError,
  MAX_ZIP_ENTRIES,
  MAX_ZIP_DIRECTORY_BYTES,
  MAX_ZIP_NAME_BYTES,
  MAX_ZIP_NAME_SEGMENTS,
  readEntry,
  readEntryText,
  readBodyCapped,
  TooLargeError,
  DEFAULT_ENTRY_MAX_BYTES,
  DEFAULT_BODY_MAX_BYTES,
};

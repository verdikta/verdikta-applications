// What GET /api/fetch/:cid and POST /api/upload decide, kept out of server.js so it can be tested without a
// listening server (review 2026-12-09).
//
// - A fetch names its limits: the body is held to FETCH_MAX_BYTES while it streams and the whole call to the
//   client's maxFetchMs, both the ones @verdikta/common's IPFSClient enforces.
// - A refusal the client makes on purpose has a status of its own: 413 for IPFS_TOO_LARGE, 422 for
//   IPFS_UNVERIFIABLE, 502 for IPFS_CONTENT_MISMATCH. They used to be 500s a browser retried.
// - Only bytes that were checked against the CID are served as cacheable for a year. In best-effort mode the
//   client may return a body no gateway could prove; that one is `no-store`, so one wrong gateway answer is not
//   kept by every cache between here and the browser.
const { AsyncLocalStorage } = require('node:async_hooks');
const fs = require('node:fs');
const path = require('node:path');
const fsp = fs.promises;
const { IPFSClient } = require('@verdikta/common');

const MiB = 1024 * 1024;
// A query package is a ZIP of at most 50 MiB (the upload limit below); nothing this route serves is larger.
const FETCH_MAX_BYTES = 50 * MiB;
const FETCH_TIMEOUT_MS = 30_000; // one gateway request
const FETCH_BUDGET_MS = 120_000; // one /api/fetch call, across gateways and retries
const UPLOAD_MAX_BYTES = 50 * MiB;

const CACHE_VERIFIED = 'public, max-age=31536000, immutable';
const CACHE_UNVERIFIED = 'no-store';

const sweepResult = new AsyncLocalStorage();

/**
 * IPFSClient that also says whether the bytes it returned were checked against the CID. fetchFromIPFS answers a
 * Buffer alone; the sweep underneath knows (`verified`), and this records it for the call in flight.
 */
class TrackingIPFSClient extends IPFSClient {
  async _runSweep(args) {
    const result = await super._runSweep(args);
    const store = sweepResult.getStore();
    if (store && result && result.ok) store.verified = result.verified === true;
    return result;
  }

  /** @returns {Promise<{data: Buffer, verified: boolean}>} verified is false unless the sweep said true */
  async fetchWithProof(cid, options = {}) {
    const store = { verified: false };
    const data = await sweepResult.run(store, () => this.fetchFromIPFS(cid, options));
    return { data, verified: store.verified === true };
  }
}

function createIpfsClient(config, logger) {
  return new TrackingIPFSClient({ timeout: FETCH_TIMEOUT_MS, maxFetchMs: FETCH_BUDGET_MS, maxBytes: FETCH_MAX_BYTES, ...config }, logger);
}

/** Response headers for a fetched body. */
function fetchHeaders({ length, verified, extra = {} }) {
  return {
    'Content-Type': 'application/octet-stream',
    'Content-Length': length,
    'Access-Control-Allow-Origin': '*',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': verified ? CACHE_VERIFIED : CACHE_UNVERIFIED,
    'X-IPFS-Verified': verified ? 'true' : 'false',
    ...extra,
  };
}

/** The status and body for a failed fetch. `details` is fixed text for the client's own refusals. */
function fetchFailure(error) {
  const code = error && error.code;
  const message = String((error && error.message) || 'Unknown error');
  if (code === 'IPFS_TOO_LARGE') {
    return { status: 413, body: { error: 'Content too large', code, details: `The content is larger than this server fetches (${FETCH_MAX_BYTES} bytes).` } };
  }
  if (code === 'IPFS_UNVERIFIABLE') {
    return { status: 422, body: { error: 'Content cannot be verified', code, details: 'The bytes a gateway served cannot be checked against this CID.' } };
  }
  if (code === 'IPFS_CONTENT_MISMATCH') {
    return { status: 502, body: { error: 'Gateway served other content', code, details: 'Every gateway that answered served bytes that are not this CID.' } };
  }
  if (message.includes('not found') || message.includes('404')) {
    return { status: 404, body: { error: 'CID not found', details: message } };
  }
  if (message.includes('timeout') || message.includes('timed out') || message.includes('budget exhausted') || message.includes('aborted')) {
    return { status: 504, body: { error: 'Request timeout', details: message } };
  }
  return { status: 500, body: { error: 'Failed to fetch from IPFS', details: message } };
}

/**
 * A multer storage engine that writes each file under `destination` and keeps, on the request, the path and the
 * write stream of every file it opened (`req.uploadWrites`), finished or not. multer's own disk storage tells
 * nobody about a file until it is complete, so a request that ran out of time left its partial file behind.
 * @param {{destination: string, filename: (req: object, file: object) => string}} o
 */
function trackedDiskStorage({ destination, filename }) {
  return {
    _handleFile(req, file, cb) {
      let finalPath;
      try {
        // the name is built from the client's file name, which must not leave the folder
        finalPath = path.join(destination, String(filename(req, file)).replace(/[/\\\u0000]/g, '_').slice(0, 200));
      } catch (err) {
        cb(err);
        return;
      }
      const stream = fs.createWriteStream(finalPath, { flags: 'wx', mode: 0o600 });
      (req.uploadWrites ||= []).push({ path: finalPath, stream });
      file.stream.pipe(stream);
      stream.on('error', cb);
      stream.on('finish', () => cb(null, { destination, filename: path.basename(finalPath), path: finalPath, size: stream.bytesWritten }));
    },
    _removeFile(req, file, cb) {
      const p = file.path;
      delete file.destination;
      delete file.filename;
      delete file.path;
      fs.unlink(p, cb);
    },
  };
}

/** Closes and removes every file this request wrote, complete or partial. Never throws. */
async function removeUploads(req, unlink = (p) => fsp.unlink(p)) {
  const paths = new Set();
  for (const w of req.uploadWrites || []) {
    paths.add(w.path);
    if (w.stream && !w.stream.destroyed) w.stream.destroy();
  }
  if (req.file && req.file.path) paths.add(req.file.path);
  await Promise.all([...paths].map((p) => Promise.resolve().then(() => unlink(p)).catch(() => {})));
  return [...paths];
}

/**
 * Runs multer's `upload(req, res, cb)` under a time limit. On a timeout multer is still writing and req.file is
 * not set, so the old cleanup (which unlinked req.file.path) left the partial file in tmp/ until the next start.
 * Here a timeout stops the read, closes the partial file and removes it; so does an error.
 * @returns {Promise<object|undefined>} req.file
 * @throws an Error with code UPLOAD_TIMEOUT, or multer's own
 */
function receiveUpload({ upload, req, res, timeoutMs, unlink }) {
  return new Promise((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      const error = new Error('Upload timeout');
      error.code = 'UPLOAD_TIMEOUT';
      if (typeof req.unpipe === 'function') req.unpipe();
      removeUploads(req, unlink).finally(() => reject(error));
    }, timeoutMs);
    upload(req, res, (err) => {
      if (done) {
        // multer ended after the timeout: whatever it wrote is nobody's now
        removeUploads(req, unlink);
        return;
      }
      done = true;
      clearTimeout(timer);
      if (err) removeUploads(req, unlink).finally(() => reject(err));
      else resolve(req.file);
    });
  });
}

module.exports = {
  CACHE_UNVERIFIED,
  CACHE_VERIFIED,
  FETCH_BUDGET_MS,
  FETCH_MAX_BYTES,
  FETCH_TIMEOUT_MS,
  TrackingIPFSClient,
  UPLOAD_MAX_BYTES,
  createIpfsClient,
  fetchFailure,
  fetchHeaders,
  receiveUpload,
  removeUploads,
  trackedDiskStorage,
};

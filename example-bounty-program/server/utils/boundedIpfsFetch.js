/**
 * The server's one way to read a CID through @verdikta/common's IPFS client: bounded while it
 * downloads, cached by CID, and never fetched twice at once.
 *
 * Any CID an on-chain bounty or submission names is fetched on request, by anonymous routes too.
 * Three things used to add up (review 2026-12-09): the size check ran AFTER the download (common
 * read up to its own 64 MiB default), a route gave up after 20 s while common went on for 60 s
 * holding what it had read, and every request for the same slow CID started its own download.
 * Here the byte cap is given to common, which stops reading at it (per call: `maxBytes`, an option
 * of fetchFromIPFS since 1.10.0-beacon.1); requests for a CID already being fetched wait on that
 * one fetch; and the client is constructed with a total fetch budget near the routes' own timeout
 * (server.js: maxFetchMs). Common has no per-call abort, so a route that times out cannot stop a
 * fetch; the budget and the per-gateway timeout bound how long it goes on.
 */
const { DEFAULT_BODY_MAX_BYTES } = require('./safeZip');

const IPFS_CACHE_MAX = 256;
// Bytes, not only entries: 256 large CIDs used to pin gigabytes here. Big buffers are not cached.
const IPFS_CACHE_MAX_BYTES = 64 * 1024 * 1024;
const IPFS_CACHE_ENTRY_MAX_BYTES = 2 * 1024 * 1024;

function tooLarge(key, size, limit) {
  const error = new Error(`IPFS content for ${key.slice(0, 80)} is ${size} bytes (limit ${limit})`);
  error.code = 'IPFS_TOO_LARGE';
  return error;
}

/**
 * Replace `ipfsClient.fetchFromIPFS` with the bounded, cached one: `fetchFromIPFS(cid, { maxBytes })`.
 * `maxBytes` defaults to (and is never more than) `options.maxBytes`.
 */
function boundFetchFromIPFS(ipfsClient, options = {}) {
  const hardMax = options.maxBytes || DEFAULT_BODY_MAX_BYTES;
  const cacheMax = options.cacheMax || IPFS_CACHE_MAX;
  const cacheMaxBytes = options.cacheMaxBytes || IPFS_CACHE_MAX_BYTES;
  const cacheEntryMaxBytes = options.cacheEntryMaxBytes || IPFS_CACHE_ENTRY_MAX_BYTES;
  const original = ipfsClient.fetchFromIPFS.bind(ipfsClient);
  const cache = new Map();      // cid -> Buffer (LRU by insertion order)
  const inFlight = new Map();   // `${cid}|${cap}` -> Promise<Buffer>
  let cacheBytes = 0;

  ipfsClient.fetchFromIPFS = async function fetchFromIPFSBounded(cid, callOptions = {}) {
    const key = String(cid).trim();
    const asked = Number(callOptions && callOptions.maxBytes);
    const cap = Number.isFinite(asked) && asked > 0 ? Math.min(Math.floor(asked), hardMax) : hardMax;
    if (cache.has(key)) {
      const buf = cache.get(key);
      cache.delete(key);
      cache.set(key, buf);   // refresh recency
      if (buf.length > cap) throw tooLarge(key, buf.length, cap);
      return buf;
    }
    const flightKey = `${key}|${cap}`;
    if (inFlight.has(flightKey)) return inFlight.get(flightKey);
    const flight = (async () => {
      const buf = await original(cid, { ...(callOptions || {}), maxBytes: cap });
      const size = buf?.length || 0;
      // Common enforces the cap while streaming; this holds for a client (or test double) that does not.
      if (size > cap) throw tooLarge(key, size, cap);
      if (size > cacheEntryMaxBytes) return buf;
      if (!cache.has(key)) {
        cache.set(key, buf);
        cacheBytes += size;
      }
      while (cache.size > cacheMax || cacheBytes > cacheMaxBytes) {
        const oldest = cache.keys().next().value;
        if (oldest === undefined) break;
        cacheBytes -= cache.get(oldest)?.length || 0;
        cache.delete(oldest);
      }
      return buf;
    })();
    inFlight.set(flightKey, flight);
    try {
      return await flight;
    } finally {
      inFlight.delete(flightKey);
    }
  };
  return ipfsClient;
}

module.exports = { boundFetchFromIPFS, IPFS_CACHE_MAX, IPFS_CACHE_MAX_BYTES, IPFS_CACHE_ENTRY_MAX_BYTES };

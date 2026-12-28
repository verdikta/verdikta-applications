// Pinning to IPFS from the scripts themselves, for a creation or a submission sent with the website unreachable
// (VERDIKTA_DIRECT=1). The website pins on its operator's account; here the pin goes to a target the owner names:
//   VERDIKTA_PIN_BACKEND   kubo (your own IPFS node's HTTP API), filebase or pinata
//   VERDIKTA_PIN_URL       the API's origin (kubo needs it; the other two have a default)
//   VERDIKTA_PIN_TOKEN     the service's token, from a secret store, or
//   VERDIKTA_PIN_TOKEN_FILE  a mode-600 file outside the skill that holds it (never the configuration .env)
//   VERDIKTA_IPFS_GATEWAY  a gateway origin: every pin is read back through it before anything is signed
// A pin makes the bytes public, and they stay available only while the account keeps them: a bounty whose evaluation
// package is unpinned can no longer be judged. The token is never printed, and a service's answer is never quoted.
import { createHash } from 'node:crypto';
import { readSecretFile } from './_secret.js';

export const PIN_TOKEN_ENV = 'VERDIKTA_PIN_TOKEN';
export const PIN_TOKEN_FILE_ENV = 'VERDIKTA_PIN_TOKEN_FILE';
const DEFAULT_URLS = Object.freeze({ filebase: 'https://rpc.filebase.io', pinata: 'https://api.pinata.cloud' });
const PIN_TIMEOUT_MS = 120_000;

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
function base32(bytes) {
  let out = '', bits = 0, value = 0;
  for (const byte of bytes) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { out += ALPHABET[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}
/** The CID of bytes stored as one raw block (CIDv1, raw, sha2-256): what kubo and filebase answer with raw leaves. */
export function rawCid(bytes) {
  return `b${base32(Buffer.concat([Buffer.from([0x01, 0x55, 0x12, 0x20]), createHash('sha256').update(bytes).digest()]))}`;
}
export const isRawSha256Cid = (cid) => typeof cid === 'string' && /^bafkrei[a-z2-7]{52}$/.test(cid);
/** A CID the escrow stores (letters and digits, its length bounds) and bindCreation accepts. */
export const isStorableCid = (cid) => typeof cid === 'string' && /^[A-Za-z0-9]{46,100}$/.test(cid);

/** The gateway a direct run reads IPFS through (VERDIKTA_IPFS_GATEWAY), or a refusal. */
export function gatewayFromEnv(env = process.env) {
  const gateway = env.VERDIKTA_IPFS_GATEWAY;
  if (!gateway || !/^https?:\/\//.test(gateway)) throw new Error('Direct mode reads IPFS itself (a bounty\'s evaluation package, and every pin back before it signs): set VERDIKTA_IPFS_GATEWAY to an IPFS gateway origin');
  return gateway;
}

/** Bytes under a CID, through the gateway, up to `maxBytes`; a refusal says only what failed. */
export async function fetchFromGateway(cid, { gateway, fetch: fetchImpl = globalThis.fetch, maxBytes = 8 * 1024 * 1024, timeoutMs = 60_000 }) {
  if (!isStorableCid(cid)) throw new Error('Not a CID that can be fetched');
  let res;
  try { res = await fetchImpl(new URL(`/ipfs/${cid}`, gateway), { redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) }); }
  catch { throw new Error(`The gateway could not be reached for ${cid}`); }
  if (!res.ok) throw new Error(`The gateway answered HTTP ${res.status} for ${cid}`);
  const chunks = []; let size = 0;
  for await (const chunk of res.body) { size += chunk.length; if (size > maxBytes) throw new Error(`${cid} is larger than ${maxBytes} bytes`); chunks.push(Buffer.from(chunk)); }
  return Buffer.concat(chunks);
}

/** The pin target from the environment, or a refusal that says what is missing. The token is read, never printed. */
export function pinConfigFromEnv(env = process.env) {
  const backend = env.VERDIKTA_PIN_BACKEND;
  if (!['kubo', 'filebase', 'pinata'].includes(backend)) throw new Error('Direct mode pins from this machine: set VERDIKTA_PIN_BACKEND to kubo, filebase or pinata (references/onboarding.md, "Direct mode: creating and submitting")');
  const url = env.VERDIKTA_PIN_URL || DEFAULT_URLS[backend];
  if (!url) throw new Error('VERDIKTA_PIN_BACKEND=kubo needs VERDIKTA_PIN_URL, the origin of your IPFS node\'s HTTP API');
  if (!/^https?:\/\//.test(url)) throw new Error('VERDIKTA_PIN_URL must be an http(s) origin');
  const gateway = gatewayFromEnv(env);
  let token = env[PIN_TOKEN_ENV] || null;
  if (!token && env[PIN_TOKEN_FILE_ENV]) token = readSecretFile(env[PIN_TOKEN_FILE_ENV], { env: PIN_TOKEN_FILE_ENV, what: 'a token file', maxBytes: 8192 });
  if (!token && backend !== 'kubo') throw new Error(`${backend} needs a token: ${PIN_TOKEN_ENV} from a secret store, or ${PIN_TOKEN_FILE_ENV} naming a mode-600 file outside the skill`);
  return { backend, url, token, gateway };
}

async function postFile({ fetchImpl, url, form, token, backend }) {
  let res;
  try {
    res = await fetchImpl(url, { method: 'POST', body: form, headers: token ? { authorization: `Bearer ${token}` } : {}, redirect: 'error', signal: AbortSignal.timeout(PIN_TIMEOUT_MS) });
  } catch { throw new Error(`Pin failed: ${backend} could not be reached`); }
  // Read but never quoted: a service may echo the request's credential in an error.
  const text = await res.text().catch(() => '');
  if (!res.ok) throw new Error(`Pin failed: ${backend} answered HTTP ${res.status}`);
  return text;
}

/** @returns {{ backend: string, pin(bytes: Buffer, name: string): Promise<string> }} */
export function createPinner({ backend, url, token = null }, { fetch: fetchImpl = globalThis.fetch } = {}) {
  const formOf = (bytes, name) => { const form = new FormData(); form.append('file', new Blob([bytes], { type: 'application/octet-stream' }), name); return form; };
  if (backend === 'pinata') {
    return { backend, async pin(bytes, name) {
      const form = formOf(bytes, name);
      form.append('pinataOptions', JSON.stringify({ cidVersion: 1 }));
      form.append('pinataMetadata', JSON.stringify({ name }));
      const text = await postFile({ fetchImpl, url: new URL('/pinning/pinFileToIPFS', url), form, token, backend });
      try { return JSON.parse(text)?.IpfsHash; } catch { throw new Error('Pin failed: pinata answered something other than JSON'); }
    } };
  }
  const endpoint = new URL('/api/v0/add', url);
  for (const [k, v] of Object.entries({ pin: 'true', 'cid-version': '1', 'raw-leaves': 'true', hash: 'sha2-256', quieter: 'true' })) endpoint.searchParams.set(k, v);
  return { backend, async pin(bytes, name) {
    const text = await postFile({ fetchImpl, url: endpoint, form: formOf(bytes, name), token, backend });
    try { return JSON.parse(text.trim().split('\n').filter(Boolean).pop())?.Hash; } catch { throw new Error(`Pin failed: ${backend} answered something other than JSON`); }
  } };
}

/**
 * Pins bytes and proves the pin before anything depends on it: the CID is one the escrow can store, a raw CID is the
 * one these bytes hash to, and the bytes come back through the gateway unchanged (tried for up to `readBackMs`, since
 * a gateway can take a moment to find a new pin).
 * @returns {Promise<string>} the CID
 */
export async function pinVerified(pinner, bytes, name, { gateway, fetch: fetchImpl = globalThis.fetch, readBackMs = 120_000, pollMs = 3000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now } = {}) {
  const cid = await pinner.pin(bytes, name);
  if (!isStorableCid(cid)) throw new Error('Pin failed: the pin target answered no CID the escrow can store');
  if (isRawSha256Cid(cid) && cid !== rawCid(bytes)) throw new Error(`Pin failed: the pin target answered ${cid}, which is not the CID of the bytes sent`);
  const want = createHash('sha256').update(bytes).digest('hex');
  const until = now() + readBackMs;
  for (;;) {
    let got = null;
    try {
      const res = await fetchImpl(new URL(`/ipfs/${cid}`, gateway), { redirect: 'follow', signal: AbortSignal.timeout(Math.max(1000, Math.min(readBackMs, 60_000))) });
      if (res.ok) {
        const chunks = []; let size = 0;
        for await (const chunk of res.body) { size += chunk.length; if (size > bytes.length + 1024) throw Object.assign(new Error('too large'), { final: true }); chunks.push(Buffer.from(chunk)); }
        got = Buffer.concat(chunks);
      }
    } catch (error) { if (error.final) throw new Error(`Pin failed: the gateway serves other bytes under ${cid}`); }
    if (got) {
      if (createHash('sha256').update(got).digest('hex') !== want) throw new Error(`Pin failed: the gateway serves other bytes under ${cid}`);
      return cid;
    }
    if (now() >= until) throw new Error(`Pin not readable: ${cid} did not come back through the gateway in ${Math.round(readBackMs / 1000)} s. Nothing was signed. Check that the pin target is reachable from the public network, then run again.`);
    await sleep(pollMs);
  }
}

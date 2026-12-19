// The site's API as the maker's verbs call it (node P50; server/src/app.js), and the wallet's sign-in.
//
// Two rules hold every call that leads to a signature. The site's GET /api/status must name the chain and the
// contract this tool is set to, before anything is signed: a site of another deployment is refused. And the wallet
// never signs text a site hands it. The tool builds the sign-in message itself, with the shared package's
// authMessageText, from the action and the resource it means, its own address, and the challenge's nonce and times
// once each is in its form and the times are those of a challenge made now. It signs its own text, and only if the
// site's text is the same, byte for byte: a challenge that says anything else is refused, and nothing is signed.
//
// No error relays what a site answered beyond a code in the form the server writes codes in.
import { getAddress, isAddress } from 'ethers';
import { authMessageText } from '@verdikta/stake-attestation-shared/auth-message';

import { within } from '../context.js';
import { fail, ToolError } from '../errors.js';

/** The public site the guide names (client/public/agents.txt): the default of --site and VERDIKTA_SITE_URL. */
export const DEFAULT_SITE_URL = 'https://verifiers.verdikta.org';

/** Every route the maker's verbs call, as the server declares them; test/maker.shapes.test.js holds each to it. */
export const SITE_ROUTES = Object.freeze({
  status: 'GET /api/status',
  challenge: 'POST /api/listings/challenge',
  submit: 'POST /api/listings',
  view: 'GET /api/listings/:id',
  scanChallenge: 'POST /api/listings/:id/scan/challenge',
  scan: 'POST /api/listings/:id/scan',
  // node P52: a dispute's statement, pinned by the site for the claim's listing's maker
  statementChallenge: 'POST /api/claims/:id/dispute-statement/challenge',
  statement: 'POST /api/claims/:id/dispute-statement',
});

/**
 * The site's address, checked. It gets a signed sign-in and answers the maker's scan, so it is https, or http on this
 * machine, with no credentials, query or fragment; the CLI and the library both take it through here.
 */
export function siteUrl(value) {
  let url = null;
  try {
    url = new URL(value ?? DEFAULT_SITE_URL);
  } catch { /* below */ }
  const local = url !== null && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url === null || url.username || url.password || url.search || url.hash || !(url.protocol === 'https:' || (url.protocol === 'http:' && local))) throw fail('USAGE', 'the site is an https URL, or http on this machine: --site or VERDIKTA_SITE_URL');
  return url.href.replace(/\/+$/, '');
}

export const CALL_TIMEOUT_MS = 60_000;
/**
 * The most of one answer this tool reads, of any route: a listing's ready view, with its report and its arguments, and
 * a baseline scan's document are the largest, and far below it. An answer past it is no answer of the site's: its
 * reading stops there, and nothing of it is kept or parsed, so no site can make the tool hold more than this.
 */
export const RESPONSE_MAX_BYTES = 16 * 1024 * 1024;
const CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
const NONCE = /^[0-9a-f]{32}$/;
const TIME = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/;
/** A challenge lives five minutes on the site as it ships; one that claims more than an hour is not one of its. */
const MAX_LIFETIME_MS = 3600_000;
/** How far this machine's clock may be behind the site's. */
const MAX_CLOCK_SKEW_MS = 300_000;

/** A code the site answered, if it has the form of one; else `otherwise`. Never the site's free text. */
export const codeOf = (value, otherwise = 'UNNAMED') => (typeof value === 'string' && CODE.test(value) ? value : otherwise);

/** The body of an answer, read to RESPONSE_MAX_BYTES and no further; null past it. The read is stopped there. */
async function cappedBody(res) {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > RESPONSE_MAX_BYTES) {
    await res.body?.cancel?.().catch(() => {});
    return null;
  }
  if (!res.body) return Buffer.alloc(0);
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > RESPONSE_MAX_BYTES) return null; // leaving the loop cancels the stream
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

/**
 * One call. The answer's status and its JSON come back whatever the status, for the caller to read; a site that
 * cannot be reached, is over its time (`timedOut` on the error), fails (5xx), answers more than RESPONSE_MAX_BYTES or
 * answers a 2xx or 3xx with no JSON object is SITE_UNAVAILABLE. A 4xx with no JSON object is a page of the web server
 * in front of the site: a no that passed nothing on, for the caller to read as it reads the site's, with no code.
 * @param {keyof typeof SITE_ROUTES} name @param {{ id?: string, body?: object, timeoutMs?: number }} [o]
 * @returns {Promise<{ status: number, json: object }>}
 */
export async function siteCall(ctx, name, { id, body, timeoutMs = CALL_TIMEOUT_MS } = {}) {
  const [method, route] = SITE_ROUTES[name].split(' ');
  const url = `${ctx.site}${route.replace(':id', encodeURIComponent(id ?? ''))}`;
  // a call that is over its time is stopped, not left to finish behind a run that has gone on
  const stop = new AbortController();
  try {
    return await within((async () => {
      const res = await ctx.fetch(url, {
        method,
        cache: 'no-store',
        redirect: 'error',
        signal: stop.signal,
        ...(method === 'POST' ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) } : {}),
      });
      // the body may be no JSON at all: a page of the web server in front of the site, whose status is still its answer
      const bytes = await cappedBody(res);
      if (bytes === null) throw fail('SITE_UNAVAILABLE', `It answered more than ${RESPONSE_MAX_BYTES} bytes, which no answer of the site's is.`);
      let json = null;
      try {
        json = JSON.parse(bytes.toString('utf8'));
      } catch { /* no JSON */ }
      if (res.status >= 500 && res.status !== 503) throw fail('SITE_UNAVAILABLE', `It answered ${res.status}${codeOf(json?.error, '') && `, ${codeOf(json.error)}`}.`);
      const object = json !== null && typeof json === 'object' && !Array.isArray(json);
      // a 4xx with no JSON is that web server's no (its limit on requests, a body too large, a path it denies), with
      // nothing passed on to the site: for the caller to read as it reads the site's, with no code
      if (!object && res.status >= 400 && res.status < 500) return { status: res.status, json: {} };
      if (!object) throw fail('SITE_UNAVAILABLE', `It answered ${res.status} with no JSON object.`);
      return { status: res.status, json };
    })(), Math.min(CALL_TIMEOUT_MS, timeoutMs), () => Object.assign(fail('SITE_UNAVAILABLE', 'It took too long.'), { timedOut: true }));
  } catch (err) {
    stop.abort();
    if (err instanceof ToolError) throw err;
    throw fail('SITE_UNAVAILABLE');
  }
}

/** Refuses a site that does not serve this tool's chain and contract. Called before anything is signed. */
export async function holdSiteToChain(ctx, { timeoutMs } = {}) {
  const { status, json } = await siteCall(ctx, 'status', { timeoutMs });
  if (status === 429) throw fail('SITE_UNAVAILABLE', 'It answered 429: it is limiting requests. Nothing was signed or sent.');
  // a chain id as one is written: a number, or its decimal digits in a string; an array or a padded string only reads like one
  const id = json.chainId;
  const chain = status === 200 && ((Number.isSafeInteger(id) && id >= 0) || (typeof id === 'string' && /^(0|[1-9][0-9]{0,19})$/.test(id))) ? BigInt(id) : null;
  const contract = status === 200 && typeof json.contract === 'string' && isAddress(json.contract) ? json.contract : null;
  if (chain === ctx.chainId() && contract !== null && contract.toLowerCase() === ctx.contract.toLowerCase()) return;
  const served = chain === null && contract === null ? `no deployment this tool can read (${codeOf(json.error, `HTTP ${status}`)})` : `chain ${chain ?? 'unnamed'}, contract ${contract ?? 'unnamed'}`;
  throw fail('SITE_MISMATCH', `The site serves ${served}; this tool is set to chain ${ctx.chainId()}, contract ${ctx.contract}.`);
}

/**
 * Signs in for `action` on `resource`: the message is built here, and signed only if it is the challenge's.
 * @param {object} challenge - what the site answered: { nonce, issuedAt, expiresAt, message, ... }
 * @param {() => void} [o.hold] - asked just before the wallet signs, with nothing awaited in between: it throws to stop it
 * @returns {Promise<{ nonce: string, signature: string }>} what the site takes as the sign-in
 * @throws {ToolError} SIGN_IN_MISMATCH, with nothing signed
 */
export async function signIn(ctx, challenge, { action, resource, hold }) {
  const c = challenge !== null && typeof challenge === 'object' ? challenge : {};
  const address = getAddress(await ctx.hunterAddress());
  if (typeof c.nonce !== 'string' || !NONCE.test(c.nonce) || [c.issuedAt, c.expiresAt].some((t) => typeof t !== 'string' || !TIME.test(t))) {
    throw fail('SIGN_IN_MISMATCH', 'The challenge\'s nonce or its times are not in the form a challenge has.');
  }
  const issued = Date.parse(c.issuedAt);
  const expires = Date.parse(c.expiresAt);
  const now = ctx.now();
  if (!(issued <= now + MAX_CLOCK_SKEW_MS && expires > now && expires > issued && expires - issued <= MAX_LIFETIME_MS)) {
    throw fail('SIGN_IN_MISMATCH', `The challenge's times are not those of one made now: issued ${c.issuedAt}, expires ${c.expiresAt}.`);
  }
  // each field the challenge states is this run's own, and so is the text they make
  const other = Object.entries({ action, resource, address }).filter(([k, mine]) => c[k] !== mine).map(([k]) => k);
  if (other.length) throw fail('SIGN_IN_MISMATCH', `The challenge does not state this run's ${other.join(', ')}.`);
  const text = authMessageText({ action, resource, address, nonce: c.nonce, issuedAt: c.issuedAt, expiresAt: c.expiresAt });
  if (c.message !== text) throw fail('SIGN_IN_MISMATCH', 'The challenge\'s message is not the one its own fields make.');
  hold?.();
  let signature;
  try {
    signature = await ctx.signer.signMessage(text);
  } catch {
    throw fail('INTERNAL', 'The sign-in message could not be signed.');
  }
  return { nonce: c.nonce, signature };
}

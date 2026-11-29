// The maker's side of the library (node P50): one object with the maker's verbs, as createHunter is the hunter's.
// The CLI is a thin layer over it, and an agent drives it directly. No wallet, key or secret is on the returned
// object: it holds functions only.
import { makeContext } from '../context.js';
import { fail } from '../errors.js';
import { runKeygen } from './folder.js';
import { runOpen } from './open.js';
import { runRequest } from './request.js';
import { DEFAULT_SITE_URL } from './site.js';

/**
 * @param {object} [options] - createHunter's chain and wallet options (provider, signer, contract, onStep, onNotice,
 *   pollMs, waitMs, receiptGraceMs), and:
 * @param {string} [options.site] - the site's base URL (default: the public site)
 * @param {typeof fetch} [options.fetch] - the fetch the site is called with
 */
export function createMaker(options = {}) {
  const ctx = makeContext({ ...options, site: options.site ?? DEFAULT_SITE_URL });
  /** What must be said before anything is signed needs somewhere to go: a caller gives it one. */
  const said = (verb, run) => async (o) => {
    if (!ctx.onNotice) throw fail('USAGE', `${verb} needs onNotice, for what must be said before anyone signs or pays.`);
    return run(ctx, o);
  };
  return Object.freeze({
    /**
     * Makes the folder's disclosure key pair: the private half to a file only its owner reads, never replaced; the
     * public half comes back. Needs no wallet, chain or site.
     * @param {{ listingDir: string }} o
     * @returns {Promise<{ listingDir: string, keyFile: string, recipient: string, bytes32: string }>}
     */
    keygen: (o) => runKeygen(o),
    /**
     * Asks the site to build and sign a listing of the folder's draft, follows the build with `wait` for up to
     * `maxWaitMs`, and saves the answer. Nothing is signed or sent without `acknowledge`. A build not over comes back
     * with `pending: true`, and a call again goes on from the saved id.
     * @param {{ listingDir: string, acknowledge?: boolean, wait?: boolean, maxWaitMs?: number }} o
     */
    request: said('request', runRequest),
    /**
     * Sends list() and the opening fund() for the folder's ready listing, with the listing page's checks. Nothing is
     * signed or sent without `acknowledge`; `escrowWei` is the escrow (default: the top award).
     * @param {{ listingDir: string, acknowledge?: boolean, escrowWei?: bigint }} o
     */
    open: said('open', runOpen),
  });
}

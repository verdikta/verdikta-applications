// The maker's side of the library (node P50): one object with the maker's verbs, as createHunter is the hunter's.
// The CLI is a thin layer over it, and an agent drives it directly. No wallet, key or secret is on the returned
// object: it holds functions only.
import { makeContext } from '../context.js';
import { fail } from '../errors.js';
import { heldDraft, runKeygen } from './folder.js';
import { runOpen } from './open.js';
import { runRequest } from './request.js';
import { siteUrl } from './site.js';
import { runMakerStatus } from './status.js';
import { runClose, runHold, runRenew, runRollForward, runTopUp, runWithdraw } from './upkeep.js';
import { runDispute, runFlag, runRead, runRelease } from './claims.js';
import { runDue } from './due.js';

/**
 * @param {object} [options] - createHunter's chain and wallet options (provider, signer, contract, onStep, onNotice,
 *   pollMs, waitMs, receiptGraceMs), and:
 * @param {string} [options.site] - the site's base URL (default: the public site): https, or http on this machine
 * @param {typeof fetch} [options.fetch] - the fetch the site is called with
 */
export function createMaker(options = {}) {
  const ctx = makeContext({ ...options, site: siteUrl(options.site) });
  /**
   * What must be said before anything is signed needs somewhere to go: a caller gives it one. And only `true` is a
   * yes: a caller's "false", read from a form or the environment, signs and sends nothing.
   */
  const said = (verb, run) => async (o) => {
    if (!ctx.onNotice) throw fail('USAGE', `${verb} needs onNotice, for what must be said before anyone signs.`);
    return run(ctx, { ...o, acknowledge: o?.acknowledge === true, sendAgain: o?.sendAgain === true });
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
     * Holds the folder's draft to the folder's key, on this machine alone: what request does first.
     * @param {{ listingDir: string }} o @returns {{ recipient: string, bytes32: string }} the folder's key
     */
    checkDraft: (o) => heldDraft(ctx, o.listingDir).key,
    /**
     * Asks the site to build and sign a listing of the folder's draft, follows the build with `wait` for up to
     * `maxWaitMs`, and saves the answer. Nothing is signed or sent without `acknowledge`. A build not over comes back
     * with `pending: true`, and a call again goes on from the saved id.
     * After a request whose answer was lost and whose sign-in the site then refused, another is sent for that draft
     * only with `sendAgain: true`.
     * @param {{ listingDir: string, acknowledge?: boolean, wait?: boolean, maxWaitMs?: number, sendAgain?: boolean }} o
     */
    request: said('request', runRequest),
    /**
     * Lists the ready request's version and pays its opening fund(), on the send-once rule (sendOnce.js): list(), a
     * wait until its block is final, then fund(). Nothing is signed or sent without `acknowledge`; a run that waits for
     * a final block comes back with `pending: true`, and a call again goes on from the folder.
     * @param {{ listingDir: string, acknowledge?: boolean, wait?: boolean, maxWaitMs?: number, escrowWei?: bigint }} o
     */
    open: said('open', runOpen),
    /**
     * Where the folder's listing stands, at the newest block and at the finalized one, and what each upkeep verb would
     * do now. Reads only, and needs no signer: the folder names its wallet.
     * @param {{ listingDir: string }} o
     */
    status: (o) => runMakerStatus(ctx, o),
    /**
     * renew(): another paid period for the listing fee, on the send-once rule. `expectPaidUntil` is the end of the paid
     * period it extends, as its terms say: the same call pays once. Without it, or without `acknowledge`, nothing is
     * signed.
     * @param {{ listingDir: string, expectPaidUntil?: bigint, acknowledge?: boolean, wait?: boolean, maxWaitMs?: number }} o
     */
    renew: said('renew', runRenew),
    /**
     * A top-up of `amountWei`, on the send-once rule. `nth` is which top-up of the listing it is, counted by the folder,
     * as its terms say: the same call pays once. Without it, or without `acknowledge`, nothing is signed.
     * @param {{ listingDir: string, amountWei: bigint, nth?: number, acknowledge?: boolean, wait?: boolean, maxWaitMs?: number }} o
     */
    topUp: said('top-up', runTopUp),
    /**
     * hold(): no commit on the listing from its block on. Done once the hold is in a final block.
     * @param {{ listingDir: string, acknowledge?: boolean, wait?: boolean, maxWaitMs?: number }} o
     */
    hold: said('hold', runHold),
    /**
     * rollForward() to the listing of the folder `successorDir`. Done once the roll is in a final block.
     * @param {{ listingDir: string, successorDir: string, acknowledge?: boolean, wait?: boolean, maxWaitMs?: number }} o
     */
    rollForward: said('roll-forward', runRollForward),
    /**
     * close(): the listing ends and its escrow comes back. Done once the close is in a final block.
     * @param {{ listingDir: string, acknowledge?: boolean, wait?: boolean, maxWaitMs?: number }} o
     */
    close: said('close', runClose),
    /**
     * withdraw(): what the contract holds for this wallet. Done once a final block has nothing left to withdraw.
     * @param {{ listingDir: string, acknowledge?: boolean, wait?: boolean, maxWaitMs?: number }} o
     */
    withdraw: said('withdraw', runWithdraw),
    /**
     * Reads a disclosed proof as the site's check page does, and saves the archive and its members in the folder's own
     * private folder. Prints and returns no byte of the proof. Needs a gateway, and no signer: the folder names its wallet.
     * @param {{ listingDir: string, claimId: bigint }} o
     */
    read: (o) => runRead(ctx, o),
    /**
     * flagBadDisclosure(claimId), for a claim the folder's own read found bad or unavailable. Done once final.
     * @param {{ listingDir: string, claimId: bigint, acknowledge?: boolean, wait?: boolean, maxWaitMs?: number }} o
     */
    flag: said('flag', runFlag),
    /**
     * release(claimId), inside the fix window, with `expectHead` the head of the queue its terms gave. Done once final.
     * @param {{ listingDir: string, claimId: bigint, expectHead?: bigint, acknowledge?: boolean, wait?: boolean, maxWaitMs?: number }} o
     */
    release: said('release', runRelease),
    /**
     * The statement pinned through the site, and dispute(claimId, cid) for the live fee, at most `maxFeeWei`, on the
     * send-once rule. Nothing is pinned or paid without `acknowledge` and `maxFeeWei`. With `ownKeeper` the site is
     * not asked: the statement is pinned with `options.pinner` and read back through the gateway.
     * @param {{ listingDir: string, claimId: bigint, statement: Buffer, maxFeeWei?: bigint, ownKeeper?: boolean, acknowledge?: boolean, wait?: boolean, maxWaitMs?: number }} o
     */
    dispute: said('dispute', runDispute),
    /**
     * What is due on the listings of `dir` (a listing folder, or a folder of them), and until when: each listing's
     * opening, renewal, funding and close, each open claim's read, flag, decision and dispute, and the wallets'
     * withdrawals, with their commands. Reads only, and needs no signer. With `wait`, it looks again until something
     * is due or `maxWaitMs` is over.
     * @param {{ dir: string, wait?: boolean, maxWaitMs?: number }} o
     */
    due: (o) => runDue(ctx, o),
  });
}

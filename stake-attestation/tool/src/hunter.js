// The library: one object with every verb. The CLI (cli.js) is a thin layer over it, and an autonomous hunter or an
// agent skill drives this directly. No wallet, key or secret is on the returned object: it holds functions only.
import { runAppeal } from './appeal.js';
import { runCheck } from './check.js';
import { runClaim, runDraw, runFinalize, runSettle, runWithdraw } from './claim.js';
import { runCommit } from './commit.js';
import { fail } from './errors.js';
import { runKeep } from './keep.js';
import { runKeepWatch, watchOnce } from './keepWatch.js';
import { inspectListing } from './listing.js';
import { makeContext } from './context.js';
import { runReveal } from './reveal.js';
import { runStatus } from './status.js';

/**
 * @param {object} options
 * @param {import('ethers').Provider} [options.provider]
 * @param {import('ethers').Signer} [options.signer] - needed by commit, reveal, finalize, settle, withdraw, claim, appeal, keep
 * @param {string} [options.contract] - the StakeAttestation address
 * @param {string} [options.gateway] - an IPFS gateway's base URL
 * @param {{ pin: (bytes: Buffer, o?: { name?: string }) => Promise<string> }} [options.pinner] - createPinner's
 * @param {{ url: string, token: string, allowRemote?: boolean }} [options.runner] - the code-runner, for check
 * @param {{ publicKey: string }[]} [options.devKeys] - builder dev keys to accept, for a statement that says dev
 * @param {number} [options.confirmations] - blocks a commit must have before the ciphertext is pinned (default 2)
 * @param {(step: string) => void|Promise<void>} [options.onStep] - each point of a long flow (steps.js), by name
 * @param {(text: string) => void} [options.onNotice] - what must be said before anyone pays: show it
 */
export function createHunter(options = {}) {
  const ctx = makeContext(options);
  return Object.freeze({
    /** @param {{ claimDir: string, listingId?: bigint, listingArchive?: Buffer }} o */
    check: (o) => runCheck(ctx, o),
    /**
     * commit; with `late` a late claim (node P43): lateClaim in commit's place, on a listing that takes no commit any
     * more, for no award. `acknowledge` is what a new commit or late claim is signed on, after its terms were said
     * through onNotice. It is no dry-run switch for a folder that holds more: a commit or late claim already signed
     * there is sent again and disclosed on any call. And on a late claim's run (one with `late`, or one in a folder
     * prepared for a late claim) a prepared folder whose two hashes already have a claim on the chain, a commit's or
     * a late claim's, has that claim disclosed, with no terms said.
     * @param {{ claimDir: string, listingId?: bigint, late?: boolean, acknowledge?: boolean, restart?: boolean, acceptUnreadPin?: boolean }} o
     */
    commit: (o) => runCommit(ctx, o),
    /**
     * reveal, or with `retrigger` a failed round's re-trigger: that pays the lens's retriggerTopUp, so it says the cost
     * through onNotice and sends only with `acknowledge`.
     * @param {{ claimDir: string, retrigger?: boolean, acknowledge?: boolean }} o
     */
    reveal: (o) => runReveal(ctx, o),
    /** @param {{ claimId?: bigint, claimDir?: string, wait?: boolean, maxWaitMs?: number }} o */
    status: (o) => runStatus(ctx, o),
    drawJury: (claimId) => runDraw(ctx, claimId),
    finalize: (claimId) => runFinalize(ctx, claimId),
    /**
     * Before the lens's settleableAt, the hunter's own settle of an INVALID waives the appeal (erratum E7): refused
     * with NEEDS_WAIVER unless `waiveAppeal`.
     * @param {bigint} claimId @param {{ waiveAppeal?: boolean }} [o]
     */
    settle: (claimId, o) => runSettle(ctx, claimId, o),
    withdraw: () => runWithdraw(ctx),
    /** @param {{ claimId?: bigint, claimDir?: string, waiveAppeal?: boolean }} o */
    claim: (o) => runClaim(ctx, o),
    /**
     * The hunter's appeal of an INVALID to the dispute panel (erratum E7), or its one re-trigger: pays the live
     * dispute fee, so it says the cost through onNotice and sends only with `acknowledge`.
     * @param {{ claimId?: bigint, claimDir?: string, acknowledge?: boolean }} o
     */
    appeal: (o) => runAppeal(ctx, o),
    /**
     * A call anyone may send to move a claim on, as the site's keeper does (keep.js): 'expire', 'confirm', 'recover',
     * 'close-commits', 'promote', 'settle-round' on a claim, and 'withdraw-rewards', which takes none. Sent only when
     * its dry run passes; NOT_READY otherwise.
     * @param {string} verb @param {{ claimId?: bigint, claimDir?: string }} [o]
     */
    keep: (verb, o) => runKeep(ctx, verb, o),
    /**
     * The site's keeper, from the chain alone (keepWatch.js): looks at every claim that is not over, sends the call
     * due on each (finalize, confirm, settle from settleableAt, expire, the draw and the round's steps at the
     * aggregator), and looks again until `signal` aborts, or once with `once`.
     * @param {{ once?: boolean, intervalMs?: number, listingId?: bigint|null, signal?: AbortSignal, onLook?: (look: object) => void }} [o]
     */
    keepWatch: (o) => runKeepWatch(ctx, o),
    /** One look of keepWatch, with the memory `mem` of the looks before it (newWatchMemory). */
    keepWatchOnce: (mem, o) => watchOnce(ctx, mem, o),
    readListing: async (listingId) => {
      await ctx.ensureChain();
      const listing = await inspectListing(ctx, listingId);
      if (listing.refusal) throw fail(listing.refusal, `Listing ${listingId}.`);
      const { listingBytes: _unused, ...rest } = listing;
      return rest;
    },
  });
}

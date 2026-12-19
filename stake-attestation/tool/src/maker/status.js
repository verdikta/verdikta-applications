// maker status (node P51): where the folder's listing stands, and what each upkeep verb would do now. It reads only:
// it signs nothing, writes nothing in the folder and needs no wallet key (the folder names its wallet). It needs the
// folder's disclosure key file, as every maker verb does, to hold the draft to it. The listing is
// read at the newest block and at the finalized one, the block a payment is decided on, and the fields that differ
// between the two are named. The folder's payments are listed with their fates as the finalized block has them.
import { LISTING_STATES } from '../abi.js';
import { openLedger, settleKey } from '../sendOnce.js';
import { heldDraft } from './folder.js';
import { folderListingId, readOurs, readyFolder, stateOf } from './listing.js';
import { FUNDABLE, RENEWABLE, topUpEffect, topUps } from './upkeep.js';

const FIELDS = Object.freeze(['state', 'heldAt', 'escrowWei', 'owedWei', 'topAwardWei', 'fundedUntil', 'openedAt', 'pendingClaims', 'predecessor', 'successor', 'rolledAt', 'closedAt']);

const view = (l, heldAt) => ({ state: stateOf(l), heldAt, escrowWei: l.escrowWei, owedWei: l.owedWei, topAwardWei: l.awards[3], fundedUntil: l.fundedUntil, openedAt: l.openedAt, pendingClaims: l.pendingClaims, predecessor: l.predecessor, successor: l.successor, rolledAt: l.rolledAt, closedAt: l.closedAt });

/** close(): refused while a claim is pending or an award owed, and on a listing that is closed. */
function closeTerms(v) {
  let why = null;
  if (v.state === 'Closed') why = 'closed';
  else if (v.pendingClaims > 0n) why = 'pending';
  else if (v.owedWei > 0n) why = 'owed';
  return { can: why === null, why };
}

/**
 * @param {{ listingDir: string }} o
 * @returns {Promise<object>} the listing at the newest block (`listing`) and at the finalized one (`final`; null when
 *   the finalized block has no such listing yet), the fields that differ (`notFinal`), what each verb would do (`next`),
 *   the wallet's withdrawable amount and the folder's payments
 */
export async function runMakerStatus(ctx, { listingDir }) {
  const signer = ctx.signer ? await ctx.hunterAddress() : null;
  await ctx.ensureChain();
  // the draft held to the folder's key and the saved answer to the draft, as every maker verb holds them
  const { ws, draft } = heldDraft(ctx, listingDir);
  const { maker, terms } = readyFolder(ctx, ws, draft, signer);
  const fin = await ctx.finalizedBlock();
  const ledger = openLedger(ws, { write: false });
  // judged at the finalized block, and written nowhere: a run that may send writes the fates
  for (const key of new Set(ledger.all().map((r) => r.key))) await settleKey(ctx, ledger, key, fin);
  const payments = ledger.all().map((r) => ({ key: r.key, fn: r.what?.fn ?? null, tx: r.hash, nonce: r.nonce, valueWei: BigInt(r.value), signedAt: r.signedAt, fate: r.fate?.kind ?? null, block: r.fate?.block ?? null }));
  const withdrawableWei = await ctx.read('withdrawable', [maker]);
  const base = { listingDir, maker, artifactHash: terms.artifactHash, finalized: fin.number, withdrawableWei, payments, outstanding: payments.filter((p) => p.fate === null).length };
  const listingId = await folderListingId(ctx, ws, terms);
  if (listingId === null) return { ...base, listingId: null, listing: null, final: null, notFinal: [], next: { open: true } };

  const ln = await readOurs(ctx, terms, listingId);
  let lf = null;
  try {
    lf = await readOurs(ctx, terms, listingId, fin.number);
  } catch (err) {
    if (err.code !== 'CONTRACT_REFUSED') throw err; // a listing the finalized block does not have yet
  }
  const listing = { ...view(ln, await ctx.read('heldAt', [listingId])), lapsed: await ctx.read('isLapsed', [listingId]), acceptsCommits: await ctx.read('acceptsCommits', [listingId]) };
  const final = lf ? view(lf, await ctx.read('heldAt', [listingId], { blockTag: fin.number })) : null;
  const notFinal = final ? FIELDS.filter((k) => String(listing[k]) !== String(final[k])) : ['listing'];
  const count = lf ? await topUps(ctx, ledger, listingId, fin) : null;
  const next = {
    open: listing.state === LISTING_STATES[0],
    renew: final && RENEWABLE.includes(final.state) ? { feeWei: await ctx.read('listingFeeWei', [], { blockTag: fin.number }), expectPaidUntil: final.fundedUntil } : null,
    topUp: final && FUNDABLE.includes(final.state) ? { nth: count.paid + 1, outstanding: count.live?.hash ?? null, toReopenWei: final.state === 'Depleted' ? topUpEffect(lf, 0n).toReopen : null } : null,
    hold: RENEWABLE.includes(listing.state) && listing.heldAt === 0n,
    rollForward: RENEWABLE.includes(listing.state),
    close: closeTerms(listing),
    withdraw: withdrawableWei > 0n,
  };
  return { ...base, listingId, listing, final, notFinal, next };
}

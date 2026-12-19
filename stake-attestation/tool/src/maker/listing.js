// The folder's listing on the chain (node P51): what `maker open`, the upkeep verbs and `maker status` share. A listing
// folder holds one listing, and a listing on the chain is the folder's only if it stores every argument of the folder's
// list(), the ready answer's (request.js readyAnswer), encoded again from the chain, and is this wallet's.
//
// Which listing that is, for the verbs that come after open: the one the folder's opening fund() was signed for, or the
// one its own list() made, read from that transaction's receipt whether or not open has settled it yet; else, for a
// folder whose listing was made elsewhere (the site's page, or an earlier tool), this wallet's first listing of the
// version that stores the folder's arguments. The first, so that a later listing of the same arguments, made after
// that one was closed, never becomes the folder's: a folder holds one listing. A verb then reads that listing at the
// block it decides on, and holds it to the folder's arguments there too: an id a replaced block gave another listing
// is refused, never acted on.
import { LISTING_STATES } from '../abi.js';
import { fail } from '../errors.js';
import { openLedger } from '../sendOnce.js';
import { listDiffers, loadListingState, requestBody, requestDigest } from './folder.js';
import { artifactHashOf, readyAnswer } from './request.js';

const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
export const stateOf = (l) => LISTING_STATES[Number(l.state)];

/**
 * What the folder's ready answer has list() store, and how a listing on the chain is held to it.
 * @param {object} list - the ready answer's arguments of list()
 * @param {string} maker - this wallet
 */
export function folderTerms(ctx, list, maker) {
  const listData = ctx.encode('list', [list.params, list.listingCid, list.disputeCid, list.knownIssueIds]);
  const artifactHash = artifactHashOf(list.params.artifact).toLowerCase();
  /** Whether a listing on the chain is this folder's: this wallet's, and storing every argument of its list(). */
  const isOurs = (l) => {
    const stored = { artifact: { ...list.params.artifact, kind: l.artifactKind, chainId: l.artifactChainId, addr: l.artifactAddress }, disclosureKey: l.disclosureKey, awards: [...l.awards], lowestClassCounted: l.lowestClassCounted, bondWei: l.bondWei, fixWindow: l.fixWindow, disputeWindow: l.disputeWindow, disclosureGrace: l.disclosureGrace, revealWindow: l.revealWindow, allowlist: [...l.allowlist], valueAtRiskUsd: l.valueAtRiskUsd, oracle: l.oracle };
    return same(l.maker, maker) && same(l.artifactHash, artifactHash) && ctx.encode('list', [stored, l.listingCid, l.disputeCid, [...l.knownIssueIds]]) === listData;
  };
  /** The Listed event of this wallet in a receipt, or undefined. */
  const listedIn = (receipt) => receipt.logs.filter((x) => same(x.address, ctx.contract)).map((x) => ctx.parseLog(x)).find((e) => e?.name === 'Listed' && same(e.args.maker, maker));
  return { list, listData, artifactHash, top: BigInt(list.params.awards[3]), isOurs, listedIn };
}

/**
 * The state of a listing folder, held to this chain, contract and wallet. With no wallet (`maker` null: `maker status`,
 * which signs nothing), the wallet is the one the folder was made for. A folder with no state is refused, and nothing
 * is made in it.
 * @throws {ToolError} LISTING_NOT_READY, STATE_MISMATCH, STATE_INVALID
 */
export function folderState(ctx, ws, maker = null) {
  const saved = ws.readOptional('state.json') === null ? null : ws.loadState();
  if (!saved) throw fail('LISTING_NOT_READY');
  return loadListingState(ctx, ws, maker ?? String(saved.maker));
}

/**
 * A listing folder whose request is ready, and whose saved answer is held to the request as maker open holds it before
 * it signs: the answer whole (readyAnswer), the draft the one the request was made for (DRAFT_CHANGED), and the
 * arguments of list() the draft's by the rule the listing page uses (LIST_MISMATCH). The site's answer is trusted only
 * after these: an answer that named another listing's arguments would otherwise send a verb to that listing.
 * @param {object} draft - the folder's draft (folder.js readDraft; maker open's is held to the folder's key too)
 * @returns {{ maker: string, terms: object }} the wallet the folder is for, and its terms (folderTerms)
 * @throws {ToolError} LISTING_NOT_READY, STATE_MISMATCH, STATE_INVALID, SAVED_ANSWER_CHANGED, DRAFT_CHANGED, LIST_MISMATCH
 */
export function readyFolder(ctx, ws, draft, maker = null) {
  const state = folderState(ctx, ws, maker);
  const req = state.request;
  if (req?.stage !== 'ready') throw fail('LISTING_NOT_READY');
  const { list } = readyAnswer(ctx, ws, req, state.maker);
  if (requestDigest(requestBody(draft, state.maker)) !== req.digest) throw fail('DRAFT_CHANGED');
  const differs = listDiffers(draft, list);
  if (differs.length) throw fail('LIST_MISMATCH', `They differ in: ${differs.join(', ')}.`);
  return { maker: state.maker, terms: folderTerms(ctx, list, state.maker) };
}

/**
 * The folder's listing id, read from its ledger and the newest block; null when the chain has none of the folder's.
 * @throws {ToolError} LEDGER_INVALID, RPC_UNAVAILABLE
 */
export async function folderListingId(ctx, ws, terms) {
  const ledger = openLedger(ws, { write: false });
  const fundIds = [...new Set(ledger.all().filter((r) => r.key.startsWith('open:fund:')).map((r) => r.key.slice('open:fund:'.length)))];
  if (fundIds.length > 1 || (fundIds.length && !/^[1-9][0-9]*$/.test(fundIds[0]))) throw fail('LEDGER_INVALID', 'It holds fund() records of more than one listing.');
  if (fundIds.length) return BigInt(fundIds[0]);
  // the folder's own list(), mined, settled by open or not yet: the listing its Listed event names
  for (const rec of ledger.records('open:list')) {
    if (rec.fate && rec.fate.kind !== 'mined') continue; // reverted, or its nonce used by another: it made none
    const receipt = await ctx.rpc(() => ctx.provider.getTransactionReceipt(rec.hash));
    const log = receipt?.status === 1 ? terms.listedIn(receipt) : null;
    if (log) return log.args.listingId;
    if (rec.fate) throw fail('RPC_UNAVAILABLE', `The receipt of this folder's list(), transaction ${rec.hash}, final at block ${rec.fate.block}, cannot be read.`);
  }
  // none of its own: this wallet's first listing of the version that stores the folder's arguments
  for (const id of await ctx.read('listingsByHash', [terms.artifactHash])) {
    if (terms.isOurs(await ctx.read('getListing', [id]))) return id;
  }
  return null;
}

/**
 * The folder's listing, read at `blockTag` (the newest block when it is undefined) and held to the folder's arguments.
 * @throws {ToolError} LISTING_CHANGED
 */
export async function readOurs(ctx, terms, listingId, blockTag) {
  const l = await ctx.read('getListing', [listingId], blockTag === undefined ? {} : { blockTag });
  if (!terms.isOurs(l)) throw fail('LISTING_CHANGED', `Listing ${listingId}${blockTag === undefined ? '' : ` at block ${blockTag}`} does not store this folder's arguments.`);
  return l;
}

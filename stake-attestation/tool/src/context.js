// What every verb shares: the options, the chain reads and the transactions. Every chain call goes through
// here so that no error of ethers or a node escapes with its text (errors.js), and a read cannot hang past its
// limit. Transactions are write-ahead: the signed bytes are saved first, so a resume sends the same bytes at the
// same nonce, and a new signature is made only when that nonce is proven used.
import { Contract, Interface, Transaction, formatEther, formatUnits, isAddress } from 'ethers';

import { AGGREGATOR_ABI, STAKE_ATTESTATION_ABI } from './abi.js';
import { fail, revertReasonOf, ToolError } from './errors.js';

/** Base Sepolia and a local node. Dev builder keys are accepted on these, as the arbiters' dev trust is. */
export const ALLOWED_CHAIN_IDS = Object.freeze([84532n, 31337n]);
export const DEFAULT_RPC_URL = 'https://sepolia.base.org';

const DEFAULTS = Object.freeze({
  confirmations: 2,
  waitMs: 180_000,
  readBackMs: 120_000,
  receiptGraceMs: 30_000,
  readTimeoutMs: 30_000,
  logPageBlocks: 2000,
});
const TX_POLL_MS = 2000;
/**
 * The most a transaction of this tool offers per unit of gas, unless VERDIKTA_MAX_FEE_GWEI says otherwise. The fee
 * is the node's to suggest, and the node is whatever --rpc-url names: without a ceiling, a node that answered a
 * huge fee had the tool sign it (review 2026-12-09). Base Sepolia's fee is a small fraction of one gwei.
 */
export const DEFAULT_MAX_FEE_PER_GAS_WEI = 50n * 10n ** 9n;
/**
 * The most gas a transaction of this tool's is signed with (second review 2026-12-09). The fee ceiling bounds the
 * price per gas; the gas limit is the other factor of what a transaction can cost, and it too comes from the RPC:
 * an estimate (commit, lateClaim, disclose), or the contract's SUBMISSION_GAS_NEEDED as the RPC reads it (reveal,
 * retrigger, appeal, confirm). The largest call the tool makes is one that starts a jury round: the contract's
 * SUBMISSION_GAS_NEEDED (10258730) and the tool's own 1750000, 12008730 in all. An estimated call does no such
 * work and gets a bound of its own, far above what one uses. The one exception is drawJury: under the v2 aggregator
 * the draw is where a round's jury is selected and polled, and its gas grows with the jury (estimates measured
 * against the real aggregator, 2026-12-22: 6 seats 1.8M, 12 seats 2.8M, 50 seats 9.7M to 10.7M), so it is bounded
 * by MAX_GAS_LIMIT (claim.js). Under the lower bound a draw of 12 seats or more was refused, and a round not
 * drawn within a day is cancelled and its prepay is not returned.
 */
export const MAX_GAS_LIMIT = 15_000_000n;
export const MAX_ESTIMATED_GAS_LIMIT = 3_000_000n;
const gwei = (wei) => `${formatUnits(wei, 'gwei')} gwei`;

export const sleepReal = (ms) => new Promise((r) => { setTimeout(r, ms); });

/** The promise, or a rejection after `ms`. The timer is cleared either way. */
export function within(promise, ms, onLate) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(onLate()), ms); }),
  ]).finally(() => clearTimeout(timer));
}

export function makeContext(options = {}) {
  const ctx = {
    ...DEFAULTS,
    pollMs: null,
    now: Date.now,
    sleep: sleepReal,
    fetch: globalThis.fetch,
    onStep: null,
    onNotice: null,
    onRead: null,
    scrub: null,
    devKeys: null,
    gateway: null,
    pinner: null,
    runner: null,
    signer: null,
    provider: null,
    contract: null,
    ...Object.fromEntries(Object.entries(options).filter(([, v]) => v !== undefined)),
  };

  const iface = new Interface(STAKE_ATTESTATION_ABI);
  let chainId = null;
  let sa = null;

  ctx.step = async (name) => {
    if (ctx.onStep) await ctx.onStep(name);
  };
  ctx.notice = (text) => {
    if (ctx.onNotice) ctx.onNotice(text);
  };
  ctx.secret = (value) => ctx.scrub?.add?.(value);

  /** Runs one call to the node: its failure is a code, and only a contract's own reason is ever named. */
  ctx.rpc = async (fn) => {
    try {
      return await within(Promise.resolve().then(fn), ctx.readTimeoutMs, () => fail('RPC_UNAVAILABLE', 'A read timed out.'));
    } catch (err) {
      if (err instanceof ToolError) throw err;
      const reason = revertReasonOf(err);
      if (reason) throw fail('CONTRACT_REFUSED', reason);
      throw fail('RPC_UNAVAILABLE');
    }
  };

  ctx.chainId = () => chainId;

  /** Reads the chain's id every time a verb starts: the only chains are the allowed ones. */
  ctx.ensureChain = async (live = () => true) => {
    if (!ctx.provider) throw fail('USAGE', 'This needs VERDIKTA_RPC_URL.');
    if (!isAddress(ctx.contract)) throw fail('USAGE', 'This needs the StakeAttestation address.');
    const raw = await ctx.rpc(() => ctx.provider.send('eth_chainId', []));
    const id = BigInt(raw);
    if (!ALLOWED_CHAIN_IDS.includes(id)) throw fail('NETWORK_NOT_ALLOWED', `Chain id ${id}.`);
    chainId = id;
    if (!sa) sa = new Contract(ctx.contract, STAKE_ATTESTATION_ABI, ctx.provider);
    if (!live()) throw fail('RPC_UNAVAILABLE', 'The time given is over.');
    const code = await ctx.rpc(() => ctx.provider.getCode(ctx.contract));
    if (code === '0x') throw fail('NOT_THE_CONTRACT');
    return id;
  };

  /** A read at the latest block, or at `blockTag`. @param {string} name @param {unknown[]} [args] */
  ctx.read = (name, args = [], { blockTag } = {}) => ctx.rpc(() => sa.getFunction(name).staticCall(...args, blockTag === undefined ? {} : { blockTag }));

  /** A read right after a write: the node may lag behind its own receipt. */
  ctx.readSettled = async (name, args = []) => {
    const until = ctx.now() + ctx.receiptGraceMs;
    for (;;) {
      try {
        return await ctx.read(name, args);
      } catch (err) {
        if (ctx.now() >= until) throw err;
      }
      await ctx.sleep(ctx.pollMs ?? TX_POLL_MS);
    }
  };

  /**
   * The chain's finalized block, as the node serves it: { number, hash }. Nothing is read in its place: a node that does
   * not serve it, or serves one above its own newest block, is refused by name (node P57).
   * @throws {ToolError} FINALIZED_UNAVAILABLE
   */
  ctx.finalizedBlock = async () => {
    let block = null;
    let head = null;
    try {
      [block, head] = await ctx.rpc(() => Promise.all([ctx.provider.send('eth_getBlockByNumber', ['finalized', false]), ctx.provider.getBlockNumber()]));
    } catch (err) {
      if (err.code === 'RPC_UNAVAILABLE' || err.code === 'CONTRACT_REFUSED') throw fail('FINALIZED_UNAVAILABLE');
      throw err;
    }
    const number = typeof block?.number === 'string' && /^0x[0-9a-f]+$/i.test(block.number) ? Number(BigInt(block.number)) : null;
    if (number === null || !Number.isSafeInteger(number) || number > head || !/^0x[0-9a-fA-F]{64}$/.test(block?.hash ?? '')) throw fail('FINALIZED_UNAVAILABLE');
    return { number, hash: block.hash.toLowerCase() };
  };

  ctx.chainTime = async () => {
    const block = await ctx.rpc(() => ctx.provider.getBlock('latest'));
    return BigInt(block.timestamp);
  };

  ctx.hunterAddress = async () => {
    if (!ctx.signer) throw fail('WALLET_KEY_MISSING');
    return ctx.signer.getAddress();
  };

  ctx.encode = (name, args) => iface.encodeFunctionData(name, args);
  ctx.parseLog = (log) => {
    try {
      return iface.parseLog(log);
    } catch {
      return null;
    }
  };
  ctx.topics = (eventName, values) => iface.encodeFilterTopics(eventName, values);

  // The maximum fee of each transaction is said on a channel of its own (`onFee`), apart from the notices a
  // caller of the library may count or show as terms. The CLI prints both in the same place.
  ctx.feeNotice = (text) => { if (typeof ctx.onFee === 'function') ctx.onFee(text); };

  /** The fee ceiling in force, in wei per gas. */
  ctx.feeCeiling = () => (typeof ctx.maxFeePerGasWei === 'bigint' && ctx.maxFeePerGasWei > 0n ? ctx.maxFeePerGasWei : DEFAULT_MAX_FEE_PER_GAS_WEI);

  /**
   * The fee a transaction offers: the node's suggestion, refused when it is above the ceiling. Nothing is signed
   * at a fee the hunter did not allow; the tip is never above the fee.
   * @throws {ToolError} FEE_ABOVE_CEILING
   */
  ctx.feeCap = async () => {
    const fee = await ctx.rpc(() => ctx.provider.getFeeData());
    const maxFeePerGas = BigInt(fee.maxFeePerGas ?? fee.gasPrice ?? 0n);
    let maxPriorityFeePerGas = BigInt(fee.maxPriorityFeePerGas ?? fee.gasPrice ?? 0n);
    const ceiling = ctx.feeCeiling();
    if (maxFeePerGas > ceiling) throw fail('FEE_ABOVE_CEILING', `The node asks ${gwei(maxFeePerGas)} per gas; the ceiling is ${gwei(ceiling)}.`);
    if (maxPriorityFeePerGas > maxFeePerGas) maxPriorityFeePerGas = maxFeePerGas;
    return { maxFeePerGas, maxPriorityFeePerGas };
  };

  /** The most a transaction of `gasLimit` can cost in fees at `fee`, in wei. */
  ctx.maxFeeWei = (gasLimit, fee) => BigInt(gasLimit) * fee.maxFeePerGas;

  /** What a call would do now, by a dry run: it throws the contract's reason. */
  ctx.dryRun = ({ data, value = 0n, gasLimit }) => ctx.rpc(async () => {
    const from = await ctx.hunterAddress();
    return ctx.provider.call({ from, to: ctx.contract, data, value, ...(gasLimit ? { gasLimit } : {}) });
  });

  // `to`: the contract, or for the keep verbs' round steps its listing's aggregator (the contract's aggregatorOf, keep.js).
  // No other address is ever passed.
  ctx.estimate = ({ data, value = 0n, to = ctx.contract }) => ctx.rpc(async () => {
    const from = await ctx.hunterAddress();
    return ctx.provider.estimateGas({ from, to, data, value });
  });

  /**
   * The gas limit for a call whose gas the RPC estimated: the estimate and a quarter more, refused above the bound
   * for such calls, or above `max` for the one call that says it needs more (drawJury: MAX_GAS_LIMIT).
   * @throws {ToolError} GAS_LIMIT_ABOVE_MAXIMUM
   */
  ctx.gasLimitFor = (estimate, max = MAX_ESTIMATED_GAS_LIMIT) => {
    const gasLimit = (BigInt(estimate) * 5n) / 4n + 10000n;
    if (gasLimit > max) throw fail('GAS_LIMIT_ABOVE_MAXIMUM', `The RPC's estimate gives a gas limit of ${gasLimit}; the most for this call is ${max}.`);
    return gasLimit;
  };

  /**
   * Signs a call: the record to save before it is sent. The signed bytes stay on this machine until then. The nonce is
   * the wallet's next by its pending transactions, unless `nonce` names one (the send-once rule's, sendOnce.js). The
   * fee is read here, unless `fee` is one feeCap answered: a caller that checks its time given to wait signs with the fee
   * it read before that check, so no read comes between the check and the signature.
   * @throws {ToolError} GAS_LIMIT_ABOVE_MAXIMUM, FEE_ABOVE_CEILING: nothing is signed
   */
  ctx.sign = async ({ data, value = 0n, gasLimit, nonce: given, fee: read, to = ctx.contract }) => {
    if (typeof gasLimit !== 'bigint' || gasLimit <= 0n) throw fail('INTERNAL', 'A transaction is signed with a gas limit.');
    if (gasLimit > MAX_GAS_LIMIT) throw fail('GAS_LIMIT_ABOVE_MAXIMUM', `The gas limit would be ${gasLimit}; the most this tool signs is ${MAX_GAS_LIMIT}.`);
    const from = await ctx.hunterAddress();
    const nonce = given ?? await ctx.rpc(() => ctx.provider.getTransactionCount(from, 'pending'));
    // the fee a caller read just before its last check of the time, or read here (feeCap: never above the ceiling)
    const fee = read ?? await ctx.feeCap();
    // said before the signature, so the most this transaction can cost in fees is on the terminal first
    // The whole of it: the fee and what the call sends. The tip is a part of the fee per gas, never added to it, so
    // gas limit times the maximum fee per gas is the most the fee can be whatever tip the node suggested.
    const feeWei = ctx.maxFeeWei(gasLimit, fee);
    ctx.feeNotice(`Network fee: at most ${formatEther(feeWei)} ETH for this transaction (gas limit ${gasLimit}, at most ${gwei(fee.maxFeePerGas)} per gas; the ceiling is ${gwei(ctx.feeCeiling())}, VERDIKTA_MAX_FEE_GWEI).${value > 0n ? ` With the ${formatEther(value)} ETH it sends, at most ${formatEther(feeWei + value)} ETH leaves the wallet.` : ''}`);
    let raw;
    try {
      raw = await ctx.signer.signTransaction({ type: 2, chainId, nonce, to, data, value, gasLimit, ...fee });
    } catch {
      throw fail('INTERNAL', 'The transaction could not be signed.');
    }
    return { hash: Transaction.from(raw).hash, raw, nonce, from, value: value.toString(), gasLimit: gasLimit.toString() };
  };

  /** Sends saved bytes. A node that says it has them, or that their nonce went, is no failure. */
  ctx.broadcast = async (rec) => {
    try {
      await within(ctx.provider.broadcastTransaction(rec.raw), ctx.readTimeoutMs, () => fail('RPC_UNAVAILABLE', 'The send timed out.'));
    } catch (err) {
      if (err instanceof ToolError) throw err;
      const code = err?.code;
      const text = `${err?.message ?? ''} ${err?.info?.error?.message ?? ''} ${err?.error?.message ?? ''}`.toLowerCase();
      if (code === 'NONCE_EXPIRED' || code === 'REPLACEMENT_UNDERPRICED' || /already known|known transaction|nonce too low|already imported|underpriced/.test(text)) return;
      if (code === 'INSUFFICIENT_FUNDS') throw fail('INSUFFICIENT_FUNDS');
      throw fail('RPC_UNAVAILABLE');
    }
  };

  /**
   * Waits for saved bytes to be mined to `confirmations`, or for their nonce to go to something else.
   * @returns {Promise<{ receipt: object } | { gone: true }>}
   * @throws {ToolError} TX_PENDING past waitMs: nothing is lost, and a re-run waits on
   */
  ctx.waitMined = async (rec, { confirmations = 1 } = {}) => {
    const until = ctx.now() + ctx.waitMs;
    let movedAt = null;
    for (;;) {
      const receipt = await ctx.rpc(() => ctx.provider.getTransactionReceipt(rec.hash));
      if (receipt) {
        if (confirmations <= 1) return { receipt };
        const head = await ctx.rpc(() => ctx.provider.getBlockNumber());
        if (head - receipt.blockNumber + 1 >= confirmations) return { receipt };
      } else {
        const next = await ctx.rpc(() => ctx.provider.getTransactionCount(rec.from, 'latest'));
        if (next > rec.nonce) {
          // Used by this transaction with a receipt not yet visible, or by another one: give the node time to say which.
          movedAt ??= ctx.now();
          if (ctx.now() - movedAt >= ctx.receiptGraceMs) return { gone: true };
        } else {
          movedAt = null;
        }
      }
      if (ctx.now() >= until) throw fail('TX_PENDING', `Transaction ${rec.hash}.`);
      await ctx.sleep(ctx.pollMs ?? TX_POLL_MS);
    }
  };

  /**
   * A resume's view of saved bytes: mined, gone, or sent again and waited on. `beforeResend` runs only if they are
   * about to go out again, and can refuse: sending them may be what spends the money.
   */
  ctx.settleSaved = async (rec, { beforeResend = null, ...options_ } = {}) => {
    const receipt = await ctx.rpc(() => ctx.provider.getTransactionReceipt(rec.hash));
    if (!receipt) {
      const next = await ctx.rpc(() => ctx.provider.getTransactionCount(rec.from, 'latest'));
      if (next <= rec.nonce) {
        if (beforeResend) beforeResend();
        await ctx.broadcast(rec);
      }
    }
    return ctx.waitMined(rec, options_);
  };

  /** For calls with nothing to lose on a crash (finalize, settle, withdraw): the chain's state is the resume. */
  ctx.sendSimple = async ({ data, value = 0n, maxGasLimit = MAX_ESTIMATED_GAS_LIMIT, to = ctx.contract }) => {
    const estimate = await ctx.estimate({ data, value, to });
    const rec = await ctx.sign({ data, value, to, gasLimit: ctx.gasLimitFor(estimate, maxGasLimit) });
    await ctx.broadcast(rec);
    const { receipt, gone } = await ctx.waitMined(rec);
    if (gone) throw fail('RPC_UNAVAILABLE', 'The transaction was replaced before it was mined.');
    if (receipt.status !== 1) throw fail('CONTRACT_REFUSED', 'The transaction reverted.');
    return { receipt, hash: rec.hash };
  };

  /**
   * The aggregator of a listing: the one it was listed with, which it keeps for its whole life (the contract's
   * aggregatorOf), whatever aggregator the owner has named for new listings since (setVerdikta). Without a listing: the
   * one a listing made now takes (verdikta()). A contract from before aggregatorOf has one aggregator for every
   * listing, and answers with that. Every aggregator met is kept in ctx.aggregatorsMet (address -> Contract).
   */
  const listingAggregators = new Map();
  ctx.aggregatorsMet = new Map();
  ctx.aggregator = async (listingId = null) => {
    const key = listingId === null || listingId === undefined ? null : BigInt(listingId).toString();
    let address = key === null ? null : listingAggregators.get(key);
    if (!address) {
      if (key !== null) {
        try {
          address = await ctx.read('aggregatorOf', [BigInt(key)]);
        } catch (err) {
          if (err?.code !== 'CONTRACT_REFUSED') throw err; // a contract with no aggregatorOf: its one aggregator
        }
        if (address && /^0x0{40}$/.test(address)) throw fail('CONTRACT_REFUSED', `Listing ${key} is not on the contract.`);
      }
      address ??= await ctx.read('verdikta');
      if (key !== null) listingAggregators.set(key, address); // fixed when it was listed
    }
    if (!ctx.aggregatorsMet.has(address)) ctx.aggregatorsMet.set(address, new Contract(address, AGGREGATOR_ABI, ctx.provider));
    return ctx.aggregatorsMet.get(address);
  };

  /** The aggregator a claim's rounds run on: its listing's. */
  ctx.aggregatorOfClaim = async (claimId) => ctx.aggregator((await ctx.read('getClaim', [claimId])).listingId);

  return ctx;
}

/** The state's stored claim state as its name, with the lens's Revealable. */
export const stateName = (names, value) => names[Number(value)];

/**
 * Which aggregator the server works with.
 *
 * The escrow's aggregator is immutable (BountyEscrow.aggregator()) and is the only one its rounds
 * run on. VERDIKTA_AGGREGATOR_<NETWORK> may name it so the server need not read it, but a value
 * that is NOT the escrow's (a stale address after a redeploy, the other network's) used to be
 * taken as given: analytics, arbiter coverage, the oracle check and the round history then read a
 * contract the bounties do not use, and said so to nobody (review 2026-12-09).
 *
 * The escrow's own answer wins. A configured value that differs is an operator error, logged at
 * error level at start with both addresses, and not used. When the escrow cannot be read the
 * configured value is used unverified, with a warning (the server's other start-up reads degrade
 * the same way), and `verified` is false.
 *
 * @param {{ configured?: string|null, readEscrowAggregator: () => Promise<string>, logger?: object }} o
 * @returns {Promise<{ aggregator: string|null, source: 'escrow'|'config'|'none', verified: boolean, mismatch: boolean, configured: string|null, onChain: string|null }>}
 */
async function resolveAggregator({ configured = null, readEscrowAggregator, logger = console } = {}) {
  const cfg = configured ? String(configured) : null;
  let onChain = null;
  let readError = null;
  try {
    onChain = String(await readEscrowAggregator());
  } catch (err) {
    readError = err;
  }
  if (onChain && /^0x[0-9a-fA-F]{40}$/.test(onChain) && !/^0x0{40}$/.test(onChain)) {
    const mismatch = !!cfg && cfg.toLowerCase() !== onChain.toLowerCase();
    if (mismatch) {
      logger.error('❌ CONFIGURATION ERROR: the configured VERDIKTA_AGGREGATOR is not the escrow\'s aggregator(). ' +
        'Using the escrow\'s. Fix or remove the VERDIKTA_AGGREGATOR_<NETWORK> setting.', { configured: cfg, escrowAggregator: onChain });
    }
    return { aggregator: onChain, source: 'escrow', verified: true, mismatch, configured: cfg, onChain };
  }
  if (cfg) {
    logger.warn('⚠️  Could not read the escrow\'s aggregator(); using the configured VERDIKTA_AGGREGATOR UNVERIFIED', {
      configured: cfg, msg: readError ? readError.message : `escrow answered ${onChain}`
    });
    return { aggregator: cfg, source: 'config', verified: false, mismatch: false, configured: cfg, onChain: null };
  }
  logger.warn('Could not read the escrow\'s aggregator', { msg: readError ? readError.message : `escrow answered ${onChain}` });
  return { aggregator: null, source: 'none', verified: false, mismatch: false, configured: null, onChain: null };
}

module.exports = { resolveAggregator };

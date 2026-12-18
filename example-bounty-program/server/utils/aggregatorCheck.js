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
 * the same way), and `verified` is false: the caller then keeps asking (recheckUntilVerified).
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

/**
 * After a start at which the escrow could not be read (`first.verified` false): read it again,
 * after `minDelayMs` and then with doubling waits up to `maxDelayMs`, until one read succeeds.
 * Without this the configured address was used unverified for the life of the process, however
 * briefly the RPC was down at start (review 2026-12-09, second pass). On the first successful read
 * `onResolved(result, { changed })` is called once with resolveAggregator()'s result; `changed` is
 * true when the escrow's aggregator is not the address in use (the caller re-points its services).
 * A mismatch is logged as the configuration error it is. Returns { stop() }; the timer is unref'd.
 */
function recheckUntilVerified({
  first, configured = null, readEscrowAggregator, onResolved, logger = console,
  minDelayMs = 30_000, maxDelayMs = 10 * 60_000, setTimer = setTimeout, clearTimer = clearTimeout,
} = {}) {
  if (!first || first.verified) return { stop() {} };
  let stopped = false;
  let delay = minDelayMs;
  let timer = null;
  // The failed read was reported at start; repeat only an error (a mismatch).
  const quiet = { error: (...a) => logger.error(...a), warn() {}, info() {} };
  const schedule = () => {
    timer = setTimer(attempt, delay);
    if (timer && typeof timer.unref === 'function') timer.unref();
  };
  async function attempt() {
    if (stopped) return;
    const result = await resolveAggregator({ configured, readEscrowAggregator, logger: quiet });
    if (stopped) return;
    if (!result.verified) {
      delay = Math.min(delay * 2, maxDelayMs);
      schedule();
      return;
    }
    const changed = !first.aggregator || String(first.aggregator).toLowerCase() !== result.aggregator.toLowerCase();
    logger.info('Escrow aggregator() read after an unverified start', { aggregator: result.aggregator, changed, mismatch: result.mismatch });
    try {
      await onResolved(result, { changed });
    } catch (err) {
      logger.error('Could not apply the escrow\'s aggregator after the re-check', { msg: err && err.message });
    }
  }
  schedule();
  return { stop() { stopped = true; if (timer) clearTimer(timer); } };
}

module.exports = { resolveAggregator, recheckUntilVerified };

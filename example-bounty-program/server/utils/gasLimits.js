/**
 * Gas limits for the v2 calls, measured against the real v2 contracts (2026-11-23, in-process
 * network): drawJury 2.0M (K = 6), 3.7M (K = 12), 13.5M (K = 50 with beacons); closeFailedRound up
 * to 2.38M (K = 50); startPreparedSubmission up to 3.35M when the request settles two due 50-juror
 * rounds first.
 */

// Per-transaction gas cap (2^24 = 16,777,216, EIP-7825), less headroom. A limit above it is
// refused by the node, so every margin is clamped here.
const TX_GAS_CAP = 16_500_000n;
// drawJury when its cost can't be estimated: enough for a 50-juror beacon draw.
const DRAW_GAS_LIMIT_FALLBACK = TX_GAS_CAP;
// startPreparedSubmission: the least to send. The request may settle up to 2 due rounds first
// (3.35M measured). It is a FLOOR, not the limit: a start also judges every sibling round in
// flight that already has a result (BountyEscrow._requireNoPassingSubmission, about 160k gas each
// on a Jumbo jury, about 10M with all 64 slots full), so the limit handed to a caller is a live
// estimate plus a margin (ContractService.estimateStartGas), and TX_GAS_CAP when the node cannot
// estimate. A fixed 6M ran out on a crowded bounty that the chain itself would have accepted.
const START_GAS_LIMIT = 6_000_000n;
// What a start can cost MORE than its estimate by the time it is mined, which a percentage of a
// small estimate does not cover: rounds of the same requester falling due in between (the request
// settles up to 2 first: 3.35M measured on 50-juror rounds) and sibling rounds getting a result
// (about 160k each to judge; a few can land in the minutes between the estimate and the block).
// Added to the estimate after the margin, capped at TX_GAS_CAP like every limit.
const START_SETTLE_HEADROOM = 3_350_000n;
const START_SIBLING_GAS = 160_000n;
const START_SIBLING_HEADROOM_COUNT = 4n;
const START_GAS_HEADROOM = START_SETTLE_HEADROOM + START_SIBLING_GAS * START_SIBLING_HEADROOM_COUNT;
const capGas = (g) => (g > TX_GAS_CAP ? TX_GAS_CAP : g);

module.exports = { TX_GAS_CAP, DRAW_GAS_LIMIT_FALLBACK, START_GAS_LIMIT, START_GAS_HEADROOM, capGas };

// Shared set-up for the settlement tests (build node P2c): the default listing of design §7.1,
// the merged ABI (contract + lens), and one helper per step of a claim's life up to settle.
// The values match StakeAttestation.claims.test.js (P2b) and @verdikta/common's
// test/fixtures/code-review/code_review.bug.json stake block.
const hre = require("hardhat");
const { ethers } = hre;
const { time, mine } = require("@nomicfoundation/hardhat-network-helpers");
const { linkedFactory } = require("./linked");

const { parseEther, ZeroAddress, ZeroHash, sha256, toUtf8Bytes } = ethers;

// ---- enums, in declaration order ----
const ListingState = { Listed: 0n, Open: 1n, Depleted: 2n, Rolled: 3n, Closed: 4n };
const Outcome = { INVALID: 0n, DUPLICATE: 1n, LOW: 2n, MEDIUM: 3n, HIGH: 4n, CRITICAL: 5n };
const OUTCOME_NAMES = ["INVALID", "DUPLICATE", "LOW", "MEDIUM", "HIGH", "CRITICAL"];
const ClaimState = {
  Committed: 0n, Revealable: 1n, Revealed: 2n, Judged: 3n, Disputed: 4n, Settled: 5n, Expired: 6n, RoundFailed: 7n,
};
const Expiry = { None: 0n, Undisclosed: 1n, Unrevealed: 2n, RoundsFailed: 3n, SubmissionsRefused: 4n, RoundsUnanswered: 5n };
// The v2 aggregator's round phases (getRoundInfo).
const Phase = { Draw: 1n, Beacons: 2n, Commit: 3n, Closing: 4n, Reveal: 5n, Final: 6n, Settled: 7n, Failed: 8n, Cancelled: 9n };
const DisputeResult = { None: 0n, Pending: 1n, Held: 2n, Overturned: 3n, NoVerdict: 4n };
// Which dispute-panel round a claim's dispute fields describe (errata E7-E9): the maker's dispute,
// the escrow's confirmation (P17), the hunter's appeal (P16).
const DisputeKind = { None: 0n, Maker: 1n, Confirmation: 2n, Appeal: 3n };

const HOUR = 3600n;
const DAY = 24n * HOUR;
const FIX = 14n * DAY;
const DISPUTE = 72n * HOUR;
const GRACE = 48n * HOUR;
const REVEAL = 7n * DAY;

const SCALE = 1_000_000;
const T = 500_001;

const LISTING_CID = "QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG";
const DISPUTE_CID = "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
const CT_CID = "bafybeihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";
const BCID = "bafkreidivzimqfqtoqxkrpge6bjyhlvxqs3rhe73owtmdulaxr5do5in7u";
const JUSTIFICATION = "bafkreihjustificationcidxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";
// The maker's dispute statement, pinned (erratum E2: only its CID reaches the request).
const STATEMENT_CID = "bafkreistatementofthemakerxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";
const REPO = "https://github.com/acme/vault";
const COMMIT = "9c1e4f0a3b7d2e5c8f1a4b6d9e0c3f5a7b2d4e6f";

const ARCHIVE = sha256(toUtf8Bytes("claim archive"));
// A distinct archive per claim the helpers make (pass `archive` to choose one): two valid claims
// of one archive on a listing settle the second as DUPLICATE (review 2026-11-26 #9).
let archiveCounter = 0;
const freshArchive = () => sha256(toUtf8Bytes(`claim archive ${++archiveCounter}`));
const CT = sha256(toUtf8Bytes("claim archive, encrypted to the disclosure key"));
const CK = "0x" + "11".repeat(16);
const EK = "0x" + "22".repeat(32);

const LISTING_FEE = parseEther("0.01");
// common's bugSpec.stake: LOW 0, MEDIUM 0.1 ETH, HIGH 0.4 ETH, CRITICAL 2 ETH; MEDIUM counted.
const AWARDS = [0n, parseEther("0.1"), parseEther("0.4"), parseEther("2")];
const TOP = AWARDS[3];
const BOND = parseEther("0.02");
const ORACLE = {
  requestedClass: 133n,
  maxOracleFee: parseEther("0.00012"),
  disputeMaxOracleFee: parseEther("0.0002"),
  estimatedBaseCost: parseEther("0.000001"),
  alpha: 500n,
  maxFeeBasedScaling: 1n,
  minOracleFee: 0n, // the v2 fee floor: none
  withBeacons: false,
  // the jury every round of the listing asks for: the Small class preset (K, M, N, P, timeout)
  jury: { K: 6, M: 5, N: 4, P: 3, timeout: 900 },
};
// The v2 mock's maxTotalFee at its defaults, no floor, no beacons: eff x (K + K x bonusFactor / 10)
// + eff x (draw + promote rewards) = eff x (6 + 6 + 2 + 1) = 15 eff, eff = min(fee, ceiling). F is
// the bonusFactor, in tenths; P is not in the formula (a round's P bonuses total K x F / 10 fees). quote() is
// the formula; a test that moves the aggregator's settings reads the live quote (commitPrice,
// disputeFee) instead, and "FEE is the live quote" holds the two equal.
const QUOTE = { K: 6n, F: 10n, DRAW: 2n, PROMOTE: 1n };
function quote(fee, { ceiling = parseEther("0.0004"), minFee = 0n, beacons = 0n, q = QUOTE } = {}) {
  const eff = fee < ceiling ? fee : ceiling;
  const juror = minFee > eff ? minFee : eff;
  return juror * (q.K + beacons) + (juror * q.F * q.K) / 10n + eff * (q.DRAW + q.PROMOTE);
}
const FEE = quote(ORACLE.maxOracleFee);
const DISPUTE_FEE = quote(ORACLE.disputeMaxOracleFee); // the same for the dispute panel's fee

// The six one-hot verdicts and a few named vectors (order INVALID, DUPLICATE, LOW..CRITICAL).
const oneHot = (i) => OUTCOME_NAMES.map((_, k) => (k === i ? SCALE : 0));
const V = {
  INVALID: oneHot(0),
  DUPLICATE: oneHot(1),
  LOW: oneHot(2),
  MEDIUM: oneHot(3),
  HIGH: oneHot(4),
  CRITICAL: oneHot(5),
};

const atCommit = (commit) => ({ kind: 0n, repo: REPO, baseCommit: commit, chainId: 0n, addr: ZeroAddress });
let commitCounter = 0;
// A fresh, valid 40-hex commit per call, so one maker can hold many listings.
const freshCommit = () => (++commitCounter).toString(16).padStart(40, "0");

function params(overrides = {}) {
  return {
    artifact: atCommit(COMMIT),
    disclosureKey: "0x" + "a1".repeat(32),
    awards: [...AWARDS],
    lowestClassCounted: Outcome.MEDIUM,
    bondWei: BOND,
    fixWindow: 0n,
    disputeWindow: DISPUTE,
    disclosureGrace: 0n,
    revealWindow: REVEAL,
    allowlist: [],
    valueAtRiskUsd: 0n,
    oracle: { ...ORACLE },
    ...overrides,
  };
}

// The views served at the StakeAttestation address by its lens, merged into the contract's ABI.
function mergedAbi(name) {
  const main = hre.artifacts.readArtifactSync(name).abi;
  const lens = hre.artifacts.readArtifactSync("StakeAttestationLens").abi;
  const key = (e) => `${e.type}:${e.name}`;
  const seen = new Set(main.map(key));
  return [
    ...main,
    ...lens.filter((e) => ["function", "event", "error"].includes(e.type) && !seen.has(key(e)) && e.name !== "host"),
  ];
}

// The contract with its program values as deployed (erratum E8's floor at THRESHOLD, an empty
// band; erratum E9's size at 0, so every counted award waits for a confirmation).
async function deployDefaults() {
  const [owner, maker, other, feeRecipient, ...hunters] = await ethers.getSigners();
  const aggregator = await (await ethers.getContractFactory("MockVerdiktaAggregator")).deploy();
  const args = [aggregator.target, owner.address, feeRecipient.address, LISTING_FEE];
  const saDeployed = await (await linkedFactory("StakeAttestation")).deploy(...args);
  const sa = new ethers.Contract(saDeployed.target, mergedAbi("StakeAttestation"), owner);
  return { owner, maker, other, feeRecipient, hunters, hunter: hunters[0], aggregator, sa };
}

// The fixture the tests written before erratum E9 run on (P2a-P2e): the owner sets the
// confirmation size to the default listing's top award, so every award those tests pay is at or
// below it and settles as it did before (E9: "an award exactly at the size, and one below it: no
// confirmation; they settle as today"). The floor stays THRESHOLD, the default: every INVALID
// forfeits, as before E8. The safeguards' own tests start from deployDefaults.
const LEGACY_CONFIRM_ABOVE_WEI = TOP;
async function deploy() {
  const f = await deployDefaults();
  await f.sa.connect(f.owner).setConfirmAboveWei(LEGACY_CONFIRM_ABOVE_WEI);
  return f;
}

function eventsOf(contract, receipt, name) {
  const address = contract.target.toLowerCase();
  return receipt.logs
    .filter((l) => l.address.toLowerCase() === address)
    .map((l) => {
      try {
        return contract.interface.parseLog(l);
      } catch {
        return null;
      }
    })
    .filter((e) => e && e.name === name);
}

async function blockTime(receipt) {
  return BigInt((await ethers.provider.getBlock(receipt.blockNumber)).timestamp);
}

async function listAs(sa, maker, p = params(), { listingCid = LISTING_CID, disputeCid = DISPUTE_CID, knownIssueIds = [] } = {}) {
  const rc = await (await sa.connect(maker).list(p, listingCid, disputeCid, knownIssueIds)).wait();
  return eventsOf(sa, rc, "Listed")[0].args.listingId;
}

// list + the opening fund with `escrow` (default: exactly the top award)
async function openListing(sa, maker, p = params(), opts = {}) {
  const id = await listAs(sa, maker, p, opts);
  const fee = await sa.feeDue(id);
  await sa.connect(maker).fund(id, fee, { value: fee + (opts.escrow ?? p.awards[3]) });
  return id;
}

async function commitAs(sa, hunter, listingId, { archive = freshArchive(), ct = CT, value } = {}) {
  const v = value === undefined ? await sa.commitPrice(listingId) : value;
  const rc = await (await sa.connect(hunter).commit(listingId, archive, ct, { value: v })).wait();
  return { claimId: eventsOf(sa, rc, "Committed")[0].args.claimId, at: await blockTime(rc) };
}

async function claimAs(sa, hunter, listingId, opts = {}) {
  const { claimId, at } = await commitAs(sa, hunter, listingId, opts);
  const rc = await (await sa.connect(hunter).disclose(claimId, opts.cid ?? CT_CID)).wait();
  return { claimId, committedAt: at, disclosedAt: await blockTime(rc) };
}

async function revealAs(sa, hunter, claimId, { bcid = BCID, ck = CK, ek = EK, value } = {}) {
  const v = value === undefined ? await sa.revealTopUp(claimId) : value;
  const rc = await (await sa.connect(hunter).reveal(claimId, bcid, ck, ek, { value: v })).wait();
  const ev = eventsOf(sa, rc, "EvaluationRequested")[0];
  return { rc, requestId: ev ? ev.args.requestId : ZeroHash, at: await blockTime(rc) };
}

// commit, disclose and reveal one claim on a listing whose fix window is 0 (or has ended)
async function revealedClaim(sa, hunter, listingId, opts = {}) {
  const { claimId } = await claimAs(sa, hunter, listingId, opts);
  const { requestId, rc } = await revealAs(sa, hunter, claimId, opts);
  return { claimId, requestId, rc };
}

// ---- the v2 aggregator's round, driven through the mock's hooks ----

// The round a claim has open: its claim round while Revealed, its dispute-panel round while Disputed.
async function openRequestId(sa, claimId) {
  const c = await sa.getClaim(claimId);
  return c.state === ClaimState.Disputed ? c.disputeRequestId : c.requestId;
}

// getRoundInfo as an object.
async function roundInfo(aggregator, requestId) {
  const r = await aggregator.getRoundInfo(requestId);
  return {
    phase: r.phase, requestBlock: r.requestBlock, sealedHash: r.sealedHash, closeBlock: r.closeBlock,
    received: r.received, baseFees: r.baseFees, bonuses: r.bonuses, rewards: r.rewards,
    deadline: r.deadline, windowEnd: r.windowEnd, commits: r.commits, requestTime: r.requestTime,
  };
}

// What the round has not spent (the refund at its end, to the requester, or to the committers and the arbiter pool).
async function leftover(aggregator, requestId) {
  const r = await roundInfo(aggregator, requestId);
  return r.received - r.baseFees - r.bonuses - r.rewards;
}

// Draw a claim's open round through StakeAttestation.drawJury (the wallet earns the reward):
// mine to block B+2 first. A round already drawn is left alone. With beacons this only starts
// the stage (scriptBeacons, then draw again).
async function drawAs(sa, aggregator, claimId, caller) {
  const requestId = await openRequestId(sa, claimId);
  const r = await roundInfo(aggregator, requestId);
  if (r.phase !== Phase.Draw && r.phase !== Phase.Beacons) return requestId;
  const now = BigInt(await ethers.provider.getBlockNumber());
  if (now < r.requestBlock + 2n) await mine(Number(r.requestBlock + 2n - now));
  await (caller ? sa.connect(caller) : sa).drawJury(claimId);
  return requestId;
}

// Draw a claim's open round, then let its deadline pass: finalize then settles it at the
// aggregator, a failed round (refund to the requester: too few commits).
async function expireRound(sa, aggregator, claimId) {
  const requestId = await drawAs(sa, aggregator, claimId);
  const { deadline } = await roundInfo(aggregator, requestId);
  const now = BigInt(await time.latest());
  if (now <= deadline) await time.increaseTo(deadline + 1n);
  return requestId;
}

// the jury's vector arrives at the aggregator (drawn first; the round finalizes there); then finalize
async function judgeAs(sa, aggregator, caller, claimId, vector, justification = JUSTIFICATION) {
  const requestId = await drawAs(sa, aggregator, claimId);
  await aggregator.scriptResult(requestId, vector.map(BigInt), justification);
  const rc = await (await sa.connect(caller).finalize(claimId)).wait();
  return { rc, at: await blockTime(rc) };
}

// the maker disputes a judged claim, paying the live dispute fee unless `value` says otherwise
async function disputeAs(sa, maker, claimId, { statementCid = STATEMENT_CID, value } = {}) {
  const { listingId } = await sa.getClaim(claimId);
  const v = value === undefined ? await sa.disputeFee(listingId) : value;
  const rc = await (await sa.connect(maker).dispute(claimId, statementCid, { value: v })).wait();
  const ev = eventsOf(sa, rc, "Disputed")[0];
  return { rc, requestId: ev.args.requestId, wallet: ev.args.wallet, at: await blockTime(rc) };
}

// the dispute panel's vector arrives at the aggregator; then the second finalize
async function judgeDisputeAs(sa, aggregator, caller, claimId, vector, justification = JUSTIFICATION) {
  const disputeRequestId = await drawAs(sa, aggregator, claimId);
  await aggregator.scriptResult(disputeRequestId, vector.map(BigInt), justification);
  const rc = await (await sa.connect(caller).finalize(claimId)).wait();
  return { rc, at: await blockTime(rc) };
}

// anyone starts a judged claim's confirmation (erratum E9), paid from the listing's escrow
async function confirmAs(sa, caller, claimId, overrides = {}) {
  const rc = await (await sa.connect(caller).confirm(claimId, overrides)).wait();
  const ev = eventsOf(sa, rc, "ConfirmationRequested")[0];
  return { rc, requestId: ev.args.requestId, wallet: ev.args.wallet, prepayWei: ev.args.prepayWei, at: await blockTime(rc) };
}

// the hunter appeals a claim round's INVALID (erratum E7), or with `retrigger` re-triggers the
// appeal's round after one with no verdict, paying the live dispute fee unless `value` says otherwise
async function appealAs(sa, hunter, claimId, { value, retrigger = false, ...overrides } = {}) {
  const { listingId } = await sa.getClaim(claimId);
  const v = value === undefined ? await sa.disputeFee(listingId) : value;
  const rc = await (await sa.connect(hunter)[retrigger ? "retrigger" : "appeal"](claimId, { value: v, ...overrides })).wait();
  const ev = eventsOf(sa, rc, "Appealed")[0];
  return { rc, requestId: ev.args.requestId, wallet: ev.args.wallet, prepayWei: ev.args.prepayWei, at: await blockTime(rc) };
}

// past the dispute window of a claim judged at `judgedAt`
async function afterDisputeWindow(sa, claimId) {
  const c = await sa.getClaim(claimId);
  const l = await sa.getListing(c.listingId);
  const at = c.judgedAt + l.disputeWindow;
  const now = BigInt(await time.latest());
  if (now < at) await time.setNextBlockTimestamp(at);
}

// a late claim (decision D6) on a Rolled or Closed listing: the commit-shaped first step
async function lateAs(sa, hunter, listingId, { archive = freshArchive(), ct = CT, value } = {}) {
  const v = value === undefined ? await sa.commitPrice(listingId) : value;
  const rc = await (await sa.connect(hunter).lateClaim(listingId, archive, ct, { value: v })).wait();
  return { claimId: eventsOf(sa, rc, "LateClaim")[0].args.claimId, at: await blockTime(rc), rc };
}

// ... and its disclosure (erratum E5 applies to late claims too)
async function lateClaimAs(sa, hunter, listingId, opts = {}) {
  const { claimId, at } = await lateAs(sa, hunter, listingId, opts);
  const rc = await (await sa.connect(hunter).disclose(claimId, opts.cid ?? CT_CID)).wait();
  return { claimId, committedAt: at, disclosedAt: await blockTime(rc) };
}

// The record of a listing's artifact hash (the lens's recordByHash), and one listing's entry in it.
async function recordOf(sa, listingId) {
  const { artifactHash } = await sa.getListing(listingId);
  return sa.recordByHash(artifactHash);
}
function listingIn(record, listingId) {
  return record.listings.find((l) => l.listingId === BigInt(listingId));
}
// A record's numbers as plain arrays and bigints, for deep equality.
const outcomesOf = (h) => [...h.outcomes].map(BigInt);
const lateOutcomesOf = (h) => [...h.lateOutcomes].map(BigInt);
const findingIds = (r) => [...r.findings].map((f) => f.claimId);
const flagIds = (r) => [...r.flags].map((f) => f.claimId);

module.exports = {
  ListingState, Outcome, OUTCOME_NAMES, ClaimState, Expiry, DisputeResult, DisputeKind, Phase, QUOTE, quote,
  openRequestId, roundInfo, leftover, drawAs, expireRound,
  HOUR, DAY, FIX, DISPUTE, GRACE, REVEAL, SCALE, T,
  LISTING_CID, DISPUTE_CID, CT_CID, BCID, JUSTIFICATION, STATEMENT_CID, REPO, COMMIT,
  ARCHIVE, freshArchive, CT, CK, EK, LISTING_FEE, AWARDS, TOP, BOND, ORACLE, FEE, DISPUTE_FEE, V, oneHot,
  atCommit, freshCommit, params, mergedAbi, deploy, deployDefaults, LEGACY_CONFIRM_ABOVE_WEI, eventsOf, blockTime,
  listAs, openListing, commitAs, claimAs, revealAs, revealedClaim, judgeAs, afterDisputeWindow,
  disputeAs, judgeDisputeAs, confirmAs, appealAs, lateAs, lateClaimAs,
  recordOf, listingIn, outcomesOf, lateOutcomesOf, findingIds, flagIds,
};

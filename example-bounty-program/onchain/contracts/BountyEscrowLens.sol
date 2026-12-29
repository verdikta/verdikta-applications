// SPDX-License-Identifier: MIT
pragma solidity 0.8.23;

import {IVerdiktaAggregator} from "./interfaces/IVerdiktaAggregator.sol";
import {BountyEscrow} from "./BountyEscrow.sol";
import {BountyRules} from "./BountyRules.sol";

/// @dev The beacon contract's view the aggregator reads (verdikta-dispatcher JuryBeacons.result):
///      state 2 = the quorum is in (draw), 3 = missed (the next draw ends the round).
interface IJuryBeaconsView {
    function result(address aggregator, bytes32 aggId)
        external view returns (uint8 state, bytes32 mix, uint256 readyAt, address[] memory payees);
}

/// @dev The aggregator's live jury limits beyond IVerdiktaAggregator (T+ and the keeper), and the
///      keeper's shortlist. Read with try/catch: an aggregator without them (a test mock) skips
///      that bound.
interface IAggregatorLimits {
    function tPlus() external view returns (uint40);
    function keeper() external view returns (address);
}
interface IKeeperShortlist {
    function shortlistSize() external view returns (uint16);
}

/// @title BountyEscrowLens
/// @notice The BountyEscrow's read-only convenience views, kept in a separate contract so the
///         escrow's runtime bytecode stays under the EIP-170 size limit. Pure reads: no state,
///         no owner, no way to write anything.
/// @dev Two ways to call it, same answers:
///   1. AT THE ESCROW ADDRESS, with the escrow's merged ABI (escrow + lens). The escrow's
///      fallback forwards every selector it does not implement itself to this contract via a
///      STATICCALL-guarded delegatecall (see BountyEscrow.fallback / lensDelegate). Callers
///      need no second address and see no difference from a view living in the escrow.
///   2. Directly at this contract's address (`BountyEscrow.lens()`), e.g. from a block
///      explorer's read tab, where the escrow's verified source does not list these views.
///
///   Every read goes through the escrow's own external getters (getBounty, getSubmission,
///   activeEvaluations, ...), never raw storage slots, so there is no storage layout to keep in
///   sync between the two contracts. `escrow` is an immutable — part of the code, not
///   storage — so it is intact when this code runs under delegatecall. The aggregator is read
///   from the escrow (aggregator()), and a round's jury from the aggregator (getJury).
///
///   Created exactly once, by the escrow's constructor (msg.sender at construction IS the
///   escrow). There is no setter anywhere: the pair is fixed for life, like every other rule
///   of the escrow.
contract BountyEscrowLens {
    BountyEscrow public immutable escrow;

    /// @notice Page size cap for getBounties.
    uint256 public constant MAX_BATCH = 100;

    /// @notice The escrow's constants (see BountyEscrow for what each one means). Their getters live
    ///         here to keep the escrow's bytecode small; like every lens view they answer at the
    ///         escrow's address.
    uint256 public constant MAX_ACTIVE_EVALUATIONS = BountyRules.MAX_ACTIVE_EVALUATIONS;
    uint256 public constant MAX_ROUNDS = BountyRules.MAX_ROUNDS;
    uint256 public constant RERUN_WINDOW = BountyRules.RERUN_WINDOW;
    uint256 public constant MAX_SUBMISSIONS_PER_BOUNTY = BountyRules.MAX_SUBMISSIONS_PER_BOUNTY;
    uint256 public constant MIN_CID_LENGTH = BountyRules.MIN_CID_LENGTH;
    uint256 public constant MAX_CID_LENGTH = BountyRules.MAX_CID_LENGTH;
    uint256 public constant MAX_ALPHA = BountyRules.MAX_ALPHA;
    uint256 public constant MAX_FEE_SCALING_FACTOR = BountyRules.MAX_FEE_SCALING_FACTOR;
    uint256 public constant PAYOUT_GAS_LIMIT = BountyRules.PAYOUT_GAS_LIMIT;
    uint256 public constant INLINE_REFUND_GAS_LIMIT = BountyRules.INLINE_REFUND_GAS_LIMIT;
    /// @notice The gas a resolving call (finalizeSubmission, closeFailedRound, a re-run) must still
    ///         hold when it reaches the inline recovery of the unspent prepay; below it the call
    ///         reverts with "gas below INLINE_REFUND_GAS_NEEDED". A gas estimate allows for it.
    uint256 public constant INLINE_REFUND_GAS_NEEDED = BountyRules.INLINE_REFUND_GAS_NEEDED;
    /// @notice The gas limit to send one of the escrow's calls with, for a caller that sizes it
    ///         without the website: min(cap, max(floor, estimate + estimate / 4 + headroom)), where
    ///         `estimate` is the node's eth_estimateGas for the call. `selector` is the function's
    ///         four bytes. A call that starts a jury round gets a floor and a headroom, because
    ///         what it costs can grow between the estimate and the block; closeFailedRound gets a
    ///         floor, because its estimate can pass with too little gas for the settle inside it.
    ///         Every other call: its estimate and a quarter, under the cap. Unused gas is not
    ///         charged. The figures are the website's and the agent scripts' own.
    function gasFor(bytes4 selector) external pure returns (uint256 floor, uint256 headroom, uint256 cap) {
        cap = BountyRules.TX_GAS_CAP;
        if (
            selector == BountyEscrow.submitAndStart.selector || selector == BountyEscrow.startPreparedSubmission.selector
                || selector == BountyEscrow.rerunSubmission.selector
        ) (floor, headroom) = (BountyRules.START_GAS_FLOOR, BountyRules.START_GAS_HEADROOM);
        else if (selector == BountyEscrow.closeFailedRound.selector) floor = BountyRules.CLOSE_FAILED_ROUND_GAS_FLOOR;
    }

    /// @notice The version of the escrow and this lens (BountyRules.VERSION).
    string public constant version = BountyRules.VERSION;
    uint256 public constant SCORE_SCALE = BountyRules.SCORE_SCALE;
    uint256 public constant SCORE_DIVISOR = BountyRules.SCORE_DIVISOR;
    string public constant ADDENDUM = "";

    /// @notice A submission's current round as the aggregator sees it, and what the escrow's rule
    ///         (BountyRules) makes of it.
    struct OracleResult {
        bool started;              // a round has been started (an aggregation id exists)
        bool hasResult;            // the round has a result (finalizeSubmission will judge it)
        uint8 phase;               // the aggregator's phase (IVerdiktaAggregator); 0 if not started
        uint8 outcome;             // BountyRules.Outcome: 0 not ready, 1 no result, 2 pass, 3 soft fail, 4 hard fail
        uint8 rounds;              // rounds started for this submission (at most MAX_ROUNDS)
        uint256 passCount;         // scores >= threshold in this round's result (Q-of-N)
        uint256 deadline;          // the round's deadline (0 until drawn); settle is due after it
        uint256 requestTime;       // when the round was requested (draws stop a day later)
        uint256[] scores;          // the aggregated scores (see escrow.SCORE_SCALE()), empty if none
        string justificationCids;  // the result's justification CIDs, empty if none
    }

    constructor() {
        escrow = BountyEscrow(payable(msg.sender));
    }

    /// @dev Reached when the escrow forwards a selector that neither contract implements
    ///      (a mistyped function name, or an ABI from another release). A readable reason
    ///      instead of the empty revert data a missing selector would otherwise produce.
    fallback() external {
        revert("unknown function");
    }

    // ------------- Bounty views -------------

    /// @notice The raw `bounties` getter (one entry, its fields as separate values): what the escrow's
    ///         public array used to answer, kept here to save the escrow's bytecode. Same values as
    ///         getBounty, without the wrapping struct.
    function bounties(uint256 bountyId) external view returns (
        address creator,
        string memory evaluationCid,
        uint64 requestedClass,
        uint8 threshold,
        uint128 payoutWei,
        uint64 createdAt,
        uint64 submissionDeadline,
        BountyEscrow.BountyStatus status,
        address winner,
        uint64 submissions,
        address targetHunter,
        uint128 creatorDeterminationPayment,
        uint128 arbiterDeterminationPayment,
        uint64 creatorAssessmentWindowSize,
        BountyEscrow.OracleParams memory oracle,
        uint8 juryK,
        uint8 juryM,
        uint8 juryN,
        uint8 juryP,
        uint40 juryTimeout,
        uint8 quota,
        uint8 forfeitLine,
        uint128 bond,
        uint8 outcomes
    ) {
        _returnFlat(abi.encode(escrow.getBounty(bountyId)));
    }

    /// @notice The raw `subs` getter (one entry, its fields as separate values): what the escrow's
    ///         public array used to answer, kept here to save the escrow's bytecode. Same values as
    ///         getSubmission, without the wrapping struct.
    function subs(uint256 bountyId, uint256 submissionId) external view returns (
        address hunter,
        string memory hunterCid,
        address evalWallet,
        bytes32 verdiktaAggId,
        BountyEscrow.SubmissionStatus status,
        uint8 acceptance,
        uint8 rejection,
        uint64 submittedAt,
        uint64 finalizedAt,
        uint96 ethMaxBudget,
        uint64 creatorWindowEnd,
        address funder,
        address bondFunder,
        uint96 bondHeld,
        uint64 rerunDeadline,
        uint8 rounds,
        uint8 passCount
    ) {
        _returnFlat(abi.encode(escrow.getSubmission(bountyId, submissionId)));
    }

    /// @dev Return an ABI-encoded dynamic struct as its fields: the same bytes without the leading
    ///      offset word (inside the struct, offsets count from its own start).
    function _returnFlat(bytes memory enc) private pure {
        assembly ("memory-safe") {
            return(add(enc, 64), sub(mload(enc), 32))
        }
    }

    /// @notice Get the effective status of a bounty for frontend display
    /// @dev Returns: "OPEN", "EXPIRED", "AWARDED", or "CLOSED"
    /// @return status One of four status strings
    function getEffectiveBountyStatus(uint256 bountyId)
        external view returns (string memory)
    {
        BountyEscrow.Bounty memory b = escrow.getBounty(bountyId);

        // Terminal states first
        if (b.status == BountyEscrow.BountyStatus.Awarded) return "AWARDED";
        if (b.status == BountyEscrow.BountyStatus.Closed) return "CLOSED";

        // Open enum, but check if deadline passed
        if (b.status == BountyEscrow.BountyStatus.Open) {
            if (block.timestamp >= b.submissionDeadline) {
                return "EXPIRED"; // Deadline passed, awaiting closeExpiredBounty
            }
            return "OPEN"; // Active, accepting submissions
        }

        return "UNKNOWN"; // Should never happen
    }

    /// @notice Would a new submission (submitAndStart, or prepareSubmission on a windowed bounty) be
    ///         accepted for this bounty RIGHT NOW (ignoring who calls, and what a start also needs)?
    /// @dev Open, before the effective prepare cutoff (see prepareCutoff — on windowed bounties
    ///      the creator window must still fit before the deadline), and on windowed bounties
    ///      below MAX_SUBMISSIONS_PER_BOUNTY. Does NOT consider targetHunter: on a targeted
    ///      bounty only that address can prepare — compare it yourself.
    function isAcceptingSubmissions(uint256 bountyId) external view returns (bool) {
        BountyEscrow.Bounty memory b = escrow.getBounty(bountyId);
        if (b.status != BountyEscrow.BountyStatus.Open) return false;
        if (block.timestamp > _prepareCutoff(b)) return false;
        if (b.creatorAssessmentWindowSize > 0 &&
            escrow.submissionCount(bountyId) >= MAX_SUBMISSIONS_PER_BOUNTY) return false;
        return true;
    }

    /// @notice Why the aggregator would refuse a request with this bounty's jury RIGHT NOW, or ""
    ///         if it would accept it. The escrow checks only the jury's structure at create; the
    ///         live limits are owner-set and checked by each request (review 2026-11-26 #19, an
    ///         accepted limitation: a hunter checks a bounty's terms before working on it, and
    ///         this view is how). Reasons: "timeout at or below tPlus", "timeout below 900 s", "timeout above
    ///         maxTimeout", "timeout above one day", "K above maxJury", "K above the keeper's
    ///         shortlist". nextAction answers DEAD (a start) or AWAIT_EXPIRY (a re-run) while
    ///         this is non-empty.
    function juryProblem(uint256 bountyId) external view returns (string memory) {
        return _juryProblem(escrow.getBounty(bountyId), escrow.aggregator());
    }

    function _juryProblem(BountyEscrow.Bounty memory b, IVerdiktaAggregator agg)
        internal view returns (string memory)
    {
        uint256 t = b.juryTimeout;
        try IAggregatorLimits(address(agg)).tPlus() returns (uint40 tp) {
            if (t <= tp) return "timeout at or below tPlus";
        } catch {}
        if (t < 900) return "timeout below 900 s";   // AggregatorLib.MIN_TIMEOUT, whatever T+ is
        if (t > agg.maxTimeout()) return "timeout above maxTimeout";
        if (t > 1 days) return "timeout above one day";
        if (b.juryK > agg.maxJury()) return "K above maxJury";
        try IAggregatorLimits(address(agg)).keeper() returns (address k) {
            try IKeeperShortlist(k).shortlistSize() returns (uint16 sl) {
                if (b.juryK > sl) return "K above the keeper's shortlist";
            } catch {}
        } catch {}
        return "";
    }

    /// @notice Check if a bounty can be closed (deadline passed, no active evals)
    function canBeClosed(uint256 bountyId) external view returns (bool) {
        BountyEscrow.Bounty memory b = escrow.getBounty(bountyId);

        if (b.status != BountyEscrow.BountyStatus.Open) return false;
        if (block.timestamp < b.submissionDeadline) return false;

        // Nothing in evaluation or awaiting a re-run: closeExpiredBounty requires the pending
        // list to be empty (activeEvaluations alone misses AwaitingRerun submissions).
        return escrow.pendingSubmissionIds(bountyId).length == 0;
    }

    /// @notice The last timestamp at which a new submission (submitAndStart, or prepareSubmission on
    ///         a windowed bounty) can succeed for this bounty:
    ///         deadline - 1 for plain bounties; on windowed bounties the creator window must
    ///         end at least two seconds before the deadline (one second to start), so it is
    ///         deadline - window - 2. May already be in the past. 0 if the bounty is not Open.
    function prepareCutoff(uint256 bountyId) external view returns (uint256) {
        return _prepareCutoff(escrow.getBounty(bountyId));
    }

    function _prepareCutoff(BountyEscrow.Bounty memory b) internal pure returns (uint256) {
        if (b.status != BountyEscrow.BountyStatus.Open) return 0;
        uint256 d = b.submissionDeadline;
        uint256 w = b.creatorAssessmentWindowSize;
        if (w == 0) return d - 1;
        return d > w + 2 ? d - w - 2 : 0;
    }

    /// @notice What submitAndStart and startPreparedSubmission take RIGHT NOW: requiredPrepay plus
    ///         the hunter bond.
    function startValue(uint256 bountyId) public view returns (uint256) {
        return escrow.requiredPrepay(bountyId) + escrow.getBounty(bountyId).bond;
    }

    // ------------- Agent-facing views -------------
    // These exist so an agent can drive the whole lifecycle with ONLY the escrow's merged ABI
    // and a plain RPC: batch reads instead of one call per item, the oracle result without
    // the aggregator's ABI, and a single "what should I do now" answer per submission.

    /// @notice Every submission of a bounty in one call. Bounded by MAX_SUBMISSIONS_PER_BOUNTY
    ///         on windowed bounties only; a non-windowed bounty has no prepare cap, so an
    ///         indexer should prefer getSubmissionsPage there (this call is fine for the
    ///         ordinary handful of submissions, but a junk-flooded bounty can exceed an RPC
    ///         provider's eth_call gas allowance).
    function getSubmissions(uint256 bountyId)
        external view returns (BountyEscrow.Submission[] memory out)
    {
        require(bountyId < escrow.bountyCount(), "bad bountyId");
        uint256 n = escrow.submissionCount(bountyId);
        out = new BountyEscrow.Submission[](n);
        for (uint256 i = 0; i < n; i++) out[i] = escrow.getSubmission(bountyId, i);
    }

    /// @notice Up to MAX_BATCH submissions of a bounty starting at `start` (clamped to what
    ///         exists). An empty array means `start` is past the end. Page with
    ///         start += result.length; submission id == start + index.
    function getSubmissionsPage(uint256 bountyId, uint256 start, uint256 count)
        external view returns (BountyEscrow.Submission[] memory out)
    {
        require(bountyId < escrow.bountyCount(), "bad bountyId");
        uint256 n = escrow.submissionCount(bountyId);
        if (start >= n) return new BountyEscrow.Submission[](0);
        if (count > MAX_BATCH) count = MAX_BATCH;
        uint256 end = start + count;
        if (end > n) end = n;
        out = new BountyEscrow.Submission[](end - start);
        for (uint256 i = start; i < end; i++) out[i - start] = escrow.getSubmission(bountyId, i);
    }

    /// @notice Up to MAX_BATCH bounties starting at `start` (clamped to what exists). An
    ///         empty array means `start` is past the end. Page with start += result.length.
    function getBounties(uint256 start, uint256 count)
        external view returns (BountyEscrow.Bounty[] memory out)
    {
        uint256 n = escrow.bountyCount();
        if (start >= n) return new BountyEscrow.Bounty[](0);
        if (count > MAX_BATCH) count = MAX_BATCH;
        uint256 end = start + count;
        if (end > n) end = n;
        out = new BountyEscrow.Bounty[](end - start);
        for (uint256 i = start; i < end; i++) out[i - start] = escrow.getBounty(i);
    }

    /// @notice The oracle's view of a submission's current round, proxied so callers need no
    ///         aggregator ABI (see OracleResult).
    function getOracleResult(uint256 bountyId, uint256 submissionId)
        external view returns (OracleResult memory r)
    {
        require(bountyId < escrow.bountyCount(), "bad bountyId");
        BountyEscrow.Bounty memory b = escrow.getBounty(bountyId);
        BountyEscrow.Submission memory s = escrow.getSubmission(bountyId, submissionId);
        r.rounds = s.rounds;
        if (s.verdiktaAggId == bytes32(0)) return r;
        IVerdiktaAggregator agg = escrow.aggregator();
        r.started = true;
        BountyRules.Verdict memory v = BountyRules.judge(agg, s.verdiktaAggId, b.threshold, b.quota, b.forfeitLine, b.outcomes);
        r.hasResult = v.hasResult;
        r.outcome = uint8(v.outcome);
        r.passCount = v.passCount;
        (r.scores, r.justificationCids, ) = agg.getEvaluation(s.verdiktaAggId);
        (r.phase, , , , , , , , r.deadline, , , r.requestTime) = agg.getRoundInfo(s.verdiktaAggId);
    }

    /// @notice What can be done with a submission RIGHT NOW — the on-chain "diagnose".
    /// @dev Every label is the call that will SUCCEED now (not merely the state the submission
    ///      is in). Returns one of:
    ///   "START"          — startPreparedSubmission is callable, by anyone (a windowed bounty's
    ///                      submission whose creator window has expired) — attach startValue().
    ///                      A bounty without a window has no such step: submitAndStart does both
    ///   "AWAIT_SLOT"     — a start or re-run would revert "evaluation slots full": wait for any
    ///                      round of the bounty to resolve
    ///   "AWAIT_CREATOR"  — in its creator window; only the creator can act (creatorApproveSubmission)
    ///   "DRAW"           — escrow.drawJury(bountyId, submissionId): the round is undrawn (from two
    ///                      blocks after its start), or its beacon stage has ended
    ///   "CLOSE_COMMITS"  — aggregator.closeCommits(aggId): T+ has passed with at least M commits
    ///   "PROMOTE"        — aggregator.promote(aggId): the commit phase is closed (from two blocks on,
    ///                      while blockhash(C+1) is in the 8,191-block history)
    ///   "AWAIT_ORACLE"   — the round is in progress (beacons, commits or reveals): wait
    ///   "AWAIT_EARLIER"  — a PASSING result exists but finalize would revert "earlier submission
    ///                      pending": a lower-index submission by another hunter still holds
    ///                      priority. Retry once it resolves (anyone may finalize, close or expire it)
    ///   "FINALIZE"       — call finalizeSubmission: the round has a result. A pass is paid (on an
    ///                      Awarded/Closed bounty it becomes PassedUnpaid), a soft fail awaits a
    ///                      re-run, a hard fail forfeits the bond
    ///   "CLOSE_FAILED"   — call closeFailedRound: the round failed, was cancelled, is past its
    ///                      deadline with no result, or can never be drawn
    ///   "RERUN"          — rerunSubmission (hunter or bond funder) with requiredPrepay()
    ///   "AWAIT_EXPIRY"   — awaiting a re-run that would revert (a LOWER-index round already
    ///                      passes, so it will be paid first, or the aggregator now refuses the
    ///                      bounty's jury, juryProblem): wait for the window, then EXPIRE_RERUN
    ///   "EXPIRE_RERUN"   — call expireRerun: the re-run window has closed (or can no longer re-run)
    ///   "RECOVER_REFUND" — resolved, but unspent prepay is still recoverable: recoverLeftoverEth
    ///   "DONE"           — resolved, nothing left to do
    ///   "DEAD"           — cannot be started (any more): deadline passed, bounty not open, an
    ///                      in-flight round already passes (that one, or an earlier one, will be paid),
    ///                      or the aggregator refuses the bounty's jury under its live limits (juryProblem)
    function nextAction(uint256 bountyId, uint256 submissionId) public view returns (string memory) {
        BountyEscrow.Bounty memory b = escrow.getBounty(bountyId);
        BountyEscrow.Submission memory s = escrow.getSubmission(bountyId, submissionId);
        BountyEscrow.SubmissionStatus st = s.status;
        bool open = b.status == BountyEscrow.BountyStatus.Open;
        IVerdiktaAggregator agg = escrow.aggregator();

        if (st == BountyEscrow.SubmissionStatus.Prepared ||
            st == BountyEscrow.SubmissionStatus.PendingCreatorApproval) {
            if (st == BountyEscrow.SubmissionStatus.PendingCreatorApproval &&
                block.timestamp <= s.creatorWindowEnd) {
                return open ? "AWAIT_CREATOR" : "DEAD";
            }
            if (!open || block.timestamp >= b.submissionDeadline) return "DEAD";
            if (_anyPassing(bountyId, b, agg, type(uint256).max)) return "DEAD";
            if (bytes(_juryProblem(b, agg)).length != 0) return "DEAD";   // the aggregator refuses the jury
            if (escrow.activeEvaluations(bountyId) >= MAX_ACTIVE_EVALUATIONS) return "AWAIT_SLOT";
            return "START";
        }
        if (st == BountyEscrow.SubmissionStatus.PendingVerdikta) {
            BountyRules.Verdict memory v = BountyRules.judge(agg, s.verdiktaAggId, b.threshold, b.quota, b.forfeitLine, b.outcomes);
            if (v.hasResult) {
                if (open && v.outcome == BountyRules.Outcome.Pass &&
                    _earlierPendingByOther(bountyId, submissionId, s.hunter)) {
                    return "AWAIT_EARLIER";
                }
                return "FINALIZE";
            }
            return _roundAction(agg, s.verdiktaAggId);
        }
        if (st == BountyEscrow.SubmissionStatus.AwaitingRerun) {
            if (block.timestamp > s.rerunDeadline || !open || block.timestamp >= b.submissionDeadline) {
                return "EXPIRE_RERUN";
            }
            if (s.rounds >= MAX_ROUNDS) return "EXPIRE_RERUN";   // unreachable: never awaits then
            if (_anyPassing(bountyId, b, agg, submissionId)) return "AWAIT_EXPIRY";
            if (bytes(_juryProblem(b, agg)).length != 0) return "AWAIT_EXPIRY";   // a re-run would be refused
            if (escrow.activeEvaluations(bountyId) >= MAX_ACTIVE_EVALUATIONS) return "AWAIT_SLOT";
            return "RERUN";
        }
        // Resolved: Failed / PassedPaid / PassedUnpaid
        if (s.funder != address(0) &&
            (agg.ethOwed(s.evalWallet) > 0 || s.evalWallet.balance > 0)) {
            return "RECOVER_REFUND";
        }
        return "DONE";
    }

    /// @notice nextAction as a transaction to send: the label, and for a label that is a call, the
    ///         contract to send it to, its calldata, the ETH to attach and the time by which it
    ///         must be mined (0: none). For a caller with nothing but an RPC: send `data` to
    ///         `target` with `value`, with the gas limit gasFor(first four bytes of data) gives
    ///         (a call to the aggregator: its estimate and a quarter more).
    /// @dev `target` is zero for a label that is no call (AWAIT_*, DONE, DEAD). It is the
    ///      aggregator for CLOSE_COMMITS and PROMOTE and the escrow for the rest. Anyone may send
    ///      every call but RERUN, which is the hunter's or the bond funder's. `deadline`: START the
    ///      bounty's submission deadline; RERUN the re-run window's end, or the submission deadline
    ///      if sooner; DRAW a day after the round's request; CLOSE_COMMITS and PROMOTE the round's
    ///      deadline (PROMOTE also lapses 8,191 blocks after the commits closed). The label is
    ///      what succeeds now, so there is no earliest time: ask again when it says to wait.
    function nextStep(uint256 bountyId, uint256 submissionId)
        external
        view
        returns (string memory action, address target, bytes memory data, uint256 value, uint256 deadline)
    {
        action = nextAction(bountyId, submissionId);
        bytes32 h = keccak256(bytes(action));
        BountyEscrow.Submission memory s = escrow.getSubmission(bountyId, submissionId);
        bytes4 sel;
        if (h == keccak256("CLOSE_COMMITS") || h == keccak256("PROMOTE") || h == keccak256("DRAW")) {
            IVerdiktaAggregator agg = escrow.aggregator();
            (, , , , , , , , uint256 roundDeadline, , , uint256 reqTime) = agg.getRoundInfo(s.verdiktaAggId);
            if (h != keccak256("DRAW")) {
                sel = h == keccak256("PROMOTE") ? IVerdiktaAggregator.promote.selector : IVerdiktaAggregator.closeCommits.selector;
                return (action, address(agg), abi.encodeWithSelector(sel, s.verdiktaAggId), 0, roundDeadline);
            }
            (sel, deadline) = (BountyEscrow.drawJury.selector, reqTime + 1 days);
        } else if (h == keccak256("START")) {
            (sel, value, deadline) = (BountyEscrow.startPreparedSubmission.selector, startValue(bountyId), escrow.getBounty(bountyId).submissionDeadline);
        } else if (h == keccak256("RERUN")) {
            uint256 d = escrow.getBounty(bountyId).submissionDeadline;
            (sel, value, deadline) = (BountyEscrow.rerunSubmission.selector, escrow.requiredPrepay(bountyId), s.rerunDeadline < d ? s.rerunDeadline : d);
        } else if (h == keccak256("FINALIZE")) {
            sel = BountyEscrow.finalizeSubmission.selector;
        } else if (h == keccak256("CLOSE_FAILED")) {
            sel = BountyEscrow.closeFailedRound.selector;
        } else if (h == keccak256("EXPIRE_RERUN")) {
            sel = BountyEscrow.expireRerun.selector;
        } else if (h == keccak256("RECOVER_REFUND")) {
            sel = BountyEscrow.recoverLeftoverEth.selector;
        } else {
            return (action, address(0), "", 0, 0);
        }
        (target, data) = (address(escrow), abi.encodeWithSelector(sel, bountyId, submissionId));
    }

    /// @dev The call that moves a round without a result forward right now (see nextAction).
    function _roundAction(IVerdiktaAggregator agg, bytes32 aggId) internal view returns (string memory) {
        (uint8 phase, uint256 reqBlock, bytes32 sealedHash, uint256 closeBlock, , , , ,
         uint256 deadline, uint256 windowEnd, uint256 commits, uint256 reqTime) = agg.getRoundInfo(aggId);
        if (phase == BountyRules.PH_FAILED || phase == BountyRules.PH_CANCELLED) return "CLOSE_FAILED";
        if (phase == BountyRules.PH_DRAW || phase == BountyRules.PH_BEACON) {
            // cancelUnsealed's condition (and drawJury's 1-day limit, DRAW_GRACE)
            bool cancellable = sealedHash == bytes32(0)
                ? block.number > reqBlock + 1 + 8191
                : block.timestamp > reqTime + 1 days;
            if (cancellable) return "CLOSE_FAILED";
            if (block.timestamp > reqTime + 1 days) return "AWAIT_ORACLE";   // unsealed: cancel later
            if (phase == BountyRules.PH_DRAW) return block.number >= reqBlock + 2 ? "DRAW" : "AWAIT_ORACLE";
            try IJuryBeaconsView(agg.beacons()).result(address(agg), aggId) returns (
                uint8 state, bytes32, uint256, address[] memory
            ) {
                return state == 2 || state == 3 ? "DRAW" : "AWAIT_ORACLE";
            } catch {
                return "AWAIT_ORACLE";
            }
        }
        if (block.timestamp > deadline) return "CLOSE_FAILED";            // settle is due
        if (phase == BountyRules.PH_COMMIT) {
            (, uint8 m, , , ) = agg.getJury(aggId);
            return block.timestamp > windowEnd && commits >= m ? "CLOSE_COMMITS" : "AWAIT_ORACLE";
        }
        if (phase == BountyRules.PH_CLOSING) {
            // promote reads blockhash(C+1), readable for 8,191 blocks (SeedExpired after): then the
            // round can only fail at its deadline (CLOSE_FAILED above). A block early at that end, as a
            // transaction lands in the block after the one this view reads.
            return block.number >= closeBlock + 2 && block.number < closeBlock + 1 + 8191 ? "PROMOTE" : "AWAIT_ORACLE";
        }
        return "AWAIT_ORACLE";                                            // reveal
    }

    // ------------- Internals (mirror the escrow's rules; views only) -------------

    /// @dev Does any round in flight of the bounty, at an index below `below`, already pass
    ///      (BountyRules, Q-of-N)? (BountyEscrow._requireNoPassingSubmission's condition: `below`
    ///      is type(uint256).max for a first start, the submission's own index for a re-run.)
    function _anyPassing(uint256 bountyId, BountyEscrow.Bounty memory b, IVerdiktaAggregator agg, uint256 below)
        internal view returns (bool)
    {
        uint256[] memory pending = escrow.pendingSubmissionIds(bountyId);
        for (uint256 i = 0; i < pending.length; i++) {
            if (pending[i] >= below) continue;
            BountyEscrow.Submission memory e = escrow.getSubmission(bountyId, pending[i]);
            if (e.status == BountyEscrow.SubmissionStatus.PendingVerdikta &&
                BountyRules.passes(agg, e.verdiktaAggId, b.threshold, b.quota, b.forfeitLine, b.outcomes)) return true;
        }
        return false;
    }

    /// @dev Does a lower-index submission by another hunter still hold priority (in evaluation or
    ///      awaiting a re-run)? (BountyEscrow._hasEarlierPendingByOther's condition.)
    function _earlierPendingByOther(uint256 bountyId, uint256 submissionId, address hunter)
        internal view returns (bool)
    {
        uint256[] memory pending = escrow.pendingSubmissionIds(bountyId);
        for (uint256 i = 0; i < pending.length; i++) {
            uint256 id = pending[i];
            if (id < submissionId && escrow.getSubmission(bountyId, id).hunter != hunter) return true;
        }
        return false;
    }
}

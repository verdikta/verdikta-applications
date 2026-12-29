// SPDX-License-Identifier: MIT
pragma solidity 0.8.23;

import {IVerdiktaAggregator} from "../interfaces/IVerdiktaAggregator.sol";

/// @title ClaimRules
/// @notice The time, fee and settlement rules of a claim, in one place. StakeAttestation
///         enforces them and StakeAttestationLens reports them; both compile this library in, so
///         the views can never disagree with what the contract accepts.
/// @dev Windows are half-open: a window [start, start + length) is open while
///      block.timestamp < start + length and over from start + length on.
library ClaimRules {
    /// @notice "Never": the revealable time of a claim that has not disclosed.
    uint256 internal constant NEVER = type(uint256).max;

    /// @notice Program constants (StakeAttestation re-exports each as a public constant, where
    ///         they are documented): erratum E5's disclose window, erratum E2's cap on prior
    ///         findings per request, the gas every request is sent with, and the gas a reveal
    ///         must hold before sending it.
    uint256 internal constant DISCLOSE_WINDOW = 1 hours;
    uint256 internal constant MAX_PRIOR_FINDINGS = 8;

    /// @notice Review 2026-11-26 #9: the storage slot that holds the claimId of the listing's
    ///         first valid (published) finding with this archive hash, or 0. A namespaced slot
    ///         (ERC-7201 style) of StakeAttestation's storage, written only by ClaimLogic.settle
    ///         and read by the lens (validFindingOf): no change to StakeAttestation's layout.
    ///         Only MAX_PRIOR_FINDINGS priors reach the jury, so an exact copy of an older finding
    ///         could otherwise be judged new and paid again.
    function validArchiveSlot(uint256 listingId, bytes32 archiveHash) internal pure returns (bytes32) {
        return keccak256(abi.encode(keccak256("verdikta.stakeAttestation.validArchive"), listingId, archiveHash));
    }
    /// @notice The storage slot that holds a listing's excluded classes (StakeAttestation
    ///         .excludeClasses). A namespaced slot of StakeAttestation's storage, as
    ///         validArchiveSlot is: no change to its layout, and no new field in every Listing copy.
    function excludedClassesSlot(uint256 listingId) internal pure returns (bytes32) {
        return keccak256(abi.encode(keccak256("verdikta.stakeAttestation.excludedClasses"), listingId));
    }
    uint256 internal constant SUBMISSION_GAS = 10_000_000;
    /// @dev SUBMISSION_GAS reaches the callee only if the CALL has SUBMISSION_GAS * 64 / 63
    ///      available (EIP-150); the extra 100k pays for encoding the arguments, the CALL itself
    ///      and finishing either branch afterwards.
    uint256 internal constant SUBMISSION_GAS_NEEDED = SUBMISSION_GAS + SUBMISSION_GAS / 63 + 100_000;

    /// @notice Bounds on maker-chosen oracle settings, as BountyEscrow's createBounty checks
    ///         (ClaimLogic.setOracle applies them at list).
    uint256 internal constant MAX_ALPHA = 1000;
    uint256 internal constant MAX_FEE_SCALING_FACTOR = 1000;

    /// @notice Settlement (design §8.7): each juror's vector over [INVALID, DUPLICATE, LOW, MEDIUM,
    ///         HIGH, CRITICAL] sums to SCORE_SCALE (the arbiter node refuses any other total), and
    ///         the aggregator averages the clustered reveals. The average is a verdict when its
    ///         sum is within 1% of SCORE_SCALE: MIN_SCORE_SUM..MAX_SCORE_SUM. The band was
    ///         999,995..1,000,000 (the average's flooring loss alone, erratum E4) until
    ///         2026-11-28: one clustered juror whose own vector was 16 units short (P = 3), far
    ///         too little to leave the cluster, then made the round "no verdict" at no cost to
    ///         itself. At 1% one juror must be off by 10,000 * P (3% of the scale at P = 3, 17% at
    ///         P = 17) while still among the P closest. THRESHOLD is a strict majority of
    ///         SCORE_SCALE (T = 500,001), whatever the sum. The same numbers as the common
    ///         package's OUTCOME_MASS_TOTAL, OUTCOME_MASS_MIN_TOTAL, OUTCOME_MASS_MAX_TOTAL and
    ///         DEFAULT_SETTLEMENT_THRESHOLD.
    uint256 internal constant SCORE_SCALE = 1_000_000;
    uint256 internal constant MIN_SCORE_SUM = 990_000;
    uint256 internal constant MAX_SCORE_SUM = 1_010_000;
    uint256 internal constant THRESHOLD = 500_001;
    uint256 internal constant OUTCOMES = 6;
    uint8 internal constant INVALID = 0;
    uint8 internal constant DUPLICATE = 1;
    uint8 internal constant LOW = 2;

    /// @notice Erratum E8 (2026-11-10, Q72): the lowest narrow-INVALID floor the contract owner
    ///         may set; the highest is THRESHOLD, the empty band. A gate failure or a tamper flag
    ///         puts all the mass on INVALID (valid mass 0), so it is never narrow at any floor.
    uint256 internal constant MIN_NARROW_INVALID_FLOOR = 250_000;

    /// @dev The version of the contract and its lens, as `version()` answers at the contract's
    ///      address. Changed by hand before a deployment whose rules or interface differ from the
    ///      last one's.
    string internal constant VERSION = "2.1.0";

    /// @notice Gas for the inline recovery of a round's unspent prepay (the wallet pulls its
    ///         ethOwed and hands it back), as BountyEscrow's INLINE_REFUND_GAS_LIMIT.
    uint256 internal constant INLINE_REFUND_GAS_LIMIT = 200_000;
    /// @dev What finalize must hold before the recovery, so the wallet always gets the whole
    ///      INLINE_REFUND_GAS_LIMIT (EIP-150 keeps 1/64 back) and finishing after it is paid for:
    ///      whether the recovery is deferred then depends on the aggregator, never on the gas
    ///      limit a caller picks.
    uint256 internal constant INLINE_REFUND_GAS_NEEDED = INLINE_REFUND_GAS_LIMIT + INLINE_REFUND_GAS_LIMIT / 63 + 30_000;

    /// @notice When a claim's fix window ends (design §7.1, erratum E5).
    /// @param disclosedAt        0 while undisclosed (then NEVER)
    /// @param fixWindowEnd       disclosedAt + fixWindow, or the release time if the maker released it
    /// @param disclosedAfterRoll the claim disclosed after its listing rolled forward
    /// @param rolledAt           when the listing rolled forward (0 = it has not)
    /// @return the earliest of the claim's own window end and, for a claim disclosed before
    ///         the roll-forward, the roll-forward itself: rollForward ends the window of every
    ///         disclosed claim at once without touching them (no loop over claims). A claim
    ///         disclosed after it gets its own window, since the maker has not yet seen it.
    function revealableAt(uint64 disclosedAt, uint64 fixWindowEnd, bool disclosedAfterRoll, uint64 rolledAt)
        internal pure returns (uint256)
    {
        if (disclosedAt == 0) return NEVER;
        if (rolledAt != 0 && !disclosedAfterRoll && rolledAt < fixWindowEnd) return rolledAt;
        return fixWindowEnd;
    }

    /// @notice Decision D5: the reveal clock of the claim at the head of commit order starts at
    ///         max(revealableAt, headSince), headSince being when every earlier claim had
    ///         resolved; the claim may be revealed until, and expired from, the returned time.
    function revealDeadline(uint256 revealable, uint64 headSince, uint32 revealWindow)
        internal pure returns (uint256)
    {
        return (revealable > headSince ? revealable : headSince) + revealWindow;
    }

    /// @notice Erratum E6: the hunter may re-trigger a failed round until, and anyone may expire
    ///         it from, revealWindow after the claim FIRST entered RoundFailed (failedAt is set
    ///         once): a re-triggered round that fails again does not extend the window. §12 puts
    ///         the re-trigger "inside the reveal window"; measured from the failure, because a
    ///         round can fail after the reveal deadline it was sent before.
    /// @notice Review 2026-11-27, item 2: the storage slot that holds 1 once the claim's one
    ///         re-trigger after a round that ran has been used (ClaimLogic.retrigger), else 0. A
    ///         namespaced slot of StakeAttestation's storage, as validArchiveSlot: no change to
    ///         the Claim struct, its ABI or StakeAttestation's size. Read by the lens
    ///         (claimRetriggered).
    function claimRetriggeredSlot(uint256 claimId) internal pure returns (bytes32) {
        return keccak256(abi.encode(keccak256("verdikta.stakeAttestation.claimRetriggered"), claimId));
    }

    // ---- Gas guidance (the lens's gasFor): what a caller without the website sends a call with ----
    /// @notice The most gas a call that starts a round, or draws its jury, is sent with (the
    ///         chain's per-transaction cap is 2^24, EIP-7825), and the most for every other call.
    uint256 internal constant ROUND_GAS_CAP = 15_000_000;
    uint256 internal constant LIGHT_GAS_CAP = 3_000_000;
    /// @notice What a call that starts a round needs on top of SUBMISSION_GAS_NEEDED for its own
    ///         work (reveal, retrigger, appeal, confirm), and the maker's dispute, which also
    ///         records its statement.
    uint256 internal constant START_OWN_GAS = 1_750_000;
    uint256 internal constant DISPUTE_OWN_GAS = 2_000_000;
    /// @notice What is added to an estimate and its quarter.
    uint256 internal constant ESTIMATE_HEADROOM = 10_000;

    /// @notice How long after setVerdikta a new aggregator starts taking new listings: time for
    ///         makers and hunters to see the change before a listing can be made on it.
    uint256 internal constant VERDIKTA_DELAY = 2 days;

    /// @notice The aggregator new listings take (2026-12-29): `next` takes them from `from`, and
    ///         `prev` serves them until then. (Each listing's own is StakeAttestation.aggregatorOf.)
    struct Aggregators {
        IVerdiktaAggregator prev;
        IVerdiktaAggregator next;
        uint64 from;
    }

    /// @notice Where StakeAttestation keeps its Aggregators: a namespaced slot of its storage, as
    ///         claimRetriggeredSlot, so their getters can live in the lens (the contract's size).
    function aggregators() internal pure returns (Aggregators storage a) {
        bytes32 slot = keccak256("verdikta.stakeAttestation.aggregators");
        assembly ("memory-safe") { a.slot := slot }
    }

    /// @notice The aggregator a listing made now takes.
    function currentAggregator() internal view returns (IVerdiktaAggregator) {
        Aggregators storage a = aggregators();
        return block.timestamp >= a.from ? a.next : a.prev;
    }

    function retriggerDeadline(uint64 failedAt, uint32 revealWindow) internal pure returns (uint256) {
        return uint256(failedAt) + revealWindow;
    }

    /// @notice The per-oracle fee a request is sent with: the listing's, clamped to the
    ///         aggregator's live ceiling (the aggregator clamps it itself; mirrored here so the
    ///         quote and the request agree), as BountyEscrow._effectiveOracle does.
    function effectiveFee(uint256 listingFee, uint256 ceiling) internal pure returns (uint256) {
        return listingFee > ceiling ? ceiling : listingFee;
    }

    /// @notice What each juror (and beacon) of a round is paid at most, the v2 aggregator's rule:
    ///         the clamped fee, raised to the listing's fee floor (item 8; the floor may exceed
    ///         the ceiling). The request still sends the clamped fee as its maxFee: the
    ///         aggregator applies the floor itself, and the draw and promote rewards are on the
    ///         clamped fee, never the floor.
    function jurorFee(uint256 listingFee, uint256 ceiling, uint256 minFee) internal pure returns (uint256) {
        uint256 eff = effectiveFee(listingFee, ceiling);
        return minFee > eff ? minFee : eff;
    }

    /// @notice A round's live escrow, the prepay its request needs: the aggregator's
    ///         maxTotalFee(fee clamped to its live ceiling, the floor, the beacon flag, the listing
    ///         jury's K and P), that is jurorFee x (K + K x bonusFactor / 10 [+ beacon quorum]) + clamped
    ///         fee x (draw + promote rewards); the aggregator ignores P there.
    ///         StakeAttestation (commit, reveal, retrigger, the dispute-panel rounds) and the lens
    ///         (commitPrice, revealTopUp, disputeFee, retriggerTopUp) both quote it here.
    function roundFee(IVerdiktaAggregator verdikta, uint256 fee, uint256 minFee, bool withBeacons, uint8 K, uint8 P)
        internal view returns (uint256)
    {
        return verdikta.maxTotalFee(effectiveFee(fee, verdikta.maxOracleFee()), minFee, withBeacons, K, P);
    }

    /// @notice The v2 aggregator's round phases a requester acts on (getRoundInfo): 1 draw,
    ///         2 beacons, 3 commit, 4 closing, 5 reveal, 6 final (the result is valid), 7 settled
    ///         (from 6), 8 failed, 9 cancelled (never drawn).
    uint8 internal constant PHASE_FINAL = 6;
    uint8 internal constant PHASE_FAILED = 8;
    uint8 internal constant PHASE_CANCELLED = 9;

    /// @notice The outcome of a jury vector (design §8.7, decisions 10 and 11), as the common
    ///         package's settleBugOutcome decides it (the differential test holds them equal).
    ///         1. Valid when the mass on LOW..CRITICAL together is at least THRESHOLD; the class
    ///            is then the highest class whose mass at or above it reaches THRESHOLD (the
    ///            median class, T being a majority). Both in one pass from CRITICAL down: the
    ///            first class at which the running mass reaches T is the class, and if the
    ///            running mass never reaches it the valid mass is below T.
    ///         2. Otherwise DUPLICATE when its mass is at least INVALID's, else INVALID.
    /// @return wellFormed false for a vector that is no verdict: a length other than OUTCOMES, a
    ///         component above SCORE_SCALE, or a sum outside MIN_SCORE_SUM..MAX_SCORE_SUM (a failed
    ///         round, never a revert; the component check comes first so the sum cannot wrap)
    /// @return outcome    the index into the outcome order (0 when not wellFormed)
    function judge(uint256[] memory v) internal pure returns (bool wellFormed, uint8 outcome) {
        if (v.length != OUTCOMES) return (false, 0);
        uint256 sum;
        for (uint256 i = 0; i < OUTCOMES; ) {
            uint256 x = v[i];
            if (x > SCORE_SCALE) return (false, 0);
            sum += x; // at most 6 * SCORE_SCALE
            unchecked { ++i; }
        }
        if (sum < MIN_SCORE_SUM || sum > MAX_SCORE_SUM) return (false, 0);
        uint256 mass; // at or above class i
        for (uint256 i = OUTCOMES; i > LOW; ) {
            unchecked { --i; }
            mass += v[i];
            if (mass >= THRESHOLD) return (true, uint8(i));
        }
        return (true, v[DUPLICATE] >= v[INVALID] ? DUPLICATE : INVALID);
    }

    /// @notice What a settled outcome pays: awards[class] for a class at or above the listing's
    ///         lowestClassCounted, else nothing (DUPLICATE and INVALID included).
    /// @param awards        the listing's table, by class: [LOW, MEDIUM, HIGH, CRITICAL]
    /// @param lowestCounted the listing's lowestClassCounted, as an outcome index (LOW..CRITICAL)
    function awardFor(uint256[4] memory awards, uint8 lowestCounted, uint8 outcome) internal pure returns (uint256) {
        if (outcome < LOW || outcome < lowestCounted) return 0;
        return awards[outcome - LOW];
    }

    /// @notice Erratum E8: an INVALID whose valid mass (LOW + MEDIUM + HIGH + CRITICAL of the
    ///         vector settle applies) is at least the listing's floor is narrow, and its bond
    ///         comes back. INVALID already means the valid mass is below THRESHOLD, so the band
    ///         is [floor, THRESHOLD - 1], empty at a floor of THRESHOLD.
    function isNarrowInvalid(uint8 outcome, uint256 validMass, uint256 floor) internal pure returns (bool) {
        return outcome == INVALID && validMass >= floor;
    }

    /// @notice Erratum E9: whether a judged claim's verdict waits for the dispute panel before it
    ///         pays: no dispute-panel verdict yet (`panelVerdict` false), not a late claim, and a
    ///         table award above the listing's confirmAboveWei. The table's award, not what the
    ///         escrow can pay now, since a shortfall is owed in full later; a class below
    ///         lowestClassCounted has award 0 and never waits.
    function awaitsConfirmation(uint256 award, uint256 confirmAboveWei, bool late, bool panelVerdict)
        internal pure returns (bool)
    {
        return !late && !panelVerdict && award > confirmAboveWei;
    }

    /// @notice Erratum E9: confirm is open from the end of the dispute window until this time,
    ///         the confirmation deadline. From it on, with no round open and no dispute-panel
    ///         verdict, the first verdict pays.
    function confirmDeadline(uint64 judgedAt, uint32 disputeWindow, uint32 revealWindow) internal pure returns (uint256) {
        return uint256(judgedAt) + disputeWindow + revealWindow;
    }
}

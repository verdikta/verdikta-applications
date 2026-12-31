// SPDX-License-Identifier: MIT
pragma solidity 0.8.23;

import {IVerdiktaAggregator} from "./interfaces/IVerdiktaAggregator.sol";
import {StakeAttestation} from "./StakeAttestation.sol";
import {ClaimRules} from "./libraries/ClaimRules.sol";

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

/// @title StakeAttestationLens
/// @notice StakeAttestation's derived, read-only views, kept in a separate contract so the main
///         contract's runtime bytecode stays under the EIP-170 limit as later nodes add
///         settlement, disputes and the record. Pure reads: no state, no owner, no way to write.
/// @dev Mirrors example-bounty-program's BountyEscrowLens. Two ways to call it, same answers:
///   1. AT THE StakeAttestation ADDRESS, with the merged ABI (contract + lens): the contract's
///      fallback forwards every selector it does not implement to this code through a
///      STATICCALL-guarded delegatecall (StakeAttestation.fallback / lensDelegate).
///   2. Directly at this contract's address (StakeAttestation.lens()), e.g. from an explorer.
///   Every read goes through the host's external getters (getClaim, getListing), never raw
///   storage, so there is no storage layout to keep in step; the time and fee rules are the
///   shared ClaimRules library, so the answers match what the contract enforces. The record
///   (recordByHash, recordPage) is read by the host's linked RecordLogic through recordData and
///   decoded here. `host` and `verdikta` are immutables (code, not storage), so they hold under
///   delegatecall too.
///   Created once by the host's constructor (msg.sender at construction is the host); no setter.
contract StakeAttestationLens {
    StakeAttestation public immutable host;
    constructor() {
        host = StakeAttestation(payable(msg.sender));
    }

    /// @dev Reached when the host forwards a selector neither contract implements: a readable
    ///      reason instead of empty revert data.
    fallback() external {
        revert("unknown function");
    }

    /// @notice The largest sum a jury's averaged vector may have and be a verdict (the smallest is
    ///         the escrow's MIN_SCORE_SUM): 1% above SCORE_SCALE. Here, not on the escrow, for its size.
    uint256 public constant MAX_SCORE_SUM = ClaimRules.MAX_SCORE_SUM;

    /// @notice The version of the contract and this lens (ClaimRules.VERSION). Here, not on the
    ///         contract, for its size; answered at the contract's address like every lens view.
    string public constant version = ClaimRules.VERSION;

    /// @notice The claimId of the listing's earlier valid finding with this archive hash, or 0
    ///         (review 2026-11-26 #9): a claim of the same archive settles DUPLICATE. A hunter's
    ///         tool can check it before committing. The one lens read of raw host storage (the
    ///         namespaced slot ClaimRules.validArchiveSlot names, not the contract's layout), so it
    ///         answers only AT THE StakeAttestation ADDRESS (way 1), where this code runs on the
    ///         host's storage; called directly it reverts rather than answer 0.
    function validFindingOf(uint256 listingId, bytes32 archiveHash) external view returns (uint256 claimId) {
        require(address(this) == address(host), "call at the StakeAttestation address");
        bytes32 slot = ClaimRules.validArchiveSlot(listingId, archiveHash);
        assembly ("memory-safe") { claimId := sload(slot) }
    }

    /// @notice The classes every round of the listing excludes (StakeAttestation.excludeClasses):
    ///         up to three class ids, 64 bits each, 0 = none. Reads a namespaced slot of the host's
    ///         storage, so it answers only at the StakeAttestation address, as validFindingOf does.
    function excludedClasses(uint256 listingId) external view returns (uint256 excluded) {
        require(address(this) == address(host), "call at the StakeAttestation address");
        bytes32 slot = ClaimRules.excludedClassesSlot(listingId);
        assembly ("memory-safe") { excluded := sload(slot) }
    }

    /// @notice The gas limit to send one of the contract's calls with, for a caller that sizes it
    ///         without the website or the tool: max(floor, estimate + estimate / 4 + headroom),
    ///         where `estimate` is the node's eth_estimateGas for the call, and never above `cap`
    ///         (a call that needs more is not sent). `selector` is the function's four bytes. A
    ///         call that starts a round gets a floor, the contract's SUBMISSION_GAS_NEEDED and its
    ///         own work; drawJury, whose gas grows with the jury, gets the larger cap. The figures
    ///         are the tool's own.
    function gasFor(bytes4 selector) external pure returns (uint256 floor, uint256 headroom, uint256 cap) {
        (headroom, cap) = (ClaimRules.ESTIMATE_HEADROOM, ClaimRules.ROUND_GAS_CAP);
        if (
            selector == StakeAttestation.reveal.selector || selector == StakeAttestation.retrigger.selector
                || selector == StakeAttestation.appeal.selector || selector == StakeAttestation.confirm.selector
        ) floor = ClaimRules.SUBMISSION_GAS_NEEDED + ClaimRules.START_OWN_GAS;
        else if (selector == StakeAttestation.dispute.selector) floor = ClaimRules.SUBMISSION_GAS_NEEDED + ClaimRules.DISPUTE_OWN_GAS;
        else if (selector != StakeAttestation.drawJury.selector) cap = ClaimRules.LIGHT_GAS_CAP;
    }

    /// @notice How long after setVerdikta a new aggregator starts taking new listings.
    uint256 public constant VERDIKTA_DELAY = ClaimRules.VERDIKTA_DELAY;

    /// @notice The aggregator a listing made now takes: the one the owner last named
    ///         (setVerdikta) once its delay has passed, the one before it until then. Listings
    ///         already made keep theirs (aggregatorOf). Like the two views below it reads the
    ///         namespaced slot ClaimRules.aggregators names, which is the host's storage: at the
    ///         StakeAttestation address directly, otherwise through it.
    function verdikta() external view returns (IVerdiktaAggregator) {
        if (address(this) != address(host)) return StakeAttestationLens(address(host)).verdikta();
        return ClaimRules.currentAggregator();
    }

    /// @notice The aggregator the owner last named, and (nextVerdiktaFrom) the time from which
    ///         new listings take it. Equal to verdikta() once that time has come.
    function nextVerdikta() external view returns (IVerdiktaAggregator) {
        if (address(this) != address(host)) return StakeAttestationLens(address(host)).nextVerdikta();
        return ClaimRules.aggregators().next;
    }

    function nextVerdiktaFrom() external view returns (uint256) {
        if (address(this) != address(host)) return StakeAttestationLens(address(host)).nextVerdiktaFrom();
        return ClaimRules.aggregators().from;
    }

    /// @notice Whether the claim's one re-trigger after a round that ran has been used (review
    ///         2026-11-27, item 2; ClaimLogic.retrigger). Reads the namespaced slot
    ///         ClaimRules.claimRetriggeredSlot names, which is the host's storage: at the
    ///         StakeAttestation address directly, otherwise through it.
    function claimRetriggered(uint256 claimId) public view returns (bool used) {
        if (address(this) != address(host)) return StakeAttestationLens(address(host)).claimRetriggered(claimId);
        bytes32 slot = ClaimRules.claimRetriggeredSlot(claimId);
        assembly ("memory-safe") { used := sload(slot) }
    }

    /// @dev A RoundFailed claim with no re-trigger left: the one after a round that ran is spent
    ///      and its last attempt was a round too (a refused submission, requestId 0, may be sent again).
    function _retriggerSpent(uint256 claimId, StakeAttestation.Claim memory c) private view returns (bool) {
        return c.requestId != bytes32(0) && claimRetriggered(claimId);
    }

    /// @notice A claim's state as of now. The stored state, except that a Committed claim whose
    ///         fix window has ended (by time, release or roll-forward) is Revealable. Revealable
    ///         says nothing about commit order: a revealable claim still waits for every earlier
    ///         claim on its listing to be settled or expired (see claimTimes.revealDeadline).
    function claimState(uint256 claimId) external view returns (StakeAttestation.ClaimState) {
        StakeAttestation.Claim memory c = host.getClaim(claimId);
        if (c.state != StakeAttestation.ClaimState.Committed) return c.state;
        StakeAttestation.Listing memory l = host.getListing(c.listingId);
        return block.timestamp >= _revealableAt(c, l)
            ? StakeAttestation.ClaimState.Revealable
            : StakeAttestation.ClaimState.Committed;
    }

    /// @notice The deadlines that govern a claim.
    /// @return discloseDeadline committedAt + DISCLOSE_WINDOW: disclose before it; an undisclosed
    ///                          claim may be expired from it on
    /// @return revealableAt     when the fix window ends (0 while undisclosed)
    /// @return revealDeadline   reveal before it; an unrevealed claim may be expired from it on.
    ///                          0 while it is unknown: undisclosed, or an earlier claim on the
    ///                          listing is still unresolved (decision D5: the clock waits)
    function claimTimes(uint256 claimId)
        external view returns (uint256 discloseDeadline, uint256 revealableAt, uint256 revealDeadline)
    {
        StakeAttestation.Claim memory c = host.getClaim(claimId);
        StakeAttestation.Listing memory l = host.getListing(c.listingId);
        discloseDeadline = uint256(c.committedAt) + ClaimRules.DISCLOSE_WINDOW;
        if (c.disclosedAt == 0) return (discloseDeadline, 0, 0);
        revealableAt = _revealableAt(c, l);
        if (l.headClaim == claimId) {
            revealDeadline = ClaimRules.revealDeadline(revealableAt, l.headSince, l.revealWindow);
        }
    }

    /// @notice What commit() takes now: the listing's bond plus the aggregator's live
    ///         maxTotalFee for the listing's (clamped) oracle fee, fee floor and beacon flag
    ///         (ClaimRules.roundFee). More is accepted and kept as
    ///         prepay; it funds the evaluation and its unspent part comes back.
    function commitPrice(uint256 listingId) external view returns (uint256) {
        StakeAttestation.Listing memory l = host.getListing(listingId);
        return l.bondWei + _liveFee(l, listingId);
    }

    /// @notice What each juror of a listing's rounds is paid at most now (ClaimRules.jurorFee): the
    ///         listing's fee clamped to the aggregator's live ceiling, raised to its fee floor; a
    ///         claim round's and a dispute-panel round's.
    function jurorFees(uint256 listingId) external view returns (uint256 claimRound, uint256 disputeRound) {
        StakeAttestation.OracleParams memory o = host.getListing(listingId).oracle;
        uint256 ceiling = host.aggregatorOf(listingId).maxOracleFee();
        return (
            ClaimRules.jurorFee(o.maxOracleFee, ceiling, o.minOracleFee),
            ClaimRules.jurorFee(o.disputeMaxOracleFee, ceiling, o.minOracleFee)
        );
    }

    /// @notice The aggregator round a claim has open now, for a keeper or tool that drives it
    ///         without the aggregator's ABI: the claim round while Revealed, the dispute-panel
    ///         round while Disputed (requestId 0 otherwise), and its getRoundInfo phase (1 draw, 2
    ///         beacons, 3 commit, 4 closing, 5 reveal, 6 final, 7 settled, 8 failed, 9 cancelled)
    ///         and deadline (0 until the draw; the aggregator's settle is due after it).
    function openRound(uint256 claimId)
        external view returns (bytes32 requestId, address wallet, uint8 phase, uint256 deadline)
    {
        StakeAttestation.Claim memory c = host.getClaim(claimId);
        if (c.state == StakeAttestation.ClaimState.Revealed) (requestId, wallet) = (c.requestId, c.evalWallet);
        else if (c.state == StakeAttestation.ClaimState.Disputed) (requestId, wallet) = (c.disputeRequestId, c.disputeWallet);
        else return (requestId, wallet, 0, 0);
        (phase, , , , , , , , deadline, , , ) = host.aggregatorOf(c.listingId).getRoundInfo(requestId);
    }

    /// @notice The ETH reveal() needs on top of the claim's prepay now (erratum E3): the live
    ///         maxTotalFee less the prepay, or 0 when the prepay already covers it.
    function revealTopUp(uint256 claimId) external view returns (uint256) {
        StakeAttestation.Claim memory c = host.getClaim(claimId);
        uint256 live = _liveFee(host.getListing(c.listingId), c.listingId);
        return live > c.prepayWei ? live - c.prepayWei : 0;
    }

    /// @notice How a jury vector would settle under a listing's terms: the rule finalize and
    ///         settle apply (ClaimRules.judge, awardFor and isNarrowInvalid), for a site or tool
    ///         to preview.
    /// @return wellFormed false when the vector is no verdict (finalize would fail the round)
    /// @return outcome    the settled outcome (INVALID when not wellFormed)
    /// @return awardWei   the award the outcome earns: awards[class] at or above
    ///                    lowestClassCounted, else 0 (what settle pays, before any shortfall)
    /// @return narrow     an INVALID whose valid mass is at least the listing's
    ///                    narrowInvalidFloor (erratum E8): its bond would come back
    function judgeVector(uint256 listingId, uint256[] calldata vector)
        external view returns (bool wellFormed, StakeAttestation.Outcome outcome, uint256 awardWei, bool narrow)
    {
        StakeAttestation.Listing memory l = host.getListing(listingId);
        uint8 o;
        (wellFormed, o) = ClaimRules.judge(vector);
        outcome = StakeAttestation.Outcome(o);
        if (wellFormed) {
            awardWei = ClaimRules.awardFor(l.awards, uint8(l.lowestClassCounted), o);
            narrow = ClaimRules.isNarrowInvalid(o, vector[2] + vector[3] + vector[4] + vector[5], l.narrowInvalidFloor);
        }
    }

    /// @notice When settle() accepts a Judged claim from anyone: at once (judgedAt) for a
    ///         DUPLICATE; at the end of the dispute window for a valid outcome, and for a claim
    ///         round's INVALID, whose appeal window it is (erratum E7); at once (disputeEndedAt)
    ///         once a dispute-panel round of it ended, except an appeal's round with no verdict
    ///         whose re-trigger is unused, at the end of its re-trigger window (retriggerDeadline).
    ///         A claim that awaits its confirmation (erratum E9; confirmWindow) at the confirmation
    ///         deadline, unless a dispute-panel verdict comes first. 0 for a claim that is not
    ///         Judged (a Disputed claim waits for its round's finalize). The hunter may settle an
    ///         INVALID before this time, which waives the appeal or its re-trigger.
    function settleableAt(uint256 claimId) external view returns (uint256) {
        StakeAttestation.Claim memory c = host.getClaim(claimId);
        if (c.state != StakeAttestation.ClaimState.Judged) return 0;
        StakeAttestation.Listing memory l = host.getListing(c.listingId);
        (, uint256 deadline) = _confirmWindow(c, l);
        if (deadline != 0) return deadline;
        if (_appealRetriggerable(c)) return ClaimRules.retriggerDeadline(c.disputeEndedAt, l.revealWindow);
        if (c.dispute != StakeAttestation.DisputeResult.None) return c.disputeEndedAt;
        if (c.outcome == StakeAttestation.Outcome.DUPLICATE) return c.judgedAt;
        return uint256(c.judgedAt) + l.disputeWindow;
    }

    /// @notice The hunter may appeal the claim's INVALID (erratum E7) before this time:
    ///         judgedAt + disputeWindow for a Judged claim whose claim round settled INVALID and
    ///         that no dispute-panel round has judged; 0 when no appeal is possible (not Judged,
    ///         not INVALID, or appealed already, or an INVALID a maker's dispute or a
    ///         confirmation produced: one dispute-panel verdict per claim). The appeal costs
    ///         disputeFee, and so does its one re-trigger (retriggerDeadline, retriggerTopUp).
    function appealDeadline(uint256 claimId) external view returns (uint256) {
        StakeAttestation.Claim memory c = host.getClaim(claimId);
        if (
            c.state != StakeAttestation.ClaimState.Judged || c.outcome != StakeAttestation.Outcome.INVALID
                || c.dispute != StakeAttestation.DisputeResult.None
        ) return 0;
        return uint256(c.judgedAt) + host.getListing(c.listingId).disputeWindow;
    }

    /// @notice A claim that awaits its confirmation (erratum E9): a claim round's verdict, not a
    ///         late claim's, whose table award is above the listing's confirmAboveWei and that no
    ///         dispute-panel verdict has replaced. confirm() takes it from `opensAt` (the end of
    ///         the dispute window) until `deadline`; from the deadline, with no round open, settle
    ///         pays the first verdict. While a dispute-panel round is open (Disputed) the window
    ///         is reported too, for the case that the round settles no verdict. (0, 0) for a claim
    ///         that is not Judged or Disputed, or needs no confirmation.
    function confirmWindow(uint256 claimId) external view returns (uint256 opensAt, uint256 deadline) {
        StakeAttestation.Claim memory c = host.getClaim(claimId);
        if (c.state != StakeAttestation.ClaimState.Judged && c.state != StakeAttestation.ClaimState.Disputed) return (0, 0);
        return _confirmWindow(c, host.getListing(c.listingId));
    }

    /// @notice What dispute() takes now, what confirm() takes from the escrow (erratum E9), and
    ///         what appeal() and an appeal's retrigger take from the hunter (erratum E7): the
    ///         aggregator's live maxTotalFee for the listing's (clamped) disputeMaxOracleFee, fee
    ///         floor and beacon flag (ClaimRules.roundFee). More
    ///         is accepted by dispute() and appeal(); it funds the round's request and its unspent
    ///         part comes back to whoever paid it.
    function disputeFee(uint256 listingId) external view returns (uint256) {
        return _disputeFee(host.getListing(listingId), listingId);
    }

    /// @notice The maker may dispute the claim before this time: judgedAt + disputeWindow for a
    ///         Judged, valid, undisputed claim; 0 when no dispute is possible (not Judged,
    ///         INVALID or DUPLICATE, or disputed already: one dispute per claim).
    function disputeDeadline(uint256 claimId) external view returns (uint256) {
        StakeAttestation.Claim memory c = host.getClaim(claimId);
        if (
            c.state != StakeAttestation.ClaimState.Judged || uint8(c.outcome) < ClaimRules.LOW
                || c.dispute != StakeAttestation.DisputeResult.None
        ) return 0;
        return uint256(c.judgedAt) + host.getListing(c.listingId).disputeWindow;
    }

    /// @notice A RoundFailed claim's re-trigger window (erratum E6): the hunter may retrigger
    ///         before this time, and anyone may expire the claim from it on (the bond to the
    ///         maker if a round's jury answered with no verdict, juryAnswered; else back to the
    ///         hunter: ClaimLogic.expire). For a Judged claim
    ///         whose appeal's round settled no verdict and whose one re-trigger is unused (erratum
    ///         E7), the end of that re-trigger's window, revealWindow from the round's end: from
    ///         it on, anyone may settle the INVALID. 0 otherwise.
    function retriggerDeadline(uint256 claimId) external view returns (uint256) {
        StakeAttestation.Claim memory c = host.getClaim(claimId);
        uint32 window = host.getListing(c.listingId).revealWindow;
        if (c.state == StakeAttestation.ClaimState.RoundFailed) {
            // the one re-trigger after a round that ran is spent: no re-trigger, expirable since it failed
            if (_retriggerSpent(claimId, c)) return c.failedAt;
            return ClaimRules.retriggerDeadline(c.failedAt, window);
        }
        if (_appealRetriggerable(c)) return ClaimRules.retriggerDeadline(c.disputeEndedAt, window);
        return 0;
    }

    /// @notice The ETH retrigger() needs now: the live maxTotalFee less the prepay a refused
    ///         submission left held (a round that ran spent its prepay, so a fresh one is due in
    ///         full); for an appeal's re-trigger (erratum E7), the live disputeFee in full. 0 for
    ///         a claim that can be re-triggered in neither way.
    function retriggerTopUp(uint256 claimId) external view returns (uint256) {
        StakeAttestation.Claim memory c = host.getClaim(claimId);
        StakeAttestation.Listing memory l = host.getListing(c.listingId);
        if (_appealRetriggerable(c)) return _disputeFee(l, c.listingId);
        if (c.state != StakeAttestation.ClaimState.RoundFailed) return 0;
        if (_retriggerSpent(claimId, c)) return 0;
        uint256 held = c.requestId == bytes32(0) ? c.prepayWei : 0;
        uint256 live = _liveFee(l, c.listingId);
        return live > held ? live - held : 0;
    }

    /// @notice Why the aggregator would refuse a request with the listing's jury RIGHT NOW, or ""
    ///         if it would accept it (review 2026-11-26 #19, an accepted limitation: setOracle checks
    ///         only the jury's structure; the live limits are owner-set and checked by each request,
    ///         so a hunter checks the listing's terms BEFORE committing, since disclosure follows the
    ///         commit and a refused reveal pays nothing). Reasons: "timeout at or below tPlus", "timeout below 900 s",
    ///         "timeout above maxTimeout", "timeout above one day", "K above maxJury", "K above the
    ///         keeper's shortlist". The tool and the site refuse to commit while this is non-empty.
    function juryProblem(uint256 listingId) external view returns (string memory) {
        IVerdiktaAggregator.Jury memory j = host.getListing(listingId).oracle.jury;
        uint256 t = j.timeout;
        IVerdiktaAggregator agg = host.aggregatorOf(listingId);
        try IAggregatorLimits(address(agg)).tPlus() returns (uint40 tp) {
            if (t <= tp) return "timeout at or below tPlus";
        } catch {}
        if (t < 900) return "timeout below 900 s";   // AggregatorLib.MIN_TIMEOUT, whatever T+ is
        if (t > agg.maxTimeout()) return "timeout above maxTimeout";
        if (t > 1 days) return "timeout above one day";
        if (j.K > agg.maxJury()) return "K above maxJury";
        try IAggregatorLimits(address(agg)).keeper() returns (address k) {
            try IKeeperShortlist(k).shortlistSize() returns (uint16 sl) {
                if (j.K > sl) return "K above the keeper's shortlist";
            } catch {}
        } catch {}
        return "";
    }

    /// @notice Whether lateClaim (decision D6) takes a claim on the listing now: its stake ended,
    ///         Rolled, or Closed after it opened; or it is on hold (P39: host.heldAt is not 0).
    ///         ClaimLogic.commit's rule. commitPrice quotes what it takes, as for a commit.
    function acceptsLateClaims(uint256 listingId) external view returns (bool) {
        StakeAttestation.Listing memory l = host.getListing(listingId);
        return l.state == StakeAttestation.ListingState.Rolled
            || (l.state == StakeAttestation.ListingState.Closed && l.openedAt != 0)
            || host.heldAt(listingId) != 0;
    }

    // ------------------------------------------------------------------
    //                    the record (design §4.1, §13.4; P2e)
    // ------------------------------------------------------------------

    /// @notice The record of an artifact hash: every listing of it that opened, in opening
    ///         order (one never funded had no stake; listingsByHash lists it), each with its
    ///         state, times, lapsed, invited, award table, bond, escrow, owed, value at risk,
    ///         lineage with the neighbours' hashes and its own counts; `active` (those not
    ///         Closed); the artifact's kind; the history summed over them (claims, pending,
    ///         settled by outcome, released, undisclosed, unrevealed, no verdict, disputes and
    ///         their results, and `later`: late claims, their outcomes and expiries); every
    ///         valid finding (class, paid, owed, revealed-at, settled-at, bcid, dispute result,
    ///         late or not) and every bad-disclosure flag (with the claim's state and outcome).
    ///         Facts only: labels are computed off-chain.
    ///         Gas grows with the history (a few storage reads per listing, finding and flag);
    ///         page a long one with recordPage.
    function recordByHash(bytes32 artifactHash) external view returns (StakeAttestation.Record memory) {
        return _record(artifactHash, 0, type(uint256).max, 0, type(uint256).max);
    }

    /// @notice recordByHash for a page: the listings [listingOffset, listingOffset +
    ///         listingLimit) of the hash, their summed history, and of the findings and the
    ///         flags the entries [itemOffset, itemOffset + itemLimit) of each list's
    ///         concatenation over those listings (listing order, then settlement or flag order).
    ///         findingCount and flagCount are the lists' totals over the page's listings, so a
    ///         client pages items until itemOffset reaches both; listingCount is the hash's, so
    ///         it pages listings until listingOffset reaches it, summing the histories.
    function recordPage(
        bytes32 artifactHash,
        uint256 listingOffset,
        uint256 listingLimit,
        uint256 itemOffset,
        uint256 itemLimit
    ) external view returns (StakeAttestation.Record memory) {
        return _record(artifactHash, listingOffset, listingLimit, itemOffset, itemLimit);
    }

    function _record(
        bytes32 artifactHash,
        uint256 listingOffset,
        uint256 listingLimit,
        uint256 itemOffset,
        uint256 itemLimit
    ) private view returns (StakeAttestation.Record memory) {
        return abi.decode(
            host.recordData(artifactHash, listingOffset, listingLimit, itemOffset, itemLimit), (StakeAttestation.Record)
        );
    }

    /// @dev confirmWindow for a Judged or Disputed claim: ClaimLogic.awaitsConfirmation's rule.
    function _confirmWindow(StakeAttestation.Claim memory c, StakeAttestation.Listing memory l)
        private pure returns (uint256 opensAt, uint256 deadline)
    {
        StakeAttestation.DisputeResult d = c.dispute;
        bool due = ClaimRules.awaitsConfirmation(
            ClaimRules.awardFor(l.awards, uint8(l.lowestClassCounted), uint8(c.outcome)),
            l.confirmAboveWei,
            c.late,
            d == StakeAttestation.DisputeResult.Held || d == StakeAttestation.DisputeResult.Overturned
        );
        if (!due) return (0, 0);
        opensAt = uint256(c.judgedAt) + l.disputeWindow;
        deadline = ClaimRules.confirmDeadline(c.judgedAt, l.disputeWindow, l.revealWindow);
    }

    function _revealableAt(StakeAttestation.Claim memory c, StakeAttestation.Listing memory l)
        private pure returns (uint256)
    {
        return ClaimRules.revealableAt(c.disclosedAt, c.fixWindowEnd, c.disclosedAfterRoll, l.rolledAt);
    }

    /// @dev Erratum E7: a Judged claim whose appeal's round settled no verdict, its one
    ///      re-trigger unused (ClaimLogic.retrigger's appeal branch; its window is the caller's).
    function _appealRetriggerable(StakeAttestation.Claim memory c) private pure returns (bool) {
        return c.state == StakeAttestation.ClaimState.Judged && c.disputeKind == StakeAttestation.DisputeKind.Appeal
            && c.dispute == StakeAttestation.DisputeResult.NoVerdict && !c.appealRetriggered;
    }

    function _disputeFee(StakeAttestation.Listing memory l, uint256 listingId) private view returns (uint256) {
        return ClaimRules.roundFee(host.aggregatorOf(listingId), l.oracle.disputeMaxOracleFee, l.oracle.minOracleFee, l.oracle.withBeacons, l.oracle.jury.K, l.oracle.jury.P);
    }

    function _liveFee(StakeAttestation.Listing memory l, uint256 listingId) private view returns (uint256) {
        return ClaimRules.roundFee(host.aggregatorOf(listingId), l.oracle.maxOracleFee, l.oracle.minOracleFee, l.oracle.withBeacons, l.oracle.jury.K, l.oracle.jury.P);
    }

    // ---------------------------------------------------------------- listing views moved from the host
    // (EIP-170, when the maker's hold came in: P39 merged into the v2 contracts). Same answers as
    // before, through the host's getters: getListing reverts "bad listingId" for an unknown id.

    /// @notice How many listings an artifact hash has (listingsByHash's length).
    function listingCountByHash(bytes32 artifactHash) external view returns (uint256) {
        return host.listingsByHash(artifactHash).length;
    }

    /// @notice Whether the paid listing period has ended (false before the listing opens).
    function isLapsed(uint256 listingId) external view returns (bool) {
        uint64 until = host.getListing(listingId).fundedUntil;
        return until != 0 && block.timestamp >= until;
    }

    /// @notice The fee the next fund() charges: the listing fee while Listed, else 0. Pass it
    ///         as fund's expectedFeeWei.
    function feeDue(uint256 listingId) external view returns (uint256) {
        return host.getListing(listingId).state == StakeAttestation.ListingState.Listed ? host.listingFeeWei() : 0;
    }

}

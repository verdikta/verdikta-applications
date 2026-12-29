// SPDX-License-Identifier: MIT
pragma solidity 0.8.23;

import {IVerdiktaAggregator} from "./interfaces/IVerdiktaAggregator.sol";
import {StakeAttestation} from "./StakeAttestation.sol";
import {StakeAttestationLens} from "./StakeAttestationLens.sol";

/// @dev The beacon contract's stage result (JuryBeacons.result): state 2 ready, 3 expired.
interface IGuideBeacons {
    function result(address aggregator, bytes32 aggId)
        external view returns (uint8 state, bytes32 mix, uint256 readyAt, address[] memory payees);
}

/// @title StakeAttestationGuide: what to send next on a claim
/// @notice One view for a keeper, a tool or a person with nothing but an RPC: the call that
///         moves a claim forward now and that anyone may send, as a transaction (the contract to
///         send it to, its calldata, the ETH to attach), or what the claim waits for. It answers
///         for the steps the site's keeper sends (finalize, confirm, settle, expire, drawJury on
///         the contract; closeCommits and promote on the claim's listing's aggregator), so a
///         listing's claims go on moving with the site away. It never names what is a party's
///         own to decide: a commit, disclosure, reveal, re-trigger, appeal, dispute or release.
/// @dev A contract of its own, not part of the lens: the lens is deployed by StakeAttestation's
///      constructor, which is near the creation-code limit (EIP-3860). It holds no state and no
///      funds, reads only the contract's public views, and can be deployed again by anyone for
///      any deployment. It mirrors the contract's conditions; where it and the contract differ
///      the contract decides, so dry-run the call (eth_call) before sending it.
contract StakeAttestationGuide {
    StakeAttestation public immutable host;

    uint8 private constant PH_DRAW = 1;
    uint8 private constant PH_BEACON = 2;
    uint8 private constant PH_COMMIT = 3;
    uint8 private constant PH_CLOSING = 4;
    uint8 private constant PH_FAILED = 8;
    uint8 private constant PH_CANCELLED = 9;
    /// @dev The aggregator's block-hash history (EIP-2935) and its limit on an undrawn round.
    uint256 private constant HISTORY = 8191;
    uint256 private constant DRAW_GRACE = 1 days;

    constructor(StakeAttestation host_) {
        require(address(host_).code.length != 0, "no contract");
        host = host_;
    }

    /// @notice The step due on a claim now.
    /// @return action   one of:
    ///   "FINALIZE"      host.finalize(claimId): the claim's open round is over (a result, a failed
    ///                   or cancelled round, one past its deadline, or one that can never be drawn)
    ///   "DRAW"          host.drawJury(claimId): the round is undrawn (from two blocks after its
    ///                   start), or its beacon stage has ended
    ///   "CLOSE_COMMITS" aggregator.closeCommits(requestId): T+ has passed with at least M commits
    ///   "PROMOTE"       aggregator.promote(requestId): the commit phase is closed (from two blocks
    ///                   on, while its block hash is readable). The aggregator pays its caller
    ///   "CONFIRM"       host.confirm(claimId): a judged claim awaits the dispute panel's
    ///                   confirmation, inside its window, and the listing's escrow covers the fee
    ///   "SETTLE"        host.settle(claimId): a judged claim, from the time anyone may settle it
    ///                   (the lens's settleableAt)
    ///   "EXPIRE"        host.expire(claimId): a claim nobody can advance (not disclosed or not
    ///                   revealed in time, or a failed round past its re-trigger)
    ///   "AWAIT_HUNTER"  the hunter's move (disclose, reveal, or re-trigger after a failed round);
    ///                   `deadline` is when the claim can be expired instead (0: not yet known, an
    ///                   earlier claim on the listing is unresolved)
    ///   "AWAIT_WINDOW"  judged, and the dispute, appeal or confirmation window is open: the
    ///                   parties' moves; `deadline` is when anyone may settle
    ///   "AWAIT_ORACLE"  the round is in progress, or its next step is not due yet
    ///   "DONE"          settled or expired: nothing left to send
    /// @return target   the contract to send `data` to; zero when the action is a wait or DONE
    /// @return data     the call
    /// @return value    the ETH to attach: 0 for every step here
    /// @return deadline for a call, the time by which it must be mined (0: none): DRAW a day
    ///                  after the round's request; CLOSE_COMMITS and PROMOTE the round's deadline;
    ///                  CONFIRM the confirmation deadline. For a wait, see above.
    /// @dev The gas limit for a call to the contract: gasFor(first four bytes of data) there. A
    ///      CONFIRM starts a round, so it needs that floor; a keeper should not send it in the
    ///      last minutes of its window (its round could not start in time).
    function nextStep(uint256 claimId)
        external
        view
        returns (string memory action, address target, bytes memory data, uint256 value, uint256 deadline)
    {
        StakeAttestation.Claim memory c = host.getClaim(claimId);
        StakeAttestationLens lens = StakeAttestationLens(address(host));
        StakeAttestation.ClaimState s = c.state;
        bytes4 sel;
        if (s == StakeAttestation.ClaimState.Settled || s == StakeAttestation.ClaimState.Expired) {
            return ("DONE", address(0), "", 0, 0);
        } else if (s == StakeAttestation.ClaimState.Committed) {
            (uint256 discloseDeadline, uint256 revealableAt, uint256 revealDeadline) = lens.claimTimes(claimId);
            deadline = revealableAt == 0 ? discloseDeadline : revealDeadline;
            if (deadline == 0 || block.timestamp < deadline) return ("AWAIT_HUNTER", address(0), "", 0, deadline);
            (action, sel, deadline) = ("EXPIRE", StakeAttestation.expire.selector, 0);
        } else if (s == StakeAttestation.ClaimState.RoundFailed) {
            deadline = lens.retriggerDeadline(claimId);
            if (block.timestamp < deadline) return ("AWAIT_HUNTER", address(0), "", 0, deadline);
            (action, sel, deadline) = ("EXPIRE", StakeAttestation.expire.selector, 0);
        } else if (s == StakeAttestation.ClaimState.Judged) {
            (uint256 opensAt, uint256 confirmBy) = lens.confirmWindow(claimId);
            if (confirmBy != 0 && block.timestamp >= opensAt && block.timestamp < confirmBy && _confirmable(c, lens)) {
                (action, sel, deadline) = ("CONFIRM", StakeAttestation.confirm.selector, confirmBy);
            } else {
                uint256 at = lens.settleableAt(claimId);
                if (at == 0 || block.timestamp < at) return ("AWAIT_WINDOW", address(0), "", 0, at);
                (action, sel) = ("SETTLE", StakeAttestation.settle.selector);
            }
        } else {
            // Revealed or Disputed: the claim's open round
            IVerdiktaAggregator agg = host.aggregatorOf(c.listingId);
            bytes32 requestId = s == StakeAttestation.ClaimState.Revealed ? c.requestId : c.disputeRequestId;
            (action, deadline) = _roundStep(agg, requestId);
            bytes32 h = keccak256(bytes(action));
            if (h == keccak256("CLOSE_COMMITS")) {
                return (action, address(agg), abi.encodeWithSelector(IVerdiktaAggregator.closeCommits.selector, requestId), 0, deadline);
            }
            if (h == keccak256("PROMOTE")) {
                return (action, address(agg), abi.encodeWithSelector(IVerdiktaAggregator.promote.selector, requestId), 0, deadline);
            }
            if (h == keccak256("FINALIZE")) sel = StakeAttestation.finalize.selector;
            else if (h == keccak256("DRAW")) sel = StakeAttestation.drawJury.selector;
            else return (action, address(0), "", 0, 0);
        }
        (target, data) = (address(host), abi.encodeWithSelector(sel, claimId));
    }

    /// @dev confirm()'s conditions beyond its window (ClaimLogic.confirm): no award owed, at most
    ///      one retry after a confirmation with no verdict, and an escrow that covers the fee.
    function _confirmable(StakeAttestation.Claim memory c, StakeAttestationLens lens) private view returns (bool) {
        StakeAttestation.Listing memory l = host.getListing(c.listingId);
        if (l.owedWei != 0) return false;
        if (c.disputeKind == StakeAttestation.DisputeKind.Confirmation && c.confirmRetried) return false;
        try lens.disputeFee(c.listingId) returns (uint256 fee) {
            return l.escrowWei >= fee;
        } catch {
            return false;
        }
    }

    /// @dev The step of a round without regard to its claim, as finalize reads it (ClaimLogic._poll:
    ///      finalize itself settles a round past its deadline and cancels one that can never be
    ///      drawn, so both are FINALIZE here), and as BountyEscrowLens._roundAction.
    function _roundStep(IVerdiktaAggregator agg, bytes32 requestId) private view returns (string memory, uint256) {
        (, , bool ok) = agg.getEvaluation(requestId);
        if (ok) return ("FINALIZE", 0);
        (uint8 phase, uint256 reqBlock, bytes32 sealedHash, uint256 closeBlock, , , , ,
         uint256 deadline, uint256 windowEnd, uint256 commits, uint256 reqTime) = agg.getRoundInfo(requestId);
        if (phase == PH_FAILED || phase == PH_CANCELLED) return ("FINALIZE", 0);
        if (phase == PH_DRAW || phase == PH_BEACON) {
            // cancelUnsealed's condition (and drawJury's limit, DRAW_GRACE)
            bool cancellable = sealedHash == bytes32(0)
                ? block.number > reqBlock + 1 + HISTORY
                : block.timestamp > reqTime + DRAW_GRACE;
            if (cancellable) return ("FINALIZE", 0);
            if (block.timestamp > reqTime + DRAW_GRACE) return ("AWAIT_ORACLE", 0);   // unsealed: cancel later
            if (phase == PH_DRAW) return block.number >= reqBlock + 2 ? ("DRAW", reqTime + DRAW_GRACE) : ("AWAIT_ORACLE", 0);
            try IGuideBeacons(agg.beacons()).result(address(agg), requestId) returns (uint8 state, bytes32, uint256, address[] memory) {
                return state == 2 || state == 3 ? ("DRAW", reqTime + DRAW_GRACE) : ("AWAIT_ORACLE", 0);
            } catch {
                return ("AWAIT_ORACLE", 0);
            }
        }
        if (block.timestamp > deadline) return ("FINALIZE", 0);           // the aggregator's settle is due
        if (phase == PH_COMMIT) {
            (, uint8 m, , , ) = agg.getJury(requestId);
            return block.timestamp > windowEnd && commits >= m ? ("CLOSE_COMMITS", deadline) : ("AWAIT_ORACLE", 0);
        }
        if (phase == PH_CLOSING) {
            // promote reads blockhash(C+1), readable for 8,191 blocks: after it the round can only
            // fail at its deadline (FINALIZE above). A block early at that end, as a transaction
            // lands in the block after the one this view reads.
            return block.number >= closeBlock + 2 && block.number < closeBlock + 1 + HISTORY
                ? ("PROMOTE", deadline) : ("AWAIT_ORACLE", 0);
        }
        return ("AWAIT_ORACLE", 0);                                       // reveal
    }
}

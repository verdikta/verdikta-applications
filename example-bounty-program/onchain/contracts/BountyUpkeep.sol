// SPDX-License-Identifier: MIT
pragma solidity 0.8.23;

import {BountyEscrow} from "./BountyEscrow.sol";
import {BountyEscrowLens} from "./BountyEscrowLens.sol";
import {OpenWork} from "./OpenWork.sol";

/// @title BountyUpkeep: advance(bountyId), and the list of open bounties
/// @notice One entry point for whoever keeps bounties moving: advance(bountyId) sends the call
///         that is due on the bounty now, whichever it is and wherever it goes, and reverts
///         NothingDue when none is. The steps are the ones the lens's nextStep names for the
///         bounty's submissions in evaluation or between rounds, and that anyone may send
///         without paying in: drawJury, finalizeSubmission, closeFailedRound and expireRerun on
///         the escrow, closeCommits and promote on the aggregator; then closeExpiredBounty, once
///         the deadline has passed with nothing pending (the creator gets the bounty back). It
///         never sends a hunter's or a creator's own move (a start, a re-run, an approval). With
///         the list of open bounties (OpenWork) it gives an automation network checkUpkeep and
///         performUpkeep, with no index and no website.
/// @dev A contract of its own, deployed after the escrow and bound to it. It holds no funds,
///      has no owner, and is given no role: every call it sends is one anyone may send, and it
///      can be deployed again by anyone. The escrow sees this contract as the sender. That
///      changes nothing for the steps here: none of them pays or favours its sender, except the
///      aggregator's promote, whose reward is passed on to the caller (or the payee named). A
///      draw's reward goes to the round's funder as ever.
/// @dev A result is finalized as soon as a call asks: a pass is paid to its hunter, and a soft
///      fail's re-run window starts then. (The website's keeper leaves a pass to its hunter and
///      waits five minutes before finalizing anything else; the chain has no record of when a
///      result came, so that wait is a keeper's to keep, by calling later.)
/// @dev Gas: a step runs one call deeper than when sent directly, after the lens's reads.
///      Against the real aggregator, with one submission pending, that costs 100,000 to 135,000
///      gas more than the step sent directly; every further pending submission looked at before
///      the one with a step due adds its own read. So give advance the limit the step itself
///      needs (the escrow's gasFor of the step's selector, from stepOf) and that much more. A
///      draw for a large jury runs close to the per-transaction cap: send that one directly.
contract BountyUpkeep is OpenWork {
    BountyEscrow public immutable escrow;

    /// @notice In place of a submission id: the step is the bounty's own (closeExpiredBounty).
    uint256 public constant NO_SUBMISSION = type(uint256).max;

    event Advanced(uint256 indexed bountyId, uint256 submissionId, string action, address indexed payee, uint256 reward);

    constructor(BountyEscrow escrow_) {
        require(address(escrow_).code.length != 0, "no escrow");
        escrow = escrow_;
    }

    /// @notice Send the first call due on a bounty now. Any reward goes to the caller.
    /// @return action  the step sent (the lens's label, or "CLOSE_EXPIRED")
    function advance(uint256 bountyId) external locked returns (string memory action) {
        return _advance(bountyId, NO_SUBMISSION, msg.sender);
    }

    /// @notice advance, with a step's reward paid to `payee` (for a caller that cannot take ETH).
    function advanceTo(uint256 bountyId, address payee) external locked returns (string memory action) {
        return _advance(bountyId, NO_SUBMISSION, payee);
    }

    /// @notice Send the call due on one submission now (also recoverLeftoverEth on a resolved
    ///         one, which advance(bountyId) does not look for). The reward goes to `payee`, or to
    ///         the caller when it is zero.
    function advanceSubmission(uint256 bountyId, uint256 submissionId, address payee)
        external
        locked
        returns (string memory action)
    {
        return _advance(bountyId, submissionId, payee == address(0) ? msg.sender : payee);
    }

    /// @notice The step advance(bountyId) would send now. For a dry run, and for sizing the gas.
    /// @return due           a call is due
    /// @return submissionId  the submission it is due on; NO_SUBMISSION for the bounty's own step
    ///                       or when nothing is due
    /// @return action        the step; when nothing is due, what the first pending submission
    ///                       waits for, or "IDLE" with none pending
    function stepOf(uint256 bountyId)
        public
        view
        returns (bool due, uint256 submissionId, string memory action, address target, bytes memory data)
    {
        uint256[] memory ids = escrow.pendingSubmissionIds(bountyId);
        string memory wait = "IDLE";
        for (uint256 i = 0; i < ids.length; i++) {
            (due, action, target, data) = stepOfSubmission(bountyId, ids[i]);
            if (due) return (true, ids[i], action, target, data);
            if (i == 0) wait = action;
        }
        if (BountyEscrowLens(address(escrow)).canBeClosed(bountyId)) {
            return (true, NO_SUBMISSION, "CLOSE_EXPIRED", address(escrow),
                abi.encodeWithSelector(BountyEscrow.closeExpiredBounty.selector, bountyId));
        }
        return (false, NO_SUBMISSION, wait, address(0), "");
    }

    /// @notice The lens's nextStep for one submission, and whether this contract sends it: a call
    ///         anyone may send, with no ETH to attach.
    function stepOfSubmission(uint256 bountyId, uint256 submissionId)
        public
        view
        returns (bool due, string memory action, address target, bytes memory data)
    {
        uint256 value;
        (action, target, data, value, ) = BountyEscrowLens(address(escrow)).nextStep(bountyId, submissionId);
        due = target != address(0) && value == 0 && bytes4(data) != BountyEscrow.rerunSubmission.selector;
    }

    function _advance(uint256 bountyId, uint256 submissionId, address payee) private returns (string memory) {
        bool due;
        string memory action;
        address target;
        bytes memory data;
        if (submissionId == NO_SUBMISSION) (due, submissionId, action, target, data) = stepOf(bountyId);
        else (due, action, target, data) = stepOfSubmission(bountyId, submissionId);
        if (!due) revert NothingDue(action);
        uint256 reward = _send(target, data, target != address(escrow), payee);
        emit Advanced(bountyId, submissionId, action, payee, reward);
        return action;
    }

    // ------------------------------------------------------------------ OpenWork

    function _total() internal view override returns (uint256) {
        return escrow.bountyCount();
    }

    /// @dev Awarded or closed, with nothing pending: a start and a re-run both need an Open
    ///      bounty, and the status never returns to Open, so nothing becomes pending again.
    function _finished(uint256 bountyId) internal view override returns (bool) {
        return escrow.getBounty(bountyId).status != BountyEscrow.BountyStatus.Open
            && escrow.pendingSubmissionIds(bountyId).length == 0;
    }

    function _due(uint256 bountyId) internal view override returns (bool due, bytes memory args) {
        uint256 submissionId;
        (due, submissionId, , , ) = stepOf(bountyId);
        args = abi.encode(bountyId, submissionId);
    }

    function _perform(bytes memory args, address payee) internal override {
        (uint256 bountyId, uint256 submissionId) = abi.decode(args, (uint256, uint256));
        _advance(bountyId, submissionId, payee);
    }
}

// SPDX-License-Identifier: MIT
pragma solidity ^0.8.23;

import "../BountyEscrow.sol";

/// @dev Test stub: a "hunter" contract that can be toggled to reject incoming ETH.
///      Used to verify that payout / refund / bounty-close never revert on a hostile or
///      ETH-incompatible recipient (they fall back to the pull-payment ledger instead).
contract MockRejectingHunter {
    bool    public rejecting;
    uint256 public lastSubId;
    uint256 public lastBudget;

    function setRejecting(bool v) external { rejecting = v; }

    /// @dev submit and start in one call (a bounty without a window), paying the prepay from this
    ///      contract's balance (fund it first); the bounties these mocks submit to carry no bond
    function submit(address escrow, uint256 bountyId, string calldata evalCid, string calldata hunterCid) external {
        uint256 v = BountyEscrow(payable(escrow)).requiredPrepay(bountyId);
        lastBudget = v;
        lastSubId = BountyEscrow(payable(escrow)).submitAndStart{value: v}(bountyId, evalCid, hunterCid);
    }

    function claim(address escrow) external {
        BountyEscrow(payable(escrow)).withdraw();
    }

    receive() external payable {
        if (rejecting) revert("rejecting ETH");
    }
}

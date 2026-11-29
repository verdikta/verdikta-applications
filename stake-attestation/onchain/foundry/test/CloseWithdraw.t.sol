// SPDX-License-Identifier: MIT
pragma solidity 0.8.23;

import {IStakeAttestation, ListingState, StakeAttestationBase} from "./base/StakeAttestationBase.sol";

/// @notice Closing a listing, and the pull ledger.
contract CloseWithdrawTest is StakeAttestationBase {
    function test_close_returnsTheEscrowToTheMaker() public {
        uint256 id = _openListing();
        bytes32 hash = sa.getListing(id).artifactHash;
        vm.prank(stranger);
        vm.expectRevert(bytes("not maker"));
        sa.close(id);

        uint256 before = maker.balance;
        vm.expectEmit(address(sa));
        emit IStakeAttestation.Closed(id, maker, TOP);
        vm.prank(maker);
        sa.close(id);

        assertEq(maker.balance, before + TOP);
        IStakeAttestation.Listing memory l = sa.getListing(id);
        assertEq(l.state, ListingState.Closed);
        assertEq(l.closedAt, _now());
        assertEq(l.escrowWei, 0);
        assertEq(address(sa).balance, LISTING_FEE, "only the accrued fee is left");
        assertEq(sa.activeListingOf(hash, maker), 0);
        // The maker may stake the same version again.
        assertEq(_openListing(), id + 1);
    }

    function test_close_isRefusedWhileAClaimIsPending() public {
        uint256 id = _openListing();
        uint256 claimId = _commit(hunter, id);
        vm.prank(maker);
        vm.expectRevert(bytes("claims pending"));
        sa.close(id);

        skip(sa.DISCLOSE_WINDOW());
        sa.expire(claimId);
        vm.prank(maker);
        sa.close(id);
        assertEq(sa.getListing(id).state, ListingState.Closed);
    }

    function test_withdraw_paysTheFeeRecipientItsFees() public {
        _openListing();
        assertEq(sa.withdrawable(feeRecipient), LISTING_FEE);

        vm.expectEmit(address(sa));
        emit IStakeAttestation.Withdrawn(feeRecipient, LISTING_FEE);
        vm.prank(feeRecipient);
        sa.withdraw();

        assertEq(feeRecipient.balance, LISTING_FEE);
        assertEq(sa.withdrawable(feeRecipient), 0);
        vm.prank(feeRecipient);
        vm.expectRevert(bytes("nothing to withdraw"));
        sa.withdraw();
    }
}

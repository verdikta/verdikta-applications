// SPDX-License-Identifier: MIT
pragma solidity 0.8.23;

import {ArtifactKind, IStakeAttestation, ListingState, Outcome, StakeAttestationBase} from "./base/StakeAttestationBase.sol";

/// @notice A listing from list to its opening fund, and the paid listing period.
contract ListingTest is StakeAttestationBase {
    function test_list_storesTheTermsAndWaitsForItsFund() public {
        IStakeAttestation.ListParams memory p = _params();
        bytes32 hash = sa.artifactHashOf(p.artifact);
        assertEq(hash, keccak256(abi.encode(ArtifactKind.Repo, REPO, COMMIT)), "the record's key");

        vm.expectEmit(address(sa));
        emit IStakeAttestation.Listed(1, maker, hash, ArtifactKind.Repo, REPO, COMMIT, 0, address(0), LISTING_CID, DISPUTE_CID);
        uint256 id = _list(maker, p);

        assertEq(id, 1);
        IStakeAttestation.Listing memory l = sa.getListing(id);
        assertEq(l.maker, maker);
        assertEq(l.state, ListingState.Listed);
        assertEq(l.artifactHash, hash);
        assertEq(l.listingCid, LISTING_CID);
        assertEq(l.disputeCid, DISPUTE_CID);
        assertEq(l.awards[1], AWARD_MEDIUM);
        assertEq(l.awards[3], TOP);
        assertEq(l.lowestClassCounted, Outcome.MEDIUM);
        assertEq(l.bondWei, BOND);
        assertEq(l.disputeWindow, DISPUTE_WINDOW);
        assertEq(l.revealWindow, REVEAL_WINDOW);
        assertEq(l.oracle.requestedClass, ORACLE_CLASS);
        assertEq(l.narrowInvalidFloor, sa.THRESHOLD(), "the program's floor, copied at listing");
        assertEq(l.confirmAboveWei, 0, "the program's confirmation size, copied at listing");
        assertEq(l.escrowWei, 0);
        assertEq(sa.activeListingOf(hash, maker), id);
        assertEq(sa.feeDue(id), LISTING_FEE);
        assertFalse(sa.acceptsCommits(id), "a listing takes no commit before its opening fund");
    }

    function test_fund_opensTheListingAndAccruesTheFee() public {
        uint256 id = _list(maker, _params());
        vm.prank(maker);
        vm.expectRevert(bytes("escrow below top award"));
        sa.fund{value: LISTING_FEE + TOP - 1}(id, LISTING_FEE);

        uint256 before = maker.balance;
        _fund(id, TOP);

        IStakeAttestation.Listing memory l = sa.getListing(id);
        assertEq(l.state, ListingState.Open);
        assertEq(l.escrowWei, TOP, "the fee is never escrow");
        assertEq(l.openedAt, _now());
        assertEq(l.fundedUntil, _now() + sa.LISTING_PERIOD());
        assertEq(maker.balance, before - TOP - LISTING_FEE);
        assertEq(sa.withdrawable(feeRecipient), LISTING_FEE);
        assertEq(address(sa).balance, TOP + LISTING_FEE);
        assertEq(sa.feeDue(id), 0, "a top-up pays no fee");
        assertTrue(sa.acceptsCommits(id));
    }

    function test_listingPeriod_lapsesAndIsRenewed() public {
        uint256 id = _openListing();
        uint256 fundedUntil = sa.getListing(id).fundedUntil;
        vm.warp(fundedUntil);
        assertTrue(sa.isLapsed(id));
        assertFalse(sa.acceptsCommits(id), "a lapsed listing stays Open and takes no new claim");
        assertEq(sa.getListing(id).state, ListingState.Open);

        skip(1 days);
        vm.prank(maker);
        sa.renew{value: LISTING_FEE}(id);

        assertEq(sa.getListing(id).fundedUntil, _now() + sa.LISTING_PERIOD(), "a lapsed gap is not bought");
        assertFalse(sa.isLapsed(id));
        assertTrue(sa.acceptsCommits(id));
        assertEq(sa.withdrawable(feeRecipient), 2 * LISTING_FEE);
        assertEq(sa.getListing(id).escrowWei, TOP, "a renewal leaves the escrow alone");
    }
}

// SPDX-License-Identifier: MIT
pragma solidity 0.8.23;

import {ClaimState, IStakeAttestation, ListingState, Outcome, StakeAttestationBase} from "./base/StakeAttestationBase.sol";

/// @notice The maker's hold: no new commit from that block on, late claims instead, pending claims untouched.
contract HoldTest is StakeAttestationBase {
    function test_hold_stopsCommitsAndTakesLateClaims() public {
        uint256 id = _openListing();
        assertFalse(lens.acceptsLateClaims(id));
        vm.prank(stranger);
        vm.expectRevert(bytes("not maker"));
        sa.hold(id);

        vm.expectEmit(address(sa));
        emit IStakeAttestation.Held(id, uint64(_now()));
        vm.prank(maker);
        sa.hold(id);

        assertEq(sa.heldAt(id), _now());
        assertEq(sa.getListing(id).state, ListingState.Open, "a hold is not a state");
        assertFalse(sa.acceptsCommits(id));
        assertTrue(lens.acceptsLateClaims(id));
        vm.prank(maker);
        vm.expectRevert(bytes("already held"));
        sa.hold(id);

        uint256 price = lens.commitPrice(id);
        vm.prank(hunter);
        vm.expectRevert(bytes("not accepting commits"));
        sa.commit{value: price}(id, ARCHIVE, CIPHERTEXT);
        vm.prank(hunter);
        uint256 late = sa.lateClaim{value: price}(id, ARCHIVE, CIPHERTEXT);

        assertTrue(sa.getClaim(late).late);
        IStakeAttestation.Listing memory l = sa.getListing(id);
        assertEq(l.lateClaims, 1);
        assertEq(l.claimsCommitted, 0);
        assertEq(l.pendingClaims, 0, "a late claim carries no award and never holds a close");
    }

    function test_hold_leavesAPendingClaimItsAward() public {
        vm.prank(owner);
        sa.setConfirmAboveWei(TOP);
        uint256 id = _openListing();
        uint256 claimId = _commit(hunter, id);
        vm.prank(maker);
        sa.hold(id);

        // Committed before the hold: disclosed, revealed, judged and paid as on any listing.
        _disclose(claimId);
        _reveal(claimId);
        _judge(claimId, _oneHot(Outcome.HIGH));
        _afterDisputeWindow(claimId);
        uint256 before = hunter.balance;
        sa.settle(claimId);

        assertEq(hunter.balance, before + BOND + AWARD_HIGH);
        assertEq(sa.getClaim(claimId).state, ClaimState.Settled);
        assertFalse(sa.getClaim(claimId).late);
        assertEq(sa.heldAt(id), uint64(START), "still on hold");
    }

    function test_hold_endsWhenTheStakeRollsForward() public {
        uint256 id = _openListing();
        vm.prank(maker);
        sa.hold(id);
        IStakeAttestation.ListParams memory p = _params();
        p.artifact = _atCommit(_freshCommit());
        uint256 successor = _openListing(p);

        vm.prank(maker);
        sa.rollForward(id, successor);

        IStakeAttestation.Listing memory l = sa.getListing(id);
        assertEq(l.state, ListingState.Rolled);
        assertEq(l.successor, successor);
        assertEq(l.rolledAt, _now());
        assertEq(sa.getListing(successor).predecessor, id);
        assertEq(sa.heldAt(id), 0, "the hold ended in the roll forward");
        assertTrue(lens.acceptsLateClaims(id));
        assertTrue(sa.acceptsCommits(successor));
    }
}

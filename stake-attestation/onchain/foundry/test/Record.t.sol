// SPDX-License-Identifier: MIT
pragma solidity 0.8.23;

import {
    ArtifactKind, ClaimState, IStakeAttestation, IStakeAttestationLens, ListingState, Outcome, StakeAttestationBase
} from "./base/StakeAttestationBase.sol";

/// @notice The record of an artifact hash and the claim views, read through the lens at the contract's address.
contract RecordTest is StakeAttestationBase {
    function test_record_listsAnOpenedListingWithItsStake() public {
        IStakeAttestation.ListParams memory p = _params();
        bytes32 hash = sa.artifactHashOf(p.artifact);
        uint256 id = _list(maker, p);
        assertEq(lens.recordByHash(hash).listingCount, 0, "a listing never funded carried no stake");

        _fund(id, TOP);
        IStakeAttestationLens.Record memory r = lens.recordByHash(hash);

        assertEq(r.artifactHash, hash);
        assertEq(r.kind, ArtifactKind.Repo);
        assertEq(r.listingCount, 1);
        assertEq(r.active.length, 1);
        assertEq(r.active[0], id);
        IStakeAttestationLens.ListingRecord memory listing = r.listings[0];
        assertEq(listing.listingId, id);
        assertEq(listing.maker, maker);
        assertEq(listing.state, ListingState.Open);
        assertFalse(listing.lapsed);
        assertFalse(listing.invited);
        assertEq(listing.openedAt, _now());
        assertEq(listing.awards[3], TOP);
        assertEq(listing.lowestClassCounted, Outcome.MEDIUM);
        assertEq(listing.bondWei, BOND);
        assertEq(listing.escrowWei, TOP);
        assertEq(r.history.claims, 0);
        assertEq(r.findingCount, 0);
        assertEq(r.flagCount, 0);
    }

    function test_record_showsAPaidFinding() public {
        vm.prank(owner);
        sa.setConfirmAboveWei(TOP);
        uint256 id = _openListing();
        (uint256 claimId,) = _revealedClaim(hunter, id);
        uint256 revealedAt = _now();
        _judge(claimId, _oneHot(Outcome.HIGH));
        _afterDisputeWindow(claimId);
        sa.settle(claimId);

        IStakeAttestationLens.Record memory r = lens.recordByHash(sa.getListing(id).artifactHash);

        assertEq(r.history.claims, 1);
        assertEq(r.history.pending, 0);
        assertEq(r.history.outcomes[Outcome.HIGH], 1);
        assertEq(r.findingCount, 1);
        IStakeAttestationLens.Finding memory f = r.findings[0];
        assertEq(f.claimId, claimId);
        assertEq(f.listingId, id);
        assertEq(f.hunter, hunter);
        assertEq(f.outcome, Outcome.HIGH);
        assertFalse(f.late);
        assertEq(f.paidWei, AWARD_HIGH);
        assertEq(f.owedWei, 0);
        assertEq(f.revealedAt, revealedAt);
        assertEq(f.settledAt, _now());
        assertEq(f.bcid, BCID);
        assertEq(r.listings[0].escrowWei, TOP - AWARD_HIGH);
        assertEq(r.listings[0].state, ListingState.Depleted);
    }

    function test_lens_claimStateAndDeadlinesFollowTheFixWindow() public {
        IStakeAttestation.ListParams memory p = _params();
        p.fixWindow = 14 days;
        uint256 id = _openListing(p);
        uint256 claimId = _commit(hunter, id);
        (uint256 discloseDeadline, uint256 revealableAt, uint256 revealDeadline) = lens.claimTimes(claimId);
        assertEq(discloseDeadline, _now() + sa.DISCLOSE_WINDOW());
        assertEq(revealableAt + revealDeadline, 0, "unknown until the claim is disclosed");

        _disclose(claimId);
        (, revealableAt, revealDeadline) = lens.claimTimes(claimId);
        assertEq(revealableAt, _now() + 14 days);
        assertEq(revealDeadline, revealableAt + REVEAL_WINDOW);
        assertEq(lens.claimState(claimId), ClaimState.Committed);
        vm.prank(hunter);
        vm.expectRevert(bytes("fix window open"));
        sa.reveal(claimId, BCID, CONTENT_KEY, EPHEMERAL_KEY);

        vm.warp(revealableAt);
        assertEq(lens.claimState(claimId), ClaimState.Revealable);
        assertEq(sa.getClaim(claimId).state, ClaimState.Committed, "Revealable is derived, never stored");
        _reveal(claimId);
        assertEq(lens.claimState(claimId), ClaimState.Revealed);
    }
}

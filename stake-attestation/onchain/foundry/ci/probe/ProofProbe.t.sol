// SPDX-License-Identifier: MIT
pragma solidity 0.8.23;

import {
    ClaimState, IStakeAttestation, IStakeAttestationLens, ListingState, Outcome, StakeAttestationBase
} from "./base/StakeAttestationBase.sol";

/// @notice A stand-in for a hunter's proof of concept, for the build timing: foundry/ci/time-builds.js copies it
/// into the test folder of a scratch copy and measures the build that follows. Like a proof, it inherits the
/// base, takes a claim to a settled verdict and reads the listing, the claim and the record. forge does not
/// compile it where it stands: this folder is none of foundry.toml's.
contract ProofProbeTest is StakeAttestationBase {
    function test_probe_aClaimSettlesAndTheRecordShowsIt() public {
        vm.prank(owner);
        sa.setConfirmAboveWei(TOP);
        uint256 id = _openListing();
        (uint256 claimId,) = _revealedClaim(hunter, id);
        _judge(claimId, _oneHot(Outcome.CRITICAL));
        _afterDisputeWindow(claimId);
        sa.settle(claimId);

        IStakeAttestation.Claim memory c = sa.getClaim(claimId);
        IStakeAttestation.Listing memory l = sa.getListing(id);
        IStakeAttestationLens.Record memory r = lens.recordByHash(l.artifactHash);
        assertEq(c.state, ClaimState.Settled);
        assertEq(c.paidWei, TOP);
        assertEq(l.state, ListingState.Depleted);
        assertEq(l.escrowWei, 0);
        assertEq(r.findingCount, 1);
        assertEq(address(sa).balance, LISTING_FEE, "the fee is all the contract still holds");
    }
}

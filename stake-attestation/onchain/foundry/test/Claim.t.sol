// SPDX-License-Identifier: MIT
pragma solidity 0.8.23;

import {
    ClaimState, DisputeKind, DisputeResult, IStakeAttestation, ListingState, Outcome, StakeAttestationBase
} from "./base/StakeAttestationBase.sol";

/// @notice A claim from its commit to a paid verdict.
contract ClaimTest is StakeAttestationBase {
    function test_commit_holdsTheBondAndThePrepay() public {
        uint256 id = _openListing();
        assertEq(lens.commitPrice(id), BOND + FEE);
        assertEq(ARCHIVE, sha256("claim archive"));
        assertEq(CIPHERTEXT, sha256("claim archive, encrypted to the disclosure key"));

        vm.expectEmit(address(sa));
        emit IStakeAttestation.Committed(1, id, hunter, ARCHIVE, CIPHERTEXT, BOND, FEE);
        uint256 claimId = _commit(hunter, id);

        IStakeAttestation.Claim memory c = sa.getClaim(claimId);
        assertEq(c.hunter, hunter);
        assertEq(c.listingId, id);
        assertEq(c.state, ClaimState.Committed);
        assertEq(c.committedAt, _now());
        assertEq(c.bondWei, BOND);
        assertEq(c.prepayWei, FEE);
        assertEq(c.archiveHash, ARCHIVE);
        assertEq(c.ciphertextSha256, CIPHERTEXT);
        assertEq(bytes(c.ciphertextCid).length, 0, "a commit carries nothing readable");
        IStakeAttestation.Listing memory l = sa.getListing(id);
        assertEq(l.pendingClaims, 1);
        assertEq(l.claimsCommitted, 1);
        assertEq(l.headClaim, claimId);
        assertEq(address(sa).balance, LISTING_FEE + TOP + BOND + FEE);
    }

    function test_reveal_sendsTheRequestThroughAWalletOfItsOwn() public {
        uint256 id = _openListing();
        (uint256 claimId, bytes32 requestId) = _revealedClaim(hunter, id);

        IStakeAttestation.Claim memory c = sa.getClaim(claimId);
        assertEq(c.state, ClaimState.Revealed);
        assertEq(c.bcid, BCID);
        assertTrue(requestId != bytes32(0));
        // The request as the aggregator received it: the listing's archive, the claim's, the disclosure line.
        string[] memory cids = aggregator.getRequestCids(requestId);
        assertEq(cids.length, 2);
        assertEq(cids[0], LISTING_CID);
        assertEq(cids[1], BCID);
        (string memory addendum,, uint256 maxFee,,, uint64 requestedClass) = aggregator.requestParams(requestId);
        assertEq(
            addendum,
            string.concat(
                "verdikta-disclosure: ", vm.toString(ARCHIVE), " ", vm.toString(CIPHERTEXT), " ", CT_CID,
                " 0x11111111111111111111111111111111 ", vm.toString(EPHEMERAL_KEY)
            )
        );
        assertEq(maxFee, MAX_ORACLE_FEE);
        assertEq(requestedClass, ORACLE_CLASS);
        assertEq(aggregator.ethReceived(requestId), FEE, "the whole prepay funds the round");
        // The wallet is a clone made for this request, with its funder on record.
        assertEq(c.evalWallet.codehash, sa.walletCodehash());
        (address funder, uint64 walletClaim) = sa.walletInfo(c.evalWallet);
        assertEq(funder, hunter);
        assertEq(walletClaim, claimId);
    }

    function test_claim_fromCommitToAPaidVerdict() public {
        uint256 id = _openListing();
        uint256 before = hunter.balance;
        (uint256 claimId,) = _revealedClaim(hunter, id);
        _judge(claimId, _oneHot(Outcome.HIGH));

        IStakeAttestation.Claim memory c = sa.getClaim(claimId);
        assertEq(c.state, ClaimState.Judged);
        assertEq(c.outcome, Outcome.HIGH);
        assertEq(c.judgedAt, _now());

        // The maker's dispute window first; then, on a deployment whose owner set no confirmation size,
        // the dispute panel's verdict, whose round the listing's escrow pays for.
        vm.expectRevert(bytes("dispute window open"));
        sa.settle(claimId);
        _afterDisputeWindow(claimId);
        vm.expectRevert(bytes("awaiting confirmation"));
        sa.settle(claimId);
        _confirm(claimId, _oneHot(Outcome.HIGH));
        c = sa.getClaim(claimId);
        assertEq(c.state, ClaimState.Judged);
        assertEq(c.disputeKind, DisputeKind.Confirmation);
        assertEq(c.dispute, DisputeResult.Held);

        vm.expectEmit(address(sa));
        emit IStakeAttestation.Settled(claimId, id, hunter, Outcome.HIGH, AWARD_HIGH, 0);
        vm.prank(stranger);
        sa.settle(claimId);

        c = sa.getClaim(claimId);
        assertEq(c.state, ClaimState.Settled);
        assertEq(c.paidWei, AWARD_HIGH);
        assertEq(c.owedWei, 0);
        assertEq(hunter.balance, before - FEE + AWARD_HIGH, "the bond back and the award; the evaluation's fee spent");
        IStakeAttestation.Listing memory l = sa.getListing(id);
        assertEq(l.escrowWei, TOP - DISPUTE_FEE - AWARD_HIGH);
        assertEq(l.state, ListingState.Depleted, "below the top award: no new commit until the maker tops up");
        assertEq(l.pendingClaims, 0);
        assertEq(l.outcomeCounts[Outcome.HIGH], 1);
        assertEq(l.confirmationsHeld, 1);
        uint256[] memory findings = sa.validFindings(id);
        assertEq(findings.length, 1);
        assertEq(findings[0], claimId);
    }

    function test_claim_paysAtTheConfirmationDeadlineWithNoPanelVerdict() public {
        uint256 id = _openListing();
        (uint256 claimId,) = _revealedClaim(hunter, id);
        _judge(claimId, _oneHot(Outcome.CRITICAL));
        (uint256 opensAt, uint256 deadline) = lens.confirmWindow(claimId);
        assertEq(opensAt, _now() + DISPUTE_WINDOW);
        assertEq(deadline, opensAt + REVEAL_WINDOW);
        assertEq(lens.settleableAt(claimId), deadline);

        vm.warp(deadline - 1);
        vm.expectRevert(bytes("awaiting confirmation"));
        sa.settle(claimId);
        vm.warp(deadline);
        uint256 before = hunter.balance;
        vm.expectEmit(address(sa));
        emit IStakeAttestation.ConfirmationNoVerdict(claimId, id);
        sa.settle(claimId);

        assertEq(hunter.balance, before + BOND + TOP);
        IStakeAttestation.Listing memory l = sa.getListing(id);
        assertEq(l.escrowWei, 0);
        assertEq(l.confirmationsNoVerdict, 1);
        assertEq(l.outcomeCounts[Outcome.CRITICAL], 1);
    }

    function test_reveal_waitsForEveryEarlierClaim() public {
        uint256 id = _openListing();
        uint256 first = _commit(hunter, id);
        uint256 second = _commit(hunter2, id);
        _disclose(first);
        _disclose(second);

        vm.prank(hunter2);
        vm.expectRevert(bytes("earlier claim unresolved"));
        sa.reveal(second, BCID, CONTENT_KEY, EPHEMERAL_KEY);

        _reveal(first);
        _judge(first, _oneHot(Outcome.DUPLICATE));
        uint256 before = hunter.balance;
        sa.settle(first);
        assertEq(hunter.balance, before + BOND, "a duplicate settles at once and returns the bond");
        assertEq(sa.getListing(id).headClaim, second);

        _reveal(second);
        assertEq(sa.getClaim(second).state, ClaimState.Revealed);
    }
}

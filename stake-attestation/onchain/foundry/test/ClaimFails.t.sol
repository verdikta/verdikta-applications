// SPDX-License-Identifier: MIT
pragma solidity 0.8.23;

import {ClaimState, Expiry, IStakeAttestation, ListingState, Outcome, StakeAttestationBase} from "./base/StakeAttestationBase.sol";

/// @notice The ways a claim fails: judged invalid, a round with no result, an answer that is no verdict, never disclosed.
contract ClaimFailsTest is StakeAttestationBase {
    function test_invalid_theBondGoesToTheMaker() public {
        uint256 id = _openListing();
        (uint256 claimId,) = _revealedClaim(hunter, id);
        _judge(claimId, _oneHot(Outcome.INVALID));
        assertEq(sa.getClaim(claimId).outcome, Outcome.INVALID);

        // Until the hunter's appeal window ends, only the hunter may settle it.
        assertEq(lens.appealDeadline(claimId), _now() + DISPUTE_WINDOW);
        vm.prank(stranger);
        vm.expectRevert(bytes("appeal window open"));
        sa.settle(claimId);
        _afterDisputeWindow(claimId);
        uint256 makerBefore = maker.balance;
        uint256 hunterBefore = hunter.balance;
        vm.prank(stranger);
        sa.settle(claimId);

        assertEq(maker.balance, makerBefore + BOND);
        assertEq(hunter.balance, hunterBefore);
        IStakeAttestation.Listing memory l = sa.getListing(id);
        assertEq(l.outcomeCounts[Outcome.INVALID], 1);
        assertEq(l.narrowInvalidClaims, 0);
        assertEq(l.escrowWei, TOP);
        assertEq(l.state, ListingState.Open);
        assertEq(sa.validFindings(id).length, 0);
    }

    function test_roundWithNoResult_failsAndThenExpires() public {
        uint256 id = _openListing();
        (uint256 claimId, bytes32 requestId) = _revealedClaim(hunter, id);
        vm.expectRevert(bytes("evaluation not ready"));
        sa.finalize(claimId);

        // The jury is drawn and never answers: once the round's deadline has passed, finalize ends the round.
        _draw(claimId);
        vm.expectRevert(bytes("evaluation not ready"));
        sa.finalize(claimId);
        (,,,,,,,, uint256 deadline,,,) = aggregator.getRoundInfo(requestId);
        vm.warp(deadline + 1);
        vm.expectEmit(address(sa));
        emit IStakeAttestation.EvaluationFailed(claimId, id, requestId, false);
        sa.finalize(claimId);
        IStakeAttestation.Claim memory c = sa.getClaim(claimId);
        assertEq(c.state, ClaimState.RoundFailed);
        assertEq(c.failedAt, _now());
        assertEq(lens.retriggerDeadline(claimId), _now() + REVEAL_WINDOW);

        // The hunter may run it again until the re-trigger window ends; then anyone may expire it.
        vm.expectRevert(bytes("retrigger window open"));
        sa.expire(claimId);
        skip(REVEAL_WINDOW);
        uint256 makerBefore = maker.balance;
        uint256 hunterBefore = hunter.balance;
        sa.expire(claimId);

        c = sa.getClaim(claimId);
        assertEq(c.state, ClaimState.Expired);
        assertEq(c.expiry, Expiry.RoundsUnanswered);
        assertEq(maker.balance, makerBefore);
        assertEq(hunter.balance, hunterBefore + BOND, "no jury answered, which is not the hunter's doing: the bond comes back");
        IStakeAttestation.Listing memory l = sa.getListing(id);
        assertEq(l.noVerdictClaims, 1);
        assertEq(l.pendingClaims, 0);
    }

    function test_answerThatIsNoVerdict_failsAndTheBondGoesToTheMaker() public {
        uint256 id = _openListing();
        (uint256 claimId,) = _revealedClaim(hunter, id);
        // The jury answers with one number where a verdict has six: a result, and no verdict.
        uint256[] memory oneNumber = new uint256[](1);
        oneNumber[0] = SCALE;
        _judge(claimId, oneNumber);
        assertEq(sa.getClaim(claimId).state, ClaimState.RoundFailed);

        skip(REVEAL_WINDOW);
        uint256 makerBefore = maker.balance;
        uint256 hunterBefore = hunter.balance;
        sa.expire(claimId);

        IStakeAttestation.Claim memory c = sa.getClaim(claimId);
        assertEq(c.expiry, Expiry.RoundsFailed);
        assertEq(maker.balance, makerBefore + BOND, "a jury answered: the bond follows the round to the maker");
        assertEq(hunter.balance, hunterBefore);
    }

    function test_undisclosedClaim_expiresAfterTheDiscloseWindow() public {
        uint256 id = _openListing();
        uint256 claimId = _commit(hunter, id);
        vm.expectRevert(bytes("disclose window open"));
        sa.expire(claimId);

        skip(sa.DISCLOSE_WINDOW());
        uint256 makerBefore = maker.balance;
        uint256 hunterBefore = hunter.balance;
        sa.expire(claimId);

        IStakeAttestation.Claim memory c = sa.getClaim(claimId);
        assertEq(c.state, ClaimState.Expired);
        assertEq(c.expiry, Expiry.Undisclosed);
        assertEq(maker.balance, makerBefore + BOND);
        assertEq(hunter.balance, hunterBefore + FEE, "the prepay was never spent");
        assertEq(sa.getListing(id).undisclosedClaims, 1);
    }
}

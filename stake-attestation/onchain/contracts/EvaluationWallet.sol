// SPDX-License-Identifier: MIT
pragma solidity 0.8.23;

import {IVerdiktaAggregator} from "./interfaces/IVerdiktaAggregator.sol";

/// @notice One wallet per evaluation request, funding it with ETH. Adapted from
///         example-bounty-program's EvaluationWallet (only the names differ): the wallet is
///         msg.sender to the aggregator, so the unspent part of the prepay is credited to
///         ethOwed[this wallet] and never mixes with another request's or another payer's.
/// @dev Deployed ONCE by StakeAttestation's constructor as an implementation; every request
///      (a reveal; later a re-trigger or a dispute) gets an EIP-1167 clone of it
///      (Clones.clone, about 40k gas instead of a full deployment). The immutable `requester` is
///      part of the implementation's code, so every clone sees it under delegatecall; `verdikta`,
///      `aggId` and `started` are per-clone storage. The implementation itself is never operated.
///      The aggregator is given with the start (2026-12-29): StakeAttestation's owner may name
///      another aggregator for new listings, a listing keeps the one it was listed with, and one
///      implementation serves them all, so the clones' code (StakeAttestation.walletCodehash)
///      does not depend on the aggregator.
///      A start that reverts leaves `started` false, so a clone whose submission failed can be
///      started again by its requester. The v2 aggregator draws the jury in a second step
///      (drawJury), which the requester calls through this wallet so the draw reward is the
///      round's funder's.
contract EvaluationWallet {
    address public immutable requester;   // the StakeAttestation contract: the only operator
    /// @notice The aggregator the request went to: the listing's, given with the start. Zero
    ///         until a start succeeds (a refused start reverts, and leaves it zero).
    IVerdiktaAggregator public verdikta;

    bytes32 public aggId;
    bool    public started;

    modifier onlyRequester() {
        require(msg.sender == requester, "not requester");
        _;
    }

    constructor(address requester_) {
        requester = requester_;
    }

    /// @dev The request's settings (IVerdiktaAggregator.requestAIEvaluationWithApproval's arguments
    ///      after the CIDs), as one struct, as example-bounty-program's wallet takes them: nine
    ///      arguments and the jury would not fit the stack of the caller's try/catch.
    struct Request {
        string  addendumText;
        uint256 alpha;
        uint256 maxOracleFee;
        uint256 minOracleFee;
        uint256 estimatedBaseCost;
        uint256 maxFeeBasedScaling;
        uint64  requestedClass;
        bool    withBeacons;
        IVerdiktaAggregator.Jury jury;   // the round's jury (the listing's, OracleParams.jury)
        uint256 excluded;                // the listing's excluded classes, 64 bits each (0 = none)
    }

    /// @dev Start the evaluation, funding the request with the attached ETH. This wallet is
    ///      msg.sender to the aggregator, so refunds and the draw reward accrue to ethOwed[this].
    function startEvaluation(IVerdiktaAggregator verdikta_, string[] calldata cids, Request calldata q)
        external payable onlyRequester returns (bytes32 id)
    {
        require(!started, "already started");
        started = true;
        verdikta = verdikta_;

        // This wallet is the requester, so the listing's excluded classes are set as its own before
        // the request. Zero fields are skipped, so any value is a valid list.
        if (q.excluded != 0) {
            uint64[] memory all = new uint64[](4);
            uint256 n;
            for (uint256 e = q.excluded; e != 0; e >>= 64) if (uint64(e) != 0) all[n++] = uint64(e);
            uint64[] memory classes = new uint64[](n);
            for (uint256 i = 0; i < n; i++) classes[i] = all[i];
            verdikta.setExcludedClasses(classes);
        }
        id = verdikta.requestAIEvaluationWithApproval{value: msg.value}(
            cids,
            q.addendumText,
            q.alpha,
            q.maxOracleFee,
            q.minOracleFee,
            q.estimatedBaseCost,
            q.maxFeeBasedScaling,
            q.requestedClass,
            q.withBeacons,
            q.jury
        );
        aggId = id;
    }

    /// @dev Draw the round's jury as its requester (the v2 aggregator's second step, from block
    ///      B+2), so the draw reward (2 x the clamped fee; the requester's alone for 30 s, anyone's
    ///      after) is credited to this wallet and comes back to the round's funder with the
    ///      leftover. With beacons it is called twice: the first call starts the beacon stage,
    ///      the second draws. The aggregator's revert (too early, wrong phase, DrawExpired) is
    ///      passed on.
    function drawJury() external onlyRequester {
        verdikta.drawJury(aggId);
    }

    /// @dev Pull any ethOwed credit from the aggregator, then hand the wallet's whole balance to
    ///      the requester, which routes it to whoever funded the request. Handing it to the
    ///      requester rather than pushing to the payer keeps a payer that rejects ETH from
    ///      blocking resolution. Idempotent.
    /// @return refunded The amount (wei) returned to the requester.
    function refundLeftoverEth() external onlyRequester returns (uint256 refunded) {
        // a wallet never started has no aggregator, and no credit at one
        if (address(verdikta) != address(0) && verdikta.ethOwed(address(this)) > 0) {
            verdikta.withdrawEth();
        }
        refunded = address(this).balance;
        if (refunded > 0) {
            (bool ok,) = payable(requester).call{value: refunded}("");
            require(ok, "repatriate failed");
        }
    }

    receive() external payable {}
}

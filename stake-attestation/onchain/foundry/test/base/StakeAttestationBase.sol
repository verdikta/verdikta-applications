// SPDX-License-Identifier: MIT
pragma solidity 0.8.23;

import {Test} from "forge-std/Test.sol";
import {IMockVerdiktaAggregator} from "./interfaces/IMockVerdiktaAggregator.sol";
import {IStakeAttestation} from "./interfaces/IStakeAttestation.sol";
import {IStakeAttestationLens} from "./interfaces/IStakeAttestationLens.sol";
import {
    ArtifactKind, ClaimState, DisputeKind, DisputeResult, Expiry, ListingState, Outcome
} from "./interfaces/Enums.sol";

/// @title StakeAttestationBase
/// @notice The base for StakeAttestation tests and proofs of concept. setUp() deploys what the deploy script
///         deploys on the in-process network (deploy/01_deploy_stake_attestation.js), from the artifacts the
///         build made: `aggregator`, MockVerdiktaAggregator, the poll-only stand-in for the Verdikta aggregator;
///         `sa`, StakeAttestation(aggregator, owner, feeRecipient, LISTING_FEE), whose two libraries forge links
///         and whose constructor makes the lens and the EvaluationWallet implementation, as on a chain; and
///         `lens`, the lens's views at `sa`'s address, where the contract's fallback serves them.
/// Nothing is etched and no storage is written: the state is a deployment's. The owner has set nothing, so
/// the narrow-INVALID floor is THRESHOLD and the confirmation size is 0: every counted award waits for a
/// dispute-panel verdict (`_confirm`) or the confirmation deadline before it pays. The actors hold ETH
/// (vm.deal) and are plain accounts, so a payment to one is delivered.
///
/// The contracts are reached through the interfaces in ./interfaces, made from their ABIs, never through
/// their sources: importing StakeAttestation.sol (or the lens, the wallet or a library) into a test compiles
/// it again with viaIR, which takes most of the time a claim's build has (README, "The Foundry build").
///
/// The helpers are the steps of a listing's and a claim's life, as the Hardhat suite's test/helpers/claims.js
/// has them, with the same values. Time moves with forge-std's skip and vm.warp, and is read with `_now()`.
abstract contract StakeAttestationBase is Test {
    /// A time on a live chain, so no timestamp a test reads is near zero.
    uint256 internal constant START = 1_800_000_000;

    uint256 internal constant LISTING_FEE = 0.01 ether;
    /// The default listing's award table by class, [LOW, MEDIUM, HIGH, CRITICAL]; MEDIUM is the lowest counted.
    uint256 internal constant AWARD_MEDIUM = 0.1 ether;
    uint256 internal constant AWARD_HIGH = 0.4 ether;
    uint256 internal constant TOP = 2 ether;
    uint256 internal constant BOND = 0.02 ether;
    uint32 internal constant DISPUTE_WINDOW = 72 hours;
    uint32 internal constant REVEAL_WINDOW = 7 days;

    /// The default listing's oracle settings: no fee floor, no beacons, and the Small jury (K 6, M 5, N 4, P 3,
    /// 900 s). A round's prepay is the aggregator's maxTotalFee, which the mock computes as the real one does:
    /// at its defaults K fees, K x bonusFactor / 10 = K fees of bonuses, and the draw and promote rewards (2 and 1),
    /// 15 fees in all. A test that moves the aggregator's settings reads the live quote (commitPrice, disputeFee).
    uint64 internal constant ORACLE_CLASS = 133;
    uint256 internal constant MAX_ORACLE_FEE = 0.00012 ether;
    uint256 internal constant DISPUTE_MAX_ORACLE_FEE = 0.0002 ether;
    uint8 internal constant JURY_K = 6;
    uint8 internal constant JURY_M = 5;
    uint8 internal constant JURY_N = 4;
    uint8 internal constant JURY_P = 3;
    uint40 internal constant JURY_TIMEOUT = 900;
    uint256 internal constant FEE = 15 * MAX_ORACLE_FEE;
    uint256 internal constant DISPUTE_FEE = 15 * DISPUTE_MAX_ORACLE_FEE;
    /// What a round ended by `_answer` spends of its prepay, in fees: K base fees at the draw and the bonuses,
    /// K x bonusFactor / 10 = K more (nobody earns the promote reward there). The draw reward is spent too, and
    /// comes back: `_draw` draws through StakeAttestation, so the round's wallet earns it and finalize returns
    /// it to the round's funder with the rest.
    uint256 internal constant SPENT_FEES = 12;

    /// The aggregator's round phases (getRoundInfo).
    uint8 internal constant PHASE_DRAW = 1;
    uint8 internal constant PHASE_BEACONS = 2;

    uint256 internal constant SCALE = 1_000_000;

    string internal constant REPO = "https://github.com/acme/vault";
    string internal constant COMMIT = "9c1e4f0a3b7d2e5c8f1a4b6d9e0c3f5a7b2d4e6f";
    string internal constant LISTING_CID = "QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG";
    string internal constant DISPUTE_CID = "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
    string internal constant CT_CID = "bafybeihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";
    string internal constant BCID = "bafkreidivzimqfqtoqxkrpge6bjyhlvxqs3rhe73owtmdulaxr5do5in7u";
    string internal constant JUSTIFICATION = "bafkreihjustificationcidxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";

    /// A claim's two commitments, sha256("claim archive") and sha256("claim archive, encrypted to the disclosure
    /// key"), and its reveal's two keys. Literals: a constant that calls sha256 would run the precompile at each
    /// use, and that call would take the vm.prank meant for the contract.
    bytes32 internal constant ARCHIVE = 0x72eacfc54f5dfb992e82e54bcd9cacd3c1ef7ba5725d5524dba37a5e59bff604;
    bytes32 internal constant CIPHERTEXT = 0x1ed508ce986fce534fca73f1cd6691e9d10563138f072ceb2cb19697d6612603;
    bytes16 internal constant CONTENT_KEY = bytes16(uint128(0x11111111111111111111111111111111));
    bytes32 internal constant EPHEMERAL_KEY = bytes32(uint256(0x2222222222222222222222222222222222222222222222222222222222222222));

    address internal owner = makeAddr("owner");
    address internal feeRecipient = makeAddr("feeRecipient");
    address internal maker = makeAddr("maker");
    address internal hunter = makeAddr("hunter");
    address internal hunter2 = makeAddr("hunter2");
    address internal stranger = makeAddr("stranger");

    IMockVerdiktaAggregator internal aggregator;
    IStakeAttestation internal sa;
    IStakeAttestationLens internal lens;

    uint256 private _commits;

    function setUp() public virtual {
        vm.warp(START);
        aggregator = IMockVerdiktaAggregator(deployCode("MockVerdiktaAggregator.sol:MockVerdiktaAggregator"));
        sa = IStakeAttestation(
            deployCode(
                "StakeAttestation.sol:StakeAttestation", abi.encode(address(aggregator), owner, feeRecipient, LISTING_FEE)
            )
        );
        lens = IStakeAttestationLens(address(sa));
        vm.deal(maker, 100 ether);
        vm.deal(hunter, 10 ether);
        vm.deal(hunter2, 10 ether);
        vm.deal(stranger, 10 ether);
    }

    // ------------------------------------------------------------------ a listing

    /// @notice The default listing's terms: a repository at COMMIT, the award table above with MEDIUM the
    ///         lowest class counted, no fix window, a 72 hour dispute window, a 7 day reveal window, open to
    ///         every hunter. Change a field before listing for other terms.
    function _params() internal pure returns (IStakeAttestation.ListParams memory p) {
        p.artifact = _atCommit(COMMIT);
        p.disclosureKey = bytes32(uint256(0xa1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1));
        p.awards = [uint256(0), AWARD_MEDIUM, AWARD_HIGH, TOP];
        p.lowestClassCounted = Outcome.MEDIUM;
        p.bondWei = BOND;
        p.disputeWindow = DISPUTE_WINDOW;
        p.revealWindow = REVEAL_WINDOW;
        p.oracle = IStakeAttestation.OracleParams({
            requestedClass: ORACLE_CLASS,
            maxOracleFee: MAX_ORACLE_FEE,
            disputeMaxOracleFee: DISPUTE_MAX_ORACLE_FEE,
            estimatedBaseCost: 0.000001 ether,
            alpha: 500,
            maxFeeBasedScaling: 1,
            minOracleFee: 0,
            withBeacons: false,
            jury: IStakeAttestation.Jury({K: JURY_K, M: JURY_M, N: JURY_N, P: JURY_P, timeout: JURY_TIMEOUT})
        });
    }

    /// @notice The repository artifact at `commit` (40 or 64 lowercase hex characters).
    function _atCommit(string memory commit) internal pure returns (IStakeAttestation.Artifact memory a) {
        a.kind = ArtifactKind.Repo;
        a.repo = REPO;
        a.baseCommit = commit;
    }

    /// @notice A commit id no earlier call returned, so one maker can hold several listings.
    function _freshCommit() internal returns (string memory) {
        bytes memory text = bytes(vm.toString(abi.encodePacked(bytes20(uint160(++_commits)))));
        bytes memory commit = new bytes(40);
        for (uint256 i; i < 40; ++i) {
            commit[i] = text[i + 2];
        }
        return string(commit);
    }

    /// @notice `as_` lists `p`, with no known issues. The listing is Listed: it takes no commit until funded.
    function _list(address as_, IStakeAttestation.ListParams memory p) internal returns (uint256 listingId) {
        vm.prank(as_);
        listingId = sa.list(p, LISTING_CID, DISPUTE_CID, new bytes32[](0));
    }

    /// @notice The listing's maker funds it with `escrow` on top of the fee due (the listing fee for the
    ///         opening fund, nothing for a top-up).
    function _fund(uint256 listingId, uint256 escrow) internal {
        uint256 fee = lens.feeDue(listingId);
        address listingMaker = sa.getListing(listingId).maker;
        vm.prank(listingMaker);
        sa.fund{value: fee + escrow}(listingId, fee);
    }

    /// @notice `maker`'s listing of `p`, open: listed, the fee paid and the top award escrowed.
    function _openListing(IStakeAttestation.ListParams memory p) internal returns (uint256 listingId) {
        listingId = _list(maker, p);
        _fund(listingId, p.awards[3]);
    }

    /// @notice `maker`'s default listing, open.
    function _openListing() internal returns (uint256) {
        return _openListing(_params());
    }

    // -------------------------------------------------------------------- a claim

    /// @notice `as_` commits a claim, paying the live price (the bond and the evaluation's prepay).
    function _commit(address as_, uint256 listingId) internal returns (uint256 claimId) {
        uint256 price = lens.commitPrice(listingId);
        vm.prank(as_);
        claimId = sa.commit{value: price}(listingId, ARCHIVE, CIPHERTEXT);
    }

    /// @notice The claim's hunter publishes the ciphertext's CID; the fix window runs from now.
    function _disclose(uint256 claimId) internal {
        address claimHunter = sa.getClaim(claimId).hunter;
        vm.prank(claimHunter);
        sa.disclose(claimId, CT_CID);
    }

    /// @notice The claim's hunter reveals it, topping up the prepay if the fee rose, which sends the
    ///         evaluation request. The fix window must be over and every earlier claim resolved.
    /// @return requestId the aggregator's id for the request (zero if it refused the submission)
    function _reveal(uint256 claimId) internal returns (bytes32 requestId) {
        uint256 topUp = lens.revealTopUp(claimId);
        address claimHunter = sa.getClaim(claimId).hunter;
        vm.prank(claimHunter);
        sa.reveal{value: topUp}(claimId, BCID, CONTENT_KEY, EPHEMERAL_KEY);
        requestId = sa.getClaim(claimId).requestId;
    }

    /// @notice A claim by `as_`, committed, disclosed and, once its fix window is over, revealed.
    function _revealedClaim(address as_, uint256 listingId) internal returns (uint256 claimId, bytes32 requestId) {
        claimId = _commit(as_, listingId);
        _disclose(claimId);
        (, uint256 revealableAt,) = lens.claimTimes(claimId);
        if (_now() < revealableAt) vm.warp(revealableAt);
        requestId = _reveal(claimId);
    }

    /// @notice The round a claim has open: its dispute-panel round while Disputed, else its claim round.
    function _openRequest(uint256 claimId) internal view returns (bytes32) {
        IStakeAttestation.Claim memory c = sa.getClaim(claimId);
        return c.state == ClaimState.Disputed ? c.disputeRequestId : c.requestId;
    }

    /// @notice Draws the jury of a claim's open round through StakeAttestation.drawJury, as anyone may: the
    ///         aggregator draws from the second block after the request, so the chain moves there first. A
    ///         round already drawn is left alone.
    /// @return requestId the round's id at the aggregator
    function _draw(uint256 claimId) internal returns (bytes32 requestId) {
        requestId = _openRequest(claimId);
        (uint8 phase, uint256 requestBlock,,,,,,,,,,) = aggregator.getRoundInfo(requestId);
        if (phase != PHASE_DRAW && phase != PHASE_BEACONS) return requestId;
        if (vm.getBlockNumber() < requestBlock + 2) vm.roll(requestBlock + 2);
        sa.drawJury(claimId);
    }

    /// @notice The jury's answer to a claim's open round: the jury is drawn, and the round finalizes at the
    ///         aggregator with `vector`. The aggregator never calls back; finalize reads it.
    function _answer(uint256 claimId, uint256[] memory vector) internal {
        aggregator.scriptResult(_draw(claimId), vector, JUSTIFICATION);
    }

    /// @notice The jury's `vector` for a revealed claim, and finalize: the claim is Judged (or RoundFailed
    ///         if the vector is no verdict).
    function _judge(uint256 claimId, uint256[] memory vector) internal {
        _answer(claimId, vector);
        sa.finalize(claimId);
    }

    /// @notice A judged claim's confirmation: the round starts, paid from the listing's escrow, the dispute
    ///         panel answers `vector`, and finalize makes that verdict final. Call it from the end of the
    ///         dispute window (`_afterDisputeWindow`).
    function _confirm(uint256 claimId, uint256[] memory vector) internal {
        sa.confirm(claimId);
        _answer(claimId, vector);
        sa.finalize(claimId);
    }

    /// @notice Moves time to the end of a judged claim's dispute window (the hunter's appeal window for an INVALID).
    function _afterDisputeWindow(uint256 claimId) internal {
        IStakeAttestation.Claim memory c = sa.getClaim(claimId);
        uint256 end = uint256(c.judgedAt) + sa.getListing(c.listingId).disputeWindow;
        if (_now() < end) vm.warp(end);
    }

    // ---------------------------------------------------------- time and vectors

    /// @notice The block's time. Read it through this, never as block.timestamp: with viaIR the optimizer may
    ///         read block.timestamp once in a test function, before a vm.warp or a skip, and reuse the value.
    function _now() internal view returns (uint256) {
        return vm.getBlockTimestamp();
    }


    /// @notice A jury vector, in the outcome order.
    function _vector(uint256 invalid, uint256 duplicate, uint256 low, uint256 medium, uint256 high, uint256 critical)
        internal
        pure
        returns (uint256[] memory v)
    {
        v = new uint256[](6);
        (v[0], v[1], v[2], v[3], v[4], v[5]) = (invalid, duplicate, low, medium, high, critical);
    }

    /// @notice The vector with all of SCALE on `outcome` (an Outcome value).
    function _oneHot(uint8 outcome) internal pure returns (uint256[] memory v) {
        v = new uint256[](6);
        v[outcome] = SCALE;
    }
}

// SPDX-License-Identifier: MIT
pragma solidity ^0.8.23;

import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {IVerdiktaAggregator} from "../interfaces/IVerdiktaAggregator.sol";

/// @title MockVerdiktaAggregator (v2)
/// @notice Test double for the v2 ReputationAggregator (verdikta-dispatcher, `beacon` branch). It
///         reproduces what a requester can observe, with the real numbers, and nothing more:
///         - Poll-only: the aggregator never calls the requester. There is no receive().
///         - The request escrows maxTotalFee(maxFee, minFee, withBeacons, K, P) by the real formula,
///           max(eff, minFee) x (K + K x bonusFactor / 10 [+ quorum]) + eff x (drawRewardFees + promoteRewardFees):
///           msg.value first, then credit for any shortfall, any excess value to credit.
///         - The jury (K, M, N, P, timeout) is the request's, stored per round (getJury), and checked
///           by the real rules (BadJury): K >= M >= N >= P >= 1, 2M > K, N <= 40, P >= 2 unless N = 1,
///           K <= maxJury (no keeper here, so no separate shortlist bound), tPlus < timeout <= maxTimeout,
///           and timeout <= MAX_TIMEOUT (1 day, AggregatorLib's cap, whatever maxTimeout says).
///         - Sequential ids from 1, the same input limits (BadInput), pause gate, errors and events.
///         - The phases: draw from block B+2 within a day, the beacon stage, commits closing at M+
///           (or closeCommits after T+ with >= M), promote from C+2 while blockhash(C+1) is in the
///           8,191-block history (SeedExpired after it), finalization at the N-th reveal,
///           settle after the deadline (which runs from the draw), cancelUnsealed for an undrawable
///           round. Base fees are credited at the draw, bonuses at finalization, rewards to whoever
///           draws (the requester only within 30 s) and promotes. Refunds go to the requester, or to
///           the arbiter pool, ethOwed(address(0)), where the real contract sends them (beacon quorum
///           missed, cancelled), announced as RequesterRefunded(aggId, address(0), amount) or
///           RoundCancelled. A round with M commits that was never promoted shares its unspent prepay
///           among its commits (CommitPayment, counted in rewards; the indivisible rest to the pool).
///           Each successful draw pays an eighth of the pool, at most its base fees, to ARBITERS (PoolPayment): the mock has
///           no registry, so the payee is the stand-in and never misses. There is no treasury.
/// @dev Test hooks stand in for the arbiters and the owner:
///         arbiters: scriptCommits, scriptReveals, scriptResult (a shortcut from any drawn phase),
///                   scriptBeacons, setPoolShortage;
///         owner:    setLimits, setTimeouts, setRewards, setBonusFactor, setMaxOracleFee,
///                   setArbiterFee (the jurors' posted fee; 0 = the ceiling),
///                   setBeacons, setPaused;
///         faults:   setRequestGasCost, setWithdrawBroken, setWithdrawBurnsGas.
///      Base fees, bonuses, beacon, commit and pool payments are credited to ARBITERS, a stand-in payee.
///      This file is kept byte-identical in example-bounty-program and stake-attestation.
contract MockVerdiktaAggregator is IVerdiktaAggregator, ReentrancyGuard, Pausable {
    // ---- the real contract's limits ----
    uint256 public constant MAX_CID_COUNT = 10;
    uint256 public constant MAX_CID_LENGTH = 100;
    uint256 public constant MAX_ADDENDUM_LENGTH = 1000;
    uint256 public constant MAX_LIKELIHOOD_LENGTH = 20;
    uint256 public constant HISTORY_WINDOW = 8191;
    uint40 public constant DRAW_GRACE = 1 days;
    uint40 public constant MAX_TIMEOUT = 1 days;   // AggregatorLib.MAX_TIMEOUT: no request timeout above a day
    uint40 public constant PROMOTE_GRACE = 30;
    address public constant ARBITERS = address(0xA4B17E45);
    address public constant POOL = address(0);    // the arbiter pool's ledger entry
    uint256 public constant POOL_SHARE = 8;       // each draw pays 1/8 of the pool

    uint8 private constant PH_DRAW = 1;
    uint8 private constant PH_BEACON = 2;
    uint8 private constant PH_COMMIT = 3;
    uint8 private constant PH_CLOSING = 4;
    uint8 private constant PH_REVEAL = 5;
    uint8 private constant PH_FINAL = 6;
    uint8 private constant PH_SETTLED = 7;
    uint8 private constant PH_FAILED = 8;
    uint8 private constant PH_CANCELLED = 9;

    // ---- the real contract's errors ----
    error BadInput();
    error InsufficientPayment();
    error WrongPhase();
    error TooEarly();
    error NotDue();
    error SeedExpired();
    error DrawExpired();
    error NothingOwed();
    error EthTransferFailed();
    error NotAuthorized();
    error BadJury();   // AggregatorLib's
    /// @dev Mock-only: a scripted outcome no real round could produce.
    error Unreachable();

    // ---- the real contract's other events ----
    event BeaconPayment(bytes32 indexed aggRequestId, address indexed payee, uint256 amount);
    event BasePayment(bytes32 indexed aggRequestId, uint256 pollIndex, address indexed payee, uint256 amount);
    event BonusPayment(bytes32 indexed aggRequestId, uint256 pollIndex, address indexed payee, uint256 amount);
    event CommitReceived(bytes32 indexed aggRequestId, uint256 pollIndex, bytes32 commitHash);
    event RevealReceived(bytes32 indexed aggRequestId, uint256 pollIndex, bool late, uint8 qcode);

    // ---- configuration (owner-set on the real contract) ----
    uint8 public override maxJury = 50;
    uint40 public override maxTimeout = 7200;
    /// @notice The real bonusFactor, in tenths (10 = 1.0): a clustered reveal's bonus is its paid fee x
    ///         bonusFactor / 10 x K / P, so a round's P bonuses total bonusFactor / 10 x its K base fees.
    uint8 public bonusFactor = 10;
    /// @notice The real tPlusDivisor, an owner setting: a round's T+ is tPlus or timeout / tPlusDivisor,
    ///         whichever is longer.
    uint8 public tPlusDivisor = 6;
    uint8 public drawRewardFees = 2;
    uint8 public promoteRewardFees = 1;
    uint40 public requesterDrawPriority = 30;
    uint40 public tPlus = 155;
    uint40 public revealWindow = 120;
    uint256 public override maxOracleFee = 4e14;
    uint8 public beaconQuorum = 2;
    bool public beaconsEnabled = true;

    // ---- test controls ----
    uint256 public arbiterFee;              // the jurors' posted fee (0 = the ceiling)
    bool public poolShortage;               // the next draws find too few eligible arbiters
    uint256 public requestGasCost;
    bool public withdrawBroken;
    bool public withdrawBurnsGas;

    mapping(address => uint256) public override ethOwed;
    uint256 public roundCount;

    struct Round {
        address requester;
        uint8 phase;
        uint8 commits;
        uint8 k;
        uint8 m;
        uint8 n;
        uint8 p;
        uint8 bonusFactor;
        uint8 drawFees;
        uint8 promoteFees;
        uint8 beaconFees;          // the quorum, fixed at request; 0 = no beacons
        uint8 beaconAnswers;       // scripted: beacon values in (stage ready at >= quorum)
        bool beaconsDone;          // scripted: the beacon deadline has passed
        uint32 requestBlock;
        uint32 closeBlock;
        uint40 requestTime;
        uint40 anchor;             // the draw's 30 s priority runs from here
        uint40 windowEnd;
        uint40 deadline;
        uint40 timeout;            // the jury's: the deadline runs this long from the draw
        bytes32 sealedHash;
        uint256 eff;
        uint256 minFee;
        uint256 received;
        uint256 baseFees;
        uint256 bonuses;
        uint256 rewards;
        uint256[] aggregated;
        uint256 revealCount;
        string justifications;
        uint32 declined;           // 0, or 1 + (blame | mode << 8): a decline quorum
        mapping(uint256 => uint256[]) reveals;
    }
    mapping(uint256 => Round) private _rounds;

    /// @dev What the requester forwarded, so tests can assert the request composition.
    struct RequestParams {
        string addendum;
        uint256 alpha;
        uint256 maxFee;
        uint256 minFee;
        uint256 estimatedBaseCost;
        uint256 maxFeeBasedScaling;
        uint64 requestedClass;
        bool withBeacons;
    }
    mapping(bytes32 => RequestParams) public requestParams;
    mapping(bytes32 => string[]) private _requestCids;

    // ------------------------------------------------------------------
    //                         owner stand-ins
    // ------------------------------------------------------------------

    /// @notice The real setLimits(maxJury, maxTimeout, tPlus), without T+ (see setTimeouts).
    function setLimits(uint8 maxJury_, uint40 maxTimeout_) external {
        if (maxJury_ == 0 || maxTimeout_ <= tPlus || maxTimeout_ < 900) revert BadInput();
        (maxJury, maxTimeout) = (maxJury_, maxTimeout_);
    }
    /// @notice The real setTPlusDivisor: at least 2, so that a round's T+ stays under its timeout.
    function setTPlusDivisor(uint8 divisor) external {
        if (divisor < 2) revert BadInput();
        tPlusDivisor = divisor;
    }
    function setTimeouts(uint40 tPlus_, uint40 revealWindow_) external {
        (tPlus, revealWindow) = (tPlus_, revealWindow_);
    }
    function setRewards(uint8 drawFees_, uint8 promoteFees_) external {
        (drawRewardFees, promoteRewardFees) = (drawFees_, promoteFees_);
    }
    function setBonusFactor(uint8 b) external { if (b > 200) revert BadInput(); bonusFactor = b; }
    function setMaxOracleFee(uint256 fee) external { maxOracleFee = fee; }
    function setArbiterFee(uint256 fee) external { arbiterFee = fee; }
    function setBeacons(bool enabled, uint8 quorum) external { (beaconsEnabled, beaconQuorum) = (enabled, quorum); }
    function setPoolShortage(bool v) external { poolShortage = v; }
    function setRequestGasCost(uint256 gasAmount) external { requestGasCost = gasAmount; }
    function setWithdrawBroken(bool v) external { withdrawBroken = v; }
    function setWithdrawBurnsGas(bool v) external { withdrawBurnsGas = v; }
    function setPaused(bool p) external {
        if (p) _pause();
        else _unpause();
    }

    // ------------------------------------------------------------------
    //                         arbiter stand-ins
    // ------------------------------------------------------------------

    /// @notice `answered` beacon values arrive; `deadlinePassed` ends the stage (a miss below quorum).
    function scriptBeacons(bytes32 aggId, uint8 answered, bool deadlinePassed) external {
        Round storage r = _round(aggId);
        if (r.phase != PH_BEACON) revert WrongPhase();
        r.beaconAnswers = answered;
        r.beaconsDone = deadlinePassed;
        if (answered >= r.beaconFees) r.anchor = uint40(block.timestamp);   // the quorum-th value's time
    }

    /// @notice Half of the K seats decline with the same blame and mode (fulfill's decline answer):
    ///         the round is over, settle is due at once.
    function scriptDeclineQuorum(bytes32 aggId, uint8 blame, uint16 mode) external {
        Round storage r = _round(aggId);
        if (r.phase != PH_COMMIT || block.timestamp > r.deadline || blame > 2) revert WrongPhase();
        if (2 * uint256(r.commits) > r.k) revert Unreachable();   // the other half must be free to decline
        r.declined = uint32(1 + (uint256(blame) | (uint256(mode) << 8)));
        r.deadline = uint40(block.timestamp - 1);
        emit DeclineQuorum(aggId, blame, mode);
    }

    /// @notice `count` more commits arrive (the M+-th closes the commit phase, as in fulfill).
    function scriptCommits(bytes32 aggId, uint8 count) external {
        Round storage r = _round(aggId);
        if (r.phase != PH_COMMIT || block.timestamp > r.deadline) revert WrongPhase();
        uint256 first = r.commits;
        uint256 c = first + count;
        if (c > r.k) revert Unreachable();
        // the real M+: K - max(1, (K - M) / 2), never below M
        uint256 slack = (uint256(r.k) - r.m) / 2;
        if (slack == 0 && r.k > r.m) slack = 1;
        uint256 mPlus = uint256(r.k) - slack;
        // the M+-th commit closes the phase, so the real aggregator never records more: the rest of
        // `count` is dropped, as a commit sent after the close is
        if (c > mPlus) c = mPlus;
        r.commits = uint8(c);
        for (uint256 i = first; i < c; i++) emit CommitReceived(aggId, i, bytes32(i + 1));
        if (c >= mPlus || (block.timestamp > r.windowEnd && c >= r.m)) _closeWindow(r, aggId);
    }

    /// @notice The N counted reveals arrive (phase 5): the round finalizes on the cluster mean, which
    ///         the mock takes as the mean of all reveals. Reveals may differ in length, as on the real
    ///         aggregator: the result has the most common length (ties: the longer), each reveal resized
    ///         to it for the mean (truncated, or zero-filled), while getOutcomeScores returns each reveal
    ///         as sent (0 for an outcome a short reveal lacks).
    function scriptReveals(bytes32 aggId, uint256[][] calldata reveals, string calldata justifications) external {
        Round storage r = _round(aggId);
        if (r.phase != PH_REVEAL || block.timestamp > r.deadline) revert WrongPhase();
        if (reveals.length != r.n) revert Unreachable();
        _finalizeWith(r, aggId, reveals, justifications);
    }

    /// @notice Shortcut: from any drawn phase before final, N identical reveals of `aggregated`
    ///         (commits and promotion are skipped; nobody earns the promote reward). Not after the
    ///         round's deadline: there the real aggregator only settles the round, as failed.
    function scriptResult(bytes32 aggId, uint256[] calldata aggregated, string calldata justifications) external {
        Round storage r = _round(aggId);
        if (r.phase < PH_COMMIT || r.phase > PH_REVEAL || block.timestamp > r.deadline) revert WrongPhase();
        uint256[][] memory reveals = new uint256[][](r.n);
        for (uint256 i = 0; i < r.n; i++) reveals[i] = aggregated;
        if (r.commits < r.m) r.commits = r.m;
        r.phase = PH_REVEAL;
        _finalizeWith(r, aggId, reveals, justifications);
    }

    // ------------------------------------------------------------------
    //                    IVerdiktaAggregator
    // ------------------------------------------------------------------

    // the real aggregator's excluded classes: a requester's list, copied by each of its requests
    mapping(address => uint256) public excludedOf;
    mapping(bytes32 => uint256) public override excludedClasses;

    function setExcludedClasses(uint64[] calldata classes) external override {
        if (classes.length > 4) revert BadInput();
        uint256 ex;
        for (uint256 i = 0; i < classes.length; i++) {
            if (classes[i] == 0) revert BadInput();
            ex = ex << 64 | classes[i];
        }
        excludedOf[msg.sender] = ex;
    }

    function requestAIEvaluationWithApproval(
        string[] memory cids,
        string memory addendumText,
        uint256 alpha,
        uint256 maxFee,
        uint256 minFee,
        uint256 estimatedBaseCost,
        uint256 maxFeeBasedScalingFactor,
        uint64 requestedClass,
        bool withBeacons,
        Jury calldata j
    ) external payable override nonReentrant whenNotPaused returns (bytes32 aggId) {
        _burnGas(requestGasCost);
        if (cids.length == 0 || cids.length > MAX_CID_COUNT || bytes(addendumText).length > MAX_ADDENDUM_LENGTH)
            revert BadInput();
        for (uint256 i = 0; i < cids.length; i++) if (bytes(cids[i]).length > MAX_CID_LENGTH) revert BadInput();
        if (!(j.K >= j.M && 2 * uint256(j.M) > j.K && j.M >= j.N && j.N >= j.P && j.N >= 1 && j.N <= 40 && (j.P >= 2 || j.N == 1) && j.P >= 1)
            || j.K > maxJury || j.timeout <= tPlus || j.timeout < 900 || j.timeout > maxTimeout || j.timeout > MAX_TIMEOUT) revert BadJury();

        uint256 eff = maxFee < maxOracleFee ? maxFee : maxOracleFee;
        if (estimatedBaseCost >= eff || alpha > 1000 || maxFeeBasedScalingFactor < 1 || maxFeeBasedScalingFactor > type(uint16).max)
            revert BadInput();
        uint256 required = maxTotalFee(maxFee, minFee, withBeacons, j.K, j.P);
        if (required > type(uint88).max) revert BadInput();
        uint256 fromCredit = msg.value < required ? required - msg.value : 0;
        uint256 credit = ethOwed[msg.sender];
        if (credit < fromCredit) revert InsufficientPayment();
        ethOwed[msg.sender] = credit - fromCredit + (msg.value + fromCredit - required);

        uint256 id = ++roundCount;
        aggId = bytes32(id);
        excludedClasses[aggId] = excludedOf[msg.sender];
        Round storage r = _rounds[id];
        r.requester = msg.sender;
        r.phase = PH_DRAW;
        (r.k, r.m, r.n, r.p, r.timeout) = (j.K, j.M, j.N, j.P, j.timeout);
        r.bonusFactor = bonusFactor;
        r.drawFees = drawRewardFees;
        r.promoteFees = promoteRewardFees;
        if (withBeacons) r.beaconFees = beaconQuorum;
        r.requestBlock = uint32(block.number);
        r.requestTime = uint40(block.timestamp);
        r.anchor = uint40(block.timestamp);
        r.eff = eff;
        r.minFee = minFee;
        r.received = required;
        requestParams[aggId] = RequestParams(
            addendumText, alpha, maxFee, minFee, estimatedBaseCost, maxFeeBasedScalingFactor, requestedClass, withBeacons
        );
        _requestCids[aggId] = cids;
        emit RequestFunded(aggId, msg.sender, fromCredit, msg.value);
        emit RequestAIEvaluation(aggId, cids);
    }

    function maxTotalFee(uint256 maxFee, uint256 minFee, bool withBeacons, uint8 K, uint8 /* P: unused since the bonus term became bonusFactor / 10 x K fees */)
        public view override returns (uint256)
    {
        uint256 eff = maxFee < maxOracleFee ? maxFee : maxOracleFee;
        uint256 juror = minFee > eff ? minFee : eff;
        uint256 n = uint256(K);
        if (withBeacons) {
            if (!beaconsEnabled) revert();   // the real call to beacons.quorum() on address(0)
            n += beaconQuorum;
        }
        return juror * n + juror * bonusFactor * K / 10 + eff * (uint256(drawRewardFees) + promoteRewardFees);
    }

    function sealSeed(bytes32 aggId) external override {
        Round storage r = _round(aggId);
        if (r.phase != PH_DRAW || r.sealedHash != bytes32(0)) revert WrongPhase();
        _seal(r);
    }

    function drawJury(bytes32 aggId) external override nonReentrant {
        Round storage r = _round(aggId);
        if (r.phase != PH_DRAW && r.phase != PH_BEACON) revert WrongPhase();
        if (block.timestamp > uint256(r.requestTime) + DRAW_GRACE) revert DrawExpired();
        uint256 pay = r.minFee > r.eff ? r.minFee : r.eff;
        if (r.phase == PH_DRAW) {
            if (r.sealedHash == bytes32(0)) _seal(r);
            if (r.beaconFees != 0) {
                if (poolShortage) {                       // fewer beacon candidates than the quorum: refund
                    r.phase = PH_FAILED;
                    _refund(r, aggId, r.requester);
                    emit EvaluationFailed(aggId, PH_DRAW);
                } else {
                    r.phase = PH_BEACON;
                    emit BeaconStageStarted(aggId, r.beaconFees * 2);
                }
                return;
            }
        } else {
            bool ready = r.beaconAnswers >= r.beaconFees;
            if (!ready && !r.beaconsDone) revert TooEarly();
            uint256 paid = ready ? r.beaconFees : r.beaconAnswers;
            for (uint256 i = 0; i < paid; i++) emit BeaconPayment(aggId, ARBITERS, pay);
            ethOwed[ARBITERS] += pay * paid;
            r.rewards += pay * paid;
            if (!ready) {                                 // quorum missed: no result, prepay to the pool
                r.phase = PH_FAILED;
                _refund(r, aggId, POOL);
                emit EvaluationFailed(aggId, PH_BEACON);
                return;
            }
        }
        if (poolShortage) {                               // no eligible jury as of B: refund
            r.phase = PH_FAILED;
            _refund(r, aggId, r.requester);
            emit EvaluationFailed(aggId, PH_DRAW);
            return;
        }
        uint256 posted = arbiterFee != 0 && arbiterFee < r.eff ? arbiterFee : r.eff;
        uint256 juror = posted < r.minFee ? r.minFee : posted;
        r.phase = PH_COMMIT;
        uint40 own = r.timeout / tPlusDivisor;
        r.windowEnd = uint40(block.timestamp) + (own > tPlus ? own : tPlus);
        r.deadline = uint40(block.timestamp) + r.timeout;
        for (uint256 i = 0; i < r.k; i++) emit BasePayment(aggId, i, ARBITERS, juror);
        ethOwed[ARBITERS] += juror * r.k;
        r.baseFees = juror * r.k;
        uint256 reward;
        if (block.timestamp > uint256(r.anchor) + requesterDrawPriority || msg.sender == r.requester) {
            reward = r.eff * r.drawFees;
            ethOwed[msg.sender] += reward;
            r.rewards += reward;
        }
        uint256 share = ethOwed[POOL] / POOL_SHARE;   // the arbiter pool's payout (AggregatorLib.payPool),
        if (share > r.baseFees) share = r.baseFees;   // at most this draw's base fees
        if (share != 0) {
            ethOwed[POOL] -= share;
            ethOwed[ARBITERS] += share;
            emit PoolPayment(aggId, ARBITERS, share);
        }
        emit JuryDrawn(aggId, msg.sender, reward);
    }

    function cancelUnsealed(bytes32 aggId) external override nonReentrant {
        Round storage r = _round(aggId);
        if (r.phase != PH_DRAW && r.phase != PH_BEACON) revert WrongPhase();
        if (r.sealedHash == bytes32(0) ? block.number <= uint256(r.requestBlock) + 1 + HISTORY_WINDOW
                                       : block.timestamp <= uint256(r.requestTime) + DRAW_GRACE) revert TooEarly();
        r.phase = PH_CANCELLED;
        ethOwed[POOL] += r.received;
        emit RoundCancelled(aggId, r.received);
    }

    function closeCommits(bytes32 aggId) external override nonReentrant {
        Round storage r = _round(aggId);
        if (r.phase != PH_COMMIT || block.timestamp <= r.windowEnd || r.commits < r.m || block.timestamp > r.deadline)
            revert WrongPhase();
        _closeWindow(r, aggId);
    }

    function promote(bytes32 aggId) external override nonReentrant {
        Round storage r = _round(aggId);
        if (r.phase != PH_CLOSING || block.timestamp > r.deadline) revert WrongPhase();
        if (block.number < uint256(r.closeBlock) + 2) revert TooEarly();
        // the real promote reads blockhash(C+1): gone after the 8,191-block history (SeedExpired)
        if (block.number - (uint256(r.closeBlock) + 1) > HISTORY_WINDOW) revert SeedExpired();
        r.phase = PH_REVEAL;
        uint40 rd = uint40(block.timestamp) + revealWindow;
        if (rd > r.deadline) r.deadline = rd;
        uint256 reward = r.eff * r.promoteFees;
        ethOwed[msg.sender] += reward;
        r.rewards += reward;
        emit CommitPhaseComplete(aggId, r.m);
    }

    function settle(bytes32 aggId) external override nonReentrant {
        Round storage r = _round(aggId);
        uint8 ph = r.phase;
        if (ph < PH_COMMIT || ph >= PH_SETTLED) revert WrongPhase();
        if (block.timestamp <= r.deadline) revert NotDue();
        bool failed = ph != PH_FINAL;
        if (failed) {
            if (ph == PH_CLOSING || (ph == PH_COMMIT && r.commits >= r.m)) {
                // M commits, never promoted: an equal share per commit, the indivisible rest to the pool
                uint256 share = (r.received - r.baseFees - r.bonuses - r.rewards) / r.commits;
                if (share != 0) {
                    for (uint256 i = 0; i < r.commits; i++) emit CommitPayment(aggId, ARBITERS, share);
                    ethOwed[ARBITERS] += share * r.commits;
                    r.rewards += share * r.commits;
                }
                _refund(r, aggId, POOL);
            } else {
                uint256 d = r.declined;
                _refund(r, aggId, d != 0 && (d - 1) & 0xff == 2 ? POOL : r.requester);
            }
            emit EvaluationFailed(aggId, ph);
        }
        r.phase = failed ? PH_FAILED : PH_SETTLED;
        emit RoundSettled(aggId, failed);
    }

    function getEvaluation(bytes32 aggId)
        external
        view
        override
        returns (uint256[] memory aggregated, string memory justifications, bool valid)
    {
        Round storage r = _rounds[uint256(aggId)];
        return (r.aggregated, r.justifications, r.phase == PH_FINAL || r.phase == PH_SETTLED);
    }

    function getResult(bytes32 aggId) external view override returns (uint256[] memory aggregated, bool valid) {
        Round storage r = _rounds[uint256(aggId)];
        return (r.aggregated, r.phase == PH_FINAL || r.phase == PH_SETTLED);
    }

    function getOutcomeScores(bytes32 aggId, uint256 outcome)
        external
        view
        override
        returns (uint256[] memory scores, bool valid)
    {
        Round storage r = _rounds[uint256(aggId)];
        if ((r.phase != PH_FINAL && r.phase != PH_SETTLED) || outcome >= r.aggregated.length) return (scores, false);
        scores = new uint256[](r.revealCount);
        for (uint256 i = 0; i < r.revealCount; i++) {
            uint256[] storage v = r.reveals[i];
            if (outcome < v.length) scores[i] = v[outcome];
        }
        valid = true;
    }

    function getRoundInfo(bytes32 aggId)
        external
        view
        override
        returns (
            uint8 phase, uint256 requestBlock, bytes32 sealedHash, uint256 closeBlock,
            uint256 received, uint256 baseFees, uint256 bonuses, uint256 rewards,
            uint256 deadline, uint256 windowEnd, uint256 commits, uint256 requestTime
        )
    {
        Round storage r = _rounds[uint256(aggId)];
        return (r.phase, r.requestBlock, r.sealedHash, r.closeBlock, r.received, r.baseFees, r.bonuses, r.rewards,
                r.deadline, r.windowEnd, r.commits, r.requestTime);
    }

    function getJury(bytes32 aggId)
        external view override returns (uint8 K, uint8 M, uint8 N, uint8 P, uint40 timeout)
    {
        Round storage r = _rounds[uint256(aggId)];
        return (r.k, r.m, r.n, r.p, r.timeout);
    }

    function getDecline(bytes32 aggId) external view override returns (bool quorum, uint8 blame, uint16 mode) {
        uint256 d = _rounds[uint256(aggId)].declined;
        if (d != 0) return (true, uint8(d - 1), uint16((d - 1) >> 8));
    }

    function isFailed(bytes32 aggId) external view override returns (bool) {
        return _rounds[uint256(aggId)].phase == PH_FAILED;
    }

    function beacons() external view override returns (address) {
        return beaconsEnabled ? address(this) : address(0);
    }

    /// @notice JuryBeacons.result's shape (beacons() is this contract): state 1 collecting, 2 the
    ///         quorum is in (draw), 3 missed (the next draw ends the round).
    function result(address, bytes32 aggId)
        external view returns (uint8 state, bytes32 mix, uint256 readyAt, address[] memory payees)
    {
        Round storage r = _rounds[uint256(aggId)];
        if (r.phase != PH_BEACON) return (0, bytes32(0), 0, payees);
        if (r.beaconAnswers >= r.beaconFees) return (2, keccak256(abi.encodePacked(aggId)), r.anchor, payees);
        if (r.beaconsDone) return (3, bytes32(0), 0, payees);
        return (1, bytes32(0), 0, payees);
    }

    function withdrawEth() external override nonReentrant {
        _withdrawTo(msg.sender);
    }

    function withdrawEthFor(address payee) external nonReentrant {
        if (payee == POOL) revert NotAuthorized();   // nobody withdraws the arbiter pool
        _withdrawTo(payee);
    }

    // ------------------------------------------------------------------
    //                         views for tests
    // ------------------------------------------------------------------

    function getRequestCids(bytes32 aggId) external view returns (string[] memory) {
        return _requestCids[aggId];
    }

    function requesterOf(bytes32 aggId) external view returns (address) {
        return _rounds[uint256(aggId)].requester;
    }

    // ------------------------------------------------------------------
    //                           internals
    // ------------------------------------------------------------------

    function _round(bytes32 aggId) private view returns (Round storage r) {
        r = _rounds[uint256(aggId)];
        if (r.phase == 0) revert WrongPhase();
    }

    function _seal(Round storage r) private {
        if (block.number < uint256(r.requestBlock) + 2) revert TooEarly();
        if (block.number - (uint256(r.requestBlock) + 1) > HISTORY_WINDOW) revert SeedExpired();
        r.sealedHash = keccak256(abi.encodePacked(r.requestBlock, r.requestTime, roundCount));
    }

    function _closeWindow(Round storage r, bytes32 aggId) private {
        r.phase = PH_CLOSING;
        r.closeBlock = uint32(block.number);
        uint40 pd = uint40(block.timestamp) + PROMOTE_GRACE;
        if (pd > r.deadline) r.deadline = pd;
        emit CommitWindowClosed(aggId, block.number);
    }

    function _finalizeWith(Round storage r, bytes32 aggId, uint256[][] memory reveals, string memory justifications) private {
        uint256 len = _modalLength(reveals);
        uint256[] memory agg = new uint256[](len);
        for (uint256 i = 0; i < reveals.length; i++) {
            // the real aggregator ignores an empty or overlong reveal; the mock refuses to script one
            if (reveals[i].length == 0 || reveals[i].length > MAX_LIKELIHOOD_LENGTH) revert Unreachable();
            r.reveals[i] = reveals[i];
            for (uint256 j = 0; j < len && j < reveals[i].length; j++) agg[j] += reveals[i][j];
            emit RevealReceived(aggId, i, false, 0);
        }
        for (uint256 j = 0; j < len; j++) agg[j] /= reveals.length;
        r.revealCount = reveals.length;
        r.aggregated = agg;
        r.justifications = justifications;
        uint256 posted = arbiterFee != 0 && arbiterFee < r.eff ? arbiterFee : r.eff;
        uint256 juror = posted < r.minFee ? r.minFee : posted;
        uint256 bonus = juror * r.bonusFactor * r.k / (10 * uint256(r.p));
        for (uint256 i = 0; i < r.p; i++) emit BonusPayment(aggId, i, ARBITERS, bonus);
        ethOwed[ARBITERS] += bonus * r.p;
        r.bonuses = bonus * r.p;
        r.phase = PH_FINAL;
        _refund(r, aggId, r.requester);
        emit FulfillAIEvaluation(aggId, agg, justifications);
    }

    /// @dev The most common reveal length, ties to the longer (ScoringLib._normalize: exactly half the
    ///      reveals cannot cut a two-outcome result to one number).
    function _modalLength(uint256[][] memory reveals) private pure returns (uint256 modal) {
        uint256 best = 0;
        for (uint256 i = 0; i < reveals.length; i++) {
            uint256 li = reveals[i].length;
            uint256 c = 0;
            for (uint256 j = 0; j < reveals.length; j++) if (reveals[j].length == li) c++;
            if (c > best || (c == best && li > modal)) (best, modal) = (c, li);
        }
    }

    function _refund(Round storage r, bytes32 aggId, address to) private {
        uint256 refund = r.received - r.baseFees - r.bonuses - r.rewards;
        if (refund > 0) {
            ethOwed[to] += refund;
            emit RequesterRefunded(aggId, to, refund);
        }
    }

    function _withdrawTo(address payee) private {
        require(!withdrawBroken, "aggregator withdraw disabled");
        if (withdrawBurnsGas) {
            uint256 x;
            while (true) { x = x + 1; }
        }
        uint256 amount = ethOwed[payee];
        if (amount == 0) revert NothingOwed();
        ethOwed[payee] = 0;
        (bool ok, ) = payable(payee).call{value: amount}("");
        if (!ok) revert EthTransferFailed();
        emit EthWithdrawn(payee, amount);
    }

    /// @dev Spend about `amount` gas, as a costlier selection would (one memory expansion, not a loop:
    ///      solidity-coverage traces every EVM step and a long loop exhausted its memory).
    function _burnGas(uint256 amount) private {
        if (amount == 0) return;
        uint256 lo = 1;
        uint256 hi = 1 << 22;
        while (lo < hi) {
            uint256 mid = (lo + hi) / 2;
            if (3 * mid + (mid * mid) / 512 >= amount) hi = mid;
            else lo = mid + 1;
        }
        uint256 word;
        assembly ("memory-safe") {
            word := mload(mul(sub(lo, 1), 32))
        }
        if (word != 0) requestGasCost = word;
    }
}

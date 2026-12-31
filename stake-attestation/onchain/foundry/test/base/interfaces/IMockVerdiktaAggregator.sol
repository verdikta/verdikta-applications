// SPDX-License-Identifier: MIT
// Made from the ABI of MockVerdiktaAggregator by
// stake-attestation/onchain/foundry/ci/interfaces.js. Do not edit: CI fails when this file is not what
// that script makes, and when its ABI differs from the contract's in a function, an event or an error.
// An enum is uint8 here, as in the ABI: Enums.sol names the values.
pragma solidity 0.8.23;

interface IMockVerdiktaAggregator {
    struct Jury {
        uint8 K;
        uint8 M;
        uint8 N;
        uint8 P;
        uint40 timeout;
    }

    error BadInput();
    error BadJury();
    error DrawExpired();
    error EnforcedPause();
    error EthTransferFailed();
    error ExpectedPause();
    error InsufficientPayment();
    error NotAuthorized();
    error NotDue();
    error NothingOwed();
    error ReentrancyGuardReentrantCall();
    error SeedExpired();
    error TooEarly();
    error Unreachable();
    error WrongPhase();

    event BasePayment(bytes32 indexed aggRequestId, uint256 pollIndex, address indexed payee, uint256 amount);
    event BeaconPayment(bytes32 indexed aggRequestId, address indexed payee, uint256 amount);
    event BeaconStageStarted(bytes32 indexed aggRequestId, uint256 beacons);
    event BonusPayment(bytes32 indexed aggRequestId, uint256 pollIndex, address indexed payee, uint256 amount);
    event CommitPayment(bytes32 indexed aggRequestId, address indexed payee, uint256 amount);
    event CommitPhaseComplete(bytes32 indexed aggRequestId, uint256 promoted);
    event CommitReceived(bytes32 indexed aggRequestId, uint256 pollIndex, bytes32 commitHash);
    event CommitWindowClosed(bytes32 indexed aggRequestId, uint256 closeBlock);
    event DeclineQuorum(bytes32 indexed aggRequestId, uint8 blame, uint16 mode);
    event EthWithdrawn(address indexed payee, uint256 amount);
    event EvaluationFailed(bytes32 indexed aggRequestId, uint8 phase);
    event FulfillAIEvaluation(bytes32 indexed aggRequestId, uint256[] aggregated, string justifications);
    event JuryDrawn(bytes32 indexed aggRequestId, address indexed drawer, uint256 reward);
    event Paused(address account);
    event PoolPayment(bytes32 indexed aggRequestId, address indexed payee, uint256 amount);
    event RequestAIEvaluation(bytes32 indexed aggRequestId, string[] cids);
    event RequestFunded(bytes32 indexed aggRequestId, address indexed requester, uint256 fromCredit, uint256 fromValue);
    event RequesterRefunded(bytes32 indexed aggRequestId, address indexed requester, uint256 amount);
    event RevealReceived(bytes32 indexed aggRequestId, uint256 pollIndex, bool late, uint8 qcode);
    event RoundCancelled(bytes32 indexed aggRequestId, uint256 toPool);
    event RoundSettled(bytes32 indexed aggRequestId, bool failed);
    event SeedSealed(bytes32 indexed aggRequestId, bytes32 blockHash);
    event Unpaused(address account);

    function ARBITERS() external view returns (address);
    function DRAW_GRACE() external view returns (uint40);
    function HISTORY_WINDOW() external view returns (uint256);
    function MAX_ADDENDUM_LENGTH() external view returns (uint256);
    function MAX_CID_COUNT() external view returns (uint256);
    function MAX_CID_LENGTH() external view returns (uint256);
    function MAX_LIKELIHOOD_LENGTH() external view returns (uint256);
    function MAX_TIMEOUT() external view returns (uint40);
    function POOL() external view returns (address);
    function POOL_SHARE() external view returns (uint256);
    function PROMOTE_GRACE() external view returns (uint40);
    function arbiterFee() external view returns (uint256);
    function beaconQuorum() external view returns (uint8);
    function beacons() external view returns (address);
    function beaconsEnabled() external view returns (bool);
    function bonusFactor() external view returns (uint8);
    function cancelUnsealed(bytes32 aggId) external;
    function closeCommits(bytes32 aggId) external;
    function drawJury(bytes32 aggId) external;
    function drawRewardFees() external view returns (uint8);
    function ethOwed(address) external view returns (uint256);
    function excludedClasses(bytes32) external view returns (uint256);
    function excludedOf(address) external view returns (uint256);
    function getDecline(bytes32 aggId) external view returns (bool quorum, uint8 blame, uint16 mode);
    function getEvaluation(bytes32 aggId) external view returns (uint256[] memory aggregated, string memory justifications, bool valid);
    function getJury(bytes32 aggId) external view returns (uint8 K, uint8 M, uint8 N, uint8 P, uint40 timeout);
    function getOutcomeScores(bytes32 aggId, uint256 outcome) external view returns (uint256[] memory scores, bool valid);
    function getRequestCids(bytes32 aggId) external view returns (string[] memory);
    function getResult(bytes32 aggId) external view returns (uint256[] memory aggregated, bool valid);
    function getRoundInfo(bytes32 aggId) external view returns (uint8 phase, uint256 requestBlock, bytes32 sealedHash, uint256 closeBlock, uint256 received, uint256 baseFees, uint256 bonuses, uint256 rewards, uint256 deadline, uint256 windowEnd, uint256 commits, uint256 requestTime);
    function isFailed(bytes32 aggId) external view returns (bool);
    function maxJury() external view returns (uint8);
    function maxOracleFee() external view returns (uint256);
    function maxTimeout() external view returns (uint40);
    function maxTotalFee(uint256 maxFee, uint256 minFee, bool withBeacons, uint8 K, uint8) external view returns (uint256);
    function paused() external view returns (bool);
    function poolShortage() external view returns (bool);
    function promote(bytes32 aggId) external;
    function promoteRewardFees() external view returns (uint8);
    function requestAIEvaluationWithApproval(string[] calldata cids, string calldata addendumText, uint256 alpha, uint256 maxFee, uint256 minFee, uint256 estimatedBaseCost, uint256 maxFeeBasedScalingFactor, uint64 requestedClass, bool withBeacons, Jury calldata j) external payable returns (bytes32 aggId);
    function requestGasCost() external view returns (uint256);
    function requestParams(bytes32) external view returns (string memory addendum, uint256 alpha, uint256 maxFee, uint256 minFee, uint256 estimatedBaseCost, uint256 maxFeeBasedScaling, uint64 requestedClass, bool withBeacons);
    function requesterDrawPriority() external view returns (uint40);
    function requesterOf(bytes32 aggId) external view returns (address);
    function result(address, bytes32 aggId) external view returns (uint8 state, bytes32 mix, uint256 readyAt, address[] memory payees);
    function revealWindow() external view returns (uint40);
    function roundCount() external view returns (uint256);
    function scriptBeacons(bytes32 aggId, uint8 answered, bool deadlinePassed) external;
    function scriptCommits(bytes32 aggId, uint8 count) external;
    function scriptDeclineQuorum(bytes32 aggId, uint8 blame, uint16 mode) external;
    function scriptResult(bytes32 aggId, uint256[] calldata aggregated, string calldata justifications) external;
    function scriptReveals(bytes32 aggId, uint256[][] calldata reveals, string calldata justifications) external;
    function sealSeed(bytes32 aggId) external;
    function setArbiterFee(uint256 fee) external;
    function setBeacons(bool enabled, uint8 quorum) external;
    function setBonusFactor(uint8 b) external;
    function setExcludedClasses(uint64[] calldata classes) external;
    function setLimits(uint8 maxJury_, uint40 maxTimeout_) external;
    function setMaxOracleFee(uint256 fee) external;
    function setPaused(bool p) external;
    function setPoolShortage(bool v) external;
    function setRequestGasCost(uint256 gasAmount) external;
    function setRewards(uint8 drawFees_, uint8 promoteFees_) external;
    function setTPlusDivisor(uint8 divisor) external;
    function setTimeouts(uint40 tPlus_, uint40 revealWindow_) external;
    function setWithdrawBroken(bool v) external;
    function setWithdrawBurnsGas(bool v) external;
    function settle(bytes32 aggId) external;
    function tPlus() external view returns (uint40);
    function tPlusDivisor() external view returns (uint8);
    function withdrawBroken() external view returns (bool);
    function withdrawBurnsGas() external view returns (bool);
    function withdrawEth() external;
    function withdrawEthFor(address payee) external;
}

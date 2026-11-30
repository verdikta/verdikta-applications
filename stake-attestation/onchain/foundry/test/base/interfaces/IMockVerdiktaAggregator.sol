// SPDX-License-Identifier: MIT
// Made from the ABI of MockVerdiktaAggregator by
// stake-attestation/onchain/foundry/ci/interfaces.js. Do not edit: CI fails when this file is not what
// that script makes, and when its ABI differs from the contract's in a function, an event or an error.
// An enum is uint8 here, as in the ABI: Enums.sol names the values.
pragma solidity 0.8.23;

interface IMockVerdiktaAggregator {
    error AddendumTooLong();
    error AggregationComplete();
    error CIDTooLong();
    error EmptyCIDList();
    error EnforcedPause();
    error EthTransferFailed();
    error ExpectedPause();
    error InsufficientPayment();
    error NotTimedOut();
    error NothingOwed();
    error ReentrancyGuardReentrantCall();
    error TooManyCIDs();
    error UnknownRequest();
    error UnreachableResult(uint256 length);

    event EthWithdrawn(address indexed payee, uint256 amount);
    event EvaluationFailed(bytes32 indexed aggRequestId, string phase);
    event EvaluationTimedOut(bytes32 indexed aggRequestId);
    event FulfillAIEvaluation(bytes32 indexed requestId, uint256[] likelihoods, string justificationCID);
    event Paused(address account);
    event RequestAIEvaluation(bytes32 indexed requestId, string[] cids);
    event RequestFunded(bytes32 indexed aggRequestId, address indexed requester, uint256 fromCredit, uint256 fromValue);
    event RequesterRefunded(bytes32 indexed aggRequestId, address indexed requester, uint256 amount);
    event Unpaused(address account);

    function MAX_ADDENDUM_LENGTH() external view returns (uint256);
    function MAX_CID_COUNT() external view returns (uint256);
    function MAX_CID_LENGTH() external view returns (uint256);
    function MIN_LIKELIHOOD_LENGTH() external view returns (uint256);
    function ethOwed(address) external view returns (uint256);
    function ethReceived(bytes32 aggId) external view returns (uint256);
    function feeMultiplier() external view returns (uint256);
    function finalizeEvaluationTimeout(bytes32 aggId) external;
    function getAggregationStatus(bytes32 aggId) external view returns (bool isComplete, bool failed, bool commitPhaseComplete, uint256 commitExpected, uint256 commitReceived, uint256 responseCount, uint256 requiredN, uint256 clusterP, address requester, uint256 startTimestamp);
    function getEvaluation(bytes32 aggId) external view returns (uint256[] memory likelihoods, string memory justificationCID, bool exists);
    function getRequestCids(bytes32 aggId) external view returns (string[] memory);
    function maxLikelihoodLength() external view returns (uint256);
    function maxOracleFee() external view returns (uint256);
    function maxTotalFee(uint256 requestedMaxOracleFee) external view returns (uint256);
    function paused() external view returns (bool);
    function refundAmount() external view returns (uint256);
    function requestAIEvaluationWithApproval(string[] calldata cids, string calldata addendumText, uint256 _alpha, uint256 _maxFee, uint256 _estimatedBaseCost, uint256 _maxFeeBasedScalingFactor, uint64 _requestedClass) external payable returns (bytes32 aggId);
    function requestGasCost() external view returns (uint256);
    function requestParams(bytes32) external view returns (string memory addendum, uint256 alpha, uint256 maxFee, uint256 estimatedBaseCost, uint256 maxFeeBasedScaling, uint64 requestedClass);
    function responseTimeoutSeconds() external view returns (uint256);
    function scriptLateResult(bytes32 aggId, uint256[] calldata likelihoods, string calldata justificationCids) external;
    function scriptResult(bytes32 aggId, uint256[] calldata likelihoods, string calldata justificationCids) external;
    function setFeeMultiplier(uint256 m) external;
    function setMaxLikelihoodLength(uint256 len) external;
    function setMaxOracleFee(uint256 fee) external;
    function setPaused(bool p) external;
    function setRefundAmount(uint256 amount) external;
    function setRequestGasCost(uint256 gasAmount) external;
    function setResponseTimeout(uint256 secs) external;
    function setWithdrawBroken(bool v) external;
    function setWithdrawBurnsGas(bool v) external;
    function withdrawBroken() external view returns (bool);
    function withdrawBurnsGas() external view returns (bool);
    function withdrawEth() external;
}

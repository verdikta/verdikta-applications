// SPDX-License-Identifier: MIT
// Made from the ABI of StakeAttestationLens by
// stake-attestation/onchain/foundry/ci/interfaces.js. Do not edit: CI fails when this file is not what
// that script makes, and when its ABI differs from the contract's in a function, an event or an error.
// An enum is uint8 here, as in the ABI: Enums.sol names the values.
pragma solidity 0.8.23;

interface IStakeAttestationLens {
    struct History {
        uint256 claims;
        uint256 pending;
        uint256[6] outcomes;
        uint256 released;
        uint256 undisclosed;
        uint256 unrevealed;
        uint256 noVerdict;
        uint256 disputes;
        uint256 disputesHeld;
        uint256 disputesOverturned;
        uint256 disputesNoVerdict;
        uint256 lateClaims;
        uint256[6] lateOutcomes;
        uint256 lateExpired;
        uint256 narrowInvalid;
        uint256 confirmationRounds;
        uint256 confirmationsHeld;
        uint256 confirmationsOverturned;
        uint256 confirmationsNoVerdict;
        uint256 lateNarrowInvalid;
        uint256 appeals;
        uint256 appealsHeld;
        uint256 appealsOverturned;
        uint256 appealsNoVerdict;
        uint256 lateAppeals;
        uint256 lateAppealsHeld;
        uint256 lateAppealsOverturned;
        uint256 lateAppealsNoVerdict;
    }

    struct ListingRecord {
        uint256 listingId;
        address maker;
        uint8 state;
        bool lapsed;
        bool invited;
        uint64 artifactChainId;
        address artifactAddress;
        uint64 listedAt;
        uint64 openedAt;
        uint64 fundedUntil;
        uint64 rolledAt;
        uint64 closedAt;
        uint256[4] awards;
        uint8 lowestClassCounted;
        uint256 bondWei;
        uint256 escrowWei;
        uint256 owedWei;
        uint256 valueAtRiskUsd;
        uint256 predecessor;
        bytes32 predecessorHash;
        uint256 successor;
        bytes32 successorHash;
        History history;
        uint256 narrowInvalidFloor;
        uint256 confirmAboveWei;
    }

    struct Finding {
        uint256 claimId;
        uint256 listingId;
        address hunter;
        uint8 outcome;
        bool late;
        uint8 dispute;
        uint256 paidWei;
        uint256 owedWei;
        uint64 revealedAt;
        uint64 settledAt;
        string bcid;
        uint8 disputeKind;
    }

    struct FlagRecord {
        uint256 claimId;
        uint256 listingId;
        bool late;
        uint8 state;
        uint8 outcome;
        uint64 disclosedAt;
        uint64 revealedAt;
        uint64 judgedAt;
    }

    struct Record {
        bytes32 artifactHash;
        uint8 kind;
        uint256 listingCount;
        uint256[] active;
        ListingRecord[] listings;
        History history;
        uint256 findingCount;
        Finding[] findings;
        uint256 flagCount;
        FlagRecord[] flags;
    }

    function MAX_SCORE_SUM() external view returns (uint256);
    function VERDIKTA_DELAY() external view returns (uint256);
    function acceptsLateClaims(uint256 listingId) external view returns (bool);
    function appealDeadline(uint256 claimId) external view returns (uint256);
    function claimRetriggered(uint256 claimId) external view returns (bool used);
    function claimState(uint256 claimId) external view returns (uint8);
    function claimTimes(uint256 claimId) external view returns (uint256 discloseDeadline, uint256 revealableAt, uint256 revealDeadline);
    function commitPrice(uint256 listingId) external view returns (uint256);
    function confirmWindow(uint256 claimId) external view returns (uint256 opensAt, uint256 deadline);
    function disputeDeadline(uint256 claimId) external view returns (uint256);
    function disputeFee(uint256 listingId) external view returns (uint256);
    function excludedClasses(uint256 listingId) external view returns (uint256 excluded);
    function feeDue(uint256 listingId) external view returns (uint256);
    function gasFor(bytes4 selector) external pure returns (uint256 floor, uint256 headroom, uint256 cap);
    function host() external view returns (address);
    function isLapsed(uint256 listingId) external view returns (bool);
    function judgeVector(uint256 listingId, uint256[] calldata vector) external view returns (bool wellFormed, uint8 outcome, uint256 awardWei, bool narrow);
    function jurorFees(uint256 listingId) external view returns (uint256 claimRound, uint256 disputeRound);
    function juryProblem(uint256 listingId) external view returns (string memory);
    function listingCountByHash(bytes32 artifactHash) external view returns (uint256);
    function nextVerdikta() external view returns (address);
    function nextVerdiktaFrom() external view returns (uint256);
    function openRound(uint256 claimId) external view returns (bytes32 requestId, address wallet, uint8 phase, uint256 deadline);
    function recordByHash(bytes32 artifactHash) external view returns (Record memory);
    function recordPage(bytes32 artifactHash, uint256 listingOffset, uint256 listingLimit, uint256 itemOffset, uint256 itemLimit) external view returns (Record memory);
    function retriggerDeadline(uint256 claimId) external view returns (uint256);
    function retriggerTopUp(uint256 claimId) external view returns (uint256);
    function revealTopUp(uint256 claimId) external view returns (uint256);
    function settleableAt(uint256 claimId) external view returns (uint256);
    function validFindingOf(uint256 listingId, bytes32 archiveHash) external view returns (uint256 claimId);
    function verdikta() external view returns (address);
    function version() external view returns (string memory);
}

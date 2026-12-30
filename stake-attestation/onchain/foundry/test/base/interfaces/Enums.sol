// SPDX-License-Identifier: MIT
// Made from the enums of stake-attestation/onchain/contracts/StakeAttestation.sol, in their order, by
// stake-attestation/onchain/foundry/ci/interfaces.js. Do not edit: CI fails when this file is not what
// that script makes. The ABI carries an enum as uint8, so each enum is a library of its values.
pragma solidity 0.8.23;

library ListingState {
    uint8 internal constant Listed = 0;
    uint8 internal constant Open = 1;
    uint8 internal constant Depleted = 2;
    uint8 internal constant Rolled = 3;
    uint8 internal constant Closed = 4;
}

library Outcome {
    uint8 internal constant INVALID = 0;
    uint8 internal constant DUPLICATE = 1;
    uint8 internal constant LOW = 2;
    uint8 internal constant MEDIUM = 3;
    uint8 internal constant HIGH = 4;
    uint8 internal constant CRITICAL = 5;
}

library ArtifactKind {
    uint8 internal constant Repo = 0;
    uint8 internal constant Contract = 1;
}

library ClaimState {
    uint8 internal constant Committed = 0;
    uint8 internal constant Revealable = 1;
    uint8 internal constant Revealed = 2;
    uint8 internal constant Judged = 3;
    uint8 internal constant Disputed = 4;
    uint8 internal constant Settled = 5;
    uint8 internal constant Expired = 6;
    uint8 internal constant RoundFailed = 7;
}

library Expiry {
    uint8 internal constant None = 0;
    uint8 internal constant Undisclosed = 1;
    uint8 internal constant Unrevealed = 2;
    uint8 internal constant RoundsFailed = 3;
    uint8 internal constant SubmissionsRefused = 4;
    uint8 internal constant RoundsUnanswered = 5;
}

library DisputeResult {
    uint8 internal constant None = 0;
    uint8 internal constant Pending = 1;
    uint8 internal constant Held = 2;
    uint8 internal constant Overturned = 3;
    uint8 internal constant NoVerdict = 4;
}

library DisputeKind {
    uint8 internal constant None = 0;
    uint8 internal constant Maker = 1;
    uint8 internal constant Confirmation = 2;
    uint8 internal constant Appeal = 3;
}

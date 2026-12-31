// SPDX-License-Identifier: MIT
pragma solidity 0.8.23;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {IVerdiktaAggregator} from "./interfaces/IVerdiktaAggregator.sol";
import {EvaluationWallet} from "./EvaluationWallet.sol";
import {StakeAttestationLens} from "./StakeAttestationLens.sol";
import {ClaimLogic} from "./libraries/ClaimLogic.sol";
import {ClaimRules} from "./libraries/ClaimRules.sol";
import {RecordLogic} from "./libraries/RecordLogic.sol";

/// @title StakeAttestation
/// @notice A maker stakes an award table behind one version of an artifact (a repository at a
///         commit, or a deployed contract built from one). Hunters who prove a bug in it commit
///         an encrypted proof, the maker gets a fix window, and the Verdikta arbiters judge the
///         revealed proof; a valid finding is paid from the escrow. Every listing, claim and
///         verdict is on-chain, so the record of a version is public. The record is a statement
///         of what was staked and what the arbiters found, never a guarantee.
///         Design: verdikta-arbiter docs/development/stake-attestation-design.md, §13. The
///         build plan's errata, assumptions and decisions (stake-attestation/docs/BUILD_PLAN.md)
///         override it where they differ.
/// @dev    Built in nodes. P2a: list, fund, renew, close, the listing fee, the pull ledger and
///         the listing views. P2b: the claim lifecycle up to the evaluation request: commit (two
///         hashes, erratum E5), disclose, flagBadDisclosure, release, rollForward, reveal (the
///         request, §13.3 with errata E1-E3) and expire. P2c: finalize by polling (erratum E4:
///         the aggregator never calls back), settlement of the six outcomes under THRESHOLD
///         (§8.7), the payouts of §13.2 with per-claim owed amounts, Depleted, fund paying owed
///         claims first, and the inline recovery of a round's unspent prepay. P2d (this revision
///         adds it): dispute (Judged -> Disputed; the second finalize is final, §13.2 with
///         erratum E2), failed rounds and retrigger with the bond following the round (erratum
///         E6), the failed-round expiry, one EvaluationWallet per request with its funder on
///         record (walletInfo), and recoverLeftoverEth. P2e: late claims (decision D6:
///         commit-shaped, no award, recorded under `later`) and the record (recordByHash and
///         recordPage in the lens, read by the linked library RecordLogic through recordData).
///         close() refuses while pendingClaims or owedWei is non-zero (decision D8); a late claim
///         is not one of pendingClaims, since no award rides on it. P17: the settlement safeguards
///         of the design's 2026-11-10 errata (Q70, mechanics Q72): E8, a narrow INVALID (valid mass
///         at or above the listing's narrowInvalidFloor) returns the bond; E9, a claim round's
///         verdict whose table award is above the listing's confirmAboveWei waits for a
///         dispute-panel verdict (the maker's dispute, or confirm, funded from the escrow) or the
///         confirmation deadline before it pays. P16: E7, the hunter's appeal of a claim round's
///         INVALID, once, to the dispute panel, at the hunter's cost (appeal, and one retrigger of
///         an appeal round that settled no verdict); a claim round's INVALID waits out the appeal
///         window before anyone but the hunter may settle it (decision D5 as amended). P39: the
///         maker's hold (owner, 2026-11-23): hold stops new commits on a listing at once, before
///         the fix it rolls forward to is public, and the listing takes late claims from then on
///         (heldAt, Held), until the hold ends in a roll forward or a close. Nothing else reads
///         it: a pending claim keeps every path.
///
///         Size (EIP-170): the claim functions' bodies (and list's oracle check, and hold's
///         body) are the linked library ClaimLogic, the record's reader the linked library RecordLogic, and derived
///         views (claim state, deadlines, quotes, the record) live in StakeAttestationLens, served at this address
///         through the fallback as BountyEscrow's are. Deploy and link ClaimLogic, then
///         RecordLogic, before this contract (deploy/01_deploy_stake_attestation.js).
///
///         Program values are fixed per deployment (assumption A5): the window bounds, the
///         listing period, THRESHOLD, the payout gas cap. The contract owner has exactly four
///         powers: the listing fee and its recipient, both applying from the next fund or renew,
///         and (errata E8, E9; A5 and D8 as amended) the narrow-INVALID floor and the
///         confirmation size, each within bounds, which list() copies onto the listings made
///         after the change, so a live listing and its pending claims keep the values its
///         hunters committed under. The owner has no path to any escrow, bond, prepay, pull
///         balance, threshold or listing's terms. Badge labels (scanned, staked, under-staked,
///         invited) and their floors are computed off-chain from the record.
///
///         Every outgoing transfer goes through _payOrCredit (gas-capped, falling back to the
///         pull ledger) or withdraw(). ETH-moving entry points are non-reentrant.
contract StakeAttestation is Ownable2Step {
    // ------------------------------------------------------------------
    //                               types
    // ------------------------------------------------------------------

    /// @notice Listed after list; Open once funded (escrow >= the top award, fee paid);
    ///         Depleted when a payout leaves an Open listing's escrow below the top award (no new
    ///         commits; fund pays what is owed first and reopens it at the top award); Rolled
    ///         once a successor is named; Closed after close. Order is ABI: append only.
    ///         A hold (hold, heldAt) is not a state: a held listing stays Open or Depleted, and
    ///         is on hold until it is Rolled or Closed.
    enum ListingState { Listed, Open, Depleted, Rolled, Closed }

    /// @notice The six outcomes of a claim, in the order of the jury's vector (design §8.7).
    ///         A severity class is LOW..CRITICAL; awards[] is indexed by class - LOW.
    enum Outcome { INVALID, DUPLICATE, LOW, MEDIUM, HIGH, CRITICAL }

    /// @notice What the stake is bound to (design §8.8). `skill` follows its harness image in a
    ///         later phase; append it here then.
    enum ArtifactKind { Repo, Contract }

    /// @notice The artifact's identity. Its hash is the record's key (artifactHashOf).
    struct Artifact {
        ArtifactKind kind;
        string  repo;        // https URL, printable ASCII, at most MAX_REPO_LENGTH bytes
        string  baseCommit;  // full commit hash: 40 or 64 lowercase hex characters
        uint64  chainId;     // Contract only (0 for Repo)
        address addr;        // Contract only: the deployment (address(0) for Repo)
    }

    /// @notice Oracle request settings, chosen by the MAKER at listing and used verbatim for
    ///         every evaluation of the listing, as BountyEscrow's are for a bounty: they shape the
    ///         jury and size the hunter's prepay, so hunters see them before they commit.
    struct OracleParams {
        uint64  requestedClass;      // Verdikta class ID (the code classes, decision D1)
        uint256 maxOracleFee;        // per-oracle fee ceiling (wei) for a claim's evaluation
        uint256 disputeMaxOracleFee; // per-oracle fee ceiling (wei) for the dispute panel
        uint256 estimatedBaseCost;   // wei, below both fees; price-boost baseline (0 disables it)
        uint256 alpha;               // 0..MAX_ALPHA, quality-vs-timeliness blend in selection
        uint256 maxFeeBasedScaling;  // 1..MAX_FEE_SCALING_FACTOR, caps the price boost (1 disables it)
        // The v2 aggregator's two request settings, terms of the listing like the rest:
        uint256 minOracleFee;        // fee floor (wei; 0 = none): every juror (and beacon) of every
                                     // round, claim or dispute panel, is paid at least this. It may
                                     // exceed the ceiling; the prepay is quoted with it (maxTotalFee)
        bool    withBeacons;         // request the beacon stage (the draw then takes two calls)
        // The jury every round of the listing asks for, claim or dispute panel (item 15: one
        // aggregator serves every jury size): K drawn, M promoted, N counted, P clustered, and the
        // round timeout (s, from the draw). Checked at list (ClaimLogic.setOracle) by the
        // aggregator's structural rules; its live limits (maxJury, the keeper's shortlist,
        // T+ < timeout (at least 900 s) <= maxTimeout) are checked by each request.
        IVerdiktaAggregator.Jury jury;
    }

    /// @notice Everything list() takes besides the archives and the known issues.
    ///         Windows are in seconds.
    struct ListParams {
        Artifact artifact;
        bytes32  disclosureKey;      // the maker's X25519 disclosure public key (the 32 bytes an age1 recipient encodes)
        uint256[4] awards;           // wei, by class: [LOW, MEDIUM, HIGH, CRITICAL]
        Outcome  lowestClassCounted; // LOW..CRITICAL
        uint256  bondWei;            // the hunter's bond per claim
        uint32   fixWindow;          // <= MAX_FIX_WINDOW; 0 allowed
        uint32   disputeWindow;      // MIN_DISPUTE_WINDOW..MAX_WINDOW
        uint32   disclosureGrace;    // <= fixWindow
        uint32   revealWindow;       // MIN_REVEAL_WINDOW..MAX_WINDOW
        address[] allowlist;         // empty = open to every hunter; else "invited"
        uint256  valueAtRiskUsd;     // declared, whole dollars; 0 = not declared
        OracleParams oracle;
    }

    /// @notice One staked version of one artifact (design §13.1). Terms are fixed at list();
    ///         the escrow, the fee period, the state and the claim bookkeeping change after.
    /// @dev Field order packs the small fields into three slots; P2b-P2e append fields at the end.
    struct Listing {
        // slot 0
        address maker;
        ListingState state;
        ArtifactKind artifactKind;
        Outcome lowestClassCounted;
        uint64  listedAt;
        // slot 1
        uint64  openedAt;            // first fund that opened it (0 while Listed)
        uint64  fundedUntil;         // end of the paid listing period (0 while Listed)
        uint32  fixWindow;
        uint32  disputeWindow;
        uint32  disclosureGrace;
        uint32  revealWindow;
        // slot 2
        address artifactAddress;
        uint64  artifactChainId;
        // terms
        bytes32 artifactHash;
        bytes32 disclosureKey;
        string  listingCid;          // the evaluation archive (cids[0] of a claim's request)
        string  disputeCid;          // the dispute archive (cids[0] of a dispute request)
        uint256[4] awards;
        uint256 bondWei;
        uint256 valueAtRiskUsd;
        bytes32[] knownIssueIds;     // strictly ascending, fixed at listing (design §8.4)
        address[] allowlist;
        OracleParams oracle;
        // money and bookkeeping
        uint256 escrowWei;           // what awards are paid from; never includes a fee
        uint256 owedWei;             // award shortfall still owed to hunters (P2c)
        uint256 pendingClaims;       // claims neither settled nor expired (P2b); never a late claim (P2e)
        uint256 predecessor;         // listing id this version fixed (0 = none; P2b)
        uint256 successor;           // listing id that fixed this one (0 = none; P2b)
        // the commit-order queue (P2b, decision D5): the unresolved claims, oldest first, as a
        // doubly linked list through Claim.prevInOrder / nextInOrder, so resolving any claim is
        // O(1) and "every earlier claim is settled or expired" is `headClaim == claimId`.
        uint64  rolledAt;            // when rollForward named the successor (0 = not rolled)
        uint64  headClaim;           // the earliest claim neither settled nor expired (0 = none)
        uint64  tailClaim;           // the latest such claim
        uint64  headSince;           // when headClaim became the earliest: its reveal clock's floor
        // counts for the record (P2b)
        uint64  claimsCommitted;     // every claim committed here (late claims: lateClaims)
        uint64  undisclosedClaims;   // expired without a disclosure (erratum E5)
        uint64  unrevealedClaims;    // expired without a reveal (design decision 15)
        // settlement (P2c)
        uint32[6] outcomeCounts;     // settled claims by Outcome
        uint64  owedCursor;          // _owedClaims[listingId] index of the first claim still owed
        // failed rounds and disputes (P2d)
        uint64  noVerdictClaims;     // expired after failed rounds (Expiry.RoundsFailed, SubmissionsRefused or RoundsUnanswered)
        uint64  disputesFiled;
        uint64  disputesHeld;        // the panel confirmed the outcome: failed disputes (design §13.2)
        uint64  disputesOverturned;  // the panel's different outcome replaced the first
        uint64  disputesNoVerdict;   // the dispute round settled no verdict: the first verdict stood
        // the record (P2e)
        uint64  closedAt;            // when close() ran (0 = not closed)
        uint64  releasedClaims;      // claims whose fix window the maker waived (release)
        // late claims (P2e, decision D6): recorded under `later` only. The counts above are the
        // history the stake earned while it took commits; a late claim never changes them.
        uint64  lateClaims;          // late claims made
        uint64  lateExpired;         // late claims expired, whatever the reason (Claim.expiry says)
        uint32[6] lateOutcomeCounts; // settled late claims by Outcome
        // the settlement safeguards (P17, errata E8 and E9): list() copies the two program values,
        // so the owner's later changes never reach this listing or its claims
        uint256 narrowInvalidFloor;  // E8: an INVALID with at least this valid mass returns the bond
        uint256 confirmAboveWei;     // E9: a claim round's award above this waits for the dispute panel
        uint64  narrowInvalidClaims; // settled INVALID with the bond back (within outcomeCounts[INVALID])
        uint64  lateNarrowInvalid;   // the same for late claims (within lateOutcomeCounts[INVALID])
        uint64  confirmationRounds;  // confirmation rounds started (confirm), each paid from escrowWei
        uint64  confirmationsHeld;   // a confirmation's verdict was the same outcome
        uint64  confirmationsOverturned; // a confirmation's different outcome replaced the first
        uint64  confirmationsNoVerdict;  // paid from the confirmation deadline with no panel verdict
        // the hunter's appeal (P16, erratum E7), apart from the maker's disputes and the
        // confirmations, each appeal once by its final result; a late claim's under `later`
        uint64  appealsFiled;        // appeals made (appeal); a re-trigger is the same appeal
        uint64  appealsHeld;         // the panel's verdict was INVALID again
        uint64  appealsOverturned;   // the panel's different outcome replaced the INVALID
        uint64  appealsNoVerdict;    // no round of the appeal settled a verdict: the INVALID stood (at settle)
        uint64  lateAppealsFiled;    // the same four for late claims
        uint64  lateAppealsHeld;
        uint64  lateAppealsOverturned;
        uint64  lateAppealsNoVerdict;
    }

    /// @notice A claim's life (design §13.1, errata E4-E6, decision D5). Order is ABI: append only.
    ///         Stored: Committed, then Revealed (request submitted) or RoundFailed, or Expired;
    ///         from Revealed, finalize makes it Judged (a verdict) or RoundFailed (the round ran
    ///         and settled none); settle makes a Judged claim Settled. RoundFailed with requestId
    ///         0 is a refused submission whose prepay is held; with a requestId, a failed round
    ///         whose prepay was spent. retrigger takes either back to Revealed (or, refused
    ///         again, RoundFailed), and expire ends it once the re-trigger window is over. dispute
    ///         makes a Judged claim Disputed until the second finalize makes it Judged again,
    ///         final. Revealable is never stored: a fix window ends by time, by release or by a
    ///         roll-forward of the whole listing, so the lens derives it (claimState).
    enum ClaimState { Committed, Revealable, Revealed, Judged, Disputed, Settled, Expired, RoundFailed }

    /// @notice Why a claim expired. The listing counts each (undisclosedClaims, unrevealedClaims,
    ///         noVerdictClaims for the last three). Erratum E6, the bond follows the rounds (as
    ///         the v2 aggregator lets them be told apart, ClaimLogic.expire): RoundsFailed (some
    ///         round's jury answered with a result that is no verdict: bond to the maker),
    ///         SubmissionsRefused (the aggregator refused every attempt: bond back) and
    ///         RoundsUnanswered (rounds ran, but each ended at the aggregator with no result:
    ///         never drawn or cancelled, beacon quorum missed, pool shortage, too few commits or
    ///         reveals, never promoted: bond back). Order is ABI: append only.
    enum Expiry { None, Undisclosed, Unrevealed, RoundsFailed, SubmissionsRefused, RoundsUnanswered }

    /// @notice How a claim's dispute stands (design §13.2). Pending while its round is open;
    ///         then Held (the panel returned the same outcome: the record's failed dispute),
    ///         Overturned (the panel's different outcome replaced it) or NoVerdict (the round
    ///         settled no verdict: the first verdict stands). Order is ABI: append only.
    enum DisputeResult { None, Pending, Held, Overturned, NoVerdict }

    /// @notice Which dispute-panel round a claim's dispute fields (dispute, disputedOutcome,
    ///         disputedAt, disputeEndedAt, disputeWallet, disputeRequestId) describe: None until one
    ///         starts; Maker, the maker's dispute (dispute()); Confirmation, the escrow-funded
    ///         confirmation of an award above the listing's confirmAboveWei (confirm(), erratum E9),
    ///         which may follow a maker's dispute or a confirmation that settled no verdict; Appeal,
    ///         the hunter's appeal of a claim round's INVALID (appeal(), erratum E7), and its one
    ///         re-trigger (retrigger) after a round with no verdict. Order is ABI: append only.
    enum DisputeKind { None, Maker, Confirmation, Appeal }

    /// @notice Who funded an EvaluationWallet clone, for which claim: the hunter for each of a
    ///         claim's rounds and for its appeal's (erratum E7), the maker for its dispute, and
    ///         this contract (the listing's escrow) for a confirmation (erratum E9). A wallet makes
    ///         one request, so its unspent prepay
    ///         (the aggregator's ethOwed credit to it) is this funder's; a confirmation's goes back
    ///         as a top-up of the listing would (ClaimLogic.topUp), or to the maker once it closed.
    struct WalletInfo {
        address funder;
        uint64  claimId;
    }

    /// @notice One hunter's claim against one listing (design §13.1 with erratum E5).
    /// @dev Field order packs the small fields into five slots; P2c-P2d appended fields at the
    ///      end, and P2e's `late` fills the dispute group's slot, which settle already reads.
    ///      bondWei and prepayWei are uint128: each is at most what one transaction carried.
    struct Claim {
        // slot 0
        address hunter;
        uint64  committedAt;         // fixes the claim's place in commit order (design §8.7)
        ClaimState state;
        Expiry  expiry;
        bool    flaggedBadDisclosure;
        bool    released;            // the maker waived the fix window
        // slot 1
        uint64  listingId;
        uint64  disclosedAt;         // 0 = not disclosed; the fix window and the grace run from it
        uint64  fixWindowEnd;        // disclosedAt + fixWindow, or the release time
        uint64  revealedAt;
        // slot 2
        uint64  prevInOrder;         // the commit-order queue (Listing.headClaim); 0 once resolved
        uint64  nextInOrder;
        bytes16 contentKey;          // age's file key, from the reveal (erratum E1)
        // slot 3
        address evalWallet;          // the reveal's EvaluationWallet clone
        bool    disclosedAfterRoll;  // disclosed after the listing rolled forward: own fix window
        // slot 4
        uint128 bondWei;
        uint128 prepayWei;           // held for the evaluation; topped up at reveal (erratum E3)
        // commitments, reveal and request
        bytes32 archiveHash;         // sha256 of the plaintext archive
        bytes32 ciphertextSha256;    // sha256 of the archive encrypted to the disclosure key
        bytes32 ephemeralKey;        // the X25519 ephemeral secret, from the reveal (erratum E1)
        bytes32 requestId;           // the aggregator's id for the reveal's request (0 if it failed)
        string  ciphertextCid;       // from disclose
        string  bcid;                // the plaintext archive, from the reveal
        // judgement and settlement (P2c)
        uint32[6] vector;            // the verdict as finalize read it (each at most SCORE_SCALE)
        uint64  judgedAt;            // finalize's verdict; the dispute window runs from it
        uint64  settledAt;
        Outcome outcome;             // ClaimRules.judge of `vector` (meaningful once Judged)
        uint128 paidWei;             // award paid so far: at settle, then by fund's owed payments
        uint128 owedWei;             // award still owed (paidWei + owedWei = the award)
        // failed rounds (P2d, erratum E6)
        uint64  failedAt;            // when the claim first entered RoundFailed (0 = never); the
                                     // re-trigger window runs revealWindow from it, never reset
        bool    roundStarted;        // some attempt's request was accepted: a round ran (see juryAnswered)
        // dispute (P2d); outcome, vector and judgedAt above stay the verdict settle applies
        DisputeResult dispute;
        Outcome disputedOutcome;     // the first verdict's outcome, which the maker disputed
        uint64  disputedAt;
        uint64  disputeEndedAt;      // when the second finalize read the dispute round
        // late claims (P2e, decision D6)
        bool    late;                // made by lateClaim on a Rolled, Closed or held listing: no award
        address disputeWallet;       // the dispute-panel round's EvaluationWallet clone
        bytes32 disputeRequestId;
        // the settlement safeguards (P17, erratum E9)
        DisputeKind disputeKind;     // whose dispute-panel round the dispute fields describe
        // the hunter's appeal (P16, erratum E7)
        bool    appealRetriggered;   // the appeal's one re-trigger has been used
        // the v2 aggregator (erratum E6's bond rule, ClaimLogic.expire)
        bool    juryAnswered;        // a claim round's jury returned a result that is no verdict
        // the confirmation's one retry (erratum E9 as capped by the security review): an escrow-
        // funded round a jury can end with no verdict and still be paid for, so at most two
        bool    confirmRetried;      // a second confirmation round has been started
    }

    // ------------------------------------------------------------------
    //                    the record (design §4.1, §13.4; P2e)
    // ------------------------------------------------------------------
    // What recordByHash and recordPage (the lens) return. Facts only: the labels (scanned,
    // staked, under-staked, invited, lapsed off the feed, a false flag) are the site's to compute
    // (P4b1). Memory types: nothing stores them.

    /// @notice A listing's counts. The history is the claims committed while it took commits;
    ///         `later` (lateClaims, lateOutcomes, lateExpired) the late claims (decision D6).
    struct History {
        uint256 claims;               // committed (commit)
        uint256 pending;              // committed, neither settled nor expired
        uint256[6] outcomes;          // settled, by Outcome: their sum is "claims judged"
        uint256 released;             // the maker waived the fix window
        uint256 undisclosed;          // expired undisclosed (erratum E5)
        uint256 unrevealed;           // expired unrevealed (design decision 15)
        uint256 noVerdict;            // expired after failed rounds (erratum E6)
        uint256 disputes;             // filed by the maker
        uint256 disputesHeld;         // the panel confirmed the outcome: a failed dispute
        uint256 disputesOverturned;   // the panel's outcome replaced the first
        uint256 disputesNoVerdict;    // the dispute round settled no verdict: the first stood
        uint256 lateClaims;           // later: late claims made
        uint256[6] lateOutcomes;      // later: settled late claims, by Outcome
        uint256 lateExpired;          // later: late claims expired
        // the settlement safeguards (P17, errata E8 and E9), apart from the maker's disputes
        uint256 narrowInvalid;        // settled INVALID with the bond back: within outcomes[INVALID]
        uint256 confirmationRounds;   // confirmation rounds started, each paid from the escrow
        uint256 confirmationsHeld;    // a confirmation's verdict was the same outcome
        uint256 confirmationsOverturned; // a confirmation's outcome replaced the first
        uint256 confirmationsNoVerdict;  // paid from the confirmation deadline with no panel verdict
        uint256 lateNarrowInvalid;    // later: within lateOutcomes[INVALID]
        // the hunter's appeal (P16, erratum E7), apart from the maker's disputes and the confirmations
        uint256 appeals;              // appeals made, each counted once below by its final result
        uint256 appealsHeld;          // the panel's verdict was INVALID again
        uint256 appealsOverturned;    // the panel's outcome replaced the INVALID
        uint256 appealsNoVerdict;     // no round of the appeal settled a verdict: the INVALID stood
        uint256 lateAppeals;          // later: the same four for late claims
        uint256 lateAppealsHeld;
        uint256 lateAppealsOverturned;
        uint256 lateAppealsNoVerdict;
    }

    /// @notice One listing of the hash: the stake, its money, its lineage and its own counts.
    struct ListingRecord {
        uint256 listingId;
        address maker;
        ListingState state;
        bool    lapsed;               // the paid listing period has ended (isLapsed)
        bool    invited;              // the listing has an allowlist
        uint64  artifactChainId;      // a Contract artifact's deployment (0 for a Repo)
        address artifactAddress;
        uint64  listedAt;
        uint64  openedAt;
        uint64  fundedUntil;
        uint64  rolledAt;
        uint64  closedAt;
        uint256[4] awards;            // wei, by class: [LOW, MEDIUM, HIGH, CRITICAL]
        Outcome lowestClassCounted;
        uint256 bondWei;
        uint256 escrowWei;
        uint256 owedWei;              // award shortfall still owed to hunters
        uint256 valueAtRiskUsd;       // declared; 0 = not declared
        uint256 predecessor;          // the listing this version fixed (0 = none)
        bytes32 predecessorHash;
        uint256 successor;            // the listing that fixed this one (0 = none)
        bytes32 successorHash;
        History history;
        uint256 narrowInvalidFloor;   // erratum E8, fixed at listing
        uint256 confirmAboveWei;      // erratum E9, fixed at listing
    }

    /// @notice A valid finding: a settled claim with an outcome LOW..CRITICAL (published from
    ///         its reveal on, design §14). `late` marks one recorded under `later`.
    struct Finding {
        uint256 claimId;
        uint256 listingId;
        address hunter;
        Outcome outcome;              // the class
        bool    late;
        DisputeResult dispute;        // None, or how the maker's dispute ended
        uint256 paidWei;              // award paid so far (0 for a late claim)
        uint256 owedWei;              // award still owed
        uint64  revealedAt;
        uint64  settledAt;
        string  bcid;                 // the revealed archive
        DisputeKind disputeKind;      // whose dispute-panel round `dispute` describes (erratum E9)
    }

    /// @notice A bad-disclosure flag (design §14): the maker's statement, with what became of
    ///         the claim. A flagged claim judged other than INVALID passed the arbiters'
    ///         disclosure check: the record shows the flag beside the verdict that refutes it.
    struct FlagRecord {
        uint256 claimId;
        uint256 listingId;
        bool    late;
        ClaimState state;             // as stored (Revealable is derived, so it reads Committed)
        Outcome outcome;              // meaningful once judged
        uint64  disclosedAt;
        uint64  revealedAt;           // 0 = not revealed
        uint64  judgedAt;             // 0 = not judged
    }

    /// @notice The record of one artifact hash over a page of its listings (recordByHash: all
    ///         of them). Its listings are those that opened (the opening fund), in opening order:
    ///         a listing never funded carried no stake and took no claim, so it is not on the
    ///         record (listingsByHash still lists it), and only real stakes can lengthen a
    ///         record. findings and flags are the item page [itemOffset, itemOffset + itemLimit)
    ///         of each list, concatenated over the page's listings in their order; findingCount
    ///         and flagCount are the lists' totals over the page's listings.
    struct Record {
        bytes32 artifactHash;
        ArtifactKind kind;
        uint256 listingCount;         // every listing of the hash that opened, Closed included
        uint256[] active;             // the page's listings that are not Closed
        ListingRecord[] listings;     // the page's listings, in opening order
        History history;              // summed over the page's listings
        uint256 findingCount;
        Finding[] findings;           // settlement order within a listing
        uint256 flagCount;
        FlagRecord[] flags;           // flag order within a listing
    }

    // ------------------------------------------------------------------
    //                     program values (fixed per deployment)
    // ------------------------------------------------------------------

    /// @notice Each juror's vector sums to SCORE_SCALE; the jury's averaged vector is a verdict
    ///         when its sum is within 1% of that, MIN_SCORE_SUM to MAX_SCORE_SUM (read at the lens), so that one
    ///         clustered juror slightly off cannot void a round (ClaimRules). Settlement uses
    ///         THRESHOLD, a strict majority (design §8.7, T = 500,001), so a 50/50 split on
    ///         validity is not valid and an exact tie between two classes settles to the lower.
    ///         Constants: no setter exists. The rule itself is ClaimRules.judge.
    uint256 public constant SCORE_SCALE = ClaimRules.SCORE_SCALE;
    uint256 public constant MIN_SCORE_SUM = ClaimRules.MIN_SCORE_SUM;
    uint256 public constant THRESHOLD = ClaimRules.THRESHOLD;

    /// @notice Erratum E8's floor is set between this and THRESHOLD (the empty band, the default).
    uint256 public constant MIN_NARROW_INVALID_FLOOR = ClaimRules.MIN_NARROW_INVALID_FLOOR;

    /// @notice One listing fee buys this much live listing (fund opens it, renew extends it).
    uint256 public constant LISTING_PERIOD = 30 days;

    /// @notice Window bounds, decision D8: revealWindow >= 72 h, disputeWindow >= 24 h,
    ///         disclosureGrace <= fixWindow, fixWindow <= 90 d (0 allowed). MAX_WINDOW applies
    ///         the fix window's ceiling to the reveal and dispute windows too, so no term a maker
    ///         sets can hold a hunter's bond or award, or block later claims, indefinitely.
    uint256 public constant MIN_REVEAL_WINDOW = 72 hours;
    uint256 public constant MIN_DISPUTE_WINDOW = 24 hours;
    uint256 public constant MAX_FIX_WINDOW = 90 days;
    uint256 public constant MAX_WINDOW = 90 days;

    /// @notice Bounds on the per-listing arrays, which list() writes to storage one word each.
    uint256 public constant MAX_KNOWN_ISSUES = 256;
    uint256 public constant MAX_ALLOWLIST = 64;

    /// @notice Accepted length range for CID strings, as BountyEscrow's (see _isValidCid).
    uint256 public constant MIN_CID_LENGTH = 46;
    uint256 public constant MAX_CID_LENGTH = 100;
    uint256 public constant MAX_REPO_LENGTH = 512;

    /// @notice Bounds on maker-chosen oracle settings, as BountyEscrow's createBounty checks.
    uint256 public constant MAX_ALPHA = ClaimRules.MAX_ALPHA;
    uint256 public constant MAX_FEE_SCALING_FACTOR = ClaimRules.MAX_FEE_SCALING_FACTOR;

    /// @notice Gas forwarded to a recipient when the contract pays out directly (_payOrCredit).
    /// @dev    As in BountyEscrow: capping it makes close-out and settlement cost independent of
    ///         the recipient. A recipient that needs more, or rejects ETH, is credited to
    ///         `withdrawable` and claims with withdraw(), which forwards full gas.
    uint256 public constant PAYOUT_GAS_LIMIT = 120_000;

    /// @notice Erratum E5: a commit carries only hashes; the hunter has this long after it to
    ///         disclose the ciphertext CID, or anyone may expire the claim (bond to the maker,
    ///         prepay back). The window caps how long an undisclosed claim can hold up the
    ///         claims behind it.
    uint256 public constant DISCLOSE_WINDOW = ClaimRules.DISCLOSE_WINDOW;

    /// @notice Erratum E2: the aggregator takes at most 10 CIDs, so a request carries the
    ///         listing, the claim and at most this many prior valid findings (the most recent).
    uint256 public constant MAX_PRIOR_FINDINGS = ClaimRules.MAX_PRIOR_FINDINGS;

    /// @notice The gas every evaluation request is sent with: the wallet clone, and the
    ///         aggregator under it, get exactly this much whatever gas the caller brings. A
    ///         reveal reverts unless it can forward all of it (SUBMISSION_GAS_NEEDED left before
    ///         the call, so a reveal's gas limit is about 10.3M; only the gas used is paid).
    /// @dev    So a refused request is the aggregator's answer, never the caller's choice: with
    ///         the budget forwarded as "all but 1/64" instead, a reveal sent with too little gas
    ///         would run the aggregator (or its keeper, several frames down) out of gas, get
    ///         back the 1/64 reserves of every frame, and enter RoundFailed, a state a hunter
    ///         could then use to walk away from a weak claim. The figure is several times what
    ///         a request costs today (keeper selection over the registered oracles plus K
    ///         dispatches); a request that needs more than this fails the same way for every
    ///         caller, and RoundFailed is then the right answer.
    uint256 public constant SUBMISSION_GAS = ClaimRules.SUBMISSION_GAS;

    /// @notice What a reveal must hold when it sends the request (see SUBMISSION_GAS).
    uint256 public constant SUBMISSION_GAS_NEEDED = ClaimRules.SUBMISSION_GAS_NEEDED;

    /// @notice Gas for finalize's inline recovery of a round's unspent prepay (the wallet pulls
    ///         its ethOwed credit and hands it back for its funder). If it fails, finalize stands
    ///         and RefundDeferred is emitted; recoverLeftoverEth retries. finalize reverts
    ///         unless it can give the recovery all of it (INLINE_REFUND_GAS_NEEDED left), so a
    ///         deferral is the aggregator's doing, never the caller's gas limit.
    uint256 public constant INLINE_REFUND_GAS_LIMIT = ClaimRules.INLINE_REFUND_GAS_LIMIT;
    uint256 public constant INLINE_REFUND_GAS_NEEDED = ClaimRules.INLINE_REFUND_GAS_NEEDED;

    // ------------------------------------------------------------------
    //                               state
    // ------------------------------------------------------------------

    // The aggregator new listings take is in a namespaced slot (ClaimRules.aggregators), and its
    // getters are the lens's, answered at this address: verdikta() (the one a listing made now
    // takes), nextVerdikta(), nextVerdiktaFrom() and VERDIKTA_DELAY.

    /// @notice The aggregator a listing's rounds run on: the one in force when it was listed, for
    ///         its whole life. A change of aggregator (setVerdikta) never moves a listing, so its
    ///         claims, disputes, appeals and confirmations all run where its first round would.
    ///         Zero for a listing that does not exist.
    function aggregatorOf(uint256 listingId) external view returns (IVerdiktaAggregator) {
        return _aggregatorOf[listingId];
    }

    mapping(uint256 => IVerdiktaAggregator) internal _aggregatorOf;

    /// @notice The owner named `next` to take new listings from `from` (unix seconds); `current`
    ///         serves them until then.
    event VerdiktaSet(address indexed current, address indexed next, uint256 from);

    /// @notice The read-only extension (StakeAttestationLens): derived views served at this
    ///         address through the fallback. Created once, in the constructor; no setter.
    StakeAttestationLens public immutable lens;

    /// @notice The EvaluationWallet every request's wallet is an EIP-1167 clone of. Created once,
    ///         in the constructor. Informational: nothing operates the implementation itself.
    EvaluationWallet public immutable walletImplementation;

    /// @notice The code hash of an EIP-1167 clone of walletImplementation: the only sender whose
    ///         plain ETH receive() accepts. Only this contract operates such a clone (its requester
    ///         is this contract), and a clone sends ETH only from refundLeftoverEth, so every wei
    ///         that arrives is a refund this contract asked for and routes on.
    bytes32 public immutable walletCodehash;

    /// @notice The fee a maker pays per LISTING_PERIOD, charged by the opening fund() and by
    ///         renew(). Owner-set; a change applies from the next fund or renew.
    uint256 public listingFeeWei;

    /// @notice Where listing fees accrue, as a pull balance in `withdrawable`. Owner-set; a
    ///         change applies from the next fee; what already accrued stays with its recipient.
    address public feeRecipient;

    /// @notice Erratum E8: the narrow-INVALID floor the next list() copies onto its listing. An
    ///         INVALID whose valid mass is at least the listing's floor returns the bond. Owner-set,
    ///         from MIN_NARROW_INVALID_FLOOR to THRESHOLD; THRESHOLD (the default) is the empty band.
    uint256 public narrowInvalidFloor;

    /// @notice Erratum E9: the confirmation size, in wei, the next list() copies onto its listing.
    ///         A claim round's verdict whose table award is above the listing's size waits for the
    ///         dispute panel. Owner-set, any amount; 0 (the default) confirms every counted award.
    uint256 public confirmAboveWei;

    /// @notice Listing ids run 1..listingCount (0 means "no listing" in every reference).
    uint256 public listingCount;

    mapping(uint256 => Listing) internal _listings;

    /// @dev artifactHash => every listing of it, in listing order.
    mapping(bytes32 => uint256[]) internal _listingsByHash;

    /// @notice artifactHash => maker => the maker's listing of that hash that is not Closed (0 =
    ///         none). Decision D8: at most one per (hash, maker); close() frees the slot.
    mapping(bytes32 => mapping(address => uint256)) public activeListingOf;

    /// @dev listingId => hunter => on the listing's allowlist.
    mapping(uint256 => mapping(address => bool)) internal _allowed;

    /// @notice Pull-payment ledger: listing fees for their recipient, and any payment whose
    ///         direct delivery failed. Claimed with withdraw().
    mapping(address => uint256) public withdrawable;

    /// @notice Claim ids run 1..claimCount across all listings, in commit order.
    uint256 public claimCount;

    mapping(uint256 => Claim) internal _claims;

    /// @dev listingId => the claims judged valid there, in settlement order (pushed by P2c). The
    ///      most recent MAX_PRIOR_FINDINGS ride along in every later request (design §13.3).
    mapping(uint256 => uint256[]) internal _validFindings;

    /// @dev listingId => the claims settled with an award shortfall, in settlement (= commit)
    ///      order; Listing.owedCursor is the first still owed. fund pays them in that order.
    mapping(uint256 => uint256[]) internal _owedClaims;

    /// @dev listingId => the claims the maker flagged as a bad disclosure, in flag order (P2e).
    mapping(uint256 => uint256[]) internal _flaggedClaims;

    /// @dev artifactHash => its listings that opened, in opening order (pushed by the opening
    ///      fund, P2e): the record's listings. A listing costs only gas to create but real escrow
    ///      and the listing fee to open, so this is what bounds a record's length.
    mapping(bytes32 => uint256[]) internal _openedByHash;

    /// @notice Every EvaluationWallet clone this contract created => its funder and claim (zero
    ///         for any other address). Written when the clone is made: by reveal, retrigger and
    ///         appeal (the hunter), by dispute (the maker) and by confirm (this contract).
    ///         recoverLeftoverEth pays what a wallet recovers to its funder, so no refund can reach
    ///         another payer.
    mapping(address => WalletInfo) public walletInfo;

    // Non-reentrancy guard (1 = unlocked, 2 = locked), as BountyEscrow's.
    uint256 private _lock = 1;

    /// @dev listingId => when its maker held it (hold): 0 = never. Written once, by hold, and
    ///      never cleared: a hold is one-way. Read through heldAt, which answers 0 once the hold
    ///      has ended in a roll forward or a close. A mapping of its own, after every earlier
    ///      variable: Listing, which getListing returns, keeps its shape, and so does the storage
    ///      before it.
    mapping(uint256 => uint64) internal _heldAt;

    // ------------------------------------------------------------------
    //                               events
    // ------------------------------------------------------------------

    /// @notice A listing was created. The artifact's identity (the preimage of artifactHash) is
    ///         only in this event; the terms are in getListing.
    /// @notice A listing's excluded classes, set before its opening fund (excludeClasses): 64 bits each.
    event ListingExcludesClasses(uint256 indexed listingId, uint256 classes);

    event Listed(
        uint256 indexed listingId,
        address indexed maker,
        bytes32 indexed artifactHash,
        ArtifactKind kind,
        string repo,
        string baseCommit,
        uint64 chainId,
        address artifactAddress,
        string listingCid,
        string disputeCid
    );

    /// @notice Escrow was added: the opening amount net of the fee, or what a top-up left after
    ///         paying owed awards (OwedPaid), which may be 0.
    event Funded(uint256 indexed listingId, address indexed maker, uint256 amountWei, uint256 escrowWei);

    /// @notice The listing opened: escrow at least the top award and the first period paid. The feed announces it.
    event Opened(uint256 indexed listingId, bytes32 indexed artifactHash, uint256 escrowWei, uint64 fundedUntil);

    /// @notice A Depleted listing is back at the top award with nothing owed, and accepts commits
    ///         again (unless its maker held it: a hold is not undone by a top-up).
    event Reopened(uint256 indexed listingId, uint256 escrowWei);

    /// @notice A listing period was bought.
    event Renewed(uint256 indexed listingId, uint256 feeWei, uint64 fundedUntil);

    /// @notice A listing fee was credited to the fee recipient's pull balance.
    event ListingFeeAccrued(uint256 indexed listingId, address indexed recipient, uint256 feeWei);

    /// @notice The listing closed and its escrow went back to the maker. The history stays.
    event Closed(uint256 indexed listingId, address indexed maker, uint256 amountReturned);

    event ListingFeeSet(uint256 previousFeeWei, uint256 newFeeWei);
    event FeeRecipientSet(address indexed previousRecipient, address indexed newRecipient);

    /// @notice The owner set the narrow-INVALID floor (erratum E8) for listings made from now on.
    event NarrowInvalidFloorSet(uint256 previousFloor, uint256 newFloor);

    /// @notice The owner set the confirmation size (erratum E9) for listings made from now on.
    event ConfirmAboveWeiSet(uint256 previousWei, uint256 newWei);

    /// @notice A direct payment couldn't be delivered and was credited to the pull ledger instead.
    event PaymentDeferred(address indexed to, uint256 amount);

    /// @notice An address claimed its pull-ledger balance.
    event Withdrawn(address indexed account, uint256 amount);

    /// @notice A hunter committed: two hashes, the bond and the prepay; nothing readable (E5).
    event Committed(
        uint256 indexed claimId,
        uint256 indexed listingId,
        address indexed hunter,
        bytes32 archiveHash,
        bytes32 ciphertextSha256,
        uint256 bondWei,
        uint256 prepayWei
    );

    /// @notice A late claim (decision D6) on a Rolled, Closed or held listing: the fields of
    ///         Committed. Recorded under `later`; no award rides on it.
    event LateClaim(
        uint256 indexed claimId,
        uint256 indexed listingId,
        address indexed hunter,
        bytes32 archiveHash,
        bytes32 ciphertextSha256,
        uint256 bondWei,
        uint256 prepayWei
    );

    /// @notice The hunter published the encrypted archive's CID; the fix window runs to fixWindowEnd.
    event Disclosed(uint256 indexed claimId, uint256 indexed listingId, string ciphertextCid, uint64 fixWindowEnd);

    /// @notice The maker flagged the disclosure as bad (a statement on the record, not a verdict).
    event Flagged(uint256 indexed claimId, uint256 indexed listingId);

    /// @notice The maker waived the fix window: the claim is revealable now.
    event Released(uint256 indexed claimId, uint256 indexed listingId);

    /// @notice The stake rolled to a fixed version: every disclosed pending claim is revealable.
    event RolledForward(uint256 indexed listingId, uint256 indexed successorListingId, bytes32 indexed successorArtifactHash);

    /// @notice The maker held the listing at `heldAt` (the block's time): no commit from now on,
    ///         late claims instead. Its pending claims are untouched.
    event Held(uint256 indexed listingId, uint64 heldAt);

    /// @notice The hunter revealed: the plaintext archive and the two keys are public from here.
    event Revealed(uint256 indexed claimId, uint256 indexed listingId, string bcid, bytes16 contentKey, bytes32 ephemeralKey);

    /// @notice The evaluation request went out through `wallet` with `prepayWei`.
    event EvaluationRequested(uint256 indexed claimId, address wallet, bytes32 requestId, uint256 prepayWei);

    /// @notice The aggregator refused the request; the claim is RoundFailed and the prepay held.
    event SubmissionFailed(uint256 indexed claimId, address wallet, bytes reason);

    /// @notice The claim expired. Undisclosed, Unrevealed and RoundsFailed: the bond went to the
    ///         maker; SubmissionsRefused and RoundsUnanswered: back to the hunter. Any prepay
    ///         still held went back to the hunter.
    event Expired(uint256 indexed claimId, uint256 indexed listingId, Expiry reason);

    /// @notice finalize read a verdict: the claim is Judged and the dispute window runs from now:
    ///         the maker's for a valid outcome, the hunter's appeal window for an INVALID (erratum
    ///         E7; settled at once only by the hunter). A DUPLICATE may be settled at once.
    event Judged(uint256 indexed claimId, uint256 indexed listingId, Outcome outcome, uint32[6] vector, string justificationCid);

    /// @notice finalize found the round over without a verdict: no result (the aggregator failed
    ///         or cancelled the round), or a result that is no verdict (`malformed`). The claim is
    ///         RoundFailed (erratum E6). Not the aggregator's EvaluationFailed(bytes32, uint8),
    ///         which has the same name: tell them apart by the emitting address.
    event EvaluationFailed(uint256 indexed claimId, uint256 indexed listingId, bytes32 requestId, bool malformed);

    /// @notice Review 2026-11-26 #9: the claim's archive is byte for byte that of `priorClaimId`,
    ///         an earlier valid finding on the listing, so it settles DUPLICATE (bond back, no
    ///         award, not published) whatever its verdict. Settled follows with DUPLICATE.
    event ExactDuplicate(uint256 indexed claimId, uint256 indexed listingId, uint256 priorClaimId);

    /// @notice The claim settled: `paidWei` of its award paid now, `owedWei` still owed.
    event Settled(uint256 indexed claimId, uint256 indexed listingId, address indexed hunter, Outcome outcome, uint256 paidWei, uint256 owedWei);

    /// @notice A payout left the Open listing's escrow below the top award: no new commits.
    event Depleted(uint256 indexed listingId, uint256 escrowWei);

    /// @notice A top-up paid `amountWei` of an owed award, credited to the hunter's pull balance.
    event OwedPaid(uint256 indexed claimId, uint256 indexed listingId, address indexed hunter, uint256 amountWei, uint256 stillOwedWei);

    /// @notice A round's unspent prepay came back from its wallet, for the wallet's funder: the
    ///         hunter for a claim round or an appeal, the maker for a dispute (walletInfo).
    event LeftoverRefunded(uint256 indexed claimId, address indexed funder, uint256 amountWei);

    /// @notice The inline recovery of a round's unspent prepay failed; it waits in `wallet`'s
    ///         ethOwed credit, and recoverLeftoverEth(wallet) retries.
    event RefundDeferred(uint256 indexed claimId, address wallet);

    /// @notice The maker disputed a valid verdict (design §13.2, erratum E2): the dispute panel
    ///         re-judges the claim through `wallet`, funded with `prepayWei`. `statementCid` is
    ///         the pinned statement the request's second addendum line names.
    event Disputed(
        uint256 indexed claimId,
        uint256 indexed listingId,
        string statementCid,
        address wallet,
        bytes32 requestId,
        uint256 prepayWei
    );

    /// @notice The second finalize read the dispute panel's verdict, which is final: Held (the
    ///         same outcome) or Overturned (`outcome` replaced the first). Settle may follow at once.
    event DisputeJudged(
        uint256 indexed claimId,
        uint256 indexed listingId,
        DisputeResult result,
        Outcome outcome,
        uint32[6] vector,
        string justificationCid
    );

    /// @notice The dispute round settled no verdict (timed out, or a result that is no verdict:
    ///         `malformed`). The first verdict stands; settle may follow at once.
    event DisputeFailed(uint256 indexed claimId, uint256 indexed listingId, bytes32 requestId, bool malformed);

    /// @notice The hunter re-triggered a failed round (erratum E6); EvaluationRequested or
    ///         SubmissionFailed follows in the same transaction. For an appeal's round with no
    ///         verdict (erratum E7), Appealed follows.
    event Retriggered(uint256 indexed claimId, uint256 indexed listingId);

    /// @notice The hunter appealed a claim round's INVALID (erratum E7), or re-triggered the
    ///         appeal's round after one with no verdict (Retriggered precedes it): the dispute
    ///         panel re-judges the claim through `wallet`, funded by the hunter with `prepayWei`.
    ///         DisputeJudged or DisputeFailed ends the round.
    event Appealed(uint256 indexed claimId, uint256 indexed listingId, address wallet, bytes32 requestId, uint256 prepayWei);

    /// @notice A confirmation round started (erratum E9): the dispute panel re-judges a claim
    ///         round's verdict whose award is above the listing's size, through `wallet`, funded
    ///         with `prepayWei` from the listing's escrow. DisputeJudged or DisputeFailed ends it.
    event ConfirmationRequested(uint256 indexed claimId, uint256 indexed listingId, address wallet, bytes32 requestId, uint256 prepayWei);

    /// @notice A confirmation's unspent prepay came back (LeftoverRefunded names this contract as
    ///         its funder) and went where a top-up goes: to owed awards in commit order (OwedPaid),
    ///         then to the escrow; or, once the listing had closed, to the maker's pull balance.
    event ConfirmationRefunded(uint256 indexed claimId, uint256 indexed listingId, uint256 toOwedWei, uint256 toEscrowWei, uint256 toMakerWei);

    /// @notice settle paid a verdict that awaited a confirmation from the confirmation deadline,
    ///         with no round open and no dispute-panel verdict: the record's confirmation with no
    ///         verdict (erratum E9).
    event ConfirmationNoVerdict(uint256 indexed claimId, uint256 indexed listingId);

    /// @notice settle returned an INVALID's bond: its valid mass was at least the listing's floor
    ///         (erratum E8). Nothing is awarded or published; Settled carries the outcome.
    event NarrowInvalid(uint256 indexed claimId, uint256 indexed listingId, uint256 validMass);

    // ------------------------------------------------------------------

    /// @notice Name the aggregator new listings take, from VERDIKTA_DELAY (2 days) from now.
    ///         Owner only. It changes nothing for a listing already made: each keeps the
    ///         aggregator it was listed with (aggregatorOf) for its whole life. Naming
    ///         the aggregator in force withdraws a change that has not taken effect. `v` must
    ///         answer maxOracleFee(), as an aggregator does: an address that is no contract is
    ///         refused here, not at the first listing.
    function setVerdikta(IVerdiktaAggregator v) external onlyOwner {
        RecordLogic.setVerdikta(v);   // the body is RecordLogic's, for size
    }

    constructor(
        IVerdiktaAggregator verdikta_,
        address initialOwner,
        address feeRecipient_,
        uint256 listingFeeWei_
    ) Ownable(initialOwner) {
        require(address(verdikta_) != address(0), "zero aggregator");
        // address(this) would credit every fee to a balance nobody can withdraw.
        require(feeRecipient_ != address(0) && feeRecipient_ != address(this), "bad fee recipient");
        ClaimRules.aggregators().next = verdikta_;   // in force at once: `from` is 0
        feeRecipient = feeRecipient_;
        listingFeeWei = listingFeeWei_;
        narrowInvalidFloor = THRESHOLD; // the empty band until the owner sets it (erratum E8)
        emit FeeRecipientSet(address(0), feeRecipient_);
        emit ListingFeeSet(0, listingFeeWei_);
        emit NarrowInvalidFloorSet(0, THRESHOLD);
        emit ConfirmAboveWeiSet(0, 0);
        // Both creation codes live in this contract's initcode, not in the runtime bytecode
        // that EIP-170 caps.
        lens = new StakeAttestationLens();
        EvaluationWallet impl = new EvaluationWallet(address(this));
        walletImplementation = impl;
        // The EIP-1167 runtime code OpenZeppelin's Clones.clone deploys.
        walletCodehash = keccak256(
            abi.encodePacked(hex"363d3d373d3d3d363d73", address(impl), hex"5af43d82803e903d91602b57fd5bf3")
        );
    }

    modifier nonReentrant() {
        require(_lock == 1, "reentrant");
        _lock = 2;
        _;
        _lock = 1;
    }

    // ------------------------------------------------------------------
    //                          listing lifecycle
    // ------------------------------------------------------------------

    /// @notice Set the classes every round of the caller's listing excludes, claim rounds and panels
    ///         alike: `excluded` packs one to three class ids, 64 bits each (zero fields are skipped;
    ///         0 clears). An arbiter also registered in one of them is never drawn: each round's
    ///         wallet sets them at the aggregator (setExcludedClasses) before it requests. Only
    ///         while the listing is Listed, before its opening fund: a listing takes no claim until
    ///         then, so the list is a fixed term for every hunter, like the rest.
    ///         Read it with the lens's excludedClasses(listingId). The body is RecordLogic's, for size.
    function excludeClasses(uint256 listingId, uint256 excluded) external {
        RecordLogic.excludeClasses(_listings[listingId], listingId, excluded);
    }

    /// @notice Create a listing from the attested archives. The site has validated them (design
    ///         §8.2); the contract trusts only what it stores, so every term is checked here.
    /// @param p              the artifact, the stake terms and the oracle settings
    /// @param listingCid     the evaluation archive's CID
    /// @param disputeCid     the dispute archive's CID (the same listing with the dispute panel)
    /// @param knownIssueIds  the known issues' ids (sha256 digests), strictly ascending
    function list(
        ListParams calldata p,
        string calldata listingCid,
        string calldata disputeCid,
        bytes32[] calldata knownIssueIds
    ) external returns (uint256 listingId) {
        require(_isValidCid(listingCid), "bad listingCid");
        require(_isValidCid(disputeCid), "bad disputeCid");
        bytes32 artifactHash = _checkedArtifactHash(p.artifact);
        require(p.disclosureKey != bytes32(0), "no disclosure key");
        _checkAwards(p.awards, p.lowestClassCounted);
        _checkWindows(p.fixWindow, p.disputeWindow, p.disclosureGrace, p.revealWindow);
        _checkKnownIssues(knownIssueIds);
        require(p.allowlist.length <= MAX_ALLOWLIST, "allowlist too long");
        require(activeListingOf[artifactHash][msg.sender] == 0, "active listing exists");

        listingId = ++listingCount;
        Listing storage l = _listings[listingId];
        l.maker = msg.sender;
        l.artifactKind = p.artifact.kind;
        l.lowestClassCounted = p.lowestClassCounted;
        l.listedAt = uint64(block.timestamp);
        l.fixWindow = p.fixWindow;
        l.disputeWindow = p.disputeWindow;
        l.disclosureGrace = p.disclosureGrace;
        l.revealWindow = p.revealWindow;
        l.artifactAddress = p.artifact.addr;
        l.artifactChainId = p.artifact.chainId;
        l.artifactHash = artifactHash;
        l.disclosureKey = p.disclosureKey;
        l.listingCid = listingCid;
        l.disputeCid = disputeCid;
        l.awards = p.awards;
        l.bondWei = p.bondWei;
        l.valueAtRiskUsd = p.valueAtRiskUsd;
        l.knownIssueIds = knownIssueIds;
        IVerdiktaAggregator current = ClaimRules.currentAggregator();
        _aggregatorOf[listingId] = current;   // for the listing's whole life
        ClaimLogic.setOracle(l, p.oracle, address(current));   // checked, then stored (the copy is there, for size)
        // Errata E8, E9: the program values as of now, for this listing's whole life.
        l.narrowInvalidFloor = narrowInvalidFloor;
        l.confirmAboveWei = confirmAboveWei;
        for (uint256 i = 0; i < p.allowlist.length; ) {
            address hunter = p.allowlist[i];
            require(hunter != address(0) && !_allowed[listingId][hunter], "bad allowlist");
            _allowed[listingId][hunter] = true;
            l.allowlist.push(hunter);
            unchecked { ++i; }
        }

        activeListingOf[artifactHash][msg.sender] = listingId;
        _listingsByHash[artifactHash].push(listingId);

        emit Listed(
            listingId,
            msg.sender,
            artifactHash,
            p.artifact.kind,
            p.artifact.repo,
            p.artifact.baseCommit,
            p.artifact.chainId,
            p.artifact.addr,
            listingCid,
            disputeCid
        );
    }

    /// @notice Add escrow. On a Listed listing this is the OPENING fund: msg.value pays the
    ///         listing fee and escrows the rest, which must reach awards[CRITICAL]; the listing
    ///         opens for LISTING_PERIOD. On an Open, Depleted or Rolled listing it is a top-up
    ///         with no fee that first pays what the listing owes, claim by claim in commit order
    ///         (credited to each hunter's pull balance; OwedPaid), and escrows the rest: a
    ///         Depleted listing reopens once its escrow is back at awards[CRITICAL] and nothing is
    ///         owed (a held one is Open again and still held); a Rolled one stays Rolled (no new
    ///         commits) and the escrow pays the claims still settling against it.
    /// @param expectedFeeWei the fee the caller expects this call to charge: feeDue(listingId),
    ///        i.e. the listing fee for an opening fund and 0 for a top-up. A mismatch reverts,
    ///        so a fee change landing first can never take part of the escrow.
    function fund(uint256 listingId, uint256 expectedFeeWei) external payable nonReentrant {
        Listing storage l = _mustListing(listingId);
        require(msg.sender == l.maker, "not maker");
        ListingState s = l.state;
        require(s != ListingState.Closed, "not fundable");
        uint256 fee = s == ListingState.Listed ? listingFeeWei : 0;
        require(expectedFeeWei == fee, "fee changed");

        if (s == ListingState.Listed) {
            require(msg.value >= fee, "fee not paid");
            uint256 amount = msg.value - fee;
            uint256 escrow = l.escrowWei + amount;
            require(escrow >= l.awards[3], "escrow below top award");
            // LISTING_PERIOD is fixed and block.timestamp fits uint64 for billions of years.
            uint64 until = uint64(block.timestamp + LISTING_PERIOD);
            l.escrowWei = escrow;
            l.state = ListingState.Open;
            l.openedAt = uint64(block.timestamp);
            l.fundedUntil = until;
            _openedByHash[l.artifactHash].push(listingId);
            _accrueFee(listingId, fee);
            emit Funded(listingId, msg.sender, amount, escrow);
            emit Opened(listingId, l.artifactHash, escrow, until);
        } else {
            require(msg.value > 0, "no value");
            ClaimLogic.topUp(_claims, l, _owedClaims[listingId], withdrawable, listingId, msg.value, msg.sender);
        }
    }

    /// @notice Buy another LISTING_PERIOD for exactly the current listing fee. Extends
    ///         fundedUntil by LISTING_PERIOD, or, once it has lapsed, runs LISTING_PERIOD from
    ///         now (a lapsed gap is not bought). Escrow is untouched.
    function renew(uint256 listingId) external payable nonReentrant {
        Listing storage l = _mustListing(listingId);
        require(msg.sender == l.maker, "not maker");
        require(l.state == ListingState.Open || l.state == ListingState.Depleted, "not renewable");
        uint256 fee = listingFeeWei;
        require(msg.value == fee, "wrong fee");
        uint256 from = l.fundedUntil > block.timestamp ? l.fundedUntil : block.timestamp;
        // Each renewal is paid for and adds 30 days: uint64 seconds cannot be exhausted.
        uint64 until = uint64(from + LISTING_PERIOD);
        l.fundedUntil = until;
        _accrueFee(listingId, fee);
        emit Renewed(listingId, fee, until);
    }

    /// @notice Hold the listing: the maker's, once, on an Open or a Depleted listing. From this
    ///         block on it takes no commit (acceptsCommits is false) and takes late claims as a
    ///         Rolled listing does (lateClaim: judged, recorded under `later`, no award). The first
    ///         half of a roll forward (design §7.1): a fix must be public before its listing can
    ///         be validated, funded and named as the successor, and until rollForward the old
    ///         listing would take a claim of the bug the fix shows. Hold first, then publish.
    ///         Nothing else changes. Every pending claim keeps its fix window, its place in commit
    ///         order, its rounds, its dispute and appeal, and its award from the escrow; the maker
    ///         may still flag, release, dispute, top up and renew. No delay and no resume: a hold
    ///         ends in rollForward or in close, whose conditions are what they were. The state
    ///         stays Open or Depleted, and heldAt says since when.
    /// @dev Refused with "not maker" for anyone else, "not rollable" on a listing that is neither
    ///      Open nor Depleted (where rollForward is refused too), and "already held" on one its
    ///      maker has held (ClaimLogic.hold).
    function hold(uint256 listingId) external {
        ClaimLogic.hold(_mustListing(listingId), _heldAt, listingId);
    }

    /// @notice End the listing and withdraw its escrow to the maker. Refused while any claim is
    ///         pending or anything is owed to a hunter (decision D8); a pending late claim does
    ///         not count, as it is owed no award. The badge ends; the history stays, the listing
    ///         takes late claims from now on, and the maker may list the same hash again.
    function close(uint256 listingId) external nonReentrant {
        Listing storage l = _mustListing(listingId);
        require(msg.sender == l.maker, "not maker");
        require(l.state != ListingState.Closed, "already closed");
        require(l.pendingClaims == 0, "claims pending");
        require(l.owedWei == 0, "amount owed");

        address maker = l.maker;
        uint256 amount = l.escrowWei;
        l.state = ListingState.Closed;
        l.closedAt = uint64(block.timestamp);
        l.escrowWei = 0;
        delete activeListingOf[l.artifactHash][maker];

        emit Closed(listingId, maker, amount);
        _payOrCredit(maker, amount);
    }

    /// @notice Claim ETH credited to you on the pull-payment ledger (listing fees, or a payment
    ///         whose direct delivery failed). Pays msg.sender with full gas.
    function withdraw() external nonReentrant {
        uint256 amt = withdrawable[msg.sender];
        require(amt > 0, "nothing to withdraw");
        withdrawable[msg.sender] = 0;
        (bool ok,) = payable(msg.sender).call{value: amt}("");
        require(ok, "withdraw failed");
        emit Withdrawn(msg.sender, amt);
    }

    // ------------------------------------------------------------------
    //                    claim lifecycle up to the request
    // ------------------------------------------------------------------
    // The bodies are in ClaimLogic (a linked library, for the size limit); each wrapper does the
    // part that needs this contract's internals and documents the function.

    /// @notice Commit a claim: the two commitments, the bond and the prepay (erratum E5). Nothing
    ///         readable goes on-chain, so a maker who sees this transaction pending and lands a
    ///         close or rollForward first learns nothing and the commit reverts, PROVIDED the
    ///         ciphertext is not published yet: pin it only once the commit is mined, then
    ///         disclose within DISCLOSE_WINDOW. (A small raw IPFS file's CID follows from its
    ///         sha256, so a ciphertext pinned early could be fetched by its hash alone.)
    /// @param archiveHash      sha256 of the plaintext claim archive (design §8.5)
    /// @param ciphertextSha256 sha256 of that archive encrypted to the listing's disclosure key
    /// @dev msg.value must be at least bondWei plus the aggregator's live maxTotalFee for the
    ///      listing's (clamped) oracle fee, which the lens quotes as commitPrice; everything above
    ///      the bond is the prepay. The claim joins the tail of the listing's commit-order queue.
    function commit(uint256 listingId, bytes32 archiveHash, bytes32 ciphertextSha256)
        external payable nonReentrant returns (uint256 claimId)
    {
        require(acceptsCommits(listingId), "not accepting commits");
        require(isAllowed(listingId, msg.sender), "not allowed");
        claimId = ++claimCount;
        ClaimLogic.commit(
            _claims, _listings[listingId], _aggregatorOf[listingId], listingId, claimId, archiveHash, ciphertextSha256, msg.value, false,
            false
        );
    }

    /// @notice A late claim (design §13.2, decision D6): a finding on a version whose stake has
    ///         rolled forward or closed (a listing that opened: one closed unfunded never had a
    ///         stake), or whose maker has held it (hold: no award-bearing commit is taken there any
    ///         more), judged and recorded under the record's `later`, with no award. Commit-shaped, so everything after this call is a claim's: disclose within
    ///         DISCLOSE_WINDOW (erratum E5; pin the ciphertext only once this is mined), the
    ///         listing's fix window from the disclosure (the maker may flag or release), reveal
    ///         with the E1 line once every earlier claim on the listing has resolved, finalize,
    ///         a dispute if the maker wants one, settle: the bond back unless INVALID. Open to
    ///         every hunter (an ended or held stake's allowlist does not keep findings off its
    ///         record); a late claim never holds close() and never touches the escrow. On a held
    ///         listing it waits, in commit order, behind the claims committed before the hold.
    /// @dev msg.value as commit's: at least bondWei plus the live maxTotalFee (commitPrice).
    function lateClaim(uint256 listingId, bytes32 archiveHash, bytes32 ciphertextSha256)
        external payable nonReentrant returns (uint256 claimId)
    {
        Listing storage l = _mustListing(listingId);
        claimId = ++claimCount;
        ClaimLogic.commit(
            _claims, l, _aggregatorOf[listingId], listingId, claimId, archiveHash, ciphertextSha256, msg.value, true, _heldAt[listingId] != 0
        );
    }

    /// @notice Publish the encrypted archive's CID, within DISCLOSE_WINDOW of the commit
    ///         (erratum E5). The fix window and the disclosure grace run from now. A claim
    ///         disclosed after its listing rolled forward gets a full fix window of its own: the
    ///         maker had not seen it when they rolled.
    function disclose(uint256 claimId, string calldata ciphertextCid) external {
        Claim storage c = _mustClaim(claimId);
        require(_isValidCid(ciphertextCid), "bad ciphertextCid");
        ClaimLogic.disclose(c, _listings[c.listingId], claimId, ciphertextCid);
    }

    /// @notice The maker says the disclosed copy does not decrypt or does not match the archive
    ///         hash (design §14). Within disclosureGrace of the disclosure, once. A statement on
    ///         the record, not a verdict: the claim proceeds, and the arbiters' disclosure check
    ///         at reveal decides.
    function flagBadDisclosure(uint256 claimId) external {
        Claim storage c = _mustClaim(claimId);
        uint256 listingId = c.listingId;
        ClaimLogic.flagBadDisclosure(c, _listings[listingId], _flaggedClaims[listingId], claimId);
    }

    /// @notice The maker waives the rest of the fix window for a disclosed claim ("I believe
    ///         this is invalid, reveal now"): it is revealable at once, and the record says
    ///         released. Only inside the window, so the record never says released for a window
    ///         that had already ended.
    function release(uint256 claimId) external {
        Claim storage c = _mustClaim(claimId);
        ClaimLogic.release(c, _listings[c.listingId], claimId);
    }

    /// @notice Roll the stake forward to a fixed version (design §7.1): `successorListingId` is
    ///         the maker's own listing of it, already Open (listed and funded on its own). This
    ///         listing becomes Rolled: no new commits; every claim disclosed by now is revealable
    ///         at once (ClaimRules.revealableAt reads rolledAt, so no claim is touched here); an
    ///         undisclosed claim keeps its disclose deadline. The lineage links both ways. A held
    ///         listing rolls forward as any other (hold is the first half of this call).
    function rollForward(uint256 listingId, uint256 successorListingId) external {
        Listing storage l = _mustListing(listingId);
        require(msg.sender == l.maker, "not maker");
        require(l.state == ListingState.Open || l.state == ListingState.Depleted, "not rollable");
        Listing storage s = _mustListing(successorListingId);
        // Open and without a predecessor: never this listing, never one already in a lineage
        // as a successor, never a Rolled one, so the lineage has no cycles.
        require(
            successorListingId != listingId && s.maker == msg.sender && s.state == ListingState.Open
                && s.predecessor == 0,
            "bad successor"
        );
        l.state = ListingState.Rolled;
        l.successor = successorListingId;
        l.rolledAt = uint64(block.timestamp);
        s.predecessor = listingId;
        emit RolledForward(listingId, successorListingId, s.artifactHash);
    }

    /// @notice Reveal a claim and submit its evaluation request. The hunter's, once the fix
    ///         window has ended, every earlier claim on the listing is settled or expired, and
    ///         the reveal window (decision D5) is still open.
    /// @param bcid         the plaintext archive, pinned (its sha256 is archiveHash)
    /// @param contentKey   age's 16-byte file key
    /// @param ephemeralKey the 32-byte X25519 ephemeral secret
    /// @dev Payable (erratum E3): msg.value tops the prepay up to the live maxTotalFee (the lens
    ///      quotes it as revealTopUp); the whole prepay goes to the request and what the oracles
    ///      do not spend comes back through the wallet's ethOwed. The contract alone composes
    ///      the request (design §13.3, errata E1, E2): cids = [listingCid, bcid, up to
    ///      MAX_PRIOR_FINDINGS prior valid bcids], addendum = the E1 disclosure line. It goes out
    ///      through a fresh EvaluationWallet clone with exactly SUBMISSION_GAS, inside
    ///      try/catch: if the aggregator refuses it, the reveal stands, the claim is RoundFailed
    ///      and the prepay stays here for retrigger (or goes back at expiry). Too little gas
    ///      reverts the reveal instead.
    function reveal(uint256 claimId, string calldata bcid, bytes16 contentKey, bytes32 ephemeralKey)
        external payable nonReentrant
    {
        Claim storage c = _mustClaim(claimId);
        require(_isValidCid(bcid), "bad bcid");
        uint256 listingId = c.listingId;
        ClaimLogic.reveal(
            _claims, _listings[listingId], _validFindings[listingId], walletInfo, claimId, bcid, contentKey,
            ephemeralKey, msg.value, _aggregatorOf[listingId], address(walletImplementation)
        );
    }

    /// @notice Expire a claim nobody can advance any more. Anyone may call, so a claim no party
    ///         wants to end cannot hold the commit-order queue or close() forever; where the
    ///         money goes is fixed by the claim's record, never by the caller. Recorded on the
    ///         listing. Any prepay still held goes back to the hunter.
    ///         - Undisclosed (erratum E5): from DISCLOSE_WINDOW after the commit; bond to the
    ///           maker. Not held back by earlier claims, so an undisclosed claim never blocks the
    ///           queue for longer than the disclose window.
    ///         - Unrevealed (design decision 15, decision D5): from revealWindow after the reveal
    ///           clock started, which is max(revealableAt, when every earlier claim resolved);
    ///           bond to the maker. Reverts while an earlier claim is unresolved, so a claim never
    ///           expires while commit order forbids its reveal.
    ///         - A failed round (erratum E6): from revealWindow after the claim first entered
    ///           RoundFailed, when the hunter can no longer retrigger. The bond follows the
    ///           rounds: to the maker if some round's jury answered with a result that is no
    ///           verdict (RoundsFailed); back to the hunter if every round that ran ended at the
    ///           aggregator with no result (RoundsUnanswered: never drawn or cancelled, beacon
    ///           quorum missed, pool shortage, too few commits or reveals, never promoted: none
    ///           of it the hunter's doing, and on the v2 aggregator a jury that does not commit is
    ///           indistinguishable from one that abstains), or if the aggregator refused every
    ///           attempt (SubmissionsRefused).
    function expire(uint256 claimId) external nonReentrant {
        Claim storage c = _mustClaim(claimId);
        (address bondTo, uint256 bond, uint256 prepay) = ClaimLogic.expire(_claims, _listings[c.listingId], claimId);
        _payOrCredit(bondTo, bond);
        _payOrCredit(c.hunter, prepay);
    }

    /// @notice Re-trigger a claim's failed round (design §12, erratum E6): the hunter's, while
    ///         the claim is RoundFailed and before revealWindow has passed since it FIRST failed
    ///         (a re-triggered round that fails again does not extend the window, so a failed
    ///         claim holds the queue for at most revealWindow plus one round). Failed means: a
    ///         round the arbiters ran that settled no verdict, a completed result that is no
    ///         verdict, or a submission the aggregator refused.
    ///         ONCE after a round that ran ("already retriggered" after that; the lens's
    ///         claimRetriggered): the hunter pins the claim and its ciphertext, a jury that cannot
    ///         fetch them does not commit, and such a round costs only its base fees, so without
    ///         the cap each re-trigger was another jury to choose from (review 2026-11-27, item
    ///         2). A claim gets at most two juries. A refused submission drew no jury and may be
    ///         sent again inside the window. Once the re-trigger is spent and its round has
    ///         failed too, anyone may expire the claim at once.
    /// @dev Payable (erratum E3): msg.value tops the held prepay up to the live maxTotalFee (the
    ///      lens quotes it as retriggerTopUp). After a round that ran its prepay was spent, so a
    ///      fresh one is due in full; after a refused submission the held prepay goes into the new
    ///      request. The request is the reveal's (same cids and disclosure line), sent as reveal
    ///      sends it: a fresh EvaluationWallet clone, exactly SUBMISSION_GAS, try/catch (refused
    ///      again: the claim stays RoundFailed and holds the prepay).
    ///      Erratum E7: it also re-triggers, ONCE, the hunter's appeal whose round settled no
    ///      verdict (the claim Judged, its dispute NoVerdict of the Appeal kind), before
    ///      revealWindow has passed since that round ended (disputeEndedAt; the lens's
    ///      retriggerDeadline). The failed round's prepay was spent, so msg.value is a fresh one
    ///      in full, at least the live dispute fee (the lens's retriggerTopUp quotes disputeFee),
    ///      all of it through a fresh EvaluationWallet clone whose funder is the hunter. The
    ///      request is the appeal's, sent as appeal sends it, not caught: a refusal reverts,
    ///      nothing is recorded and the re-trigger stays available inside its window.
    function retrigger(uint256 claimId) external payable nonReentrant {
        Claim storage c = _mustClaim(claimId);
        uint256 listingId = c.listingId;
        ClaimLogic.retrigger(
            _claims, _listings[listingId], _validFindings[listingId], walletInfo, claimId, msg.value, _aggregatorOf[listingId],
            address(walletImplementation)
        );
    }

    /// @notice The maker disputes a valid verdict (design §13.2): once per claim, while it is
    ///         Judged with an outcome LOW..CRITICAL, before disputeWindow has passed since
    ///         judgedAt. The dispute panel re-judges it; the second finalize is final. Never a
    ///         valid outcome an appeal produced (erratum E7): one dispute-panel verdict per claim.
    /// @param statementCid the maker's statement, pinned (erratum E2: at most 4 KB, never inline);
    ///        the request names it in the addendum's second line, "verdikta-dispute: <cid>"
    /// @dev Payable: msg.value must be at least the live maxTotalFee for the listing's (clamped)
    ///      disputeMaxOracleFee (the lens quotes it as disputeFee) and all of it funds the
    ///      request through a fresh EvaluationWallet clone whose funder is the maker; what the
    ///      oracles do not spend comes back to the maker. The request: cids = [disputeCid, the
    ///      claim's bcid, the prior valid findings the claim's own round carried], addendum = the
    ///      E1 disclosure line (the arbiters re-run the disclosure gate), LF, the dispute line.
    ///      It is sent with exactly SUBMISSION_GAS, not caught: a submission the aggregator
    ///      refuses reverts the dispute, so nothing is recorded and the maker may try again
    ///      inside the window, and too little gas reverts it too.
    function dispute(uint256 claimId, string calldata statementCid) external payable nonReentrant {
        Claim storage c = _mustClaim(claimId);
        require(_isValidCid(statementCid), "bad statementCid");
        uint256 listingId = c.listingId;
        ClaimLogic.dispute(
            _claims, _listings[listingId], _validFindings[listingId], walletInfo, claimId, statementCid, msg.value,
            _aggregatorOf[listingId], address(walletImplementation)
        );
    }

    /// @notice The hunter appeals the INVALID its claim round settled (erratum E7): once, to the
    ///         dispute panel, while the claim is Judged INVALID with no dispute-panel round yet
    ///         (dispute None: never an INVALID a maker's dispute or a confirmation produced), before
    ///         judgedAt + disputeWindow (the lens's appealDeadline). Late claims may appeal. The
    ///         second finalize is final: held, the bond goes to the maker unless the panel's vector
    ///         is a narrow INVALID (erratum E8); overturned, the panel's outcome settles at once and
    ///         a counted class pays its award with no confirmation (E9). A round with no verdict
    ///         may be re-triggered once (retrigger). No statement: the panel reads the claim as it
    ///         was revealed, and its report.md is the hunter's argument (owner, 2026-11-10).
    /// @dev Payable: msg.value must be at least the live dispute fee (the lens's disputeFee) and
    ///      all of it funds the request through a fresh EvaluationWallet clone whose funder is
    ///      the hunter: the hunter bears the round's spent prepay whatever the result, and its
    ///      unspent part comes back to the hunter at finalize (or recoverLeftoverEth). Nothing
    ///      comes from the escrow or the bond. The request is the dispute's without the dispute
    ///      line: cids = [disputeCid, the claim's bcid, the prior findings its round carried],
    ///      addendum = the E1 line. Exactly SUBMISSION_GAS, not caught: a refusal reverts the
    ///      appeal, nothing is recorded and the hunter may try again inside the window.
    ///      Judged -> Disputed, of the Appeal kind.
    function appeal(uint256 claimId) external payable nonReentrant {
        Claim storage c = _mustClaim(claimId);
        uint256 listingId = c.listingId;
        ClaimLogic.appeal(
            _claims, _listings[listingId], _validFindings[listingId], walletInfo, claimId, msg.value, _aggregatorOf[listingId],
            address(walletImplementation)
        );
    }

    /// @notice Start a claim's confirmation (erratum E9; anyone may call, the site's keeper does):
    ///         the dispute panel re-judges a claim round's verdict whose table award is above the
    ///         listing's confirmAboveWei. For a Judged claim, not late, with no dispute-panel
    ///         verdict (undisputed, or its maker's dispute or an earlier confirmation settled
    ///         none), from judgedAt + disputeWindow until the confirmation deadline, judgedAt +
    ///         disputeWindow + revealWindow (the lens's confirmWindow). A maker's dispute inside
    ///         the dispute window is the confirmation, so none starts before the window ends.
    /// @dev The prepay is the live dispute fee (the lens's disputeFee), out of escrowWei into a
    ///      fresh EvaluationWallet clone whose funder is this contract; refused while anything is
    ///      owed on the listing (the escrow is then empty: owed awards come first) or when the
    ///      escrow holds less than the fee. It may leave an Open listing below the top award:
    ///      Depleted, as after a payout. The request is the dispute's without the dispute line:
    ///      cids = [disputeCid, the claim's bcid, the prior findings its round carried], addendum
    ///      = the E1 line, sent with exactly SUBMISSION_GAS and not caught, so a refusal reverts
    ///      and changes nothing. Judged -> Disputed, of the Confirmation kind; the second finalize
    ///      reads it, and its unspent prepay goes back as a top-up would.
    function confirm(uint256 claimId) external nonReentrant {
        Claim storage c = _mustClaim(claimId);
        uint256 listingId = c.listingId;
        ClaimLogic.confirm(
            _claims, _listings[listingId], _validFindings[listingId], walletInfo, claimId, _aggregatorOf[listingId],
            address(walletImplementation)
        );
    }

    // ------------------------------------------------------------------
    //                    judgement and settlement (P2c)
    // ------------------------------------------------------------------

    /// @notice Draw the jury of a claim's open round on the v2 aggregator (its claim round while
    ///         Revealed, its dispute-panel round while Disputed). Anyone may call; the site's
    ///         keeper does. It calls the round's EvaluationWallet, the round's requester, so the
    ///         draw reward (2 x the clamped fee; the requester's alone for 30 s after the request,
    ///         or after the beacon quorum, anyone's after) is credited to the wallet and comes back
    ///         to the round's funder with its leftover. The aggregator decides when: from block
    ///         B+2, within a day of the request (after that the round can only be cancelled, its
    ///         whole prepay to the arbiter pool, and finalize reads it as failed); with beacons the
    ///         first call starts the beacon stage and a second draws. Its revert is passed on.
    function drawJury(uint256 claimId) external nonReentrant {
        ClaimLogic.drawJury(_mustClaim(claimId));
    }

    /// @notice Read a Revealed or Disputed claim's open round from the aggregator (erratum E4: it
    ///         never calls back) and judge it. Anyone may call; the site's keeper does. Reverts
    ///         "evaluation not ready" while the round is open; otherwise never fails on the
    ///         round's content. It first tries the aggregator's settle (a drawn round past its
    ///         deadline fails) and cancelUnsealed (a round that can never be drawn), so a dead
    ///         round needs no other call. A claim round: a verdict makes the claim Judged (outcome
    ///         by ClaimRules.judge; the dispute window starts), a round over without one (failed
    ///         or cancelled at the aggregator, or a result of the wrong length or sum: a
    ///         one-number answer is no verdict) makes it RoundFailed. A dispute-panel round
    ///         (the maker's dispute, a confirmation or the hunter's appeal; the second finalize,
    ///         final): a verdict replaces the first (Held or Overturned) and the claim settles at
    ///         once; none leaves the first standing (NoVerdict), and a claim above the listing's
    ///         size then still awaits its confirmation (erratum E9), an appeal its one re-trigger
    ///         (erratum E7). Then the round's unspent prepay goes to its wallet's funder: the
    ///         hunter (a claim round or an appeal), the maker, or, for a confirmation, the listing
    ///         as a top-up would (owed awards first, then the escrow).
    function finalize(uint256 claimId) external nonReentrant {
        Claim storage c = _mustClaim(claimId);
        uint256 listingId = c.listingId;
        (address payee, uint256 refunded) = ClaimLogic.finalize(
            _claims, _listings[listingId], _owedClaims[listingId], withdrawable, claimId, _aggregatorOf[listingId]
        );
        _payOrCredit(payee, refunded);
    }

    /// @notice Settle a judged claim and move its funds (design §8.7, §13.2; ClaimLogic.settle).
    ///         Anyone may call. DUPLICATE (bond back) at once; a valid outcome after the dispute
    ///         window, or at once once a dispute of it ended (the second finalize is final): bond
    ///         back plus the award at or above lowestClassCounted, from the escrow, any shortfall
    ///         owed. INVALID (bond to the maker, or back when narrow, erratum E8): a claim round's
    ///         after the appeal window (judgedAt + disputeWindow), one whose appeal settled no
    ///         verdict after its re-trigger window, and at once after an appeal's verdict or its
    ///         re-triggered round (erratum E7); the hunter may settle it at any time, which waives
    ///         the appeal or the re-trigger. A claim round's award above the listing's
    ///         confirmAboveWei (erratum E9) waits for a dispute-panel verdict, or for the
    ///         confirmation deadline with no round open. The claim leaves the commit-order queue,
    ///         so the next claim may reveal.
    function settle(uint256 claimId) external nonReentrant {
        Claim storage c = _mustClaim(claimId);
        uint256 listingId = c.listingId;
        (address payee, uint256 amount) = ClaimLogic.settle(
            _claims, _listings[listingId], _validFindings[listingId], _owedClaims[listingId], claimId
        );
        _payOrCredit(payee, amount);
    }

    /// @notice Retry the recovery of a wallet's unspent prepay and pay it to the wallet's funder
    ///         (walletInfo: the hunter for a claim round or an appeal, the maker for a dispute). Anyone may
    ///         call. As BountyEscrow.recoverLeftoverEth: for a round that is over (refused while
    ///         the round is open, when the prepay is still reserved at the aggregator); the
    ///         wallet's refundLeftoverEth is idempotent, so this also recovers ETH that reaches
    ///         a wallet after its round; full gas, and the wallet's or aggregator's revert is not
    ///         swallowed, so a caller sees why a retry failed. A confirmation's wallet (funded by
    ///         this contract, erratum E9) goes back as a top-up of its listing: owed awards first
    ///         in commit order, then escrowWei; to the maker's pull balance once it has closed.
    function recoverLeftoverEth(address wallet) external nonReentrant {
        (address funder, uint256 amount) =
            ClaimLogic.recoverLeftover(_claims, _listings, _owedClaims, withdrawable, walletInfo, wallet);
        _payOrCredit(funder, amount);
    }

    // ------------------------------------------------------------------
    //     owner: the listing fee, its recipient, the floor and the size
    // ------------------------------------------------------------------

    /// @notice Set the listing fee charged by the next opening fund() and renew().
    function setListingFee(uint256 newFeeWei) external onlyOwner {
        emit ListingFeeSet(listingFeeWei, newFeeWei);
        listingFeeWei = newFeeWei;
    }

    /// @notice Set where the next listing fees accrue. Balances already accrued stay with
    ///         their recipient.
    function setFeeRecipient(address newRecipient) external onlyOwner {
        require(newRecipient != address(0) && newRecipient != address(this), "bad fee recipient");
        emit FeeRecipientSet(feeRecipient, newRecipient);
        feeRecipient = newRecipient;
    }

    /// @notice Set the narrow-INVALID floor (erratum E8) the next list() copies, from
    ///         MIN_NARROW_INVALID_FLOOR to THRESHOLD (the empty band). Live listings and their
    ///         pending claims keep their own.
    function setNarrowInvalidFloor(uint256 newFloor) external onlyOwner {
        require(newFloor >= MIN_NARROW_INVALID_FLOOR && newFloor <= THRESHOLD, "floor out of bounds");
        emit NarrowInvalidFloorSet(narrowInvalidFloor, newFloor);
        narrowInvalidFloor = newFloor;
    }

    /// @notice Set the confirmation size (erratum E9) the next list() copies, any amount in wei
    ///         (the award table's unit: the contract has no price feed). Live listings and their
    ///         pending claims keep their own.
    function setConfirmAboveWei(uint256 newWei) external onlyOwner {
        emit ConfirmAboveWeiSet(confirmAboveWei, newWei);
        confirmAboveWei = newWei;
    }

    // ------------------------------------------------------------------
    //                               views
    // ------------------------------------------------------------------

    function getListing(uint256 listingId) external view returns (Listing memory) {
        return _mustListing(listingId);
    }

    /// @notice A claim as stored. Its state as of now (Revealable included) and its deadlines
    ///         are the lens's claimState and claimTimes.
    function getClaim(uint256 claimId) external view returns (Claim memory) {
        return _mustClaim(claimId);
    }

    /// @notice The claims judged valid on a listing, in settlement order: the findings it
    ///         publishes. The most recent MAX_PRIOR_FINDINGS ride along in each later request.
    function validFindings(uint256 listingId) external view returns (uint256[] memory) {
        _mustListing(listingId);
        return _validFindings[listingId];
    }

    /// @notice Every listing of an artifact hash, in listing order. listingsByHashPage pages it.
    /// @dev listingCountByHash, isLapsed and feeDue are the lens's (moved there for EIP-170 when the
    ///      maker's hold came in; same answers, same ABI at this address).
    function listingsByHash(bytes32 artifactHash) external view returns (uint256[] memory) {
        return _listingsByHash[artifactHash];
    }

    function listingsByHashPage(bytes32 artifactHash, uint256 offset, uint256 limit)
        external view returns (uint256[] memory page)
    {
        uint256[] storage all = _listingsByHash[artifactHash];
        uint256 n = all.length;
        if (offset >= n) return new uint256[](0);
        uint256 end = n - offset < limit ? n : offset + limit;
        page = new uint256[](end - offset);
        for (uint256 i = offset; i < end; ) {
            page[i - offset] = all[i];
            unchecked { ++i; }
        }
    }

    /// @notice Whether a new claim may be committed now: Open (not Listed, Depleted, Rolled or
    ///         Closed), escrow at least the top award, the listing period not lapsed, and not
    ///         held by its maker (hold). A lapsed or a held listing stays Open for its pending
    ///         claims but takes no new ones.
    function acceptsCommits(uint256 listingId) public view returns (bool) {
        Listing storage l = _mustListing(listingId);
        return l.state == ListingState.Open
            && block.timestamp < l.fundedUntil
            && l.escrowWei >= l.awards[3]
            && _heldAt[listingId] == 0;
    }

    /// @notice Since when the listing is on hold: the time its maker held it (hold), while it is
    ///         Open or Depleted. 0 when it is not on hold: never held, or the hold has ended in a
    ///         roll forward or a close (rolledAt or closedAt says when; Held, in the log, keeps
    ///         the hold's time). So a listing is on hold exactly while this is non-zero: it takes
    ///         no commit and takes late claims. 0 for an id that is no listing: it never reverts.
    function heldAt(uint256 listingId) external view returns (uint64) {
        ListingState s = _listings[listingId].state;
        return s == ListingState.Open || s == ListingState.Depleted ? _heldAt[listingId] : 0;
    }

    /// @notice Whether `hunter` may commit to the listing: everyone when the allowlist is empty.
    function isAllowed(uint256 listingId, address hunter) public view returns (bool) {
        Listing storage l = _mustListing(listingId);
        return l.allowlist.length == 0 || _allowed[listingId][hunter];
    }

    /// @notice The record key of an artifact (design §13.1):
    ///         Repo:     keccak256(abi.encode(uint8(kind), repo, baseCommit))
    ///         Contract: keccak256(abi.encode(uint8(kind), repo, baseCommit, uint64 chainId, address))
    ///         Repo ignores chainId and addr (list() requires them to be zero).
    function artifactHashOf(Artifact calldata a) public pure returns (bytes32) {
        if (a.kind == ArtifactKind.Repo) {
            return keccak256(abi.encode(a.kind, a.repo, a.baseCommit));
        }
        return keccak256(abi.encode(a.kind, a.repo, a.baseCommit, a.chainId, a.addr));
    }

    /// @notice The record of an artifact hash, ABI-encoded as one Record (see the type). Read it
    ///         through the lens's recordByHash(artifactHash) or recordPage(...), which decode it;
    ///         this is their plumbing. Pages: the listings [listingOffset, listingOffset +
    ///         listingLimit) of the hash's opened listings, and of each item list the entries
    ///         [itemOffset, itemOffset + itemLimit) of its concatenation over those listings.
    function recordData(
        bytes32 artifactHash,
        uint256 listingOffset,
        uint256 listingLimit,
        uint256 itemOffset,
        uint256 itemLimit
    ) external view returns (bytes memory) {
        return RecordLogic.record(
            _listings, _claims, _validFindings, _flaggedClaims, _openedByHash[artifactHash], artifactHash,
            [listingOffset, listingLimit, itemOffset, itemLimit]
        );
    }

    // ------------------------------------------------------------------
    //                             internals
    // ------------------------------------------------------------------

    function _mustListing(uint256 listingId) internal view returns (Listing storage) {
        require(listingId != 0 && listingId <= listingCount, "bad listingId");
        return _listings[listingId];
    }

    function _mustClaim(uint256 claimId) internal view returns (Claim storage) {
        require(claimId != 0 && claimId <= claimCount, "bad claimId");
        return _claims[claimId];
    }

    /// @dev Credit a listing fee to the CURRENT fee recipient's pull balance. Never escrow.
    function _accrueFee(uint256 listingId, uint256 fee) internal {
        if (fee == 0) return;
        address recipient = feeRecipient;
        withdrawable[recipient] += fee;
        emit ListingFeeAccrued(listingId, recipient, fee);
    }

    /// @dev Try to send `amount` to `to` with at most PAYOUT_GAS_LIMIT gas. If the direct send
    ///      fails (a contract that rejects ETH, or one that needs or burns more gas than the
    ///      cap), credit it to the pull ledger instead of reverting, so a hostile or incompatible
    ///      recipient can never block a close-out, payout or refund, nor dictate how much gas the
    ///      caller must bring. Callers update all state first (checks-effects-interactions).
    function _payOrCredit(address to, uint256 amount) internal {
        if (amount == 0) return;
        (bool ok,) = payable(to).call{value: amount, gas: PAYOUT_GAS_LIMIT}("");
        if (!ok) {
            withdrawable[to] += amount;
            emit PaymentDeferred(to, amount);
        }
    }

    /// @dev Validates the artifact's identity and returns its hash.
    function _checkedArtifactHash(Artifact calldata a) private pure returns (bytes32) {
        require(_isValidRepo(a.repo), "bad repo");
        require(_isValidCommit(a.baseCommit), "bad baseCommit");
        if (a.kind == ArtifactKind.Repo) {
            require(a.chainId == 0 && a.addr == address(0), "repo artifact has a deployment");
        } else {
            require(a.chainId != 0 && a.addr != address(0), "contract artifact needs a deployment");
        }
        return artifactHashOf(a);
    }

    /// @dev Awards never decrease with severity, and the counted class (hence, by monotonicity,
    ///      every class above it) pays more than zero.
    function _checkAwards(uint256[4] calldata awards, Outcome lowest) private pure {
        require(awards[0] <= awards[1] && awards[1] <= awards[2] && awards[2] <= awards[3], "awards decrease");
        require(lowest >= Outcome.LOW, "bad lowestClassCounted");
        require(awards[uint8(lowest) - uint8(Outcome.LOW)] > 0, "counted class pays nothing");
    }

    /// @dev Decision D8's bounds, plus MAX_WINDOW on the reveal and dispute windows.
    function _checkWindows(uint32 fixWindow, uint32 disputeWindow, uint32 disclosureGrace, uint32 revealWindow)
        private pure
    {
        require(fixWindow <= MAX_FIX_WINDOW, "fix window too long");
        require(disclosureGrace <= fixWindow, "grace exceeds fix window");
        require(disputeWindow >= MIN_DISPUTE_WINDOW, "dispute window too short");
        require(disputeWindow <= MAX_WINDOW, "dispute window too long");
        require(revealWindow >= MIN_REVEAL_WINDOW, "reveal window too short");
        require(revealWindow <= MAX_WINDOW, "reveal window too long");
    }

    /// @dev Non-zero and strictly ascending: a canonical set with no duplicates, checked in one pass.
    function _checkKnownIssues(bytes32[] calldata ids) private pure {
        require(ids.length <= MAX_KNOWN_ISSUES, "too many known issues");
        bytes32 prev;
        for (uint256 i = 0; i < ids.length; ) {
            require(ids[i] > prev, "bad knownIssueIds");
            prev = ids[i];
            unchecked { ++i; }
        }
    }

    /// @dev Shape check for an IPFS CID string, as BountyEscrow's: CIDv0 (46 base58 chars) or
    ///      base32 CIDv1, i.e. alphanumeric of a plausible length. The aggregator serializes a
    ///      request as "1:<cid0>,<cid1>:<addendum>", so a ',' or ':' inside a stored CID would
    ///      smuggle archives or an addendum into every evaluation of the listing.
    function _isValidCid(string calldata cid) internal pure returns (bool) {
        bytes calldata b = bytes(cid);
        uint256 len = b.length;
        if (len < MIN_CID_LENGTH || len > MAX_CID_LENGTH) return false;
        for (uint256 i = 0; i < len; ) {
            uint8 c = uint8(b[i]);
            unchecked {
                // 0-9: c-0x30 < 10; A-Z / a-z: fold case with |0x20, then (c|0x20)-0x61 < 26.
                bool ok = (c - 0x30 < 10) || ((c | 0x20) - 0x61 < 26);
                if (!ok) return false;
                ++i;
            }
        }
        return true;
    }

    /// @dev "https://" followed by at least one printable, non-space ASCII byte; at most
    ///      MAX_REPO_LENGTH bytes. Keeps the record key's preimage readable and unambiguous.
    function _isValidRepo(string calldata repo) private pure returns (bool) {
        bytes calldata b = bytes(repo);
        uint256 len = b.length;
        if (len <= 8 || len > MAX_REPO_LENGTH) return false;
        if (bytes8(b[0:8]) != bytes8("https://")) return false;
        for (uint256 i = 8; i < len; ) {
            uint8 c = uint8(b[i]);
            if (c < 0x21 || c > 0x7e) return false;
            unchecked { ++i; }
        }
        return true;
    }

    /// @dev A full commit hash in lowercase hex: 40 characters (SHA-1) or 64 (SHA-256). One
    ///      spelling per commit, so one commit has one record key.
    function _isValidCommit(string calldata hexHash) private pure returns (bool) {
        bytes calldata b = bytes(hexHash);
        uint256 len = b.length;
        if (len != 40 && len != 64) return false;
        for (uint256 i = 0; i < len; ) {
            uint8 c = uint8(b[i]);
            unchecked {
                // 0-9: c-0x30 < 10; a-f: c-0x61 < 6 (wrap-around rejects everything else)
                if (!((c - 0x30 < 10) || (c - 0x61 < 6))) return false;
                ++i;
            }
        }
        return true;
    }

    // ------------------------------------------------------------------
    //                    read-only extension (the lens)
    // ------------------------------------------------------------------

    /// @dev As BountyEscrow's: any selector this contract does not implement is answered by the
    ///      lens AT THIS ADDRESS, so callers keep one address and one merged ABI. A STATICCALL
    ///      into lensDelegate(), which delegatecalls the lens; the static frame makes the EVM
    ///      reject any state change inside the lens, so this is never a write path. Return and
    ///      revert data are copied back verbatim. Not a proxy: `lens` is an immutable with no
    ///      setter. Non-payable: ETH with calldata is refused here, plain ETH by receive().
    fallback() external {
        (bool ok, bytes memory ret) = address(this).staticcall(
            abi.encodeWithSelector(this.lensDelegate.selector, msg.data)
        );
        // memory-safe: only reads `ret` (Solidity-allocated) and terminates.
        assembly ("memory-safe") {
            let p := add(ret, 32)
            let n := mload(ret)
            if iszero(ok) { revert(p, n) }
            return(p, n)
        }
    }

    /// @notice Plumbing for the fallback, not for external use: reverts "self only" for every
    ///         caller but this contract, and is reached only inside a static frame, so despite
    ///         its non-view signature it cannot change state.
    function lensDelegate(bytes calldata data) external {
        require(msg.sender == address(this), "self only");
        address target = address(lens);
        // memory-safe: scratch at the free memory pointer, and the block terminates.
        assembly ("memory-safe") {
            let p := mload(0x40)
            calldatacopy(p, data.offset, data.length)
            let ok := delegatecall(gas(), target, p, data.length, 0, 0)
            returndatacopy(p, 0, returndatasize())
            if iszero(ok) { revert(p, returndatasize()) }
            return(p, returndatasize())
        }
    }

    /// @notice Plain ETH is refused, except a refund from an EvaluationWallet clone (see
    ///         walletCodehash), which arrives only while this contract recovers it and routes it.
    ///         Every wei here is then escrow, a held bond or prepay, or a pull balance.
    receive() external payable {
        require(msg.sender.codehash == walletCodehash, "plain ETH refused");
    }
}

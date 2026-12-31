# Verdikta stake attestation

A maker stakes funds behind one version of their code. A hunter who proves a bug
in it with a runnable test discloses the proof to the maker first, encrypted;
after the fix window the Verdikta arbiter network runs the proof in a sandbox
and judges it, and a valid finding is paid from the stake. Every listing, claim
and verdict is on-chain, so the record of a version is public. The MVP covers
Solidity on the Foundry image only.

Design: verdikta-arbiter
[`docs/development/stake-attestation-design.md`](https://github.com/verdikta/verdikta-arbiter/blob/main/docs/development/stake-attestation-design.md).
Build plan: [`docs/BUILD_PLAN.md`](docs/BUILD_PLAN.md), the graph of one-PR nodes
this application is built from; its errata, assumptions and decisions override
the design where they differ.

**Status:** a local end-to-end round runs every piece below together (see "The local round"). Scaffold, plus the contract's listing half, its claim lifecycle and
settlement: finalize by polling the aggregator, the six-outcome rule, payouts,
depletion and owed awards; the environment builder; the server's listing
flow, indexer, keeper, feed, record mirror and badge; and the client: the maker
flows (listing, the disclosure key, decrypt-and-check, the baseline scan, release,
hold, roll forward, dispute, top-up, renew, close, withdraw), the record page with its badge, and the feed.

**The project decides who may stake on it.** Every listing needs the project's
proof, with no allowlist and no exception, Verdikta included: a file in the
repository at the listed commit names the staker's wallet, which may be a
sponsor's, and a deployed contract also needs a signature from its deployer or
owner. The builder refuses without it, nothing is signed, and the site counts a
listing only with a builder's signature and that proof
([`docs/control-proof.md`](docs/control-proof.md)). This protects a project's name
and record, not its code: anyone can still stake on a fork or a copy and read
findings that also apply upstream. The packages below build
and test; the rest of the site's flows and the hunter commands arrive with the
nodes named in the plan.

## A separate site

This is its own application, with its own API and contract (design §20, decision 18), served
from its own origin, https://verifiers.verdikta.org (owner, 2026-11-11). It shares the Verdikta
aggregator, the code ClassIDs and the arbiter network with the bounty program, and may use library code from
`example-bounty-program/` as a dependency, but never adds routes or flows to
bounties.verdikta.org. `BountyEscrow` is untouched. A test in
`shared/test/repo/scope.test.js` fails a change that edits files outside this
folder and its workflow, or touches `BountyEscrow.sol`; a change that genuinely
needs another path adds it to that test's allowlist, where review sees it.

## Wording rule

The record is a statement of what was staked and what the arbiters found, not a
guarantee. Two words are therefore never used for a listing, record, badge or
anything else here: the past participle of *certify* and the noun formed from
it. That holds for source, comments, UI strings, docs, tests and commit
messages. Say *staked*, *judged*, *attestation*, or "no finding at or above
HIGH while staked".

The two words exist in one place only, assembled from parts in
[`shared/src/forbiddenWords.js`](shared/src/forbiddenWords.js). CI runs
`shared/bin/check-forbidden-words.js` over this folder and its workflow and
fails on any match, in any case and inside longer words. Tests that need a
sample build it from the helper's output instead of spelling it. To check
locally:

```bash
node stake-attestation/shared/bin/check-forbidden-words.js stake-attestation .github/workflows/stake-attestation.yml
```

## Layout

| Folder | What | Test |
|---|---|---|
| `onchain/` | Hardhat (solc 0.8.23, gas reporter, solidity-coverage, contract sizer), `StakeAttestation` (listings, P2a; claims up to the request, P2b; finalize and settlement, P2c; disputes and failed rounds, P2d; late claims and the record, P2e; the narrow INVALID and the confirmation, P17; the hunter's appeal, P16) with its linked libraries `ClaimLogic` and `RecordLogic`, `StakeAttestationLens` and `EvaluationWallet`, the `IVerdiktaAggregator` interface, the mock aggregator and the deploy scripts. `onchain/foundry/` and the root `foundry.toml`: the same contracts built with Foundry, for a listing of this repository (P48; "The Foundry build"). | `npx hardhat test`, `npm run coverage:check`, `npx hardhat size-contracts`; `forge build && forge test` at the repository root |
| `server/` | Express API, port 5009: the listing flow (P4a) runs the builder, builds the listing and dispute archives, pins them and returns the arguments of `list()`; the baseline scan between listing and open, its findings served to the maker's wallet only (P4b2); the indexer, keeper, listing feed, record mirror, labels and badge (P4b1) over one deployment; the project's proof, refused listing attempts counted by reason, what counts on the record, the fork label (P8, P9). | `npm test`, `npm run test:builder`, `npm run abi` |
| `client/` | Vite + React site, port 5176: the maker's listing flow, the disclosure key made in the browser, and decrypt-and-check (P6a); the record page, the badge embed, the feed, the maker's release, roll forward and dispute, pending evaluations watched, the baseline scan read (P6b); a top-up, renew, close and withdraw on a listing's page. | `npm test`, `npx playwright test` |
| `tool/` | `verdikta-attest`, the hunter's CLI and the library it wraps (P5): `check`, `commit`, `reveal`, `status`, `claim`, and `appeal` (P18); and a maker's first verbs under `maker` (P50): `keygen`, `request`. See "The hunter tool". | `npm test` |
| `shared/` | Code shared by the packages (the banned-words helper, the rules of the project's proof, the warning every listing page carries, "did the builder sign this listing") and the app's repository checks. | `npm test` |
| `builder/` | `verdikta-build-env`, the environment builder (P3a): builds and pushes a listing's env image, checks a contract's verified source, validates the listing on the arbiters' code-runner and signs `attestation.json`; the baseline scan, for the maker only (P3b); `verdikta-control-check`, what git says about a listing's repository (P8); the listing's proof, refused before anything is built (P9). The reusable workflow that runs it is `.github/workflows/stake-attestation-builder.yml`. | `npm test`, `npm run test:docker` |
| `e2e/` | The scripted local end-to-end round (P7): every piece together, with nothing live. See "The local round". | `npm test`, `npm run round` |
| `deploy/` | The site's deploy kit (P23): the nginx site config and its headers file, the server's systemd unit and environment template, the client's build environment, the scan's builder config and its limits check. Files, not a package. See "Running the site". | `shared/test/repo/deploy.test.js`, `server/test/deployEnv.test.js`, `server/test/deployRoutes.test.js`, `builder/test/unit/deployKit.test.js`, `npm run test:e2e:csp` in `client/`, `npm run smoke` in `onchain/` |
| `docs/` | `BUILD_PLAN.md`, `control-proof.md` (the project's proof: what a listing needs, every refusal, what counts). | |

Ports 5009 and 5176 are the next free ones after the apps in the repository's
`ports.txt`.

## Development

Node 22 (`.nvmrc`; the packages also run on Node 20). Each package installs on
its own:

```bash
cd stake-attestation/onchain && npm ci && npx hardhat test   # the full suite, about half an hour
cd stake-attestation/onchain && npm run test:quick           # about 2 minutes: everything but the three long files (below)
cd stake-attestation/server && npm ci && npm test
cd stake-attestation/client && npm ci && npm test && npx playwright install chromium && npx playwright test
cd stake-attestation/tool && npm ci && npm test
cd stake-attestation/shared && npm ci && npm test
cd stake-attestation/builder && npm ci && npm test && npm run test:docker
cd stake-attestation/e2e && npm ci && npm test
```

`npm run test:quick` in `onchain/` (`scripts/test-quick.js`) is for everyday use: every test file
except the random-sequence funds-conservation check (`StakeAttestation.invariant.test.js`, most of
the full run), the differential check against `@verdikta/common` and the launch smoke test; a new
test file is in it unless the script names it. `npm run test:quick -- claims hold` runs only the
quick files whose names contain those words. Run the full suite (`npm test`) periodically, before a
review package, and always before a deployment.

`npm run gas` in `onchain/` prints the gas report, `npm run coverage` runs
solidity-coverage, `npm run coverage:check` runs it and fails below 95% line
coverage on any production contract, and `npx hardhat size-contracts` prints
the bytecode sizes and fails above EIP-170's 24 KiB. The client's Playwright tests build the client and serve it
with `vite preview` in front of a local stack (see "The client"); they install the server's
dependencies if `server/node_modules` is missing. The shared package's scope test compares against
`origin/claude/stake-attestation` (or `SA_BASE_REF`), so fetch it first.

## The contract: listings

`onchain/contracts/StakeAttestation.sol` (design §13; the build plan's
decisions override it). A maker calls `list(params, listingCid, disputeCid,
knownIssueIds)`, then `fund(listingId, feeDue(listingId))` with the listing fee
plus at least the `CRITICAL` award: the listing opens for 30 days and accepts
commits until `fundedUntil`. `fund(listingId, 0)` tops the escrow up, `renew`
buys another 30 days for exactly the current fee, and `close` returns the
escrow once no claim is pending and nothing is owed.

- **Record key.** `artifactHash` is `keccak256(abi.encode(uint8 kind, repo,
  baseCommit))` for a repository (kind 0) and `keccak256(abi.encode(uint8 kind,
  repo, baseCommit, uint64 chainId, address))` for a deployed contract (kind 1);
  `artifactHashOf` computes it. `baseCommit` is 40 or 64 lowercase hex and
  `repo` an `https://` URL, so one commit has one key. `listingsByHash` lists
  every listing of a hash; a maker has at most one listing per hash that is not
  closed.
- **Bounds** (decision D8): `revealWindow` 72 h to 90 d, `disputeWindow` 24 h
  to 90 d, `fixWindow` 0 to 90 d, `disclosureGrace` at most `fixWindow`. Awards
  never decrease with severity and every class from `lowestClassCounted` up
  pays more than 0. The oracle settings are checked as `BountyEscrow`'s
  `createBounty` checks them, for the claim fee and the dispute fee.
- **Fees and the owner.** The listing fee accrues to the fee recipient's pull
  balance (`withdraw`), never to the escrow. The owner can set the fee and the
  recipient, both applying from the next fund or renew, the two settlement
  safeguards' values below, for later listings only, and the aggregator new
  listings take (under **Requests** below: 2 days' notice, and no listing already
  made moves), and nothing else; the
  opening `fund` takes the fee the maker expects, so a fee change cannot take
  part of the escrow.
- **Payments** go through a gas-capped send that falls back to the pull
  ledger, as in `BountyEscrow`.
- **A maker holds a listing before publishing a fix** (`hold`; owner,
  2026-11-23). A fix in the public repository tells its readers where the bug
  was, and a hunter who reads it can claim the bug on the old listing for as
  long as that listing takes commits (`acceptsCommits`: Open, its paid period
  not over, its escrow at least the top award, and not held by its maker with
  `hold`). A roll cannot come before the push: `rollForward` needs a successor
  that is the same maker's own listing, already Open, so the fixed commit is
  listed and funded before the roll; the site counts a listing only with a
  builder's signature ("The environment builder"), and the builder fetches a
  listed commit from the public repository, with no credentials, so the fix is
  public before the roll. The known issues of a listing are fixed when it is
  listed (design §8.4), so the bug cannot be added to the old listing's
  instead. A hold is the first half of a roll forward, sent before the push:
  - who and when: the listing's maker, once, on an Open or a Depleted listing
    (`hold` is refused with "not maker", "not rollable" or "already held"). It
    takes no payment and names no successor, and neither a pending claim nor
    an owed award holds it back;
  - what it stops: once the hold is mined the listing takes no commit
    (`acceptsCommits` is false). It takes late claims from then on, as a
    Rolled listing does (`lateClaim`): judged, recorded under the record's
    `later`, with no award;
  - what it leaves alone: everything else. The state stays Open or Depleted
    (`heldAt(listingId)` says since when, and `Held` is in the log). Every
    claim committed before the hold keeps its fix window, its place in commit
    order, its rounds, its dispute or appeal, and its award from the escrow,
    and the maker still flags, releases, disputes, tops up and renews. Neither
    a top-up that brings a Depleted listing back to Open nor a renewal makes a
    held listing take commits again;
  - no resume: a hold ends in `rollForward` or in `close`, whose conditions
    are what they were, and `heldAt` answers 0 from then on;
  - the order, which the listing's page states ("The client"): `hold`; once
    that is mined, push the fix; validate, list and fund the fixed commit;
    `rollForward`. A roll ends the fix window of every claim disclosed on the
    old listing, and those claims still settle against the old listing's
    escrow. With no claim pending and no award owed, a maker can `close` the
    held listing instead: `close` is refused while a claim is pending or an
    award is owed (a top-up pays what is owed first), and only a roll sets
    `successor` and `predecessor`, so after a close the record holds the two
    versions without that link.

  Against a deployment that has no hold (a contract from before it has neither
  `hold` nor `heldAt`, and a reader takes the refused call as not held), a
  maker keeps the fix private until the old listing is closed, when it can be
  closed: with no claim pending, `close` the old listing first and, once that
  is mined, push the fix and list the fixed commit; with a claim pending,
  `close` is refused until every pending claim is settled or expired, and a
  maker who rolls forward before then publishes first (push, validate, list,
  fund and roll forward, all in one sitting), the old listing taking commits
  as before until the roll is mined, for as long as it meets the conditions of
  `acceptsCommits`.

## The contract: claims

A hunter calls `commit(listingId, archiveHash, ciphertextSha256)` with the
listing's bond plus at least the aggregator's live `maxTotalFee` (the prepay):
two hashes, nothing readable (erratum E5). **Only once the commit is mined** does
the hunter pin the ciphertext, then call `disclose(claimId, ciphertextCid)`
within `DISCLOSE_WINDOW` (1 hour); the fix window and the disclosure grace run
from then. The order matters: a small raw IPFS file's CID follows from its
sha256, so a ciphertext pinned before the commit could be fetched by a maker who
front-runs the commit with `close` or `rollForward`, and the commit would then
revert. The maker may `flagBadDisclosure` within the
grace, `release` the claim (revealable now), or `rollForward(listingId,
successorListingId)` to a fixed version they have listed and funded, which ends
the window of every claim disclosed so far. Once the window is over the hunter
calls `reveal(claimId, bcid, contentKey, ephemeralKey)`, paying any rise in the
fee (erratum E3), and the contract sends the evaluation request it composes
itself: the listing archive, the claim and up to 8 prior valid findings, and
the one-line disclosure addendum of erratum E1.

- **Commit order** (decision D5). The unresolved claims of a listing form a
  queue in commit order; a claim reveals only at its head, and its reveal
  window (`revealWindow`) runs from the later of its fix window's end and the
  moment the claim before it resolved. `expire` takes a claim that missed its
  window (bond to the maker, prepay back), and an undisclosed claim after the
  disclose window whatever its place in the queue.
- **Requests** go out through a fresh `EvaluationWallet` clone each, as in
  `BountyEscrow`, so the aggregator's refund of unspent prepay belongs to one
  request. The aggregator is the v2 `ReputationAggregator` (verdikta-dispatcher,
  `beacon` branch; its `MIGRATION.md`), one deployment for every jury size. The
  constructor's aggregator serves new listings until the owner names another
  (`setVerdikta`, which takes over for new listings `VERDIKTA_DELAY`, 2 days, later;
  `VerdiktaSet` announces it; `verdikta()` is the one a listing made now takes). A
  listing keeps the aggregator it was listed with for its whole life
  (`aggregatorOf(listingId)`): its claims, re-triggers, disputes, appeals and
  confirmations run there, the fee and round views read there, and a keeper sends a
  round's steps there. One wallet implementation serves every aggregator: a clone is
  given its aggregator when its round starts. What a keeper sends next on a claim is
  one read: `StakeAttestationGuide.nextStep(claimId)` gives the call due now as a
  transaction (target, calldata, value, deadline), or what the claim waits for. The
  guide is a view-only contract of its own, deployed after the contract and given its
  address (the lens has no room: the contract's constructor creates it, and its
  creation code is 425 bytes under the limit); `gasFor(selector)` at the contract
  gives the gas to send each call with. `StakeAttestationUpkeep.advance(claimId)`
  sends that call in one transaction, wherever it goes, and passes a promote's reward
  on to its caller; the same contract keeps a list of the open claims and answers
  `checkUpkeep` / `performUpkeep`, so an automation network or a script can keep
  claims moving with no index (`onchain/contracts/OpenWork.sol`). It is a third
  contract of its own, bound to the guide, with no funds, no owner and no role. A listing's
  oracle terms add its fee floor (`minOracleFee`: every juror of every round is paid at
  least it), its beacon flag (`withBeacons`) and its own jury (`jury`: K drawn, M
  promoted, N counted, P clustered, and the round timeout from the draw), which every
  round of the listing, claim or dispute panel, sends with its request. The site sets
  the jury from the class the maker picks, the bounty program's presets (Small 6/5/4/3,
  900 s; Medium 8/5/4/3, 900 s; Large 21/16/13/10, 900 s; Jumbo 50/38/27/17, 900 s, with
  beacons; `shared/src/classPresets.js`). Every quote is the aggregator's
  `maxTotalFee(fee clamped to the ceiling, floor, flag, K, P)`, and `list` refuses a
  jury out of order (K >= M >= N >= P >= 1), N above 40, P = 1 unless N = 1, a timeout
  of 0 ("bad jury"), a floor above `uint96`, or a quote that reverts (beacons with no
  beacon contract) or exceeds `uint88`. The aggregator's live limits (K at most its
  `maxJury` and the keeper's shortlist, T+ < timeout (at least 900 s) <= `maxTimeout`, and a timeout of at
  most one day whatever `maxTimeout` says) are checked by each request. A request only escrows the prepay: the jury is drawn later by
  `drawJury(claimId)`, which anyone may call (the site's keeper does) from block B+2
  while the request's seed block is still readable (about 8,191 blocks, some 27 minutes on
  Base, unless someone stored it with the aggregator's `sealSeed`) and never more than a day after it; the round's deadline is its jury's timeout from the draw
  (`getJury(aggId)` reads a round's jury back). It goes through the round's wallet, so the wallet is the
  requester and its draw reward (2 x the clamped fee; the requester's alone for 30 s)
  comes back to the round's funder with the leftover. With beacons it takes two
  calls. Then the commits, `closeCommits`, `promote` and the reveals happen at the
  aggregator (anyone may call the middle two; the keeper does). `finalize` reads the
  result from phase 6; with none it tries the aggregator's `settle` and
  `cancelUnsealed` and reads a round that is failed (phase 8) or cancelled (phase 9)
  as a failed round; anything else is "evaluation not ready". An undrawn round never
  times out: undrawn once its seed block left the aggregator's history (about 8,191 blocks after the
  request), or a day after the request if its seed was stored, it can only be cancelled, its whole prepay to the
  aggregator's arbiter pool (`ethOwed(address(0))`, which nobody withdraws: each draw
  pays an eighth of it to one registered arbiter, `PoolPayment`). A missed beacon
  quorum also sends the unspent prepay to the pool, not back, and a round with M
  commits that nobody promoted shares it equally among the jurors that committed
  (`CommitPayment`, counted in the round's rewards; only the indivisible wei goes to
  the pool). The lens's
  `openRound(claimId)` names the round open now, its wallet, phase and deadline, and
  `jurorFees(listingId)` what each juror is paid.
- **Failed rounds and the bond** (erratum E6, as the v2 aggregator lets it be
  applied). A round that ends with no verdict leaves the claim `RoundFailed`; the
  hunter may `retrigger` it (a fresh prepay) until `revealWindow` after its first
  failure, and then anyone may `expire` it. **One re-trigger after a round that ran**
  (review 2026-11-27, item 2; `already retriggered`, the lens's `claimRetriggered`):
  the hunter pins the claim and its ciphertext, a jury that cannot fetch them does not
  commit, and such a round costs only its base fees, so unlimited re-triggers were
  unlimited juries to choose from. A claim gets at most two juries; a submission the
  aggregator refused drew none and may be sent again inside the window. Once the
  re-trigger is spent and its round has failed too, anyone may `expire` the claim at
  once (`retriggerDeadline` then answers `failedAt`, `retriggerTopUp` 0). The flag is a
  namespaced storage slot (`ClaimRules.claimRetriggeredSlot`), so the `Claim` struct,
  its ABI and StakeAttestation's size are unchanged. Where the bond goes depends on how the
  rounds failed: **to the maker** (`Expiry.RoundsFailed`) if some round's jury
  answered with a result that is no verdict (a vector of the wrong length or sum, a
  one-number answer: the claim's `juryAnswered`); **back to the hunter** if every
  round that ran ended at the aggregator with no result (`Expiry.RoundsUnanswered`:
  never drawn or cancelled, beacon quorum missed, pool shortage, too few commits or
  reveals, M commits never promoted) or the aggregator refused every attempt
  (`Expiry.SubmissionsRefused`). None of the no-result failures is the hunter's
  doing, and on the v2 aggregator a jury that never commits looks the same as one
  that abstains, so before v2 (where every round that ran forfeited the bond) a
  listing too large for the runner, or an image outside an arbiter's registry list,
  could take hunters' bonds for the maker. A hunter still pays for such rounds: the
  base fees are spent at the draw, and a failure that pays the arbiter pool or the
  committers keeps the rest. Each is sent with exactly `SUBMISSION_GAS` (10M): a reveal that
  cannot forward all of it reverts, so a reveal's gas limit is about 10.3M
  (only the gas used is paid). A request the aggregator refuses leaves the
  claim `RoundFailed` with its prepay held; with a fixed budget that is the
  aggregator's answer, never the caller's choice of gas.
- **Size.** The claim functions' bodies are the linked library `ClaimLogic`
  and the record's reader the linked library `RecordLogic` (deploy and link
  both, `ClaimLogic` first, before `StakeAttestation`), and the derived views
  (`claimState`, `claimTimes`, `commitPrice`, `revealTopUp`, `recordByHash`,
  ...) are in `StakeAttestationLens`, answered at the contract's address
  through its fallback. Their time and fee rules are one library, `ClaimRules`.

## The contract: settlement safeguards

The design's 2026-11-10 errata (Q70, mechanics Q72): the narrow INVALID and the
confirmation (node P17), and the hunter's appeal (node P16). Each claim gets at most
one dispute-panel verdict, whichever side asked for it, and that verdict is final;
whoever asks for a dispute-panel round bears its spent prepay, and the confirmation is
paid from the escrow. The first two rest on
a program value the owner sets (`setNarrowInvalidFloor`, `setConfirmAboveWei`, each
with an event) that `list` copies onto the listing, so a change reaches only listings
made after it; `getListing` and the record show a listing's values.

- **The hunter may appeal an INVALID** (E7). `appeal(claimId)`, payable, is the
  claim's hunter's, once, on a claim its claim round left `Judged` INVALID with no
  dispute-panel round, before `judgedAt + disputeWindow` (the lens's
  `appealDeadline`); late claims may appeal. The prepay is at least the live
  `disputeFee`, all of it through a fresh `EvaluationWallet` clone the hunter funds,
  so the unspent part comes back to the hunter at `finalize` (or
  `recoverLeftoverEth`) and nothing comes from the escrow or the bond. The request is
  the dispute's without the dispute line: no statement, the claim's `report.md` is
  the hunter's argument (owner, 2026-11-10). It is sent with exactly `SUBMISSION_GAS`
  and not caught, so a refusal reverts and the appeal stays available. The second
  `finalize` is final: held, the bond goes to the maker unless the panel's vector is a
  narrow INVALID; overturned, the panel's outcome settles at once, a counted class
  with its award under `settle`'s escrow and owed rules and no confirmation. An
  appeal round with no verdict gets one re-trigger, the hunter's, through `retrigger`,
  until `revealWindow` after that round ended (`retriggerDeadline`), with a fresh full
  prepay (`retriggerTopUp` quotes `disputeFee`); a second round with no verdict
  leaves the INVALID standing. **A claim round's INVALID waits** (decision D5 as
  amended): `settle` refuses it, until the appeal window ends or an appeal's
  re-trigger window ends, from anyone but its hunter, who waives the appeal by
  settling; meanwhile the claim heads the commit-order queue, so the next reveal
  waits and `close` is refused. `settleableAt` reports when anyone may settle. The
  maker may not dispute a valid outcome an appeal produced, the hunter may not
  appeal an INVALID a maker's dispute or a confirmation produced, and a DUPLICATE is
  not appealable and settles at once. The record counts appeals by final result
  (`appeals`, `appealsHeld`, `appealsOverturned`, `appealsNoVerdict`; a late
  claim's under `later`) apart from the maker's disputes and the confirmations, and
  a finding names its round's kind (`DisputeKind.Appeal`). The site's keeper finalizes an
  appeal's round and settles an INVALID only from `settleableAt`, so it never waives an
  appeal; the hunter appeals and re-triggers with the tool's `appeal` (node P18, "The
  hunter tool").

- **A narrow INVALID returns the bond** (E8). An INVALID whose valid mass (LOW to
  CRITICAL of the vector `settle` applies) is at least the listing's
  `narrowInvalidFloor` gets the bond back, with no award and nothing published, and
  is counted as narrow within INVALID. The floor is 250,000 to `THRESHOLD`; the
  default, `THRESHOLD`, is the empty band. A gate failure or tamper flag puts all the
  mass on INVALID, so it is never narrow. The lens's `judgeVector` says whether a
  vector is.
- **Above a set award, the dispute panel confirms a valid outcome before it pays**
  (E9). A claim round's verdict whose table award is above the listing's
  `confirmAboveWei` (default 0: every counted award) waits for a dispute-panel
  verdict. A maker's dispute inside the dispute window is the confirmation; otherwise
  anyone calls `confirm(claimId)` from the end of the window until the confirmation
  deadline, `judgedAt + disputeWindow + revealWindow` (the lens's `confirmWindow`).
  The listing's escrow pays the round (the live `disputeFee`; refused while anything
  is owed or when the escrow holds less), which can leave an Open listing Depleted;
  the request is the dispute's without the dispute line. The panel's verdict is final
  and settles at once. A round with no verdict lets `confirm` run again until the
  deadline, and from the deadline, with no round open, the first verdict pays and is
  recorded as a confirmation with no verdict. The round's unspent prepay goes back as
  `fund` applies a top-up (owed awards first, then the escrow) or, once the listing
  has closed, to the maker's pull balance. Late claims and classes below
  `lowestClassCounted` never wait. The site's keeper calls `confirm` (node P18, "The feed, the
  record and the badge"); the server's and tool's test deployments set the size above every
  award unless a test sets it, and the local round sets it below its HIGH award.

## The contract: late claims and the record

A finding on a version whose stake has rolled forward or closed, or whose maker
has it on hold, is a **late claim** (decision D6): `lateClaim(listingId,
archiveHash, ciphertextSha256)` on a `Rolled` or `Closed` listing, or on one
its maker holds (`hold`, "The contract: listings"; the lens's
`acceptsLateClaims` says which), open to every hunter, with the bond plus the
live fee (`commitPrice`). It is commit-shaped: `disclose` within the hour
(erratum E5), the listing's fix window from the disclosure (the maker may flag
or release it), a reveal with the E1 line once every earlier claim on the
listing has resolved, `finalize`, a dispute if the maker wants one, `settle`.
It pays **no award**: the bond comes back unless the outcome is INVALID. It is
recorded under `later` only (`lateClaims`, `lateOutcomeCounts`, `lateExpired`,
and a valid one among the findings with `late` set), never in the counts the
stake earned while it took commits, and it does not hold `close()`.

`recordByHash(artifactHash)` returns the record of design §4.1 for a hash:
every listing of it (state, times, lapsed, invited, award table, bond, escrow,
owed, value at risk, lineage with the neighbours' hashes, its own counts, its
narrow-INVALID floor and confirmation size),
`active` (those not closed), the history summed over them (claims, pending,
settled by outcome, released, undisclosed, unrevealed, no verdict, disputes and
their results, narrow INVALIDs, confirmation rounds and their results, and
`later`), every valid finding (class, paid, owed,
revealed-at, settled-at, bCID, dispute result and the dispute-panel round's
kind) and every bad-disclosure flag with what became of the claim. It states facts; the labels (scanned, staked,
under-staked, invited, a false flag) are computed off-chain. A record of 300
claims costs about 4.2M gas to read; a longer one is paged with
`recordPage(artifactHash, listingOffset, listingLimit, itemOffset, itemLimit)`:
a page of the hash's listings and, of the findings and the flags, a window of
each list over those listings, with the totals to page by.

## Deploying

`onchain/deploy_testnet.sh` (Base Sepolia) and `onchain/deploy_mainnet.sh`
(Base, which asks for confirmation) run
`deploy/01_deploy_stake_attestation.js`: `ClaimLogic`, then `RecordLogic`, then
`StakeAttestation` linked to both, whose constructor creates the lens and the
wallet implementation. Every value comes from the environment, which the
scripts may load from an untracked `.env` (`.env.example` names them): the
deployer's `PRIVATE_KEY`, the aggregator (`VERDIKTA_AGGREGATOR_BASE_SEPOLIA`
or `VERDIKTA_AGGREGATOR_BASE`) and the constructor arguments
(`SA_INITIAL_OWNER`, `SA_FEE_RECIPIENT`, `SA_LISTING_FEE_WEI`). The script
writes `deployments/<chainId>-<network>.json` and the merged ABI, and verifies
on BaseScan when `ETHERSCAN_API_KEY` is set (`deploy/verify.js` retries).
`npx hardhat run deploy/01_deploy_stake_attestation.js` with no network
deploys on the in-process network against the mock aggregator, as a test.

## The Foundry build

> **On the `beacon` branch (v2), ported on 2026-12-29.** The build came in from `main` (merge of
> 2026-11-30) written against the v1 contracts. The test interfaces are now made from the v2 ABIs
> (`foundry/ci/interfaces.js --write`) and the base and the suite follow the v2 round: a request
> waits for its jury, `_draw` moves the chain two blocks on and draws through
> `StakeAttestation.drawJury`, and the mock's `scriptResult` ends the round. `forge test` (25
> tests), the interface check, the import check and the vendored-source check pass with forge
> v1.8.5. The bytecode comparison (`compare-bytecode.js`) passes for five of the six contracts
> and **fails for `ClaimLogic`** on clean builds of 2026-12-30: 24,437 bytes of code from Hardhat
> and 24,286 from forge, before the 53-byte metadata trailer, differing from byte 2,055; the
> link positions are the same. The cause is the order in which solc reads the OpenZeppelin files.
> Hardhat supplies them under the names the contracts import, so solc reads them before the
> contracts. forge supplies them under their folder path, which no import names; solc then loads
> them again through the include path, after every supplied file, and with `viaIR` that order
> changes `ClaimLogic`'s code (Hardhat's own compiler input, with only the OpenZeppelin files read
> last, gives forge's code byte for byte). Both are compilations of the same source with the same
> settings. The difference has been there since the 2026-11-30 merge; the v1 `ClaimLogic` on
> `main` matches. Two layouts were tried and not adopted: a remapping makes the builds match, but
> forge then recompiles everything when the built tree is moved; `@openzeppelin/` and `forge-std/`
> at the repository root match and can be moved, but put folders outside `stake-attestation/`.
> So the difference stays, the comparison still fails for `ClaimLogic`, and the Hardhat build is
> the one that is deployed and tested. Not run here:
> `time-builds.js` and `seeded-failures.sh`. Still to do before `beacon` merges to `main`:
> the listing draft names a `main` commit, and needs a new `baseCommit` once this port is pushed
> (`stake-attestation-foundry.yml` holds the draft to the head's Foundry files).

The contracts also build with Foundry, so that this repository can be listed: a listing is Foundry only in
this release, and the builder and the arbiters' runner run plain `forge build` and `forge test` from the
repository's root. Hardhat stays the build that deploys, and nothing of Hardhat's changes: no contract, deploy
script or test, and neither Hardhat nor its coverage run reads a file under `onchain/foundry/`.

```bash
forge build && forge test     # at the repository root; forge v1.8.5 is the release the listings' base pins
```

- **`foundry.toml`** (the repository's root) is this application's build and nothing else's: its sources are
  `stake-attestation/onchain/contracts`, and its tests, libraries, output and cache are under
  `stake-attestation/onchain/foundry/` (`out/` and `cache/` are git-ignored). The settings are Hardhat's
  (`onchain/solidity.settings.cjs`): solc 0.8.23, optimizer on with 200 runs, viaIR, and EVM `paris`, which
  Hardhat picks for this solc and records in its build info. The vendored files are found through one include
  path, `foundry/lib`, and no remapping (below, "Built in one folder, run in another"); no FFI, no RPC
  endpoint, and one file permission: reading `foundry/lib`, for the hash test. Five paths are forge's defaults,
  at the root and not under that folder (`forge config --json`, forge 1.6.0): `cache/test-failures`, its file
  of failed tests; `cache/fuzz` and `cache/invariant`, for the inputs of a failing fuzz or invariant test;
  `broadcast`, for scripts; and `snapshots`, for gas snapshots. The suite has no fuzz or invariant test, no
  script and takes no snapshot, and forge 1.6.0 wrote the first after a failing run only when a `cache/`
  folder was already there (the root has none). forge's linter is off for
  builds (it prints style advice on the contracts into every build log), and so is its preprocessing of
  sources (`dynamic_test_linking = false`): with it, forge v1.8.5 discards its whole cache when a source file
  is added or removed, so one new test file compiled every contract again.
- **What it compiles**: everything under `contracts/` except `contracts/test/StakeAttestationHarness.sol`,
  which is Hardhat's: StakeAttestation with setters no deployment has, and a second full viaIR compile of the
  contract. The mocks are built. The test base deploys `MockVerdiktaAggregator`; the other four are a few dozen
  lines each, not worth a longer skip list, and no Foundry test uses them.
- **`onchain/foundry/lib/`**: the dependencies, byte for byte from their releases. `vendored.json` records each
  file's SHA-256 and where it came from: for `@openzeppelin/contracts/`, the npm tarball of
  `@openzeppelin/contracts` 5.4.0 that `onchain/package-lock.json` locks (the 13 files the contracts' imports
  reach; `LICENSE` is the repository's at its `v5.4.0` tag, since the tarball ships none); for `forge-std/`,
  the git tag `v1.17.0`, the one verdikta-arbiter vendors (the files of its `src/`, and the two licenses).
  Each folder has the name its imports start with, so the include path finds them.
- **`onchain/foundry/test/`**: the suite, one test per main path: the deployment's wiring, list and fund, a
  claim from its commit to a paid verdict, the ways a claim fails, the hold, close and withdraw, the record and
  the claim views through the lens, and the vendored files' hashes. No fuzz and no invariant test: it is the
  baseline a hunter's proof is added to, not a second copy of the Hardhat suite. `test/base/` holds
  `StakeAttestationBase.sol`, the base for tests and proofs of concept, and `interfaces/`.
- **`onchain/foundry/ci/`**: the checks CI runs. **`onchain/foundry/listing/`**: the draft the dry run reads.

### Tests reach the contracts through interfaces and artifacts

**No file under `onchain/foundry/test/` imports a path under `onchain/contracts/` other than
`contracts/interfaces/`.** The contracts need viaIR, and a test file that imports `StakeAttestation.sol` (or the
lens, the wallet or a library) makes forge compile it again whenever that file is new, which a claim's test file
always is. A claim's build has at most 90 s on an arbiter, under gVisor on 2 CPUs. Measured on a laptop with
forge 1.6.0, one new test file that deploys the system with `new StakeAttestation(...)` took 29 s to build, and
one that imports `StakeAttestation.sol` for its type only 18 s; one that inherits the base and takes a claim to
a settled verdict (`ci/probe/ProofProbe.t.sol`) took 4 s.

On a GitHub runner with forge v1.8.5 and no network (`time-builds.js`, run 46285598516): the first build
57.6 s; the same tree, moved to another folder, 0.05 s; the build after adding the probe there 5.7 s, with no
contract's artifact rewritten; a build with nothing changed 0.05 s; `forge test` 0.1 s; the build after a
change to `StakeAttestation.sol` 24.3 s, which compiles StakeAttestation, ClaimLogic, RecordLogic and the lens
again.

**A claim that carries a fix** has that fix built too, and a build that reaches the listing's `buildSeconds`
makes the arbiter abstain on the whole run (verdikta-arbiter `code-runner/src/fix.js`; the fix is
informational, and no outcome depends on it). A fix to `StakeAttestation.sol`, `ClaimLogic.sol`,
`RecordLogic.sol` or the lens is that 24.3 s build on a GitHub runner, against 90 s on an arbiter, which is
slower by a factor not measured here. The figure varies by runner: from 15.3 s (run 46338657702) to 26.2 s
(run 46318758404) over this work's runs. The listing check allows three times what it measures on its own runner: by
that rule 26.2 s is 79 s, inside 90 s with little room. A proof with no fix builds in seconds.

So the base deploys from the artifacts the first build made (forge-std's `deployCode`, which reads an
artifact with `vm.getCode` and creates the contract from the test), and every call goes through an
interface in `test/base/interfaces/`. `node onchain/foundry/ci/interfaces.js --write` writes
`IStakeAttestation.sol`, `IStakeAttestationLens.sol` and `IMockVerdiktaAggregator.sol` from the three contracts'
ABIs, structs included. An enum is `uint8` there, as in an ABI; `Enums.sol`, written from the enums of
`StakeAttestation.sol`, names the values (`Outcome.HIGH`, `ClaimState.Judged`, `ListingState.Open`). Without
`--write` the script is the check: each file must be what it makes, and each compiled interface's ABI must
equal its contract's, in forge's artifact and in Hardhat's, in every function, event and error (names, types,
struct fields in order, `indexed`, mutability). A proof that needs an actor of its own (a recipient that
refuses ETH, say) declares that contract in its own test file.

### The base

`setUp()` deploys what `deploy/01_deploy_stake_attestation.js` deploys on the in-process network:
`MockVerdiktaAggregator`, then `StakeAttestation(aggregator, owner, feeRecipient, 0.01 ETH)`. forge links
`ClaimLogic` and `RecordLogic` itself in the artifact `deployCode` reads; the base deploys neither. The
constructor makes the lens and the `EvaluationWallet` implementation, as on a chain. Nothing is etched and no
storage is written: the actors are given ETH, and that is all. `sa` is the contract, `lens` the lens's views at
the contract's address (its fallback serves them), `aggregator` the mock.

The owner has set nothing, so the confirmation size is 0 and every counted award waits for a dispute-panel
verdict (`_confirm`) or the confirmation deadline; a test that wants the shorter path sets the size first
(`vm.prank(owner); sa.setConfirmAboveWei(...)`), which applies to listings made after it.

The helpers are the Hardhat suite's `test/helpers/claims.js` in Solidity, with its values: `_params()`,
`_list`, `_fund`, `_openListing`, `_commit`, `_disclose`, `_reveal`, `_revealedClaim` (the three), `_draw` (the
jury of the claim's open round, drawn through `StakeAttestation.drawJury` two blocks after the request),
`_answer` (the draw and the jury's result), `_judge` (the answer and `finalize`), `_confirm`,
`_afterDisputeWindow`, `_oneHot` and `_vector`. Blocks move with `vm.roll` and are read with
`vm.getBlockNumber()`. Two things a proof should know:

- **Read the time with `_now()`**, not `block.timestamp`. With viaIR the optimizer may read `block.timestamp`
  once in a test function and reuse the value after a `vm.warp` or a `skip`.
- **`vm.prank` is spent by the next call, whatever it is**, a view or a precompile included. Read what a call
  needs first, then prank, then make the call, as the helpers do.

A proof of concept is a test file in `onchain/foundry/test/` that inherits the base and asserts the property
the bug breaks, so it fails with the bug in place. `onchain/foundry/ci/probe/ProofProbe.t.sol` has the shape of
one (`import {...} from "./base/StakeAttestationBase.sol"`, a claim taken to a settled verdict, the listing,
the claim and the record read back); CI builds and runs it as a claim's file.

### What CI holds

`.github/workflows/stake-attestation-foundry.yml`, with forge v1.8.5 taken by checksum. Each script is in
`onchain/foundry/ci/` and says at its top what it holds.

| Check | What fails it |
|---|---|
| `forge build` and `forge test` at the root, before any `npm ci` | the committed files alone do not build, or a test fails |
| `time-builds.js`, in a network namespace with no interface | the head commit's files do not build offline; the built tree, moved to another folder, writes an artifact again; a proof's build there writes again an artifact that was there; the test files do not declare the tests the script counts for each; on one of three runs with the runner's fuzz seed, a declared test does not run or does not pass |
| `check-vendored-sources.js --upstream`, `--installed` | a vendored file is not its recorded bytes, the bytes of the file its path names in its folder's source, or the file Hardhat reads from `node_modules`; `vendored.json` lists a file under another source or `from` than its folder gives, lists a folder's files without its licence, or names a source the script does not; a git source's tag is not a tag upstream, or names another commit; `vendored.json` and `package-lock.json` name different releases |
| `compare-bytecode.js` | Hardhat's and forge's runtime code differ for StakeAttestation, ClaimLogic, RecordLogic, StakeAttestationLens, EvaluationWallet or MockVerdiktaAggregator, outside each build's own immutable and link references (whose positions must agree) and solc's metadata trailer; forge built with other settings than `solidity.settings.cjs` and Hardhat's build info name, or from other sources |
| `interfaces.js` | an interface is not made from its ABI, or differs from it; the interfaces folder holds anything the script does not make |
| `check-test-imports.js` | a test, or the proof probe, imports a contract's source, directly or through another file; an import reaches its file through a symbolic link, or its path has a backslash; the test folder, the probe's folder or `foundry.toml` is a symbolic link or under one, or there is a link under the test folder or in the probe's folder; a file it reads has a line end other than LF; or a test's text has a spelling the check refuses: a call that etches code, writes storage or mocks a call, a cheatcode that is not on the check's list, the cheatcode contract reached in any way but `vm.<a listed name>(` |
| `seeded-failures.sh --rebuild` | one of four checks passes on a seeded difference, or fails it for another reason than the seed's. `check-vendored-sources.js`: a byte of a vendored file, with its hash recorded or not, a `from` that climbs out of the package, a file under another source, a licence gone with its entry or at another release's tag, a source the script does not name, a release name that upstream has as a branch only. `interfaces.js`: a function gone from an interface or from an ABI, a file it does not make. `check-test-imports.js`: a forbidden import, a token's storage written, the cheatcode contract by another name, a carriage return that ends a comment, an import path with an escape, symbolic links (under the test folder, in a vendored folder, in `contracts/interfaces`, the test folder itself, a probe, the `--with` file or a folder on its path, `foundry.toml`), a `--with` file with the probe's name or `..` in its path. `compare-bytecode.js`: a byte of runtime code, a build with 1000 optimizer runs (other code) or 201 (the same code, other settings). Not seeded: `time-builds.js`, the npm source of `--upstream`, the draft's step, the fuzz-seed step and `foundry.test.js` |
| the listing draft's step | the draft's `baseCommit` is not a full commit id and an ancestor of the head, or `foundry.toml`, a root `remappings.txt` or `.env`, the contracts, `foundry/lib`, `foundry/test` or `foundry/script` differ between the two |

`shared/test/repo/foundry.test.js`, in the main workflow, holds `foundry.toml` to Hardhat's settings file, the
folders it names to the app's own, an empty script folder, no remapping (none in it, none detected, and no
`remappings.txt` at the root, which forge reads besides it), no tracked `.env` at the root (forge loads one, and
a `FOUNDRY_` variable there changes the build), no FFI and the one permission; the `.gitattributes` rules to
this build's paths; the workflow to no secret, pinned actions, `contents: read` and no call of another
workflow; `seeded-failures.sh` to removing nothing when `mktemp` fails; and `time-builds.js` to counting tests in code only.

`time-builds.js` judges which artifacts a build writes and which tests run, and prints the times. It does not
show what solc compiled: forge writes no artifact again for an unchanged file that a new file imports, though
solc compiles it. The import rule is held by `check-test-imports.js`, which walks the imports.

`check-test-imports.js` reads spellings, in this repository's own test files and the probe. It is not a
statement of what a test can do: it does not follow an address that is computed, assembly or a low-level call,
and of forge-std's helpers it refuses only the ones that write or fork, by name. Its first rule is about
imports: a copy of a contract's source placed in the test folder is a file of the test folder to it. A reviewer
reads a test for the rest.

`.gitattributes` pins the vendored bytes (`onchain/foundry/lib/** -text`: never converted) and LF for the
root's `foundry.toml`, `onchain/contracts/**` and `onchain/foundry/test/**`, whatever `core.autocrlf` says, so a
hunter's checkout on Windows holds the bytes the arbiters build; and LF for `onchain/foundry/ci/probe/**`, so
that every file the import check reads ends its lines at LF in any checkout. There is no repository-wide rule:
the other applications here keep git's defaults.

**To update a vendored file**, replace it with its upstream's bytes, record its SHA-256 and the new source in
`vendored.json` (for OpenZeppelin, the version `onchain/package-lock.json` locks: update the lock first), then
run `npm ci && npx hardhat compile` in `stake-attestation/onchain` and, at the repository root, `forge build`,
`node stake-attestation/onchain/foundry/ci/check-vendored-sources.js --installed --upstream`, `forge test` and
`node stake-attestation/onchain/foundry/ci/compare-bytecode.js`. A contract that imports a new OpenZeppelin
file needs it vendored: the comparison fails on a source forge did not compile.

### The listing's fields

`onchain/foundry/listing/code_review.json` is a draft of a repository listing of this repository:

- `commands`: `framework` `forge`; `setup` and `build` `forge build`; `test` `forge test`; `testFiles`
  `forge test --match-path $FILES`; `testIds` `forge test --match-test $TEST_IDS`. `setup` runs only while the
  image is built, with network: its `forge build` installs solc 0.8.23 and leaves `out/` and `cache/` in the image.
- `paths.tests`: `stake-attestation/onchain/foundry/test/**`. A proof adds files there only.
- `paths.protected`: `foundry.toml`, `stake-attestation/onchain/foundry/lib/**`,
  `stake-attestation/onchain/foundry/test/base/**`, `.github/**` and `.verdikta/**`, so every proof runs on the
  same settings, libraries, base and interfaces.
- `stake.scope`: `stake-attestation/onchain/contracts/**` without `contracts/mocks/**` and `contracts/test/**`.
- `limits`: `buildSeconds` 90 and `runSeconds` 360, the class's most, because these contracts compile slowly.

The draft is not the listing: a listing is made through the site, by the maker
`.verdikta/stake-control.json` names. It is what a dry run of the reusable builder workflow reads, and CI holds
its `baseCommit` to an ancestor of the head with the same `foundry.toml` and source, library, test and script
folders. The commit must stay an ancestor, so a pull request that carries the draft is merged with a merge
commit: after a squash or a rebase that step fails until the draft names a commit of the target branch. The
dry run is the seed listing's job in `stake-attestation.yml`, dispatched with this draft, so the builder
workflow keeps one caller:

```bash
gh workflow run stake-attestation.yml --ref <branch> \
  -f dry-run-spec=stake-attestation/onchain/foundry/listing/code_review.json -f dry-run-solc=0.8.23
```

The dry run of the draft at `55b1403` (run 46285594650) ended `accepted`, every step ok, validated under gVisor
with the solc 0.8.23 its setup downloaded: the image's build 68.9 s (the setup's `forge build`), the listing
check 57.1 s. The check's own timings: 8.43 s to prepare, 0.84 s for the build, and 1.3, 1.7 and 1.5 s for the
suite's three runs. Its default limits are the class floors, 60 s build, 30 s test and 180 s run; with the
draft's, `code_review.json` has 90 s build, 30 s test and 360 s run. The baseline has 24 tests, all stable.

### Built in one folder, run in another

A listing's image is built in one folder, and the arbiters' runner runs the listing check and every claim in
another, on the `out/` and `cache/` the image holds. forge v1.8.5 keeps a project's remappings in its cache
file as absolute paths and discards the cache when they are not the project's: with a remapping, the first dry
run of this layout (run 46214691954) ended `LISTING_TOO_HEAVY`, its check's build stopped at 30 s. So the
vendored files sit in folders named as their imports start, behind one include path, with `remappings = []`,
and `time-builds.js` moves the built tree before it adds the proof. A listing whose `foundry.toml` has a
remapping gets no warm build on the runner, whatever its size.

## Running the site

The testnet site runs at https://verifiers.verdikta.org on one Linux host the owner commissions, from the files in
`deploy/` (node P23). Nothing in this repository names the host: its address, provider and accounts are the owner's.
nginx holds the certificate, serves the client's build and sends `/api` to the server on 127.0.0.1:5009, which runs
as a systemd unit. Builds and signatures happen in Verdikta's signing workflow (`SA_BUILD_BACKEND=workflow`,
[`docs/builder-kms-signing.md`](docs/builder-kms-signing.md)); of the builder, the host runs only the baseline scan.
The kit deploys nothing by itself.

| File | On the host | |
|---|---|---|
| `deploy/nginx/verifiers.verdikta.org.conf` | `/etc/nginx/sites-available/verifiers.verdikta.org`, linked from `sites-enabled/` | HTTP to HTTPS, certbot's certificate, the client's build (with `/agents.txt` and `/llms.txt` as `text/plain; charset=utf-8`, an exact location each that adds the charset), `/api` to the server, the body, time and rate limits |
| `deploy/nginx/verifiers.verdikta.org-headers.conf` | `/etc/nginx/snippets/` | the Content-Security-Policy and the other headers, the one file for them |
| `deploy/systemd/verdikta-verifiers.service` | `/etc/systemd/system/` | the server, as the unprivileged user `verifiers`, restarted on failure |
| `deploy/systemd/user@.service.d/delegate.conf` | `/etc/systemd/system/user@.service.d/` | cgroup v2 delegation, so rootless Docker applies the scan's limits |
| `deploy/server.env.example` | `/etc/verdikta-verifiers/server.env` (root:verifiers, 0640) | the server's environment: every variable it reads, for Base Sepolia, production trust, the workflow backend and Pinata, with the secrets left empty |
| `deploy/builder.json` | `/etc/verdikta-verifiers/builder.json` | the builder config the scan reads |
| `deploy/client.env` | `client/.env.production.local` in the checkout | the client's build: Base Sepolia, its RPC endpoint and its IPFS gateways |
| `deploy/check-scan-limits.mjs` | run from the checkout | whether the scan's memory, pids and cpu limits hold under the host's Docker |

### The host

What the code needs:

- **Linux on amd64, with systemd and cgroup v2**: Ubuntu 24.04 LTS or Debian 12, whose paths the kit uses. amd64,
  because the baseline scan pulls and runs `linux/amd64` images, the class platform.
- **Node.js 22 LTS** at `/usr/bin/node` (the packages need 20 or later; CI runs 22), from nodejs.org's release
  tarball: the distribution's is older. The tarball installs nothing by itself. Check `SHASUMS256.txt.asc`'s signature
  with `gpgv` against the keyring of nodejs/release-keys, then the tarball's sha256 against the signed sums, and only
  then unpack it under `/usr/local/lib/nodejs` and link `node`, `npm` and `npx` into `/usr/bin` (the unit's
  `ExecStart` is `/usr/bin/node`). The check is nodejs/node's README's ("Verifying binaries"), and the whole is one
  `&&` chain, so a failed check unpacks nothing:

  ```bash
  VERSION=v22.x.y   # the release in https://nodejs.org/dist/latest-v22.x/
  DISTRO=linux-x64
  cd "$(mktemp -d)" \
  && curl -fsLo nodejs-keyring.kbx https://github.com/nodejs/release-keys/raw/HEAD/gpg/pubring.kbx \
  && curl -fsO "https://nodejs.org/dist/${VERSION}/SHASUMS256.txt.asc" \
  && curl -fsO "https://nodejs.org/dist/${VERSION}/node-${VERSION}-${DISTRO}.tar.gz" \
  && gpgv --keyring=./nodejs-keyring.kbx --output SHASUMS256.txt < SHASUMS256.txt.asc \
  && grep " node-${VERSION}-${DISTRO}.tar.gz\$" SHASUMS256.txt | sha256sum --check - \
  && sudo mkdir -p /usr/local/lib/nodejs \
  && sudo tar -xzf "node-${VERSION}-${DISTRO}.tar.gz" -C /usr/local/lib/nodejs \
  && for b in node npm npx; do sudo ln -sf "/usr/local/lib/nodejs/node-${VERSION}-${DISTRO}/bin/$b" "/usr/bin/$b"; done
  ```

  `gpgv` exits non-zero, which ends the chain, unless a key in that keyring signed `SHASUMS256.txt.asc`, and
  `sha256sum` checks the tarball against the sums `gpgv` wrote out of it. apt does not patch a tarball install: a
  Node.js security release is installed the same way, with its version, and the server restarted on it.
- **git**: the server's control check and the scan's fetch run the `git` binary (`builder/src/git.js`).
- **Rootless Docker** for the service user, with cgroup v2 delegation of `cpu`, `memory` and `pids`
  (`delegate.conf`). The scan (`builder/src/scan.js`, `builder/src/docker.js`) pulls Semgrep and gitleaks by digest
  from Docker Hub and runs each with `--network none --read-only --cap-drop ALL --security-opt no-new-privileges
  --user 10001`, 4096 MB, 2 CPUs and 4096 pids, under the daemon's default runtime: it needs neither gVisor nor the
  code-runner. The user is not in the `docker` group, which would make it root's equal; the scan reaches the user's
  own daemon through `DOCKER_HOST=unix:///run/user/<uid>/docker.sock`, passed to it by name
  (`SA_BUILDER_SCAN_ENV=DOCKER_HOST`). With the workflow backend the build and the listing check run in Actions, so the
  host never runs a maker's setup or the code-runner, and never contacts GHCR.
- **nginx and certbot**, the distribution's.
- **Disk**: the scan's images (Semgrep about 1.6 GB) in the user's Docker storage; `SA_BUILDER_WORK_DIR` for one build
  at a time, which holds the listed commit's objects for the control check and the scan (at most 256 MiB,
  `SA_CONTROL_CHECK_MAX_BYTES`) and the signed artifact the workflow hands back (at most 64 MiB,
  `SA_BUILD_ARTIFACT_MAX_BYTES`); `SA_DATA_DIR`, the indexer's `state.json` (every event of the deployment, a few MB at
  launch and growing with it), the build budget's counts and a small lock file per start. 20 GB free leaves room.
- **Outbound HTTPS** to `api.github.com` and GitHub Actions' artifact storage (the workflow backend), the git hosts in
  `SA_CONTROL_GIT_HOSTS`, Docker Hub, the pinning service's API, a Base Sepolia RPC endpoint (`SA_RPC_URL`), the IPFS
  gateways (`@verdikta/common`'s list and `SA_IPFS_GATEWAYS`), Let's Encrypt, the distribution's package mirrors and
  npm. Inbound, 80 and 443 only: 5009 stays on loopback.

Rootless Docker without delegation drops a container's limits with a warning and runs it anyway, so check that the
scan's hold once Docker is set up and the builder's dependencies are installed (launch step 3), and after any change to
either:

```bash
sudo -u verifiers DOCKER_HOST=unix:///run/user/$(id -u verifiers)/docker.sock \
  node /opt/verdikta-verifiers/stake-attestation/deploy/check-scan-limits.mjs
```

It pulls the scan's pinned gitleaks image, runs it exactly as the scan runs a tool, reads the container's
`memory.max`, `memory.swap.max`, `pids.max` and `cpu.max`, and exits 0 only when each is the limit the scan's flags
set (`memory.max` 4294967296). By hand, for memory alone: `docker run --rm --memory 4096m <the image> cat
/sys/fs/cgroup/memory.max` prints 4294967296, and `max` when the limit was dropped.

### The launch order

1. **Deploy the contract**, from a checkout of the release commit, on the machine that holds the deployer's key (not
   the host):

   ```bash
   cd stake-attestation/onchain && npm ci
   export PRIVATE_KEY=…   # the deployer's; in the shell, never in a file in the repository
   VERDIKTA_AGGREGATOR_BASE_SEPOLIA=<the v2 ReputationAggregator> \
   SA_INITIAL_OWNER=<the owner> SA_FEE_RECIPIENT=<the fee recipient> SA_LISTING_FEE_WEI=100000000000000 \
     ./deploy_testnet.sh
   ```

   The listing fee, 0.0001 ETH per 30 days, is a testnet launch value (owner decision Q76), revisited before mainnet.
   The script writes `deployments/84532-base_sepolia.json` (the address and `deploymentBlock`) and the merged ABI
   beside it; keep both, for step 7. Then, in the same checkout, `node scripts/verify-deployment.js` reads the five
   contracts back (read-only): their code against this build outside the bytes that differ per deployment, the
   settings against the constructor arguments, the aggregator as a v2 one, no listing or claim yet, and
   `deploymentBlock` as the creating transaction's. It exits 0 only when every check holds.
2. **Fill the env file.** On the host: the release checkout (owned by root, read by the service user), a normal user
   (so it gets the subordinate ids rootless Docker needs), its Docker, and the config.

   ```bash
   sudo git clone https://github.com/verdikta/verdikta-applications /opt/verdikta-verifiers
   sudo git -C /opt/verdikta-verifiers checkout <the release commit>
   cd /opt/verdikta-verifiers/stake-attestation
   sudo useradd --create-home --shell /usr/sbin/nologin verifiers
   sudo install -D -m 0644 deploy/systemd/user@.service.d/delegate.conf /etc/systemd/system/user@.service.d/delegate.conf
   sudo systemctl daemon-reload
   sudo loginctl enable-linger verifiers   # its user manager, and so its Docker, starts at boot
   # Docker Engine, its rootless extras and what they need, once Docker's apt repository is added (Docker's install
   # steps for Ubuntu); then, as the user:
   sudo apt-get install docker-ce docker-ce-cli containerd.io docker-ce-rootless-extras uidmap dbus-user-session
   sudo -u verifiers XDG_RUNTIME_DIR=/run/user/$(id -u verifiers) dockerd-rootless-setuptool.sh install
   sudo systemctl disable --now docker.service docker.socket containerd.service   # nothing here runs containers as root
   sudo install -d -m 0750 -o root -g verifiers /etc/verdikta-verifiers
   sudo install -m 0640 -o root -g verifiers deploy/server.env.example /etc/verdikta-verifiers/server.env
   sudo install -m 0644 deploy/builder.json /etc/verdikta-verifiers/builder.json
   ```

   Docker's packages enable and start root's `containerd.service` (from `containerd.io`) as well as `docker.service`
   and `docker.socket`, so the `systemctl` line stops all three: the rootless daemon runs a containerd of its own, and
   root's would only keep running as root with nothing to do. On Ubuntu 24.04, `docker-ce-rootless-extras` ships and
   loads an AppArmor profile for `rootlesskit`, which lets it make the user namespaces the distribution otherwise
   refuses an unprivileged program: no profile of your own is needed, and that restriction stays on.

   Then fill in the empty settings of `server.env`; a comment above each says where it comes from: the address and
   block from step 1, a Base Sepolia RPC endpoint, the keeper's key (an account of its own with a little Base Sepolia
   ETH for gas), the caller repository and its Actions token (`docs/builder-kms-signing.md`, the owner's steps 4 and
   6), the Pinata JWT, and `DOCKER_HOST` with the user's uid. The badge floor
   (`SA_BADGE_FLOOR_WEI=10000000000000000`, 0.01 ETH) and the under-staked share (`SA_UNDER_STAKED_RATIO_BPS=1000`, 10%)
   are filled in: testnet launch values (Q76), revisited before mainnet. `SA_ETH_USD_FEED` is Chainlink's ETH / USD
   on Base Sepolia, from Chainlink's data feeds documentation. `builder.json` names a code-runner the scan never calls:
   the builder's config reader requires one.
3. **Start the server**, in `/opt/verdikta-verifiers/stake-attestation`, once verifiers.verdikta.org resolves to the
   host:

   ```bash
   (cd server && sudo npm ci --omit=dev --ignore-scripts) && (cd builder && sudo npm ci --omit=dev --ignore-scripts)
   # the scan's limits under the user's Docker (above), now that the builder's dependencies are installed
   sudo -u verifiers DOCKER_HOST=unix:///run/user/$(id -u verifiers)/docker.sock node deploy/check-scan-limits.mjs
   sudo cp deploy/client.env client/.env.production.local   # and fill VITE_SA_CONTRACT from step 1
   (cd client && sudo npm ci --ignore-scripts && sudo npm run build)
   sudo rsync -a --delete client/dist/ /var/www/verifiers.verdikta.org/
   # the certificate, while the distribution's default site still answers on port 80 from /var/www/html
   sudo certbot certonly --webroot -w /var/www/html -d verifiers.verdikta.org --deploy-hook 'systemctl reload nginx'
   sudo install -m 0644 deploy/nginx/verifiers.verdikta.org.conf /etc/nginx/sites-available/verifiers.verdikta.org
   sudo install -m 0644 deploy/nginx/verifiers.verdikta.org-headers.conf /etc/nginx/snippets/
   sudo ln -s /etc/nginx/sites-available/verifiers.verdikta.org /etc/nginx/sites-enabled/
   sudo rm /etc/nginx/sites-enabled/default
   sudo nginx -t && sudo systemctl reload nginx
   sudo install -m 0644 deploy/systemd/verdikta-verifiers.service /etc/systemd/system/
   sudo systemctl daemon-reload && sudo systemctl enable --now verdikta-verifiers
   curl -s http://127.0.0.1:5009/health && curl -s https://verifiers.verdikta.org/api/status
   ```

   The site's HTTP server keeps answering certbot's challenges from `/var/www/html`, so renewals need nothing more.
   One server per deployment: its keeper is the only keeper (see "The feed, the record and the badge").
4. **The first listing goes through the signing workflow with required reviewers on** (owner decision Q51): a real
   listing, its proof and its wallet, through the site. Its page shows `awaiting_approval` until the owner approves
   the run; then check what `docs/builder-kms-signing.md` step 8 lists (the attestation says `trust: production` and
   the key id, and CloudTrail shows one `Sign`).
5. **Turn off required reviewers**, an owner step, after that listing passes and before outside makers list:
   `docs/builder-kms-signing.md`, "With reviewers off". It is a GitHub setting; nothing here changes with it.
6. **Seed listings** on Verdikta repositories with `fixWindowDays` 0 and 7 (the form's fix window, in days). A maker
   has at most one open listing per artifact hash, which is the repository and the commit (the scope is not part of
   it), so the two seeded listings of one maker go at two different commits, and each of those commits holds
   `.verdikta/stake-control.json` naming the maker ([`docs/control-proof.md`](docs/control-proof.md)). List and fund
   each through the site.
7. **Run the smoke check** for each seeded listing's artifact hash, from the checkout that deployed (it holds
   `deployments/`):

   ```bash
   cd stake-attestation/onchain
   read -rs SA_RPC_URL && export SA_RPC_URL   # a Base Sepolia endpoint, typed, so it is in no history
   npm run smoke -- --deployment deployments/84532-base_sepolia.json --site https://verifiers.verdikta.org --hash 0x…
   ```

   `scripts/smoke.js` asks the site's `/api/status` which deployment it serves, reads `GET /api/records/<hash>`, and
   calls the lens's `recordByHash` at the block that answer is of, by its hash. It exits 0 only when both answer for
   the hash, the site's record is fresh, every listing is on it or apart from it, and every fact both carry agrees
   (uints as decimal strings, enums by name, the record restricted to the listings the site counts, the artifact
   hashing to the key); 1 names each miss or difference; 2 is a usage error. It never prints the RPC URL.

### The rate limits

nginx's `limit_req`, per client address, on `/api` only, answering 429 past a burst:

| Zone | Routes | Rate, burst | Why |
|---|---|---|---|
| `verifiers_api` | every request under `/api` | `5r/s`, 30 | The client's fastest call of its own is its poll of a listing being built: `GET /api/listings/:id` every 500 ms at first, backing off to every 5 s (`client/src/lib/api.js`). A page load makes 2 or 3 calls (a record and its badge, or the feed and a record), and the feed and records are read once a page, never polled. One tab never uses half the rate; the burst covers several opened at once. |
| `verifiers_work` | every POST under `/api` | `12r/m`, 12 | Each POST starts work or takes a wallet sign-in challenge: the listing request's challenge and the request itself, a scan's or a dispute statement's challenge and its answer, a statement's pin, a contract's control proof (four at a time on the server), the deployment message. A maker's whole session is fewer than 12. |
| `verifiers_build` | `POST /api/listings`, in every spelling the server routes to it (Express matches any case and an optional trailing slash, so nginx keys the zone on a case-insensitive map of the method and path; `server/test/deployRoutes.test.js` holds the two together) | `2r/m`, 2 | A submission starts a build in Verdikta's signing workflow. The server's build budget still decides how many run (3 a wallet, 5 a repository owner, 20 in all a day); this keeps one address from filling the queue's 8 places. |

The server sees every request from 127.0.0.1 and keys nothing on a client's address, so it needs no trusted-proxy
setting. A CDN or another proxy in front of nginx would make every client one address: nginx would then need
`set_real_ip_from` and `real_ip_header` for it. Bodies: 2 MB on the two listing routes, in any spelling (the server takes 1 MB and
answers its own 413 between), 64 KB on the rest of `/api` (the largest other body is a dispute statement's 32 KB),
16 KB elsewhere. Waits: 5 s to reach the server, 120 s for its answer (the slowest is a dispute statement, pinned with
a 60 s timeout).

### The Content-Security-Policy

The header file allows exactly what the built client loads and connects to: its own scripts, stylesheet, font (Inter,
a file of the build: `client/src/fonts/`) and images (the badge and the site's icon), `/api`, and the off-origin URLs
its build calls, the RPC endpoint and each IPFS gateway of
`deploy/client.env`, by origin. No `unsafe-inline` or `unsafe-eval`, no wildcard, `frame-ancestors 'none'`,
`base-uri 'none'`, `object-src 'none'`, `form-action 'none'`. The build has no inline script or style (index.html loads
one module), so there is no hash or nonce to go stale. A browser wallet works under it: an extension puts its provider
in the page as a content script, which the page's policy does not govern, and its RPC traffic leaves from the
extension. HSTS (a year, no preload),
`X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` and a Permissions-Policy denying every feature the
site does not use are in the same file. Changing the RPC endpoint or a gateway is a change to `client.env` and to the
header file together: `shared/test/repo/deploy.test.js` holds them to each other.

The check page asks the gateways of `VITE_IPFS_GATEWAY` (`https://gateway.pinata.cloud,https://ipfs.io`) in that
order, and the next only when one fails to deliver: a network error, an answer that is not 2xx, or no whole body
within 60 s, so at most 2 minutes for the two (`client/src/lib/fetchCiphertext.js`). A body that arrives is checked as
it is against the claim's `ciphertextSha256` on the chain: wrong bytes are a bad disclosure, never retried at another
gateway, so the list adds no trust. The record page links an archive to the first.

`npm run test:e2e:csp` in `client/` serves the production build with exactly that file's headers
(`e2e/support/headerServer.mjs`: the RPC endpoint and each gateway mapped to a stand-in of the test stack's own and a
report-uri added, nothing else changed) and runs every Playwright flow, failing on any `securitypolicyviolation` event,
CSP console error or report. CI runs it, `nginx -t` on the site config as installed (a throwaway certificate at certbot's paths),
and nginx itself in front of a stub server (`shared/test/deploy/nginxLive.test.js`): the redirect, the headers on every
kind of answer, the proxy, the body limits and the rate limits, polling included.

### Upgrade and rollback

An upgrade is another release commit: check it out in `/opt/verdikta-verifiers`, `npm ci` the server and the builder
again, rebuild the client into the web root, compare `server.env` with the new `deploy/server.env.example`, and
`systemctl restart verdikta-verifiers`. A rollback is the same with the earlier commit. Either way **keep `SA_DATA_DIR`**
(`/var/lib/verdikta-verifiers/data`): the indexer resumes from its cursor, the build budget keeps its counts, and the
keeper keeps the record of its transaction in flight, which is what stops a restart from sending a call twice.

**A rollback or an upgrade across a `@verdikta/common` change can drop earlier listings from the record and the feed.**
The site counts a listing only when its archive is, byte for byte, the one the installed common rebuilds from its
members ("The feed, the record and the badge"; `readSignedListing`, `shared/src/builderSignature.js`). A common release
that changes those bytes (the query, the panel, a member's form) makes every listing built under another release fail
that check: it leaves the record and the feed, shown apart with no amount, until a server on its release runs again.
Nothing on-chain changes, and the kit does not work around it.

### The test site

https://test.verifiers.verdikta.org is a second instance on the same host: the release this branch builds, on a
contract of its own on Base Sepolia, for testing before it replaces the first. The two share the host, its nginx,
Node.js, Docker's packages and the Let's Encrypt account, and nothing else. A change to one never touches the other's
files, and `deploy/test-site.sh` refuses to write any path of the first site's.

| | The first site | The test site |
|---|---|---|
| nginx | `deploy/nginx/verifiers.verdikta.org.conf` (holds the two default servers) | `deploy/nginx/test.verifiers.verdikta.org.conf`: the same with its own zone, map, upstream and TLS cache names, and no default server (nginx takes one per address and port) |
| Headers | `deploy/nginx/verifiers.verdikta.org-headers.conf` | `deploy/nginx/test.verifiers.verdikta.org-headers.conf`, the same headers |
| Unit, user | `verdikta-verifiers.service`, `verifiers` | `verdikta-verifiers-test.service`, `verifiers-test`, with its own rootless Docker |
| Server | 127.0.0.1:5009 | 127.0.0.1:5010 |
| Checkout | `/opt/verdikta-verifiers` | `/opt/verdikta-verifiers-test`, at its own release commit |
| Environment | `/etc/verdikta-verifiers/server.env` | `/etc/verdikta-verifiers-test/server.env`: `deploy/server.env.example` with `deploy/test-site.env`'s lines |
| State | `/var/lib/verdikta-verifiers` | `/var/lib/verdikta-verifiers-test` |
| Web root | `/var/www/verifiers.verdikta.org` | `/var/www/test.verifiers.verdikta.org` |
| Keeper | its own account | another account of its own, made on the host by step `keeper` |
| Signing runs | the caller's `stake-attestation-site-build.yml`, prefix `verifiers` | the caller's `stake-attestation-site-build-v2.yml`, prefix `testverifiers` |

`server/test/deployTestSite.test.js` holds the test site's files to the first site's, so the deploy tests above hold
for both, and CI's deploy job runs `nginx -t` and the live nginx test with both configs installed side by side.

**Its own user.** The test site's server runs a newer release than the first's. Under a user of its own it can read
neither the first site's environment file (its keeper key and credentials) nor its state, and its scans run under a
Docker daemon of their own. The cost is a second rootless daemon and a second copy of the scan's images.

**Its signing workflow.** The caller repository pins one builder commit per workflow file, and the archive a build
makes must be the one this release's `@verdikta/common` rebuilds ("Upgrade and rollback"). The test site's release
uses another common than the first site's, so it needs a workflow file of its own in the caller: the caller template
at the test site's release commit (`docs/builder-kms-signing.md`, the owner's step 4, as
`stake-attestation-site-build-v2.yml`), with the template's `name:`. The signing role's trust policy names one
`job_workflow_ref`, so it takes the second commit as a second value of that key (the owner's step 2). The same KMS key
signs for both sites. A token of its own for `SA_BUILD_WORKFLOW_TOKEN` (the owner's step 6) lets either site's be
revoked alone. Each server lists and cancels only runs of its own file under its own prefix.

**The agents' documents.** `client/public/agents.txt` and `llms.txt` name the first site and the `main` branch. Step
`client` rewrites exactly two strings in the built copies, and nothing else: `https://verifiers.verdikta.org` becomes
`https://test.verifiers.verdikta.org`, and `git clone --branch main https://github.com/verdikta/verdikta-applications.git`
clones `--branch beacon`. It stops when either string is missing before the rewrite or left after it, so a change to
the documents' wording stops the install instead of passing silently. Those two strings are all the documents say
of either: the clone line is the one place that names this repository's branch (the prose points at that line, and
every file of the repository is named by its path in the clone, never by a link to a branch), and the site's origin
is in every address of the site, the maker's `VERDIKTA_SITE_URL` line among them. So the rewritten copies agree with
themselves: `client/test/agentDocs.test.js` makes the same two replacements and holds the result to the rules it
holds the documents to.

**The install**, from a checkout of this branch, each step as root on the host and each one checked before the next.
The contract first, on the machine with the deployer's key, as launch step 1 (with the v2 aggregator), then
`node scripts/verify-deployment.js` there.

```bash
ssh <host> 'bash -s' -- pre < stake-attestation/deploy/test-site.sh
ssh <host> 'bash -s' -- user < stake-attestation/deploy/test-site.sh
ssh <host> 'bash -s' -- checkout <the release commit> < stake-attestation/deploy/test-site.sh
ssh <host> 'bash -s' -- scanlimits < stake-attestation/deploy/test-site.sh
ssh <host> 'bash -s' -- keeper < stake-attestation/deploy/test-site.sh
ssh <host> 'bash -s' -- contract <the address> <deploymentBlock> < stake-attestation/deploy/test-site.sh
ssh -t <host> bash /opt/verdikta-verifiers-test/stake-attestation/deploy/test-site.sh secrets
ssh <host> 'bash -s' -- envcheck < stake-attestation/deploy/test-site.sh
ssh <host> 'bash -s' -- client <the address> < stake-attestation/deploy/test-site.sh
ssh <host> 'bash -s' -- http < stake-attestation/deploy/test-site.sh
ssh <host> 'bash -s' -- cert agree-tos < stake-attestation/deploy/test-site.sh
ssh <host> 'bash -s' -- start < stake-attestation/deploy/test-site.sh
ssh <host> 'bash -s' -- nginx < stake-attestation/deploy/test-site.sh
ssh <host> 'bash -s' -- status < stake-attestation/deploy/test-site.sh
```

`keeper` prints only the new account's address, which needs a little Base Sepolia ETH before `start`. `secrets` asks
for `SA_RPC_URL`, `SA_PINATA_JWT` and `SA_BUILD_WORKFLOW_TOKEN` without echoing them. `http` installs the config's HTTP
server alone (between its marker lines), so certbot's challenge for the new name is answered before the certificate
exists. `cert` checks that the name's A and AAAA records are this host. Its renewal hook runs `nginx -t` before it
reloads. Every step that reloads nginx runs `nginx -t` first and reads the first site's `/api/status` after.

**Rollback.** Step `rollback` stops and removes the test site's unit, takes its config and headers out of nginx,
checks with `nginx -t`, reloads, and reads the first site's status. Its user, checkout, environment, state, web root
and certificate stay, so a reinstall is `start` and `nginx` again. `purge yes-delete-keeper-key` removes them too, the
keeper's key with them.

## The listing API

`server/` (node P4a) turns a maker's draft into the two archives arbiters read and the
arguments of `list()`. `POST /api/listings` takes `{ spec, knownIssues?, allowlist?, juryClass?,
maker, deploymentProof?, auth }`: the draft `code_review.json` with its stake block and the maker's
age disclosure key, the known issues when `stake.knownIssues` names them, up to 64 invited hunters,
the listing's class (`small`, `medium`, `large` or `jumbo`; `small` when absent), whose jury and
beacon flag go into the listing's oracle terms (signed with the rest of the request), the address of the maker's wallet (required: the project names it in its repository, and the
baseline scan's findings are served to it, below), a contract listing's signature from its
deployer or owner, and the maker's wallet's signature of the challenge
`POST /api/listings/challenge` answers for this request: without it anyone could get an archive
signed, with a disclosure key of their own, by naming a project's address as the maker. Before
any build it decodes the disclosure key with common's `parseDisclosureKey`, checks the draft with common's
validator (over the builder's stand-ins for the fields the builder measures) and refuses what
`list()` would refuse or could not encode (decision D8's windows, a repository URL that is not
printable ASCII within 512 bytes, an amount beyond uint256, a value at risk that is not whole
dollars, more than 256 known issues) and file names that collide with each other, with an
archive member or with the builder's own files: 400 with the issues. A bad entry of `stake.documents`
(below) is reported at its own path, `/spec/stake/documents/<index>`, with common's own code for it.
Otherwise it answers 202 with an id, and `GET /api/listings/:id` follows the listing:

| Status | |
|---|---|
| `queued`, `checking` | waiting for a build slot; the project's proof read at the listed commit ([`docs/control-proof.md`](docs/control-proof.md)) |
| `building` | in the builder: `verdikta-build-env build`, then `sign` in a process of its own, each given `--maker` |
| `refused` | `refusal` (`code`, `detail`) when the proof refused it or the server measured it too large for the code-runner's request, otherwise `validationReport` says why. Nothing is built, signed or pinned: a failed verified-source check ends here too |
| `scanning` | accepted and checked, both archives built; the baseline scan runs |
| `pinning` | both archives are being pinned |
| `ready` | `archives` (both CIDs, their SHA-256 and their members') and `list`: `params`, `listingCid`, `disputeCid` and `knownIssueIds`, in JSON ethers takes as it is (uint256 and uint64 as decimal strings, bytes32 as hex); `params.disclosureKey` is the 32 bytes the archive's age recipient encodes |
| `error` | anything else (the builder or pinning failed, or the result did not check out); nothing is issued |

An accepted build is checked before anything is issued: every step of its report passed (for
a contract, the verified source matched), the built `code_review.json` keeps every term the
maker submitted, the known issues are the bytes the server sent, and both archives pass what
the External Adapter checks in `cids[0]` (common's manifest validator, the six outcomes, the
spec, the `code-standard` envelope, the attestation under the configured trust, the known
issues and the baseline) and this site's own rules: exactly these members, common's panel for
the archive's role and common's `buildClaimQuery` output as the query. The listing must also fit its
share of the code-runner's request ([A listing's size](#the-environment-builder)):
`LISTING_REQUEST_TOO_LARGE`, with the size and the bound, whichever of the builder and the server finds
it, and counted by reason on `/api/status`.

**What a known issue does** (owner, 2026-11-10, Q73 #5; common's claim query, version 2). A claim whose root cause is a
listed known issue settles DUPLICATE, its bond back and no award, whatever the entry says about why: an entry that calls
the behaviour intended or accepted is a known issue all the same. To mark a behaviour as no bug at all, leave it off known
issues and document it as intended in the code (NatSpec) or in a listing document (`stake.documents`, below), so a claim
about it then falls under INVALID: the behaviour its PoC asserts is not required of the code. The site's listing form says
both at its known-issues fields.

**A jury the aggregator refuses** (review 2026-11-26 #19, an accepted limitation). `setOracle` checks a listing's jury
structure only; the aggregator's live, owner-set limits (K ≤ `maxJury` and the keeper's shortlist, T+ < timeout (at least 900 s) ≤
`maxTimeout` and ≤ one day) are checked by each request, at reveal. A listing can therefore be listed with a jury every
reveal will be refused for, or become one after an owner change, and a claim on it discloses its finding to the maker
with no payout path (its bond and prepay come back). Checking that is the hunter's, before committing:
`juryProblem(listingId)` (lens) names the reason (`""` when the jury can run); the tool refuses a commit with
`JURY_NOT_RUNNABLE`, and the record page shows it on the listing. Before tightening a limit, the owner runs
`example-bounty-program/server/scripts/limitImpact.js` to see which listings and bounties it would strand.

**An exact copy of an earlier finding** (review 2026-11-26 #9). A request carries only the 8 most recent prior
findings, so a jury may never see an older one. The contract therefore keeps, per listing, the `archiveHash` of every
valid finding it publishes (`ClaimLogic.settle`, a namespaced storage slot). A later claim on the same listing with the
same `archiveHash` settles DUPLICATE, bond back and no award, whatever its verdict, and emits `ExactDuplicate(claimId,
listingId, priorClaimId)` before `Settled`. The hash binds the disclosed bytes, so this catches byte-identical copies
only; a reworded copy is still for the jury (and the maker's dispute) to catch. It is checked at settle, so a commit
reserves nothing: only a finding proven and judged valid holds its archive, and claims settle in commit order. Ask
`validFindingOf(listingId, archiveHash)` at the StakeAttestation address before committing (0 when none). On the record
such a claim is a plain DUPLICATE (`otherDuplicates`).

**Documents** (owner decision Q61 (a); node P20). A draft may name, in `stake.documents`, up to 16 globs for the
files where its code's requirements are written: the README, specs, interface docs, such as `README.md` or `docs/**`.
The jurors' first question is whether the behaviour a PoC asserts is required of the code at all, and these are the
maker's own statement of it: the arbiters' code-runner reads the files at the listed commit and puts them in the
jurors' context pack right after the in-scope source (common's `selectDocuments`, at most 32 files of at most
1,000,000 bytes of UTF-8 text each). The rules are `@verdikta/common`'s (`docs/CODE_REVIEW_SPECIFICATION.md`,
"Stake documents"), and nothing here copies them: the listing form checks each line in the browser with common's
`documentGlobProblem` and shows the code common's validator gives it (`STAKE_DOCUMENT_OUTSIDE_REPOSITORY`,
`STAKE_DOCUMENT_NOT_PLAIN`, `STAKE_DOCUMENT_GLOB_INVALID`, `STAKE_DOCUMENT_DUPLICATE`), and the API passes the draft
through common's validator, as for every field. Documents never widen the scope: a finding's affected paths must still
be in scope, and the claim's query is the same with or without them. Which files the tier reads is decided at the
listed commit, so the builder's report lists them before anything is funded (below), and the feed and the record show
each listing's globs. A listing without documents is unchanged, byte for byte. A report can be accepted only with the
builder's `documents` step when the draft names documents, and never with one when it names none.

**The archives.** Both hold `manifest.json` (`codeReview`, the primary file and the panel),
`primary_query.json` (`buildClaimQuery(spec)` and the six outcomes) and the builder's
`code_review.json`, `attestation.json`, `baseline.json` and `known_issues.json`, byte for byte.
The listing archive's panel is common's `CODE_STANDARD_PANEL` and the dispute archive's
`CODE_STANDARD_DISPUTE_PANEL`; nothing else differs. The ZIP is stored, with a fixed timestamp
and member order, so the same files always give the same CID.

**Pinning** (`SA_PINNING`): `mock` (in memory, for development and tests; refused in
production), `kubo` (a daemon's RPC API at `SA_KUBO_API_URL`), `filebase` (its IPFS RPC API,
token in `SA_FILEBASE_TOKEN`) or `pinata` (JWT in `SA_PINATA_JWT`). Uploads ask for CIDv1 with
raw leaves, and an answer in the raw-block form must be the CID of the bytes sent.

**Config** comes from the environment only; `server/src/config.js` lists every variable: the
trust the attestation is checked under (`SA_ATTESTATION_TRUST`, `production` by default; `dev`
is refused in production and on Base), the builder's command line and config
(`SA_BUILDER_BIN`, `SA_BUILDER_CONFIG`), the variables each builder step gets besides `PATH`
and `HOME` (`SA_BUILDER_BUILD_ENV`, `SA_BUILDER_SIGN_ENV`, never one of the server's own `SA_`
variables), the build queue, and the oracle parameters (`SA_ORACLE_*`; the class is common's
`code-standard`). A listing's jury is its class preset's unless `SA_ORACLE_JURY="K,M,N,P,timeout"`
gives every listing one jury (for a chain whose arbiters cannot seat the presets, or a longer
round; the end-to-end run sets 6,5,4,3,900); it is checked as `list()` checks it. An arbiter's job may take up to 840 s on a code-review evaluation
(the arbiter's `chainlink-node/basicJobSpec`), and commits are taken only until the deadline. So every
listing's round timeout is at least 900 s, which is also the shortest timeout the aggregator accepts and what every preset has (`LISTING_ROUND_TIMEOUT` in `shared/src/classPresets.js`); the
aggregator's `maxTimeout` must allow it (7,200 s by default; the deployed testnet contracts still have 3,600 s until the next deployment).
**Excluded classes.** A maker may leave arbiters of other classes out of every jury of a listing, claim
rounds and panels alike: after `list` and before the opening `fund`, `excludeClasses(listingId, excluded)`
takes up to three class IDs packed 64 bits each (0 clears; a fourth is refused, `too many excluded classes`). An arbiter registered in the listing's class and
also in an excluded class is never drawn. Once the listing is funded the list is a fixed term, readable as
`excludedClasses(listingId)` at the StakeAttestation address and announced by `ListingExcludesClasses`.
A maker uses it to leave out a class it does not trust, for example one where an arbiter raised its scores
with its own requests. The site does not offer it yet: call the contract directly.

`SA_ORACLE_JURY` sets another timeout, up to the aggregator's `maxTimeout` (7,200 s by default; 3,600 s on the deployed testnet contracts until the next deployment) and never above one day (86,400 s). A round's T+ is the aggregator's `tPlus()` (155 s) or a sixth of its timeout, whichever is longer (155 s for 900 s, 600 s for 3,600 s). `SA_ORACLE_BEACONS=on`
asks for beacons on every listing; off, only a class that asks for them (Jumbo) has them. A credential is named by its variable and read when it is used, so the
parsed config holds none.

**Stopping a build.** Each builder step runs in a process group of its own, with `TMPDIR` inside
a build folder the server removes, so the builder config leaves `workDir` unset. The builder
bounds each of its own steps and cleans up after them; the server's `SA_BUILDER_TIMEOUT_MS`
(4 h) is a backstop above those limits. When it fires, or when the builder exits leaving
processes behind, the group gets SIGTERM (the docker CLI passes it to the container it is
attached to), `SA_BUILDER_GRACE_MS` to stop and then SIGKILL, and the step ends only once the
group is empty. A step the server had to stop keeps its build slot until the server restarts:
a container it started runs under the Docker daemon, and nothing confirms it has gone. The log
says to check the host for containers labelled `io.verdikta.builder=1`.

### The baseline scan and the maker's sign-in

Between listing and open the server scans the staked version (design §8.3, node P4b2): once a
build is accepted and both archives are built and checked, and before they are pinned, it runs
`verdikta-build-env scan` on the built `code_review.json`, in a process of its own like `build`
and `sign` (the variables in `SA_BUILDER_SCAN_ENV` besides `PATH` and `HOME`; `--agent` only with
`SA_SCAN_AGENT=on`). The builder writes `scan-findings.json` into a new folder inside the step's
owner-only folder; the server reads it once, keeps it in memory with the listing (as it keeps the
listing itself; nothing survives a restart) and removes the folder. The archives are fixed
before the scan runs, from the builder's files only. A scan that fails does not hold the
listing back: the scan is not a judgement, and the maker reads why it failed. A request that
names no `maker` is not scanned (`scan.status` is `skipped`, `reason` `NO_MAKER`): nobody could
read the findings. A listing that is refused or not issued is not scanned (`not_run`).

**What is public and what is the maker's:**

| | Who sees it |
|---|---|
| The listing view (`GET /api/listings/:id`): status, validation report, both archives' CIDs and members, the arguments of `list()`, the disclosure key's public half, `maker`, and `scan`: `{ status }` (`pending`, `running`, `skipped` with its `reason`, `not_run`) or `{ status, finishedAt }` (`done`, `error`) | anyone with the listing's id |
| The listing and dispute archives, `known_issues.json` (the maker's own list, byte for byte) and what `list()` stores | everyone: pinned and on-chain. Never anything of the scan |
| The record mirror and the feed (node P4b1) | everyone. Never anything of the scan |
| The scan's document: every finding, the files in scope and skipped, each tool's status and what it did not read, the agent pass's summary, a failure's code and detail | the maker's wallet only, through `POST /api/listings/:id/scan` |
| The server's log | the operator: that the scan ran and its outcome's error code, never a finding, a count, a file name or a tool's output |

No refusal or error the server answers carries anything of the scan beyond its status.

**Signing in.** The findings go to the address in the listing request, proven with a wallet
signature over a one-time challenge (`server/src/auth/walletAuth.js`, written to be reused by
any route that one address may use):

1. `POST /api/listings/:id/scan/challenge` (no body) answers `{ action, resource, address, nonce,
   issuedAt, expiresAt, message }`; 409 `LISTING_HAS_NO_MAKER` when the request named none.
2. The maker's wallet signs `message` exactly as given, with EIP-191 `personal_sign`
   (`signer.signMessage(message)` in ethers).
3. `POST /api/listings/:id/scan` with `{ nonce, signature }` answers `{ id, maker, status, scan,
   error }`: `scan` is the builder's `scan-findings.json`, or null with the server's `error` when
   the scan step left no document. 403 `NOT_THE_MAKER` when another wallet signed; 401
   `CHALLENGE_UNKNOWN` (answered already, never issued, or forgotten after expiry),
   `CHALLENGE_EXPIRED`, `CHALLENGE_MISMATCH` (issued for another listing or action) or
   `SIGNATURE_INVALID`; 400 `AUTH_REQUEST_INVALID`; 409 `SCAN_NOT_READY` with the public status
   while the scan has not finished, checked before the signature so asking early costs nothing;
   a body that is not JSON is 400 `BODY_NOT_JSON`, one over 4 KB 413. Every answer of both
   routes is `Cache-Control: no-store`.

The message is ASCII, one field per line, joined with `\n`, no final newline:

```text
Verdikta stake attestation: sign in
Sign to read the baseline scan of a listing you made. This is not a transaction: it costs nothing and moves no funds.

Version: 1
Action: read-scan
Resource: listing:<the listing's 32-hex id>
Address: <the maker's address, EIP-55>
Nonce: <32 lowercase hex: 16 random bytes>
Issued At: <UTC, ISO 8601 in whole seconds, e.g. 2026-11-02T10:00:00Z>
Expiration Time: <Issued At + SA_AUTH_CHALLENGE_TTL_MS, the same form>
```

The server never reads the message back from the client: it rebuilds it from its own copy of the
challenge and recovers the signer with ethers' `verifyMessage`. A nonce answers one attempt,
whatever its outcome (a malformed signature or another wallet's uses it up too), and nothing
after its expiry (5 minutes by default; at most 32 open
challenges per listing and 10,000 in all, else 429). Only ECDSA signatures of externally owned
accounts are checked: a contract wallet (EIP-1271) cannot sign in, so a project whose treasury is a
multisig names an externally owned wallet in its file. The listing request's own challenge waits in
a pool apart (`list-version`, resource `list-request:<the request's SHA-256>`): anyone can ask for
one, and a flood of them takes nobody's sign-in for a scan or a dispute with it.

**Tests.** `npm test` stubs the builder behind its interface, and pins to the mock store or to
local doubles of kubo, Filebase and Pinata through a fetch that refuses every host but
loopback. The chain tests copy `onchain/contracts` into `server/.hardhat/` (untracked), compile
them with onchain's settings, and send `list()` and `fund()` with the server's JSON on the
in-process Hardhat network against the mock aggregator. `npm run test:builder` (after `npm ci`
in `builder/`) runs the real builder's command line through the API on a draft the builder
refuses at its first step, and the real `scan` on a repository it cannot fetch, which need no
Docker. The scan's tests stub the scanner the same way, and mark every finding with a string
made per run that they look for in the view, both archives, `known_issues.json`, the arguments
of `list()`, every log line and every refusal, and, once the listing is listed and funded on the
in-process chain, in the feed, its events, the record, the badge and the status.

## The feed, the record and the badge

With a deployment configured (`SA_CONTRACT_ADDRESS`, `SA_CHAIN_ID`, `SA_FROM_BLOCK`,
`SA_RPC_URL`), `server/src/site/` (node P4b1) indexes the contract and serves, all of one block,
the indexer's cursor, read by its hash (EIP-1898), so a reorg never mixes two branches in one
answer. Each answer says whether it is `fresh`: the last sync that reached the confirmed head and
the indexed block are both within `SA_MAX_STALENESS_SECONDS` (600).

| Route | |
|---|---|
| `GET /api/feed` | every listing that counts and takes commits (a builder's signature and the project's proof, [`docs/control-proof.md`](docs/control-proof.md); Open, its paid period not over), and `notCounted`, the others apart: hash, artifact, image, scope and `documents`, the listing's document globs (from its listing archive, used only when the archive is the listing the chain stores; `[]` when it names none, `null` while an archive answer the site stored before it read documents is read again, which keeps that answer as it was if the gateway fails), award table, lowest class counted, bond, windows (seconds, the 1-hour disclose window included), opened-at, funded-until, days open, claims so far, the claims open now (`pendingClaims`, and `headClaim`, the earliest of them or `null`: claims reveal in commit order, so these are the ones a new claim waits behind), escrow remaining, owed, value at risk, invited, labels, both CIDs and the disclosure key. Unfunded, depleted, rolled, closed, lapsed and held listings are not in it (design §15; a held one: "A held listing", below). Node P35 added two fields and changed none: `disclosureRecipient`, the age recipient (`age1…`) of the same 32 bytes as `disclosureKey` (`shared/src/disclosureKey.js`), and `sameRepository`, every other listing the site indexed whose `artifact.repo` is the entry's, exactly as listed, that opened (one that never opened takes no claims, and anyone can make one for the gas of `list()`), at any commit and in whatever state it is in now: each one's id, artifact hash, artifact, state and lapsed at the answer's block, `heldAt` (below), whether it counts, and its page (`/#/fund/<id>`), oldest first |
| `GET /api/feed/events?after=&limit=` | the contract's events of listings and claims, in chain order (design §13.4: the feed is those events), paged by `next` (`<block>:<logIndex>`) |
| `GET /api/records/:hash` | `record`: the lens's `recordByHash` for the hash at the indexed block, field for field (uint as decimal strings, enums by name), over the listings that count (`notCounted` holds the others, apart, each with its state, lapsed and `heldAt`; `artifact` and `fork` say what the record is of; `documents` each counted listing's document globs, from its archive), read in `recordPage` pages when it is long; `labels`, each counted listing's (`labels.listings[<id>]`, with `heldAt`, below); `badge`; `history`: the indexed events of the record's listings, the published claims and the days since the last valid finding; `integrity`: per listing, the claims that failed integrity, by check, apart from the other duplicates (below); `sameRepository` (node P35): the listings of the record's repository on its other versions that opened, each as in the feed. 404 for a hash with no opened listing |
| `GET /api/records/:hash/badge.svg` | the badge; "record unavailable" when the record is not fresh or cannot be read |
| `GET /api/status` | the indexer's cursor, the keeper's address, transaction in flight and last result, and refused listing attempts by reason (`listings.refused`: no address or repository name, kept beside the state) |

**Only valid findings are published** (design §14). A claim's events appear in full once it
settled LOW..CRITICAL (the record's findings); every other claim's events (INVALID, DUPLICATE,
pending, expired) keep only their claim and listing ids, so the site never republishes their
archives, keys, ciphertext, hunter or verdict. The record's counts and flags are the contract's.

**The indexer** reads every event of the deployment from `SA_FROM_BLOCK`, in chunks of
`SA_LOG_CHUNK_BLOCKS`, only up to `SA_CONFIRMATIONS` (10) blocks below the head, and commits each
chunk with its cursor in one atomic write to `SA_DATA_DIR/state.json` (one writer per folder, by
numbered lock files: a process takes the next number only when the highest one is released or
its process is gone, keeps it only if it is still the highest, and lock files are never removed,
so the folder keeps one small file and a release marker per start; a folder of another
deployment is refused). A restart resumes after the last
committed chunk. Each sync asks the endpoint for its chain id (`eth_chainId`; the provider's
request cache is off) and compares the cursor's stored block hash with the chain's; after a
reorg it rolls back to the newest block it read (within `SA_REORG_WINDOW_BLOCKS`) that is still
on the chain, drops the events after it and reads again from there, or from `SA_FROM_BLOCK` if
none is. A chunk whose blocks changed while it was read is not committed. Each `Listed` event is
stored with `terms`, the listing's fixed windows, award table, narrow-INVALID floor and
confirmation size, read once with `getListing` at that event's block by its hash, and dropped with
it on a reorg; nothing else of a stored event is not the log's. A `Held` event (the maker's `hold`)
is stored like any other, the listing and the time, with nothing read from the chain for it.

**The projection** (`server/src/site/projection.js`, node P18) folds the settlement safeguards'
events (`Appealed`, `ConfirmationRequested`, `ConfirmationRefunded`, `ConfirmationNoVerdict`,
`NarrowInvalid`, `NarrowInvalidFloorSet`, `ConfirmAboveWeiSet`) into each claim's dispute-panel
round kind and result, its appeal window and the appeal's re-trigger deadline, its confirmation's
state, window and rounds, a narrow INVALID and where settle sent the bond; each listing carries its
floor and size, and `/api/status` the program values the next listing gets (`program`, null for
one set before `SA_FROM_BLOCK`). The keeper reads every claim on-chain before it acts; none of this
is published for a claim that is not a valid finding.

**The keeper** (erratum E4: the aggregator never calls back) calls `finalize` when a claim's
round is over, every dispute-panel round's included (the maker's dispute, a confirmation, an
appeal), and `settle` when a judged claim may settle, from the lens's `settleableAt` and never
earlier, so it never waives a hunter's appeal (erratum E7), whatever its key; `confirm` (erratum
E9, node P18) on a Judged claim that awaits its confirmation, while the lens's `confirmWindow` is
open, and again after a round with no verdict until the deadline (`SA_KEEPER_CONFIRM=off` turns it
off; the listing's escrow pays the round, and a confirm the escrow cannot pay is never sent). A
broadcast transaction cannot be recalled, so a confirm is sent only two keeper cycles (receipt wait
plus poll interval, 150 s each with the defaults) and two minutes before the deadline, and one still
pending within one cycle and two minutes of it is replaced by a transfer to itself at once, whatever
its age (`confirmMargins`, `server/src/site/keeper.js`); and
`expire` unless `SA_KEEPER_EXPIRE=off` (it is on by default: the keeper is the only part of the product
that sends `expire`, and a claim waiting for it holds its bond and blocks its listing's later claims and
the maker's `close`). On the v2 aggregator a request only escrows the prepay, so
the keeper also drives every round in flight (a Revealed claim's round, a Disputed claim's
dispute-panel round; `SA_KEEPER_ROUNDS=off` turns this off), after the claim's own calls: `drawJury(claimId)`
on the contract from block B+2 (twice with beacons: the stage, then the jury once the quorum is in),
through the round's wallet, so the draw reward is the round's funder's and never the keeper's; and at
the aggregator (the contract's `verdikta()`), `closeCommits(aggId)` after the round's T+ with at least M commits (on Small, where M+ = M = 5, the fifth commit closes the window by itself and no `closeCommits` is needed),
`promote(aggId)` from the close block + 2, and `settle(aggId)` after a round's deadline when
`finalize` is not due (`finalize` settles a dead round itself, so it is the one normally sent). The
promote reward (1 x the clamped fee) is the keeper's: once its `ethOwed` at the aggregator reaches
`SA_KEEPER_WITHDRAW_MIN_WEI` (0.0001 ETH) it sends `withdrawEth` at the end of a cycle. The in-flight
record names the call's target and round (`to`, `aggId`), so a re-send or a cancellation is the same
call. Its key is `SA_KEEPER_PRIVATE_KEY`, read when it starts (`SA_KEEPER=off`
turns it off). It reads each claim on-chain and simulates the call before sending it, keeps one
transaction in flight at its next confirmed nonce, recorded before it is broadcast, and
resolves that record first in the next cycle or process: waited for, re-sent at the same nonce
with higher fees after `SA_KEEPER_REPLACE_AFTER_MS`, or, when the call is no longer due,
replaced by a 0-value transfer to itself. When a reorg drops a transaction it had mined, it
fills the missing nonces with transfers to itself, after cancelling a queued call that is no
longer due; a record signed by a previous key is kept until that account's nonce passes it or
its claim is over, and the same call is not sent for that claim meanwhile; an expiry is re-sent
only while `SA_KEEPER_EXPIRE` is on. A retry, a restart
or a second keeper with the same key therefore never makes a call twice; keepers with different
keys can still race, so run one per deployment or share the key.

**Labels** are the site's (the contract states facts only): `scanned` when the top award is
below `SA_BADGE_FLOOR_WEI`, `staked`, `under-staked` when the maker declared a value at risk and
the top award, priced by Chainlink's ETH/USD aggregator at `SA_ETH_USD_FEED` (no older than
`SA_ETH_USD_MAX_AGE_SECONDS`), is below `SA_UNDER_STAKED_RATIO_BPS` of it (no usable price: no
label, never a guess), and `invited` for an allowlist. The floor and the share default to
**placeholders** (0.04 ETH and 10%, `server/src/record/labels.js`) until the owner sets the
launch values at G1; `/api/status` and every record name the placeholders still in use. A listing's
labels also carry three facts of it at the answer's block: `lapsed`, `heldAt` (next paragraph) and
`live`, true only of a listing that takes commits: Open, not lapsed and not held.

**A held listing** (node P40; owner, 2026-11-23; "The contract: listings"). A maker's `hold` stops
new commits on a listing at once and leaves its state Open or Depleted, so the state alone does not
say it. The site says it in one new field, `heldAt`: the time of the hold in unix seconds (a number,
as the feed's `openedAt` and `fundedUntil`) while the listing is on hold, and `null` otherwise: never
held, or the hold has ended in a roll forward or a close. That is what the contract's `heldAt` view
answers, with `null` for its 0. The field stands beside every `lapsed` the site writes itself:

- in a listing's labels: `labels.listings[<id>]` of a record, and `labels` of a feed entry;
- in each entry of a record's `notCounted.listings`;
- in each entry of `sameRepository`, a feed entry's and a record's.

`record` stays the lens's answer field for field, so it has no such field. No existing field
changes its name or its meaning: `state` is the chain's, so a held listing reads Open or Depleted
wherever a state is given, and `labels.live`, true only of a listing that takes commits, is false
while `heldAt` is set.

A held listing is not in `/api/feed`, as a lapsed one is not, whether it counts or not, so
`labels.heldAt` is `null` on every entry there. That keeps `pendingClaims` and `headClaim` to
listings that take commits. A late claim is taken only on a Rolled, a Closed or a held listing,
and none of the three is an entry again (Rolled and Closed are final, and a hold has no resume), so
no entry's queue holds a late claim and every claim in it is one of `pendingClaims`. A held
listing's late claims are the record's `lateClaims`, never its `pending`; the claims committed
before the hold stay `pending` until they are settled or expired, and are paid as before.

The time comes from the indexed `Held` event (`server/src/site/projection.js`), and `RolledForward`
and `Closed` end it, so it is the answer's block's, like the rest of the answer. A reorg that drops
the event drops the hold with it. The event stays in `/api/feed/events` and in a record's
`history` after the hold has ended, with the time in its arguments (a decimal string there, as
every uint of an event is). The server makes no call for the hold, so against a contract with no
hold (no `Held` event, no `heldAt` view) every answer is as before, with `heldAt` `null`.

**The badge** reads "no finding at or above *class* while staked" (*class*: the listing's
lowest class counted, with "under-staked" or "invited" after it when they apply) while a
listing of the hash takes commits, only "scanned" below the floor, and "*n* valid finding(s) at
or above *class*" once the record holds one; when no listing of the hash takes commits it says
how the stake ended (closed, rolled forward, depleted, lapsed), or, when one of them is on hold,
"stake on hold since *date*" (the hold's day, UTC, `YYYY-MM-DD`; `badge.state` is `ended`, as for
the others), whatever else is true of that listing and before a listing that ended. A held listing
is never the live listing of a badge. It is drawn on lines of the
message's own parts, what it states and then the shown listing's proof under it (a contract's on
two lines), so a repository's badge is about two thirds as wide as one line would be; a line break
stands where a " · " was, and the SVG's title and aria-label hold the message whole. Every string
the server writes goes through the shared banned-words helper. The feed reads a listing archive's
`code_review.json` from the ZIP's central directory, never extracting it, with byte caps on the
download (`SA_ARCHIVE_MAX_BYTES`) and on each member read, inflated or not. Archive reads run
beside the indexer, one run at a time, so a slow gateway never delays a chain read; a failed
fetch is retried after `SA_ARCHIVE_RETRY_MS`, doubling, counted from the failure.

**Claims' content is pinned** (review 2026-11-27, item 2; `src/site/keepContent.js`). Every round of
a claim has its jury fetch the hunter-pinned ciphertext and claim archive, and a jury that cannot
does not commit: a hunter with one favourable verdict could take them offline and have the maker's
dispute and both confirmations end with no verdict. So, beside the indexer, the site fetches the
`ciphertextCid` of each `Disclosed` and the `bcid` of each `Revealed` while the claim is unresolved
(at most `SA_KEEP_MAX_BYTES`, default 64 MiB, the arbiters' cap) and pins them with the site's
pinning backend, which must answer the same CID (a raw sha2-256 CID always does; another form when
the backend chunks as the hunter's pinner did; otherwise it is logged as `KEEP_OTHER_CID` and not
kept). A fetch or pin that fails is retried with the archives' backoff, four CIDs per run.
`SA_KEEP_CLAIM_CONTENT=0` turns it off. It cannot help a round whose content was never online: the
contract's one re-trigger per claim round bounds that.

**Claims that failed integrity** (node P10, owner decision Q35; `server/src/site/evidence.js`,
`server/src/record/integrity.js`). A failed integrity check with no tamper flag settles with all weight
on DUPLICATE: bond back, no award. So on-chain it is a DUPLICATE, and the record keeps it apart. A record's
`integrity.listings[<id>]` has `failed`, `checks` (each check's name in common's order, with how many of
those claims name it), `otherDuplicates`, `unread`, `disagree` and the same again under `late`, and
`integrity.note` says what the count means; the record page shows them. `record.history` stays the chain's,
so for each listing `failed + otherDuplicates` is `outcomes[DUPLICATE]`.

The reason comes from the justification, which is untrusted text from IPFS, so a claim counts as failed only
when all of these hold:

- its `Settled` event says DUPLICATE, whatever any text says. Nothing else is ever fetched;
- its last verdict's `justificationCid` (a dispute round's replaces the first) is a list of at most 16 CIDs;
- **every** CID on it has been read: the aggregator joins the clustered oracles', and reading only the first
  would let that one arbiter move the count;
- each one starts with the block, in the writer's form: `Execution evidence v1` is the very first line, every
  line of the block is `Name: value` with each name once, the settlement is `DUPLICATE (integrity)`, it says
  `Tamper-Flags: none`, and at least one check is named, each one of common's `INTEGRITY_CHECKS`, once, in
  common's order. One unknown name makes the whole block plain. Jury text after the block is never read, and
  neither is the upload's `metadata`;
- they all name the same checks. Report hashes are not compared, since a hash can differ between hosts.

Anything else is a plain DUPLICATE, never an integrity failure: `disagree` counts the claims whose arbiters
state different settlements or checks, and `unread` the ones with a malformed list or a read not done. A failed
read (a gateway down, a file over the cap, an answer with no justification in it) is tried again after
`SA_ARCHIVE_RETRY_MS`, doubling up to 6 hours; an answer with a justification is final, because a CID names its
content. The reads run beside the indexer, one run at a time and at most 8 fetches a run, each download stopped
at 4 MiB; no request and no sync waits for one. The store keeps only the outcome of each read, by CID: known
check names and a settlement in its writer's form, never other text from the upload.

**What the count does not say.** It counts claims that failed a check. It does not say who or what caused a
failure, and a hunter's own failed run raises it too, so it proves nothing about a listing. If every clustered
arbiter wrote the same block falsely, or a gateway answered other bytes for a CID that isn't a raw hash (the
fetcher checks those), an on-chain DUPLICATE would move between the two counts. Nothing else moves: the outcome,
the money, the badge, the labels, the feed and what counts on a record read none of this. A listing that doesn't
count (P9) keeps its count off the record, like the rest of its history.

**The dispute statement** (node P6b; `server/src/dispute/statement.js`). `dispute()` takes the
statement's CID only (erratum E2: the contract writes `verdikta-dispute: <cid>` as the request's
second addendum line), and the browser has no pinning credentials, so the server pins it, for
the listing's maker only, with the same wallet sign-in as the baseline scan (action
`pin-dispute`, resource `claim:<claimId>`):

| Route | |
|---|---|
| `POST /api/claims/:claimId/dispute-statement/challenge` | `{}` → the challenge for the claim's listing's maker; 404 `CLAIM_NOT_FOUND`, 409 `CLAIM_NOT_DISPUTABLE` |
| `POST /api/claims/:claimId/dispute-statement` | `{ nonce, signature, statement }` → `{ claimId, cid, bytes, sha256 }`; 400 `STATEMENT_INVALID` (not a non-blank, well-formed string), 413 `STATEMENT_TOO_LONG` (over common's 4,096 bytes of UTF-8) or a body over 32 KB, 401 / 403 `NOT_THE_MAKER` as for the scan, 409, 502 `PIN_FAILED`, or 502 `PIN_CID_UNVERIFIED` when the backend answers a CID other than the statement's raw CID (CIDv1, raw, sha2-256: one block, the only form the maker's page can check) |

Both read the claim at the latest block (the lens's `disputeDeadline`): only a judged valid
outcome, undisputed and inside its dispute window, takes a statement. The statement and the claim
are checked before the signature, so neither refusal uses the maker's challenge up. The pin goes
to the configured backend as the listing archives do; every answer is `no-store`; without a
deployment both answer 503 `CHAIN_NOT_CONFIGURED`.

**The ABI.** The server reads the contract through `server/src/chain/abi/StakeAttestation.json`,
onchain's merged ABI (contract plus lens), and never compiles; `npm run abi` rewrites it and a
test fails while it differs from the contracts in `onchain/`. Its tests run the indexer, the
keeper (automine off, so transactions wait in a mempool), reorgs (`evm_snapshot` /
`evm_revert`), restarts and a mock ETH/USD aggregator on the in-process Hardhat network.

## The environment builder

`builder/` turns a maker's draft `code_review.json` into a listing the arbiters can run (design
§8.2 steps 1–5, §8.8; build plan A4, A6, D4). `verdikta-build-env build --config builder.json
--spec draft.json --maker <address> [--control-proof proof.json] [--known-issues known_issues.json]
--out out/` runs, recording each step in `out/validation-report.json`, the report the maker reads
before funding. Right after the spec, and before anything is fetched for a build, the `control`
step refuses a listing without the project's proof, by name (node P9;
[`docs/control-proof.md`](docs/control-proof.md)): it reads only the repository's `refs/heads` and
`refs/tags`, so a commit a host serves by id from a fork is refused. A contract's signature is
checked through the explorer the verified-source check reads. The config's optional `control`
block holds `gitHosts` (the site's `SA_CONTROL_GIT_HOSTS`), `timeoutMs` and `maxBytes`.

1. **spec**: the draft against `@verdikta/common`'s `validateCodeReviewSpec` (with stand-ins
   for the fields the builder fills; its `stake.documents` entries too, each by common's own code) and what the Foundry MVP hosts: `env.from: "foundry"`,
   `commands.framework: "forge"`; `known_issues.json` when the draft names one, in strict UTF-8 as arbiters read it, and
   not too large on its own (see "A listing's size"). Then **the commands**, by the rule arbiters hold
   claims to (owner decision Q31): `commands.build` is plain `forge build`, `test`, `testFiles` and `testIds` plain
   `forge test`, each with flags from an allowlist, and no shell. The builder holds no copy of that rule. It
   asks the code-runner, in a request that cannot start a run, so what it refuses here is what a
   claim's runner would refuse, by the same code (`COMMAND_NOT_ALLOWED`, `COMMAND_MISSING`, `COMMAND_INVALID`,
   `COMMAND_PLACEHOLDER`), before the `control` step, the fetch or the maker's setup. It first sends a shell in front of each of the
   four: a runner that lets one through has not got the grammar and stops the build (`RUNNER_WITHOUT_GRAMMAR`). The
   report's `commands` records this, and `sign` refuses a report that does not (`COMMANDS_NOT_CHECKED`).
   `commands.setup` is free-form: it runs only while the image is built.
2. **fetch**: the listed commit's objects, by id (shallow when the server allows it), from
   `repo` or a configured mirror of it, into a bare repository. git runs with no system or
   global config, no hooks or credential prompt, https only (and the local transport for a
   mirror path); nothing of the maker's tree is checked out on the host.
   - **documents**, only for a draft that names `stake.documents` (`src/documents.js`; node P20): the builder chooses
     them as the runner does, with common's `selectDocuments` over every path of the listed commit, as `git ls-tree -r`
     lists them at `baseCommit` from the objects just fetched (never a work tree, which a maker's setup could change),
     with no affected paths, since a listing has no claim yet. The report's `documents` says, for the maker, the files
     the tier would read, in order (`read`), those past the 32-file cap (`pastCap`), and those skipped, each with its
     reason (`symlink`, `submodule`, `notAFile`, `tooLarge` over 1,000,000 bytes, `notText` by common's `isDocumentText`),
     and `unmatched` the globs that match no file, each also a `STAKE_DOCUMENT_MATCHES_NOTHING` warning: a warning,
     not a refusal. A file a claim names in scope is read with the source instead. Globs that cost common's step meter
     too much to match are refused here as `DOCUMENTS_MATCH_TOO_COSTLY`, before the maker's setup runs or anything is
     built, so a listing never stalls the arbiters on its claims (they would treat it as the requester's broken
     package), and `sign` repeats the refusal. A listing that names no documents (or an empty list) has no such step
     and no `documents` in its report.
3. **build**: `docker build` of a two-stage Dockerfile. The `setup` stage is FROM the foundry
   base pinned in `@verdikta/common` (`BASE_IMAGE_PINS.foundry`, by digest), checks out the
   commit and its submodules at `/repo` (a submodule git cannot fetch is left to the setup, as
   the code-runner leaves one whose objects the image lacks) and runs the maker's `commands.setup` there as root,
   with the build's network. Its `HOME` is a build-only folder that is thrown away, and
   `XDG_DATA_HOME` is `/opt/verdikta/tools/share`, so tools installed the usual way (forge's
   solc downloads) land outside `$HOME` and `/tmp`; `$VERDIKTA_TOOLS/bin` is on `PATH` after
   the base's own directories. The final stage is FROM the same pinned base and **runs
   nothing**: it copies `/opt/verdikta/tools` (owned by root) and `/repo` (owned by uid 10001,
   the sandbox user, with the commit's objects and the installed dependencies) and declares no
   `VOLUME`, `USER`, `ENTRYPOINT` or `CMD`, so `/bin/sh` and its path are the base's, root's.
   The setup text is `setup.sh` in the build context, never Dockerfile text; the build has no
   build argument, secret or SSH agent. That is the image the code-runner's README asks for
   ("What the env image (P3a) must provide"). The setup stage's network is the build host's
   default container network: run `build` on a host whose containers can reach nothing
   private (no instance-metadata credentials, no internal services), as the ephemeral hosted
   runners of design §20 decision 3 are, or block those addresses from the build network.
4. **size**, **push**, **registry**: the unpacked size as the code-runner measures it (the layer
   sizes `docker history` lists; over 6 GB is refused before the push), the push to the
   configured registry (the image is its digest from here on), and the registry's linux/amd64
   manifest, read back and checked against the digest: over 2 GB compressed, or any `VOLUME`,
   is refused. Config may lower both limits, never raise them.
5. **verifiedSource** (a `contract` listing): the explorer configured for the listing's chain
   (Etherscan v2 API: `getsourcecode`, `eth_getCode`) against the repository's own build at
   baseCommit, made with tools the listing did not choose. In one sandbox of the pushed image
   (no network, uid 10001, read-only root, fed on stdin), the listed commit's files are laid
   out from the objects the builder fetched by id (each submodule's by the commit its gitlink
   records; never the image's checkout or objects), the image's untracked files (its installed
   dependencies) around them, never over a tracked path, as the code-runner's checkout keeps
   them (a submodule it cannot fetch over https by its gitlink commit stays an empty directory,
   and a verified file inside one is refused); then the pinned base's forge builds the contract's file with `--use` the solc release
   the explorer names, from binaries.soliditylang.org (`solc.baseUrl`) checked against the
   SHA-256 its `list.json` publishes. A maker's setup can install anything as `solc`, so the
   listing's own compiler is never used. The listing stops unless: every verified file is
   byte-identical to that path in the tree the build reads (through any symbolic link, as the
   build reads it); `foundry.toml` pins that solc release and the verified optimizer, EVM and IR
   settings; the build of the contract uses only
   verified files, with their bytes (no remapping picks another); and its runtime code is the
   deployed code, every byte but the immutables and solc's metadata trailer. A proxy, a
   flattened source, an unverified address or an unlinked library (whose address could not be
   checked) is refused.
6. **listingCheck**: the code-runner's `POST /v1/listing-checks` (verdikta-arbiter A2b), the
   runner the arbiters use: build once, the suite three times without network, `baseline.json`,
   the timings, the default limits and the harness proof. Its refusals (`LISTING_TOO_HEAVY`,
   `LIMITS_BELOW_DEFAULTS`, `LEGACY_ASSERTIONS`, `BUILD_FAILED`, ...) and its 400s stop the
   listing; an abstain is an error to retry.
7. **finalSpec**: `code_review.json` with `env.image` (the digest), `env.platform`
   (`linux/amd64`), `env.unpackedBytes` (the larger of the builder's and the runner's
   measurements) and the limits (the draft's where it set them, the runner's defaults
   otherwise), checked by `validateCodeReviewSpec`; `baseline.json` as the runner returned it,
   checked by `validateBaseline`; and the whole listing measured against the code-runner's request.

Exit status 0 accepted, 2 refused (the report says why, with the build's log when the setup
failed), 1 error. `verdikta-build-env sign --config builder.json --dir out/ --maker <address>` then
reads the project's proof again and signs `attestation.json` (`createAttestationStatement` over the exact bytes written, Ed25519) and
records it in the report; `run` does both in one process, with a dev key only. For a listing that names documents,
`sign` repeats their selection first: it fetches the listed commit again by id, runs common's `selectDocuments` over its
own entries, refuses `DOCUMENTS_MATCH_TOO_COSTLY` by that code, signs only a report whose `documents` is what that
selection gives (`SIGNING_REPORT_MISMATCH` otherwise), and records `DOCUMENTS_SELECTED` among its checks.

**A listing's size.** For each claim an arbiter's External Adapter sends the code-runner one JSON
body, and the runner answers 413 above 16 MiB (16,777,216 bytes). The listing's `code_review.json`,
attestation, baseline and known issues are in that body every time, so a listing that leaves a claim
no room makes every arbiter abstain on every claim: no verdict for anyone, each hunter's base fees
spent (on the v2 aggregator the bonds come back, `Expiry.RoundsUnanswered`; before it they went to the
maker). So a listing may take at most 2 MiB (2,097,152 bytes) of it, measured as the body holds it:
`JSON.stringify(JSON.parse(file))`, and a known-issues file, which is attested as given, at its file
size if that's larger. `finalSpec` refuses one over the bound with `LISTING_REQUEST_TOO_LARGE`, stating
the size and the bound; `spec` refuses known issues too large on their own, before anything is fetched;
and `sign` measures again before the key is asked for anything, exits 2 and says why in the report.
`validation-report.json` records `listingRequest`: the bytes, each part's and the bound.

The bound comes from the request. With the listing's parts empty, a claim and its 8 prior findings at
their caps, every character of text at JSON's widest (6 bytes), make a body of 12,784,423 bytes at
`code-standard` and 14,224,422 at `code-premium`, whose `report.md` may be twice as long. That leaves the
listing 3,992,801 and 2,552,802. The External Adapter sends `code-standard` today, but a listing is signed
once, so the bound holds for both. `shared/src/listingRequestSize.js` measures this by building the
request, and lowers the bound if a release of `@verdikta/common` ever leaves less. One test costs about
`2 × id length + 46` bytes, so 2 MiB holds roughly 8,500 tests with 100-character ids. The arbiter's code
can't be imported from here, so what is its own is pinned in that file, each number with its source, and
`e2e/test/requestSize.test.js` holds that and the copy of the request to verdikta-arbiter at the pin.

**What sign checks first.** Signing may run in a job that receives only the build's output folder
(the reusable workflow below), so before any signature exists `sign` checks what it can without
re-running the build (`src/verifyBuild.js`) and refuses on the first failure, writing nothing:
the report accepted the listing; the files are the bytes it accepted; `code_review.json`, the
baseline and `known_issues.json` validate; the report is about this repository, commit and
artifact, records every step of a build (the verified-source match for a contract), a runner with
the commands' grammar that took these commands, and an accepted listing check; it names the image, platform, base and sizes `code_review.json` names,
inside the class limits. `--expect-outputs <hex>` also requires the folder to be byte for byte
the one `verdikta-build-env digest --dir out/` digested in the build job. `--check-registry` reads
the image `code_review.json` names from its registry without a credential, as arbiters pull it,
and requires the manifest and compressed size the build measured, no `VOLUME`, layers that begin
with the pinned base's (`rootfs.diff_ids`, which do not depend on compression) and the listed
commit's `io.verdikta.listing.base-commit` label. The report's `signing` records `checks` and
`trusts`: what only a re-run could check, namely the code-runner's answer (baseline, timings,
limits, harness proof, and the runner, runtime and platform it names), the verified-source
comparison, the unpacked size, that the build job ran this builder unmodified, and, without the
two options, the folder in transit and the image's publication. A maker's own CI is the maker's
to vouch for, so a production key signs only in Verdikta's own workflow.

**The signing key** is `signing.key` in the config, one of:

| Value | Trust | |
|---|---|---|
| `"dev"` (default) | `dev` | A fresh Ed25519 key per run, in memory only. Its public key is written to `dev-trust.json`, the `{ dev: true, keys }` option `validateAttestation` takes; production verification refuses its attestations (build plan A6). |
| `{ "env": "SOME_TEST_KEY" }` | `dev` | A dev or test key: a PKCS#8 PEM Ed25519 key in that environment variable. Read once and removed from the environment, so no child process inherits it. It signs with dev trust, so production verification refuses what it signs whatever the key. |
| `{ "command": ["/usr/local/bin/kms-sign", "..."], "publicKey": "<base64 of the 32 raw bytes>", "env": ["AWS_PROFILE"] }` | `production` | An external signer, the KMS interface and the only production route: the builder writes the signing bytes (`verdikta-attestation/v1`, a newline, the canonical JSON of the statement) to its stdin and reads the 64-byte signature, base64, from its stdout. The key never enters the builder; the signer gets `PATH`, `HOME` and the variables listed; every signature is checked against `publicKey`. |

The production key stays in KMS and is never in code or config (decision D4, owner Q47;
`docs/builder-kms-signing.md`). It signs only what production verification would accept: its id
must be in `@verdikta/common`'s trusted-builder set, checked before the signer is asked for
anything (the release the builder pins doesn't hold the key yet, so today every production signing
is refused and nothing is written), and the listing must have been validated under gVisor on
linux/amd64. `build` refuses to start while the `env` key is in its environment (it runs the
maker's setup), and `run` refuses anything but a key made for the run: signing is its own step, as
design §20 decision 3 has it. No private key is written, logged or put in the report.

**Config** (`builder.json`; paths relative to it):

```json
{
  "registry": { "repository": "ghcr.io/verdikta/stake-env" },
  "runner": { "socket": "/run/verdikta-code-runner/runner.sock", "tokenFile": "/run/secrets/code-runner-token" },
  "explorers": { "8453": { "apiUrl": "https://api.etherscan.io/v2/api", "apiKeyEnv": "ETHERSCAN_API_KEY" } },
  "signing": { "key": { "command": ["/usr/local/bin/kms-sign"], "publicKey": "<base64 of the 32 raw bytes>", "env": ["AWS_PROFILE"] } }
}
```

Also `solc.baseUrl` (default `https://binaries.soliditylang.org`, or a mirror with the same
layout) and `solc.cacheDir` (binaries kept by their SHA-256), `registry.apiUrl` (where manifests are read, when not the repository's host), `runner.url`
(loopback over http, else https) and `tokenEnv`, `runner.deadlineMs` (default 900000),
`registry.publishAs` (the repository `code_review.json` names when the build pushes to another,
e.g. a loopback registry:2 whose image a later step copies there byte for byte, digest kept),
`scan.agent` (below),
`limits.imageCompressedBytes` / `imageUnpackedBytes` (lower only), `repoMirrors` (`{ "<https
repo>": "<path or https URL>" }`), `workDir`, `docker.bin` / `host` / `buildTimeoutSeconds` /
`pushTimeoutSeconds`, and `platforms` (below). Secrets are named by where they live and read
when used; the parsed config holds none. Pushing uses the docker CLI's own credentials.

**Platforms.** The class platform is linux/amd64 and so is every production build. On an arm64
host without amd64 emulation (Apple silicon), `"platforms": { "setup": "linux/arm64", "run":
"linux/arm64", "extra": ["linux/arm64"] }` builds an index of linux/amd64 and linux/arm64 (the
final stage runs nothing, so the amd64 variant needs no emulation), runs the setup natively and
runs and measures the arm64 variant, as the code-runner's own `CODE_RUNNER_PLATFORM=linux/arm64`
does. The report lists that under `devOnly`, and a production key refuses to sign it.

### The baseline scan

Between listing and open the site scans the staked version (design §8.3) so the stake pays for
findings that take work, not for bugs a scanner finds for a dollar. `verdikta-build-env scan
--config builder.json --spec code_review.json --out <dir>` fetches the listed commit's objects by
id (as `build` does; submodules are not scanned), takes the files `stake.scope` includes and does
not exclude (symbolic links are not followed), and runs over them, each in a fresh sandbox of its
image with no network, a read-only root and uid 10001, the files fed on stdin as a tar stream:

| Tool | Pin |
|---|---|
| Semgrep | `semgrep/semgrep` 1.181.0, by digest (`src/scanTools.js`) |
| Verdikta's Solidity rules | `scan-rules/solidity.yml`, rule set `2026.10` (common's `SEMGREP_RULES_VERSION`), its SHA-256 pinned: a changed rule is refused until the pin and the version move |
| The secret scan | `zricethezav/gitleaks` v8.30.1, by digest, with its built-in rules and `--redact` |

The rules flag `tx.origin` authorization, Ether sent by a low-level call before a later mapping
write, ignored low-level call and ERC-20 transfer results, `transferFrom` from a caller-chosen
address, `delegatecall` to a parameter, block values used as randomness and `selfdestruct`.
Semgrep reads the in-scope `.sol` files from a folder whose empty `.semgrepignore` replaces its
default exclusions (`test/`, `vendor/`, ...); the secret scanner reads every in-scope file but its
own configuration files at the root. Each tool's `notScanned` names, with the reason, every file it
did not read: over Semgrep's 2 MB or the secret scanner's 5 MB per-file limit, missing from what
Semgrep reports it analysed, or skipped by the secret scanner (its built-in allowlist of lock
files and `node_modules`, binary files, archives, empty files), in the words of its trace log.
What verdikta-arbiter's code-runner measured of Semgrep 1.181.0 (its README, "What the runner forces"), a maker's scan
gets the same way, so it isn't quietly smaller than it looks. Its answer comes from a file: under gVisor its stdout can be cut at 64 KiB with exit 0. CI runs
this under `runsc` too, and a cut answer of any size does not parse, so it fails the scan. `--disable-nosem`: a `// nosemgrep` in
the source drops no finding. A rule named in `skipped_rules`, or an answer from another release, fails the scan.
And past 10,000 matches of one rule in one file Semgrep drops every result for the file with exit 0, so that file goes in `notScanned`
with the rule, and out of `analysed`, as does any other file Semgrep reports an error on (a rule past its time or memory, a parse failure), in fixed words.
`--agent` adds the one inexpensive agent pass, **off by default**: the model named in
`scan.agent` (`{ "provider", "model", "apiUrl"?, "apiKeyEnv" }`, a model of common's
`code-standard` pool served over a chat-completions API: OpenRouter, OpenAI or xAI) reads the
in-scope source (up to `maxSourceBytes`, fenced as data) with the scope and the severity rubric,
and lists candidates at or above `lowestClassCounted`, each with a sketch of the test that would
demonstrate it. The token is read from `apiKeyEnv` when the pass runs. Its answer is read as
data: JSON of a fixed shape, bounded, every path one of the files sent. The model is given only
the plain-text files the secret scanner's trace log says it opened and did not skip (never an
archive or a binary file), with every line it flagged replaced, all of them and not only those
the findings file keeps; without a complete secret scan (a failed run or a cut log) there is no
agent pass. The provider sees the source it is sent
(public already) and its own answer, which is one more reason the pass runs only when asked for.

The result, `scan-findings.json`, is **the maker's alone**: not a judgement, paying nobody, and
kept out of the record, the jury and `known_issues.json` unless the maker writes a finding there
themselves. So it is written only into a new or empty folder of its own (owner-only
permissions), never beside a listing's files: `sign` refuses a folder that holds it, and a draft
cannot give a listing file its name. A tool's finding keeps the rule, the path, the lines and the
rule's fixed message, never a source line or a secret's value, and a tool's error only its kind and
place (Semgrep's messages can quote the source). An agent candidate is the model's own words,
which may quote the source it was sent, never a line the secret scan flagged. The command prints where the file is and
nothing of what it says, not even a count, so its output can sit in a public CI log; a scanner
that fails is an error whose details are in the file. The reusable workflow below does not run
the scan: its logs and artifacts can be public. The site runs it on its own host (node P4b2).

### The reusable builder workflow

`.github/workflows/stake-attestation-builder.yml` runs the same builder for a maker's CI or for
the site's own workflow (design §8.2, §20 decision 3). A repository calls it at a commit of this
one and passes that commit as `builder-ref`, with `spec` (the draft's path in the calling
repository; Verdikta's caller passes `site-request` and `site-auth` instead), `known-issues`, `maker` (required: the wallet that will send `list()`, named in the
listed commit's `.verdikta/stake-control.json`, or the build refuses the listing),
`deployment-proof` (a contract listing's signature, as a file in the calling repository),
`publish-repository` (readable without a credential; a listing signed in production has its image in
`ghcr.io/verdikta/stake-env`, pushed by this workflow as a job of Verdikta's own caller), `runtime` (`runsc` by default; a production key needs gVisor),
`explorer-api-url` (a keyless Etherscan-shaped API for a contract listing's chain, so the build
job holds no explorer key), `signing` (`dev` by default, or `production`), `artifact-name`
(the prefix of its artifacts' names: by default one derived from the spec, known issues and
repository, so one run can build several listings) and `build-only` (false by default: true builds and
validates the listing and stops, below). Its outputs are `image`, `signed-artifact`
(the artifact holding the signed listing files), and `artifact-id` and `outputs-sha256` for the
signing workflow below. Four jobs:

1. **source**, runs none of the maker's code: checks out only the draft and the known issues of the
   calling repository, or opens the site's request after checking the maker's wallet signed it
   (`builder/action/site-request.js`), and hands those files on as an artifact.
2. **build**, `permissions: {}` and no secret: checks out the builder (the builder fetches the listed
   commit itself), sets the egress rules for the runner's containers with `builder/action/egress-rules.sh`
   (below), installs common's gVisor release
   (SHA-512-checked; `builder/action/pins.json`, which also pins registry:2, skopeo and the
   code-runner's commit), and starts with `builder/action/services.js` a
   registry:2 on the runner's loopback and the code-runner of verdikta-arbiter at the pinned
   commit with a token made for the run. A listing check does not run the scanner, so the job does not pull the Semgrep image a
   claim needs: `services.js` takes a `/health` of 503 whose only reason is that image, and nothing else, as up. `build` asks that runner about the
   commands, pushes to that registry with no credential,
   validates there and names `publish-repository` in `code_review.json` (`registry.publishAs`);
   the image leaves in skopeo's `dir:` layout (`builder/action/image.js export`: the pinned skopeo,
   `--preserve-digests`; unlike its `oci:` layout this reads back any manifest type, and `docker
   push` writes Docker schema-2) and the output folder as artifacts, the image and the folder's
   digest as job outputs. With `build-only` the image is not uploaded: it stays on the loopback registry.
3. **publish**, `packages: write`, skipped with `build-only`, runs none of the maker's code: `builder/action/image.js
   publish` checks the layout holds exactly the digest `code_review.json` names, with every
   manifest and blob intact, pushes it byte for byte with the job's token in an auth file of its
   own (never on a command line), and reads it back without a credential.
4. **sign**, skipped with `signing: production` or `build-only`, with a key made for the run: checks out the
   builder only, downloads only the output folder, and runs `sign --expect-outputs <the build
   job's digest> --check-registry`.

**The egress rules.** The maker's `commands.setup` runs in the image build with the build's network, and a
Foundry listing needs it there (its `forge build` downloads solc from binaries.soliditylang.org). It must reach
nothing private of the runner's. `egress-rules.sh` drops everything a container sends to `169.254.169.254`, the
instance metadata service, and everything to `168.63.129.16`, the VM host's address, but DNS: on a GitHub-hosted
runner that address is also the resolver Docker hands a build's containers, so UDP and TCP port 53 go back to
Docker's own chains (`RETURN`) and nothing else there is reachable. Before node P26 the whole address was dropped
and a setup had no DNS at all: the first production listing failed that way (`IMAGE_BUILD_FAILED`, "Temporary
failure in name resolution"). The rules are a chain of their own, filled in order and jumped to from the top of
`DOCKER-USER`, so their order does not depend on the order of insertions; the script prints them. They are IPv4
only, as Docker's default bridge has no IPv6, and the script refuses to go on where it has, or where there is no
`DOCKER-USER` chain.

**Build only.** With `build-only: true` the build job does everything it does for a listing, the egress rules,
gVisor, the draft's and the commands' checks, the setup, the push to its loopback registry and the code-runner's
validation, prints the image build's log from the daemon's build history (the setup's output included, with the
runner's workflow commands stopped around it), and stops: the image is not uploaded, publish and sign are skipped,
and `outputs-sha256` is empty, so
`stake-attestation-builder-sign.yml` refuses the run at its first step (and `--check-registry` would find no
image). Without it, the workflow runs as it did. This repository's CI uses it for its dry run (`builder-dry-run`
in `.github/workflows/stake-attestation.yml`): on a pull request that changes either workflow, `builder/action`,
`builder/src`, the builder's locked dependencies or the seed's draft (`builder/test/fixtures/seed-listing`), it
calls the workflow as Verdikta's caller does for a production listing (`signing: production`, `runtime: runsc`,
`publish-repository: ghcr.io/verdikta/stake-env`) on a draft of the seed listing, verdikta-arbiter at
`c5264e4b6ab5f088098d43ca4619fd74cf6148ab` with its `arbiter-operator/README.md` "Foundry" fields, and a job after
it holds the validation report to every step ok, validated under gVisor, with the solc the setup downloaded in
the image. The call grants `packages: write`, because GitHub checks every called job's permissions before
anything runs, publish's included, whatever its condition; no job that runs holds it. A dispatch of the workflow
may name another draft of this repository for that same job to read (`dry-run-spec`, with `dry-run-solc`, the
solc release its setup must leave; one without the other is refused before the builder starts): the report then holds
the build to the commit that draft lists. Nothing else of the
call can be chosen, and it stays the one call of the builder workflow here.

**Production signing** is `.github/workflows/stake-attestation-builder-sign.yml`, which Verdikta's
own caller runs as its next job. It is the same `sign` with the KMS key, through the builder's command
route (`builder/action/kms-sign.js`), in the protected environment `stake-attestation-signing`, by
GitHub OIDC with no long-lived cloud credential. It is the only job here with `id-token: write`, and it
is a file of its own because GitHub checks that permission against the caller before anything
runs, so a job in the builder workflow would make every maker grant it. A maker's caller can run
the builder workflow, with a dev key, and can't reach the key: `docs/builder-kms-signing.md` says
what stops each caller, what that relies on, and the owner's steps at G1.

**The site's route.** With `SA_BUILD_BACKEND=workflow` the server starts Verdikta's caller
(`builder/caller/stake-attestation-site-build.yml`) by `workflow_dispatch`, follows the run, and verifies what it signed
under `@verdikta/common`'s production set before offering it. The limits per wallet, per repository owner and overall,
the deadlines, the sweep for runs nothing follows, what the server's token can really do, and what still stands with
required reviewers off are in `docs/builder-kms-signing.md`. So is the rule that this key is testnet-only.

**Where the image is published.** An arbiter pulls only from its `CODE_RUNNER_REGISTRY_ALLOWLIST` and abstains on anything else, and a claim that
only gets abstentions gets no verdict and costs its hunter the base fees (the bond comes back on the v2 aggregator, `Expiry.RoundsUnanswered`). What an operator's list holds can't be read from here, but the default of the runner at the pin
can (`ghcr.io/verdikta`): `services.js` warns when `publish-repository` is off it, and with `signing: production` it stops.

Neither workflow has a trigger of its own, and the only call in this repository is CI's dry run of the builder
workflow, which publishes and signs nothing: publishing under Verdikta's registry namespace and the key's access
are owner gate G1. Their tests read their YAML and
unit-test the scripts they call (`test/unit/action.test.js`, `test/unit/kmsSigning.test.js` and
`test/unit/kmsWorkflow.test.js`, which runs the KMS signer against a stub `aws` and never a cloud; the
real check is opt-in, `builder/action/kms-live-check.js`); `test/docker/image.docker.test.js` runs the image hand-off
with the same script and skopeo between two throwaway registry:2 (a Docker schema-2 image, an OCI
image and a multi-platform index); CI lints it with a pinned actionlint.

**Tests.** `npm test` runs the unit tests (no Docker; explorer answers come only from recorded
responses in `test/fixtures/explorer`, in the Etherscan v2 API's shape, for the fixture contract
`test/fixtures/vault`). `npm run test:docker` builds the fixture with a real daemon, pushes it to
a throwaway `registry:2`, runs the source check (with solc 0.8.31 from binaries.soliditylang.org;
an adversarial listing whose setup rewrites a tracked source, links an untracked alias to it and
plants a `solc`; and listings that pin another solc or turn the optimizer off), and validates it on the code-runner
from verdikta-arbiter at the commit pinned in `test/docker/code-runner.pin.json`, started as a
sidecar on loopback with its own token and environment (`SA_CODE_RUNNER_DIR` points at a
checkout of that commit's `code-runner/`; otherwise the tests fetch it). The fixture's commands are plain `forge`,
its setup lets forge download an official solc (the build's network), and one of its tests asks through ffi
for the routes it has, so a listing accepted with that test stable shows the network was there at setup and on none of the
suite's runs. CI runs `builder/action/egress-rules.sh` before them, as the build job does, so they build under its rules,
and `test/docker/egress.docker.test.js` holds those rules to both sides there: a setup resolves a public name and makes an
HTTPS request, and gets no TCP connection to `169.254.169.254:80`, `168.63.129.16:80` or `168.63.129.16:32526` (it skips,
saying why, where `SA_BUILDER_EGRESS_RULES=1` is not set). Shell-prefixed commands are refused there by the runner's own code, and an image holding a changed `solc` or a
`vyper` is refused by name (`SOLC_NOT_OFFICIAL`, `VYPER_NOT_SUPPORTED`). `test/docker/action.docker.test.js` runs the reusable workflow's
`services.js` for real, on Linux, where the Semgrep image a claim needs may not be there yet. `SA_BUILDER_TEST_RUNSC=1`, on a daemon
with `runsc`, also runs the real Semgrep under gVisor.
The Docker tests also run `sign`'s checks on that build, the registry read included, and the
scan with the real pinned Semgrep, rules and secret scanner over the fixture plus planted bugs
and a secret written at run time (`test/fixtures/scan`). The scan's and the agent pass's unit
tests use doubles only: no test holds a provider key or reaches a provider.

## The mock aggregator

`onchain/contracts/mocks/MockVerdiktaAggregator.sol` stands in for the deployed v2
`ReputationAggregator` (verdikta-dispatcher, `beacon` branch) in every contract test, so it must
not do anything the real contract does not. It is example-bounty-program's mock byte for byte, as
`IVerdiktaAggregator.sol` is that program's interface (`test/MockVerdiktaAggregator.test.js` fails
when either copy drifts). It never calls the requester: results are read by polling
`getEvaluation` (valid from phase 6) and `getRoundInfo`, and refunds and rewards come back as
`ethOwed` credit, pulled with `withdrawEth`. It has the real input limits, the real escrow formula
(`maxTotalFee(fee, floor, withBeacons, K, P)`), the jury and timeout per request (`getJury`, and the
owner's `maxJury` and `maxTimeout` bounds), sequential ids from 1, the draw from block B+2 (the
requester's reward for 30 s, a day's limit), the beacon stage, the M+ / T+ commit close, promote,
settle after the deadline (which runs from the draw), `cancelUnsealed`, and the real contract's
routing of the rest: to the arbiter pool (`ethOwed(address(0))`, `RequesterRefunded` to address 0), or
for a round nobody promoted to its commits (`CommitPayment`), and an eighth of the pool paid at each
draw (`PoolPayment`, to the stand-in payee: the mock has no arbiter registry). There is no treasury. Its hooks (`scriptCommits`, `scriptReveals`, `scriptResult`, `scriptBeacons`,
`setPoolShortage`, the owner settings) stand in for the arbiters and the owner; the contract's
header lists them. A fault the real contract cannot produce is not added to the mock.

## The hunter tool

`tool/` (node P5) is the hunter's side of a claim, a CLI and a library (`createHunter`, `src/hunter.js`): the CLI only parses
arguments and prints. Base Sepolia and local nodes only, for now: any other chain is refused. An agent that has only the
site's URL learns all of this from the site's `/agents.txt` ("The client", **For agents**). The same tool has a maker's
first verbs, under one command word: "The maker's verbs", at the end of this section.

A claim folder holds `finding.json`, `report.md`, `poc.patch` and optionally `fix.patch`.

**What `report.md` says** (owner, 2026-11-10, Q73 #2 and #4). Common's claim query (version 2) classes a finding by the
consequence the proof of concept demonstrates, or that follows from it by a concrete line of reasoning the claim sets out,
tied to a file and line; its INVALID includes a claim whose PoC asserts a behaviour the code is not required to have. So:

- Make the PoC demonstrate the consequence you claim; the jury classes by what it shows.
- A section headed `## Requirement` says where the code is required to behave as the PoC asserts: a file and line, or a
  listing document. If nothing in the code or the listing states it, say so there.

A listing document is one of the files its `stake.documents` names (node P20): the feed and the record show a listing's
globs, and `check` shows which files the jurors would read. Citing one is pointing at the maker's own statement of what
the code must do; documents never widen the scope, and the claim's query is the same with or without them.

No gate reads the section, and the claim's schema and archive are as they were: `check` warns, and refuses nothing, when
`report.md` has no `## Requirement` section, or one with nothing under its heading, and `commit` says so again before it
pays. The heading is read as CommonMark reads an ATX heading, at any depth (`#` to `######`) and in any case, with
Requirement or Requirements as its first word (`## Requirement: src/Vault.sol:42` counts); a setext heading, bold text and
lines inside a fenced code block are not read as one (`tool/src/report.js`).

```bash
export VERDIKTA_CONTRACT=0x…  VERDIKTA_IPFS_GATEWAY=https://…  VERDIKTA_PIN_BACKEND=pinata  VERDIKTA_PIN_TOKEN=…
export CODE_RUNNER_URL=http://127.0.0.1:8090  CODE_RUNNER_TOKEN=…   # for check
verdikta-attest check  ./claim --listing 12        # free, and nothing leaves this machine
verdikta-attest commit ./claim --listing 12 --yes  # bond + prepay; asks for --yes after saying what that means
verdikta-attest status ./claim                     # the fix window, and what comes next
verdikta-attest reveal ./claim --yes               # the plaintext and the reveal; asks for --yes after saying what it sends
verdikta-attest status ./claim --wait              # polls the evaluation, up to 15 minutes; exit 5 for a round with no verdict
verdikta-attest reveal ./claim --retrigger --yes   # a failed round again, for the live top-up; asks for --yes after saying what it costs
verdikta-attest claim  ./claim                     # finalize, settle, withdraw: whatever is due
verdikta-attest appeal ./claim --yes               # an INVALID to the dispute panel, for the live dispute fee
verdikta-attest keep expire ./claim                # one of the calls anyone may send, when the site's keeper does not
verdikta-attest keep watch --listing 7              # the site's keeper, run by you: every due call, until Ctrl-C
```

On a listing that takes no commit any more, a late claim takes the place of the `commit` line. It has a folder and a
listing of its own, so `check` before it and every command after it name that folder:

```bash
verdikta-attest check  ./late-claim --listing 7               # as for a commit
verdikta-attest commit ./late-claim --listing 7 --late --yes  # a late claim: bond + prepay, no award; asks for --yes after its terms
verdikta-attest status ./late-claim                           # then reveal, status --wait and claim as above, each on ./late-claim
```

The wallet key comes from `VERDIKTA_WALLET_KEY` or `--key-file <path>` (0600), never from an argument.

Each command takes the flags and options on its own usage line in `--help`, and `--json`, `--key-file`, `--rpc-url`,
`--contract` and `--gateway` (node P46): one table says what each command takes (`TAKES`, `tool/src/cli.js`), the parser
reads a command's arguments against its row, and a test holds the help's usage lines to it. A flag is the bare word:
written with a value (`--yes=false` too, or an empty one) it is a usage error (exit 2), and so is a flag or an option on
a command that does not take it, as the arguments are read: before the wallet key, the chain or the claim folder. An
option's value follows it or an `=` (`--listing 12` or `--listing=12`). A usage error names the flag or the option, and
never its value.

- **`check`** runs the arbiters' code-runner minus the jury, on the request an arbiter would send, and prints the gate forecast
  and the context pack. The pack, build output and recorded messages quote the proof in the clear, on this terminal only
  (`--no-pack` prints status and codes alone). The runner must
  be on this machine unless `--remote-runner` is passed, since it reads the plaintext. A failed gate says what it would settle as
  (`external-adapter/src/codeReview/settlement.js`). An **abstain** (a proof that loops or runs out of memory) is shown as one, with
  what it costs: every arbiter abstains the same way, each failed round costs its base fees (status shows a failed round's own
  numbers, in ETH), the bond comes back at expiry if no round settles a verdict (an arbiter that abstains
  does not commit, so the round ends with no result: `Expiry.RoundsUnanswered`) unless a round's jury answered with
  a result that is no verdict, and nothing on-chain or on IPFS says why, so `check` is the only place to see it. On `linux/arm64` there is no
  report, only gates and the pack. The forecast does not catch a trap keyed on the date: the runner fakes no clock. On a
  listing that names `stake.documents`, the request carries the spec as signed, so the runner reads the documents from the
  listed commit, and the forecast's `documents` gives the listing's globs and the **documents tier** the runner built for
  this run (its rank, status, files read and each reason a file was left out, `--no-pack` included); the pack, printed
  in full, holds the files. The tool works none of it out itself: what it shows is the runner's answer, and its tests
  hold it to a pack recorded from the runner at the pin (`tool/test/fixtures/runner-answers/documents.record.cjs`). A
  listing that names no documents checks as it did, with no `documents` in the forecast. Its first line is the folder it
  read, as an absolute path. A folder with none of a claim's files (`finding.json`, `report.md`, `poc.patch`) is refused
  with `NO_CLAIM_FILES` before anything is read from the chain or sent to the runner: that is a wrong path, not a claim
  that fails, so it gets no forecast (one missing file among the others is still forecast as the arbiters would settle
  it). An abstain with the cause `admission_refused` carries fixed words under the runner's own detail
  (`ADMISSION_HINT`, `src/notices.js`), for the refusal a hunter's machine meets first, too little memory: the
  sandbox's memory is the class's hard limit, which no setting lowers, a claim with a `fix.patch` opens two sandboxes,
  the runner holds more back for an arbiter's other services, and what to change. The runner refuses admission for a
  busy slot, a full disk or a shutdown too; its detail says which, and the words begin "When the runner refuses for
  memory".
- **`commit`** refuses a listing the builder did not sign, or whose on-chain key or terms are not what was signed; says P9's warning
  and the §8.6 diligence text, and the listing's disclosure key as an age recipient beside the bytes32 the chain stores, with the
  sentence that says they are one key; draws fresh keys; and leaves `archive.zip`, `keys.json`, `ciphertext.age` and `state.json` in
  `<claim>/.verdikta-claim/` at 0600. **Back that folder up: without its keys a claim cannot be revealed, and the bond is lost.**
  It sends `commit` with the bond and the live fee, and only once that is mined pins the ciphertext and calls `disclose`.
  Claims on a listing reveal in commit order, so the terms it prints before it pays say how many claims on the listing
  are open and which is the earliest (`queueNotice`, from the listing's `pendingClaims` and `headClaim`), and its result
  names the claim it is behind (`waitsFor`), with the reveal deadline said as the earliest it can be.
- **`commit --late`** (node P43; design §13.2, decision D6) files a late claim: a finding on a listing that takes no
  commit any more, judged and recorded under the record's `later`, with no award. It is `commit` with what `--late`
  adds, and in everything else it does what a commit does:
  - It sends `lateClaim` where a commit sends `commit`, with the same two hashes and `commitPrice`, then pins and
    discloses as a commit does. The lens says which listing takes one (`acceptsLateClaims`: Rolled, Closed after it
    opened, or held by its maker), so a late claim's run reads no hold and works against a contract that has none. A
    late claim has no allowlist.
  - Before it pays it prints the listing's warning, the terms, the price and three warnings (`LATE_CLAIM_WARNINGS`,
    `src/notices.js`): no award at any class; the bond forfeited on INVALID, to the maker unless the INVALID is narrow;
    the prepay spent on the evaluation, its unspent part back at `finalize` or, when that refund fails, by
    `recoverLeftoverEth`. Without `--yes` it sends nothing. Its count of the claims open ahead adds the listing's open
    late claims to `pendingClaims`, which never counts them.
  - The wrong kind for the listing is refused before anything is drawn, pinned or signed: `LATE_CLAIMS_ONLY` for a
    `commit` without `--late` on a listing that takes late claims only (its text names the flag; a listing that takes
    neither is refused as before), `LISTING_TAKES_COMMITS` and `NO_LATE_CLAIMS` for `--late`.
  - Of the listings that take late claims only, one on hold has a refusal of its own: `LISTING_ON_HOLD` (node P41)
    for a `commit` without `--late` on a listing on hold: its text names the hold and its time, as `heldAt` gives it,
    in unix seconds and in UTC, says what a late claim is and names `commit --late`. It comes where
    `LATE_CLAIMS_ONLY` comes, so with `--yes` or without it nothing is drawn, pinned or signed, and no terms and no
    price are printed for a commit there. A listing that rolled forward or closed keeps `LATE_CLAIMS_ONLY`.
  - The hold is read only for that refusal, once `acceptsCommits` said no and `acceptsLateClaims` said yes, and
    only of a listing whose state is Open or Depleted, the two a hold is made in and lasts in (`onHoldSince`,
    `src/commit.js`): a commit that is accepted reads nothing new, and `commit --late` on a listing on hold prints
    its terms and its price as before. The lens of a contract from before the hold says late claims of a Rolled or a
    Closed listing only, so a contract with no hold is never asked for the view, and every answer there is what it
    was; one that refuses the view all the same reads as not on hold. An RPC that does not answer is said as that
    (`RPC_UNAVAILABLE`), never as a listing that is not on hold.
  - Both refusals, `LATE_CLAIMS_ONLY` and `LISTING_ON_HOLD`, say of `commit --late` what is said below of its dry
    run, in one sentence (`LATE_CLAIM_INSTEAD`, `src/errors.js`): in a folder where nothing is saved yet it prints
    its terms and its price; in a prepared folder it first looks for a claim of these files on the chain, and
    discloses one it finds, `--yes` or not.
  - A commit this folder signed that is on the chain when the hold comes is a pending claim, which a hold leaves
    alone: `commit` goes on with it, to disclose and everything after. One first mined after the hold reverts
    (`COMMIT_REVERTED`) and leaves the folder prepared, with nothing signed: from then on `commit` is refused for
    the hold, and `commit --late` is a late claim's run there, which prints its terms and with `--yes` files a late
    claim. A prepared folder whose commit went out some other way is refused as any commit there is, on a listing
    on hold as on every listing that takes no commit: an ordinary commit asks the listing before it looks for its
    hashes on the chain, and where it looks is other work (verdikta-applications#238). `commit --late` in that
    folder finds the claim, adopts it as the commit it is and discloses it, with no second bond.
  - The price it signs is the price its terms named. The price is read again as it signs, before the wallet's
    balance is asked, and one that changed in between ends the run with `LATE_PRICE_CHANGED` and the new amount,
    nothing signed; the next run prints the terms again. A rise between that read and the gas estimate makes the
    estimate refuse the quoted value, and is said the same way. One that comes after the estimate is not seen before
    the transaction is sent: it reverts on the chain, as a commit's does (`COMMIT_REVERTED`), and the next run prices
    it afresh. A commit signs the live price, as it always did.
  - A folder a late run prepared, or took over from a commit that was never signed, says so in `state.json`
    (`late: true`) before anything is signed, and a later run goes on with what the folder holds, with `--late` or
    without it: a signed one is sent again as it was saved, and a prepared one still asks for `--yes`. `--late`
    takes over only a folder that has nothing signed when the run starts: on a folder whose ordinary commit is
    signed or on the chain it changes nothing, for the whole run, and says so. Should that signed commit's nonce
    have gone to another transaction, the run goes on as a commit's does, never as a late claim's.
  - A prepared late claim's two hashes are looked for on the chain, as a commit's or a late claim's, before the listing
    is asked: a claim sent some other way is adopted and disclosed, `--yes` or not. A commit's prepared folder that
    is run with `--late` is looked up the same way, before the run takes it over. So `--yes` (the library's
    `acknowledge`) is what a new commit or late claim is signed on, not a dry-run switch for a folder that holds a
    signed one or such a claim. For a price-only check, run `commit --late` without `--yes` in a folder where
    nothing is saved yet: it prints its terms and sends nothing. In a prepared folder it first looks for a matching
    claim on the chain, and prints the terms and sends nothing if it finds none.
  - `--restart` never starts a late claim over, signed or not (`LATE_NEEDS_NEW_FOLDER`; owner, 2026-11-24): a
    changed late claim goes in a new folder, and the old folder's files stay as they are. A prepared late claim
    whose files changed says the same, with no word of `--restart` (`LATE_INPUTS_CHANGED`): its files are held to
    the archive it was prepared from before any other check of them, so one that is spoiled, missing, over the size
    the tool reads or no file at all is said as changed, never as a file to fix in place.
  - `--late` is taken only as the bare flag and only by `commit`: with a value (`--late=false` too) or on another
    command it is a usage error (exit 2) before anything is read or sent. That is the rule for every flag (above).
  - `status`, `reveal`, `claim` and `appeal` then work as on any claim: `commit`, `status` and `claim` print "Late
    claim" and that no award rides on it (`late` with `--json`), and `appeal`'s notice says an overturned INVALID
    returns the bond and pays nothing more.
- **Run it again.** A stopped `commit` or `reveal`, at any point, goes on from what was saved. It sends the saved transaction
  again rather than a second one: the contract takes the same hashes twice, for a second bond.
- **`reveal`** refuses before the fix window ends or out of commit order, before the plaintext is pinned. Then, as `commit`,
  `reveal --retrigger` and `appeal`, it prints what it would send (the lens's `revealTopUp`, read again as it signs) and why,
  and without `--yes` pins, signs and saves nothing (exit 3; node P32). `reveal --retrigger`
  sends a failed round again, and keeps its transaction's hash in `state.json` (`retriggerTx`) once it is mined. It pays the lens's `retriggerTopUp` (the live maximum fee less any prepay a refused submission
  left held, so after a round that ran a fresh prepay in full), and, as `commit` and `appeal`, prints what it costs and sends
  nothing without `--yes`; the amount printed is the amount sent. Its balance check and dry run come first. A saved
  re-trigger this run would send again asks for `--yes` too; one whose nonce is used, or that the node already holds, is
  only waited for, never sent again. On a claim with no failed round, `--retrigger` refuses and never reveals.
- **`status`** reads a round that is over the way `finalize` reads it (node P32): the lens's `openRound` (the round's v2
  phase and deadline), the aggregator's result from phase 6, judged by the lens's `judgeVector`, or with none the round's
  phase from `getRoundInfo`. So a round with no verdict reads as failed from the moment it is dead at the aggregator (past
  its deadline, or cancelled), before anyone finalizes it, with the re-trigger's quote and deadline from the chain, what the
  round cost (`getRoundInfo`: received, paid out, the leftover, and whether the leftover came back or went to the
  aggregator's arbiter pool or was shared by the jurors that committed: `refundTo` 'pool' or
  'committers'), where the bond goes at expiry under E6's rule, and the pointer to `check`; `status --wait` exits 5
  for it. A round not drawn yet says so: it never times out, anyone may draw it (the site's keeper does, and `claim` sends
  `drawJury` through the contract when it is due), and left undrawn it can only be cancelled to the arbiter pool (about 8,191 blocks after the request if its seed was never stored, a day after it if it was). Until
  `finalize` records a failure there is nothing to re-trigger: `reveal --retrigger` refuses with `ROUND_NOT_RECORDED`, and
  `claim` records it. An open round never reads as failed: `finalize`'s dry run is refused until the round is dead. A Committed claim says whether it is disclosed and in its fix window. The reveal deadline is the
  lens's, and against what `commit` printed and recorded (`told` in `state.json`) `status` says when a release or a
  roll-forward moved it earlier; by a claim id, with nothing recorded, it says only what the chain says. A claim behind
  another in commit order has no reveal deadline on-chain until it heads the listing's queue: `status` names the claim it
  waits for (`waitsFor`, the listing's `headClaim` when it is another claim), in its fix window and after a release, and
  prints no deadline until the chain has one. It also says that an abandoned claim ahead leaves the queue only when
  someone calls `expire` on it: `keep expire <claim>` sends it (since 2026-12-28), and the site's keeper expires
  claims unless `SA_KEEPER_EXPIRE=off`.
- **`keep <verb> [<claim>]`** (2026-12-28; `tool/src/keep.js`) sends one of the calls anyone may send to move a claim
  on. They are what the site's keeper sends, so with the site away a hunter, a maker or anyone else can send them:
  `expire`, `confirm` and `recover` (`recoverLeftoverEth` for each of the claim's round wallets that has something
  to give back) on the contract; `close-commits`, `promote` and `settle-round` on the aggregator the contract names
  (`verdikta()`), for the round the lens's `openRound` says the claim has open; and `withdraw-rewards`, which takes
  no claim and collects this wallet's credit at the aggregator (`promote` pays its caller there). Each is sent only
  when a dry run from the wallet passes at the latest block; a call that is not due is `NOT_READY`, with the
  contract's reason or the aggregator's error by name, and costs nothing. None moves funds by its caller except
  `promote`'s reward. `finalize`, the claim's `settle` and the draw stay with `claim`.
- **`keep watch [--once] [--listing <id>] [--interval-ms <n>]`** (2026-12-28; `tool/src/keepWatch.js`) is the loop:
  the site's keeper, run by anyone from the chain alone, so a listing's claims go on moving with the site away. Each
  look reads every claim that is not over (ids 1..`claimCount`; a Settled or Expired one is never read again;
  `--listing` keeps it to one listing) and sends the call due on each, one a claim a look, in the site keeper's order
  and on its conditions (`server/src/site/keeper.js`): `finalize`; `confirm` inside the lens's `confirmWindow` and not
  in its last 300 s; `settle` only from the lens's `settleableAt`, so an appeal is never waived, the appeal of the
  wallet that runs it included; `expire`; `drawJury`; and the aggregator's `closeCommits`, `promote` and `settle` (the
  last only past the round's deadline). Every call is simulated first and one that would revert is not sent. A step
  that passed its simulation and was then refused lost a race to another sender; after four of those the step is left
  alone. Nothing is sent while a transaction of the wallet is not mined. `promote`'s reward stays as the wallet's
  credit at the aggregator (`keep withdraw-rewards` collects it). It sends nothing that is a party's to decide, and
  keeps no file. Unlike the site's keeper it does not replace a stuck transaction at its nonce: it waits for it.
  A node's failure is said and the next look goes on; Ctrl-C or a TERM stops it after the look in hand.
- **`status`** reads a judged claim's reason from the first block of its justification only (`Execution evidence v1`); jury text
  after it can say anything, and is not read. It shows the settlement safeguards (errata E7-E9), each from the lens: the appeal
  window (`appealDeadline`), the dispute-panel round's kind and result, a confirmation's window (`confirmWindow`), an appeal's
  re-trigger deadline, whether an INVALID is narrow (`judgeVector` under the listing's floor) and, once settled, where the bond went.
  While the dispute panel may still replace a Judged claim's verdict, it says "a first verdict, not final" beside the outcome,
  and its last line says why, what the panel's outcome can be, until when, and what follows with none ("A first verdict can
  change", below); while a panel round is open it says that the first verdict is not final.
- **`appeal`** (erratum E7, node P18) appeals the claim's INVALID to the listing's dispute panel, once, inside the appeal window,
  or re-triggers, once, an appeal whose round settled no verdict, inside its window. It reads the live dispute fee from the lens
  (`disputeFee`; `retriggerTopUp` for the re-trigger), prints what it costs and what the panel's verdict does, and, as `commit`,
  sends nothing without `--yes`; the amount printed is the amount sent, all of it from the hunter, its spent part theirs whatever
  the result. The claim, the wallet's balance and a dry run come first; the signed call is saved in the claim folder before it is
  sent, so a re-run sends the same bytes, after the same checks and again only with `--yes`; saved bytes that could no longer
  succeed are dropped only once the node no longer holds them, and a wallet with a transaction still pending is refused. Only the claim's hunter may appeal; a DUPLICATE, a valid outcome, an INVALID the dispute panel gave and a closed
  window are refused before anything is sent.
- **Settling your own INVALID early waives the appeal.** Until the lens's `settleableAt` only the hunter may settle a claim
  round's INVALID (or one whose appeal settled no verdict), and doing so gives up the appeal (or its re-trigger). `claim` says so
  and settles it only with `--waive-appeal`; the library's `settle` refuses with `NEEDS_WAIVER` unless `{ waiveAppeal: true }`,
  and refuses a claim not judged yet, which could become such an INVALID before the settle is mined.
  From `settleableAt` on anyone may settle it, the site's keeper does, and nothing is waived.

**What `finding.json` names.** `check` and `commit` warn, from a static read of the patch and before anything runs, of what
would fail the runner's `claimedObservable` gate. The gate decides (`code-runner/src/observable.js`, design §10.1); the rule is
its own:

- `poc.command` and `poc.observable` are text. The runner never runs the command, so what counts is what the text spells, and
  nothing follows a shell. Name a test the patch adds and no other test: a name counts wherever it is spelled, in a filter, a
  path or a quote, and a name built at run time is not read.
- A word that is exactly one of forge's test-function prefixes (`test`, `invariant`, `statefulFuzz`, `table`, `check`, `prove`)
  names nothing in either field, unless the patch adds a test of that name. A plain `forge test` names no test, even on a
  listing with a baseline test called `test()`, and it is no name for the PoC's test either.
- In `poc.command` an identifier ending in `$` counts as itself and as what comes before it, so `^test_x$` names `test_x`. In
  `poc.observable` it counts as itself only: `$` belongs to a Solidity identifier there.
- Quote what forge prints, in double quotes: each quoted fragment must appear in the recorded failure on every run.

The warning is a one-line read of the patch's added lines (`function` and a name under one of those prefixes), by design. It
does not read Solidity and it can't see forge's list of tests or the recorded failure; the `check` command, with a runner, gives
the gate's answer. So:

- A word that is exactly a prefix never satisfies the warning by itself, though the gate counts it when forge ran it as a test
  the patch added. Whether forge runs a function called `check` or `test` is what a static read can't tell, so when the patch
  declares one and the text names no longer added name, `NO_ADDED_TEST_NAMED` says so. Name the test by a longer name, or run
  `check`.
- A longer name is taken as the patch's test on the read's word. The warning can be wrong for a helper, an interface's
  declaration or a comment under a longer name, a name on the line after `function`, the second test on a line, a test inherited
  from elsewhere, a baseline test's declaration edited, `check...` and `prove...` tests (forge's only with symbolic entry points
  on), and an observable that holds the whole message with nothing quoted.

A pinned file is held to the chain: its bytes are hashed against the on-chain commitment before the upload and read back through
the gateway after it, and a raw CID (`bafkrei…`) is recomputed. So a gateway the arbiters cannot reach is the hunter's to avoid:
read-back through a local gateway proves less than one through a public one. Exit codes: 0 done, 1 refused or failed, 2 usage,
3 `--yes` (or `--waive-appeal`) needed, 4 still pending (run the same command again), 5 `status --wait` on a claim whose round
ended with no verdict.

### A first verdict can change

The verdict of a claim's own round is a first verdict, not the last word (owner, 2026-12-28: a hunter is told so before
committing and again when the verdict arrives). The dispute panel may judge the claim a second time, and its outcome then
replaces the first, up or down, and is final (`ClaimLogic.finalize` writes the panel's vector and outcome over the claim
round's; one dispute-panel verdict per claim):

| The panel's outcome | What `settle` then does |
| --- | --- |
| The same class, a higher one or a lower one | The bond back, plus that class's award; no award below `lowestClassCounted`, and none on a late claim |
| DUPLICATE | The bond back, no award |
| INVALID | The bond to the maker, unless the panel's vector is a narrow INVALID; the hunter cannot appeal it |

Three things send a claim to the panel:

- **A confirmation** (erratum E9): a valid verdict, not a late claim's, whose table award is above the listing's
  `confirmAboveWei` waits for a dispute-panel verdict before anything is paid. At 0, the default, that is every counted
  award. Anyone may call `confirm(claimId)` from `judgedAt + disputeWindow` until `judgedAt + disputeWindow +
  revealWindow`, and the site's keeper does.
- **The maker's dispute** of any valid verdict, counted or not, before `judgedAt + disputeWindow`. One that returns a
  verdict is the confirmation; one that returns none leaves the claim waiting for a confirmation round, if one is due.
- **The hunter's appeal** of a claim round's INVALID (erratum E7), before `judgedAt + disputeWindow`.

A first DUPLICATE goes to no panel and settles at once. If no round of the panel returns a verdict, the first verdict
stands: one that waited for a confirmation pays from the confirmation deadline, and a round still open then decides
when it ends. A listing keeps the `confirmAboveWei` it was made with: `setConfirmAboveWei` reaches only listings made
after it.

Where a hunter reads this: `commit` prints two lines with the listing's own confirmation size before it pays
(`firstVerdictNotice`, `tool/src/notices.js`), and a late claim's terms carry their own two; `status` and `claim` print
"a first verdict, not final" beside the outcome of a Judged claim while a second judgement may still come
(`firstVerdictOf`, `tool/src/status.js`), with what the panel's outcome can be, until when, and what follows with no
second verdict; the listing's page and the claim's page say the same ("The client", **The settlement safeguards**); and
`/agents.txt` has it in section 3 under the same title.

### The maker's verbs

A maker lists a version on the site's pages. Its first steps also have verbs of the same tool, so that an agent can do
them: making the disclosure key and requesting the listing (node P50, issue #255), sending `list()` and the opening
`fund()` (node P57, issue #258), keeping the listing paid, funded and ended (node P51, issue #263), answering the claims
on it (node P52, issue #265), and saying what is due on it (node P53, issue #267). The listing page sends those two only for a request it made itself, so a listing
requested with the tool is opened with `maker open`. `maker` is one command word
with verbs under it; the library's `createMaker` (`src/maker/index.js`) is what the CLI wraps. `request` needs the
wallet, `VERDIKTA_CONTRACT` and the RPC, as a hunter's verbs do, and takes the site's address (`--site` or
`VERDIKTA_SITE_URL`, the public site by default; https, or http on this machine).

```bash
verdikta-attest maker keygen ./listing                  # the disclosure key pair; prints its public half only
# write ./listing/code_review.json: the draft, with the age recipient keygen printed as stake.disclosureKey
verdikta-attest maker request ./listing                 # what it would sign and send; nothing is signed or sent
verdikta-attest maker request ./listing --yes --wait    # sign in, send, follow the build; exit 4 while it runs: run it again
verdikta-attest maker request ./listing --yes --send-again   # only after REQUEST_UNANSWERED: a new request, a second build
verdikta-attest maker open ./listing                    # the terms, the fee read live, the escrow and the total; nothing sent
verdikta-attest maker open ./listing --yes              # list(); once its block is final, the opening fund(); exit 4 meanwhile
verdikta-attest maker status ./listing                  # where the listing stands, and the command of each step it takes now
verdikta-attest maker renew ./listing                   # the terms and the fee; prints the --expect-paid-until to pass
verdikta-attest maker renew ./listing --expect-paid-until <fundedUntil> --yes   # one renewal for that paid period
verdikta-attest maker top-up ./listing --amount-wei <wei> --nth <n> --yes      # the folder's top-up n of the listing
verdikta-attest maker hold ./listing --yes              # no commit from its block on; done once the hold is final
verdikta-attest maker roll-forward ./listing --successor ./fixed --yes          # the stake to the fixed version's listing
verdikta-attest maker close ./listing --yes             # ends the listing; its escrow comes back
verdikta-attest maker withdraw ./listing --yes          # what the contract holds for the wallet
verdikta-attest maker read ./listing --claim <id> --gateway <url>             # a disclosed proof, into the folder; prints none of it
verdikta-attest maker flag ./listing --claim <id> --yes # a disclosure the folder's read found bad
verdikta-attest maker release ./listing --claim <id> --expect-head <id> --yes # ends the claim's fix window now
verdikta-attest maker dispute ./listing --claim <id> --statement s.txt --max-fee-wei <fee> --yes   # pin, then one fee
verdikta-attest maker due ./listings                    # what is due on each listing folder in ./listings; exit 6 if anything
```

**The listing folder.** The maker writes the draft in it: `code_review.json` (what the listing API takes as `spec`) and,
when the listing has them, `known_issues.json`, `allowlist.json` (the invited hunters' addresses),
`deployment_proof.json` (a contract listing's `{ signer, signature, creationTx? }`, passed on as it is: making that
signature is not the tool's) and `jury_class.json` (the request's `juryClass`, the class preset whose jury every round
of the listing asks for: a JSON string, `"small"`, `"medium"`, `"large"` or `"jumbo"`; with none the request names none
and the site gives `small`; any other is `DRAFT_INVALID`, before anything is asked). The tool keeps its own files in `./listing/.verdikta-listing/`, mode 0700 with each file
0600, as a claim folder's are kept (`src/workspace.js`): `disclosure-key.txt`, `state.json` (the request's id and
stage), `request.json`, `view.json` (the site's answer), `validation-report.json`, `list.json` (the arguments of
`list()`) and `scan.json`. Back that folder up: the private half of the disclosure key is
in it and nowhere else, and without it no proof a hunter discloses to the listing can be read. In that folder it is in
`disclosure-key.txt`; while that file is written the same bytes have a temporary name beside it, with the same mode,
which a run killed just then can leave behind and the tool's next run in the folder removes.

**One folder holds one listing.** Once a folder has a request, under way or ready, a changed draft is refused there
(`DRAFT_CHANGED`), and nothing replaces it; a refusal leaves the folder as it was, and it can ask again. A new version of the code, a fix to roll the stake forward to among them, is a new listing folder with its
own draft, and a key of its own from `maker keygen` or the same key, copied there without printing it. These make the
tool's folder new, at the modes the tool takes (0700, and 0600 for the key): they stop if it is there, so no key is ever
written over, and git ignores the folder before the key is in it.

```bash
mkdir -p ./listing-v2 && mkdir -m 700 ./listing-v2/.verdikta-listing && echo '*' > ./listing-v2/.verdikta-listing/.gitignore \
  && cp -p ./listing/.verdikta-listing/disclosure-key.txt ./listing-v2/.verdikta-listing/
```

- **`maker keygen`** makes the pair with `@verdikta/common`'s `generateDisclosureKeyPair` and writes it in `age-keygen`'s
  format, for its owner alone. A key that is there is never replaced (the file is made with a hard link, which fails
  where a rename would overwrite), and a key file someone else can read is refused, not repaired. The private half is
  never printed and never in `--json`, an error or another file; the public half is printed in both its forms, by
  `DISCLOSURE_KEY_EXISTS` too, so nobody has to open the key file to get it.
- **`maker request`** refuses a draft whose `stake.disclosureKey` is not the folder's key, naming both, before any network
  call (the CLI too, before it asks the RPC anything). A draft file that is a link, or larger than a request may be, is
  not read, and a draft with the folder's private half anywhere in a file's bytes, or in that file as it is sent (read
  and written out again), in any letter case, is refused without repeating it (`DRAFT_HOLDS_PRIVATE_KEY`). Without `--yes` it says what it would sign and send from where the folder is (a new request; the
  request a stopped run signed, sent again with its saved sign-in; or a build the site has, followed by its id), exits 3
  and removes nothing. A saved request id that is not of the site's form, 32 lowercase hex digits, is `STATE_INVALID`,
  with nothing asked of the site and nothing removed: no run of the tool saves one. No answer of the site is read past
  `RESPONSE_MAX_BYTES` (16 MiB, `src/maker/site.js`), by its stated length or as it comes: a larger one is
  `SITE_UNAVAILABLE`, and nothing of it is kept. A whole answer in the folder that its state does not lead to (a state
  at `signed` or marked unanswered, none at all, or `sent` with another id: a `state.json` older than the answer) is
  `SAVED_ANSWER_CHANGED`, with nothing asked and nothing removed, since a run on that state would remove the answer. With it:
  1. The site's `GET /api/status` must name the chain and the contract the tool is set to (`SITE_MISMATCH`); the chain
     id is taken as a number or as its decimal digits.
  2. It asks `POST /api/listings/challenge` and builds the sign-in message itself with the shared package's
     `authMessageText`: the action `list-version`, the resource `list-request:<the SHA-256 of the request it is about to
     send>`, its own address, and the challenge's nonce and times, once each has its form and the times are those of a
     challenge made now (not expired, issued no more than five minutes ahead of this machine's clock, good for an hour
     at most). The challenge must state that action, resource and address itself, and its `message` must be the same
     text. The wallet signs the tool's own text; anything else is `SIGN_IN_MISMATCH`, with nothing signed.
  3. The signed request is saved, then sent, and its id saved as soon as the site answers. `--wait` follows the build for
     up to `--max-wait-ms` (15 minutes at most, the whole run's time, the chain's first answers included: every call to
     the site has what is left of it, and a look whose wait does not fit is not started); a build not over is exit 4,
     and a run again goes on from the saved id. A wait that runs out once the listing is ready, or a site
     that cannot be reached or is limiting requests at a later run's status check, leaves it ready and the scan unread
     for the next run; a site that answers for another chain or contract is `SITE_MISMATCH` there as anywhere. The wait is for the build: the request itself, once started, has its own time and is not cut
     by it. A run that got no usable answer sends the same bytes with the same sign-in, which the site takes once. If
     the site then refuses them, with a spent sign-in (`REQUEST_NOT_TAKEN`) or any other no, it may have taken the
     request the first time, and the tool cannot know: the folder keeps a mark, saved before anything of that request
     is removed, and `request` is `REQUEST_UNANSWERED` from then on, for a changed draft too. So `request` never sends
     a second request for a draft whose request is under way or ready; and after a request whose answer was lost, it
     sends again only when told to: `--send-again`, which is a second build. The mark stays until the new request is
     saved over it, and `--send-again` on a folder with no mark and no request made that way is refused
     (`NOTHING_TO_SEND_AGAIN`, exit 2). A plain run asks anew when the folder holds no request under way or ready and
     no mark: after the site has forgotten a request, or refused or failed its build. That is what the folder knows,
     and no more: once a request sent with `--send-again` ends in a refusal or a failed build, the folder no longer
     knows of the unanswered one before it. Only a no to a request tried for the first time, in a
     folder with no mark, forgets it with no mark. Any no to a request tried before or sent again leaves the mark, a
     400 too: what the site takes for a valid draft is its setting and can change, so the issues are said and the mark
     stays. A request is counted as tried just before it is sent. The time given is looked at once
     that note is saved: if it has run out, nothing is sent and the note is taken back. A 4xx that is the web server's own page, not the site's JSON (its 429, a 403 or a
     413), is a no like the site's own for a request, with no code, and at the status a 429 is the site limiting
     requests (`SITE_UNAVAILABLE`), not a site of another chain. Any other answer with no id, a 5xx among them, is said with the site's code,
     if it gave one, and so is a refused sign-in. A request, or its scan, at its challenge or its answer, is taken as
     forgotten by the site only on a 404 that says `LISTING_NOT_FOUND`.
  4. On `ready` it saves the view, the report and the arguments of `list()`, then signs in for the baseline scan
     (`read-scan` on `listing:<id>`, held the same way) and saves it. An answer is saved only whole (arguments
     `list()` takes, every one, by the contract's own encoding of the call; both archive CIDs, in a CID's form; the
     artifact hash, which must be the contract's `artifactHashOf` of the artifact those arguments name, written as
     the site's record routes take a hash; the accepted
     report, for this wallet and for the repository and commit of those arguments; this wallet as its maker) and only if it names this request's id; any other leaves the request as it was. The scan is
     saved, with its request's id, only if it is this request's, is over (`done` or `error`) and is a document with
     its outcome and findings, or the error, with its code, that says why there is none. It ran only if the site says
     `done` and its document says `ok`: any other is said as failed (`scanStatus`, `scanError`), never as one that
     found nothing. A scan that was not run has nothing to read (`not_run`); one the
     site has not finished stays to be read. On a 400, `refused` or `error` it prints the
     site's code and each issue, exits 1 and leaves the folder as it was before it asked: no request and no file of
     its answer, one a stopped run had half saved included.
  5. A ready result says whether the saved arguments of `list()` are the draft's, and where they differ (`listMatches`
     and `listDiffers`, in the text and in `--json`), by the rule the listing page uses before it asks the wallet
     anything: `listMismatches`, which moved to the shared package (`shared/src/listMismatches.js`), one implementation
     for both. Windows the draft leaves out are common's defaults, an award is read in either of common's two forms,
     and the disclosure key is compared as the bytes `list()` stores. The oracle's arbiter class, fee ceilings and fee
     floor (`minOracleFee`), and the two CIDs, are the site's and are not compared. The jury (v2) is the draft's class's:
     `jury` and `withBeacons` are held to what `listingOracleOf` (`shared/src/classPresets.js`) gives for it, each of the
     jury's five numbers as written, the beacon flag also taken when true, since a site may ask for beacons on every
     listing. The listing page compares no jury and shows it instead; an agent has no one to show it to, so a site that
     gives every listing one jury of its own (`SA_ORACLE_JURY`) has its jury named here as `jury`. An array is compared item by item, a scalar is never an array, a JSON number too
     large to be exact is nobody's amount, and known issue ids are read in the order answered, which `list()` takes
     ascending only: text that only reads the same is no match. `request` refuses nothing on the report and sends nothing to the chain: refusing to
     send arguments that differ is `maker open`'s (`LIST_MISMATCH`), as the page refuses for a request of its own.
     `list.json` is what such a sender reads, so every run on a ready request first holds the saved answer together,
     before anything is said or signed on it: `view.json` is this request's, says `ready` and is whole, and `list.json` and
     `validation-report.json` are what it holds, in any order of keys (`SAVED_ANSWER_CHANGED`). A folder restored
     without its `scan.json`, or with one that is not this request's scan, reads the scan again. A whole answer, or
     a scan, that is in the folder is taken from it, whatever a stop left the state at.

- **`maker open`** (node P57, issue #258; `src/maker/open.js`) lists the ready request's version and pays its opening
  `fund()`, on the send-once rule of `src/sendOnce.js` (owner decision, 2026-11-29: the tool pays only on final state).
  It refuses arguments of `list()` that are not the draft's, by the rule `request` reports (`LIST_MISMATCH`, the jury of
  the draft's class included), a draft changed since the request (`DRAFT_CHANGED`), and a listing that excludes
  arbiter classes (`CLASSES_EXCLUDED`: the site counts none). It says the terms, the fee read live, the escrow (the top
  award, or `--escrow-wei`; the first `fund()` the folder signs fixes it, whatever becomes of that one) and the total,
  and without `--yes` it signs nothing and writes nothing in the folder. A run on an outstanding `fund()` says what
  that transaction sends, which is what goes out again, whatever the fee quoted now. A folder holds one listing: once
  it has signed a `fund()` for one, that listing is its own, closed or not, and no other is listed or paid. A run
  signs each payment at most once: one that it signed and that was then settled without paying ends the run
  (`PAYMENT_UNPAID`), and nothing is signed past the time given to wait.
  - **The rule.** Each payment is signed once, and its bytes and what it pays for are saved in
    `.verdikta-listing/payments.json` before anything is sent. A run again sends those same bytes while they can still
    be mined, and never a second signature.
  - **Settling.** A payment is settled only by the chain's finalized block: mined there (paid, or reverted, paying
    nothing), or replaced there, its nonce used by another transaction. A second one is signed only when every earlier
    one is settled and none paid, so no run again, no payment given up and mined after all, and no replaced block pays
    twice, at any listing fee, 0 included.
  - **The wallet.** Nothing new is signed while a transaction of the wallet is not final: its count of transactions
    must be the same at the finalized block, the newest and the pending view (`WALLET_NOT_FINAL`, exit 4), and that count
    is the new nonce. Every record stays in the ledger with its fate.
  - **The listing it pays.** `open` sends `list()`, waits until that block is final (about 20 minutes on Base), and only
    then signs the opening `fund()`, naming the fee as the expected fee, for the listing id that block's receipt gives.
    A listing of this wallet that stores every argument of this folder's `list()` is taken as the folder's; one with
    other terms is `ALREADY_LISTED`. The state, the excluded classes and the fee are read at the finalized block, the
    fee and the state at the newest block too: a fee that is changing, or a listing opening elsewhere, is waited for.
    The fee a run signs is the fee it said (`FEE_CHANGED` otherwise).
  - **Waiting.** A run that waits for a final block ends with exit 4. `--wait` looks again for up to `--max-wait-ms`
    (30 minutes at most). On a chain whose blocks are final once mined (a local node), it lists and opens in one run. An
    RPC that does not serve the finalized block is refused by name (`FINALIZED_UNAVAILABLE`), with nothing read in its
    place.
  - **What it does not cover.** Another program that sends from the wallet once a payment is signed: the wallet is the
    tool's while a payment is outstanding, and a listing opened elsewhere while this folder's `fund()` is outstanding is
    `PAYMENT_OUTSTANDING`. A node that drops a transaction and serves no receipt for a final block's: the tool waits,
    and decides nothing on it. A transaction underpriced for good: it is sent again as it is, and settled only once its
    nonce is used.

- **The upkeep** (node P51, issue #263; `src/maker/upkeep.js`, `src/maker/status.js`) acts on the folder's listing:
  the one its opening `fund()` was signed for, or the one its own `list()` made (from that transaction's receipt,
  settled by `open` or not yet), or else this wallet's first listing that stores every argument of the folder's
  `list()` (`src/maker/listing.js`): the first, so that a later listing of the same arguments, made after that one
  was closed, never becomes the folder's. A renewal or a top-up the folder signed binds it to that listing as an
  opening `fund()` does: `maker open` then lists and pays nothing more from the folder. The listing is held to those
  arguments at every block it is read at (`LISTING_CHANGED`); a folder with none is `NOT_LISTED`. Before that, every maker verb but `keygen` and `withdraw`
  holds the saved answer as `maker open` does: whole, for the draft the request was made for (`DRAFT_CHANGED`), with
  the draft's arguments of `list()` (`LIST_MISMATCH`). The upkeep verbs and `status` do not read the disclosure key
  file: its private half may be kept elsewhere while the listing is looked after. An answer of the
  site's that named another listing's arguments is refused there, and never points a verb at that listing. Each verb that sends prints what it does and costs, sends
  nothing without `--yes`, and is done only once what it did is in the finalized block: until then it ends with
  exit 4, and the same command run again goes on.
  - **`maker status`** reads the listing at the newest block and at the finalized one and names the fields that
    differ, with the folder's payments and their fates, the wallet's `withdrawable` amount and the command of each step
    the listing takes now. It signs nothing, writes nothing and needs no wallet key: the folder names its wallet.
  - **`maker renew`** and **`maker top-up`** are payments on the rule of `maker open`, in the same `payments.json`.
    The contract takes a second of either as readily as the first, so the key of each in the ledger is a value the
    command names, and the same command pays once. A renewal names the end of the paid period it extends
    (`--expect-paid-until`, its key `renew:<listingId>:<fundedUntil>`): every renewal moves it later and nothing else
    moves it after the opening, and a value the listing no longer has is refused (`TERMS_CHANGED`), so a renewal sent
    elsewhere meanwhile is never paid for twice. A top-up names which of the folder's top-ups of the listing it is
    (`--nth`, its key `top-up:<listingId>:<n>`), the next only once every earlier one has paid: the escrow and what
    is owed come back to the same values after every award that empties the escrow, so they could not tell one
    top-up from the next. A top-up of the folder's that is outstanding is followed by its own `--nth` alone: any
    other top-up command is refused while it is (`PAYMENT_OUTSTANDING`), and never sends it. Run without its value,
    each prints its terms and the value to pass, and signs nothing and writes nothing. A
    top-up is refused on a listing that is not Open, Depleted or Rolled (`LISTING_STATE`): at a listing fee of 0,
    `fund(id, 0)` on a listing still Listed would open it.
  - **`maker hold`**, **`maker roll-forward --successor <listing-dir>`**, **`maker close`** and **`maker withdraw`**
    move none of the maker's funds: the contract refuses a second hold, roll forward or close, and `withdraw()` pays
    the wallet what it holds for it. Each reads the chain for its resume, sends only what the newest block does not
    show done, and sends nothing while a transaction of the wallet is not mined (`WALLET_BUSY`, exit 4): that one may
    be this call, sent by a run that stopped. A run sends one call at most, signs nothing past the time given to wait,
    and is done only once that call's own block is final; a withdrawal only once no transaction of the wallet is above
    the finalized block, since one of a credit the finalized block does not have leaves both blocks at 0. `roll-forward` takes the listing of the fixed version's own folder, read
    and never written: Open, this wallet's, of the same kind and repository at another commit, on no hold, the
    successor of none and excluding no class (`BAD_SUCCESSOR`). `close` is refused while a claim is pending
    (`CLAIMS_PENDING`) or an award owed (`AMOUNT_OWED`).
  - **What it does not cover.** A top-up sent from elsewhere between the terms a human saw and this folder's top-up:
    both are paid, and both stay the maker's escrow. A call that moves no funds is not saved before it is sent: after a node
    drops it, a run again signs another at the same nonce, so only one of the two can be mined.

- **The claims** (node P52, issue #265; `src/maker/claims.js`) name a claim by its id (`--claim`), and refuse one
  that is not on the folder's listing (`CLAIM_NOT_ON_LISTING`).
  - **`maker read`** reads a disclosed proof as the site's check page does (`client/src/lib/check.js`), in its order:
    the folder's key is the listing's (`WRONG_KEY`: nothing is fetched), the ciphertext from the gateway within the
    page's bounds (a minute, 64 mebibytes), its sha256, a binary age file, its decryption with the folder's key, the
    archive's sha256. A failed step is a bad disclosure, or an unavailable one for the fetch, said by the step's name
    (exit 1). The proof is a stranger's: no byte of it is printed, and nothing decrypted is written anywhere but
    `.verdikta-listing/`, 0600 in 0700: the archive and its members, as `claim-<id>-<file>`, and what the read
    found, `claim-<id>-read.json`. It says when the file names more than one recipient. It needs the gateway and the
    folder's disclosure key file, and no wallet key; it is the one maker verb after `open` that reads that file.
  - **`maker flag`** sends `flagBadDisclosure` only for a claim whose disclosure the folder's own read found bad or
    unavailable (`FLAG_NOT_FOUND_BAD`), inside the grace (`GRACE_OVER`). **`maker release`** sends `release` inside the
    fix window (`NOT_IN_FIX_WINDOW`), for the head of the listing's queue the command names (`--expect-head`): its
    terms say whether the hunter may reveal at once, and a run whose head has moved is `TERMS_CHANGED`. Both move no
    funds and run as `hold` does: the chain is their resume, and `WALLET_BUSY` while a transaction is pending.
  - **`maker dispute`** is a payment on the rule of `open`, its key `dispute:<claimId>`: one dispute a claim. It
    refuses while the site's keeper does not drive rounds (`KEEPER_NOT_DRIVING`: `keeper.enabled`, `keeper.rounds`,
    `keeper.error` in GET /api/status), and a live fee above `--max-fee-wei` (`FEE_ABOVE_AGREED`). Its gas is
    `SUBMISSION_GAS_NEEDED` and the dispute's own, with a dry run first (`DISPUTE_REFUSED`). Only then, for a payment
    about to be signed, it pins the statement (UTF-8, not blank, at most 4,096 bytes; `STATEMENT_INVALID`) through
    the site, with a sign-in the tool builds itself, and holds the answer to the statement's own raw CID
    (`PIN_MISMATCH`). A pin of the same bytes is kept in the folder and used again.
    With **`--own-keeper`** (2026-12-28) it asks the site nothing, so a maker can dispute with the site away: the
    statement is pinned with the tool's own pin target (`VERDIKTA_PIN_BACKEND`), held to its raw CID
    (`PIN_CID_MISMATCH`) and read back through the gateway before anything is paid, and the keeper's state is not
    read. The maker has then said the round's steps after the dispute are theirs to send, or their own keeper's:
    the draw, the aggregator's steps (`keep`), `finalize` and `settle`. If none is sent, the fee is spent and the
    first verdict stands. `--site` and `--own-keeper` together are a usage error.

- **`maker due`** (node P53, issue #267; `src/maker/due.js`) says what is due and until when, for a listing folder or
  for each listing folder in a folder (links not followed). It reads each folder's listing, and the open claims of its
  queue from the chain (`headClaim`, then each claim's `nextInOrder`): never the site's list. Each thing due comes with
  its deadline and its command:
  - the listing's: `open` while it is Listed (or `request` while its request is being built); `renew` from three days
    before its paid period ends (`RENEW_NOTICE_S`), and after; `top-up` for a Depleted listing or an amount owed,
    with the amount that reopens it and the folder's next `--nth`; `close` for a Rolled listing with no claim from
    before the roll left and nothing owed;
  - each claim's: `read` for a disclosure the folder has not read, until its fix window ends; `flag` when that read
    found it bad or unavailable, until the grace ends; `decide` (release, or hold and fix) when it matched, until the
    fix window ends; `dispute` for a valid verdict, until its dispute deadline; and what the claim waits for
    otherwise;
  - each wallet's `withdraw`, once.

  It reads only, at the newest block, needs no wallet key and never reads a folder's disclosure key file. A folder
  that cannot be read is said by its code, and the others are read all the same. Exit 6 when something is due, 0
  when nothing is, 1 when a folder could not be read and nothing is due; `--wait` looks again until something is due,
  for up to 30 minutes.
- **The events feed** takes `listing=<id>` and `maker=<address>` (node P53): GET /api/feed/events then answers the
  events of that listing, or of every listing that maker's `Listed` events name, paged with `after` as before; a
  malformed value is 400 (`BAD_LISTING`, `BAD_MAKER`).

Not among these verbs: a dispute's deferred refund (`recoverLeftoverEth`), a contract listing's signature, a
wallet that is not a key file, a contract wallet's sign-in. The tests run them on the in-process chain against a stand-in for the listing API
(`tool/test/helpers/listingApi.js`): its sign-in is the shared package's own, and `tool/test/maker.shapes.test.js` holds
its routes and the fields of its answers to the server's source.

## The client

`client/` (nodes P6a, P6b) is the site. Routes are in the hash: `#/feed`, `#/record/<hash>`,
`#/list`, `#/fund/<listingId>`, `#/claim/<claimId>` and `#/check/<claimId>`; nothing private ever
goes in a URL.

- **Listing** (`#/list`): the artifact (a repository, or a deployed contract with its chain),
  scope, documents (up to 16 globs, one per line, for where the code's requirements are written; each line checked
  in the browser with common's `documentGlobProblem` and shown by common's code, `client/src/lib/documents.js`; the
  help says what to name and that documents never widen the scope, and, node P35, recommends once a document that states
  the code's requirements, saying what the jurors judge them from without one), award table, lowest class counted, bond, windows
  (design §7.1's defaults: 14 days, 30
  for a contract, 72 h, 48 h, 7 days), invited hunters, known issues (their ids are common's
  `knownIssueId`; the fields say what a known issue settles as, as "The listing API" does, and that a behaviour meant as
  no bug is documented as intended in NatSpec or a listing document) and
  the declared value at risk. The form holds the windows to decision D8
  (fix window 0 to 90 days, dispute 24 to 2160 hours, reveal 3 to 90 days, grace no longer than
  the fix window) and leaves every other rule to the server, whose issues it shows. Since tester bounty 400's maker
  review it also says, at the field: that the repository is public and read with no credentials; that a class below
  the lowest counted pays nothing whatever is entered (`ClaimRules.awardFor`); and what each of the four windows
  controls, one line each. It follows
  the listing through `GET /api/listings/:id`, shows the validation report (with the documents the jurors would read,
  for a listing that names them), and once ready
  sends `list()` with the server's arguments and `fund()` with `feeDue()` plus the escrow
  through the maker's wallet; once that page saw the listing open, it points to the listing's own page, where it is
  managed. `list()` is sent only when those arguments carry the maker's own
  disclosure key and terms, and not when the maker already has an active listing of the
  version (`activeListingOf`), which the page links to instead, and only from the wallet the
  listing was built for. The request names the connected wallet as the `maker`, and that wallet
  signs it; without a wallet nothing is sent. A refusal shows here by its code. A contract
  listing's signature is made in the form, with the message the server states; once the
  baseline scan has finished, the page asks for its sign-in challenge, the wallet signs it with
  `personal_sign`, and the findings are shown on the page to that wallet only, never stored,
  and only while it stays the connected wallet.
- **The settlement safeguards** (node P18, errata E7-E9), each from the contract's own reads. A
  listing's page states the narrow-INVALID floor and the confirmation size `list()` copied onto
  it; a claim's page, from the lens at one block (`appealDeadline`, `settleableAt`,
  `retriggerDeadline`, `confirmWindow`, `judgeVector`), the hunter's appeal window and that a
  hunter who settles their own INVALID before `settleableAt` waives the appeal, the dispute-panel
  round's kind and result, a confirmation's state and deadline, whether an INVALID is narrow and,
  only once settle has moved it, where the bond went; the record page the appeals, the
  confirmations and the narrow INVALIDs by result, each listing's floor and size, and a finding's
  round kind (`client/e2e/safeguards.spec.js`). The hunter appeals with the tool, not the site.
  **A first verdict is said to be one** (2026-12-28; "The hunter tool", "A first verdict can
  change"). The listing's page says, beside the confirmation size, that the dispute panel's second
  judgement replaces a first verdict, up or down, and the three ways a claim gets there. The
  claim's page labels the outcome "First verdict (not final)" and shows a box of three lines
  (why it is not final and until when, what the panel's outcome can be with what each does to
  the bond, and what follows with no second verdict) while the panel may still replace it: the
  maker's dispute window on a valid verdict, a confirmation that is due or running, the hunter's
  appeal window on an INVALID or its one re-trigger. `firstVerdictView` (`client/src/lib/claimActions.js`)
  decides it from the same block's reads the page already makes; nothing new is read, and no
  action changes.
- **A listing's page** (`#/fund/<listingId>`): its stored terms and, while it is Listed, the
  opening `fund()`, so a maker who leaves between `list()` and `fund()` can come back. The id in
  the address is read once and has one form from there on, the decimal number with no leading
  zeros: `#/fund/001` is the page of listing 1, and every part of the page is given `1`, the list
  of the repository's other listings among them, which leaves this listing out by its id. Just
  before sending, the listing's state and fee are read at one block through the wallet: unless
  it is still Listed with the terms the page shows, nothing is sent, and the fee passed as
  `expectedFeeWei` makes an opening fund that lands first from elsewhere revert this one.
  Reads are checked to come from `VITE_SA_CHAIN_ID` (`chainReader`), and every transaction asks
  the wallet whether its account and chain are still the connected ones. Its disclosure key shows
  in both forms. Once it opened, the page lists its claims (from the record mirror's events) and says which of them
  is first in commit order and how many are open, late claims among them (`lib/listingActions.js` `listingQueue`,
  from the listing as the chain has it),
  links to its record and lists the other listings of its repository (from the record: its
  `sameRepository`, and its own version's other listings, counted or apart); while it is
  Open or Depleted, **roll forward** offers the maker's own open listings of the same
  repository at another commit (from the feed, each confirmed on-chain: Open, the maker's, no
  predecessor) and sends `rollForward` after reading both listings again at one block. Above
  the picker, the panel says what a maker does before publishing a fix
  (`STRINGS.roll.hold`; "The contract: listings"): hold this listing; once the hold is mined,
  push the fix; validate the fixed commit, list it and fund it; roll forward to it; or, once on
  hold, close, when no claim is pending and no award is owed. On a listing that is on hold the
  panel says since when, and what is left of that order. Those lines depend on the chain alone
  (the listing's state and its hold), so the panel does not wait for the site's record: it shows
  for an Open or a Depleted listing also while the record is read and when it cannot be, and only
  the picker waits for the record. It is off while the page knows its read is behind, and once a
  roll sent from the page was mined it is that roll's own line.
  Next to it, **hold** (node P42; `HoldListing` in `client/src/components/ListingActions.jsx`,
  the rules in `client/src/lib/hold.js`): a warning in three statements (it stops new claims at
  once, it does not touch pending claims, it cannot be undone), that a finding can still be filed
  as a late claim with no award, and the action, drawn for the connected wallet when it is the
  listing's maker's and for no other: two steps before the wallet's own, as close has; the wallet
  asked again at the click; the listing and its hold read again at one block through the wallet
  (another listing under the id or none, or a listing that can no longer be held, sends nothing);
  then `hold`. The first step is taken for one listing, by its maker and artifact: the
  confirmation is drawn, and taken, only while that listing is the one on display, and the
  wallet's read is held to that same listing, so another listing that comes under the id gets no
  hold without a first step of its own. The section reports that transaction as the page's other actions report theirs, by
  the hash it was mined under, and that line says nothing of what the listing is. Once the page has
  read the hold, it says the listing is on hold, with the time, beside its state (which stays Open
  or Depleted, and is no longer drawn as taking claims), and in its own sentences about taking
  claims: its "open until" line is gone, the commit offer says the site does not offer it, and a
  renewal, and a top-up that brings a Depleted listing back to open, are said not to make it take
  claims again. The line of an opening sent from
  this page is that transaction's, and stays as it was drawn, "is open until" in it. Roll forward stays offered, and close by its own
  terms. The queue line counts the late claims a listing on hold takes with the claims from before
  the hold. A successor is never a listing that is itself on hold: it is Open, and the contract
  would take it, but it takes no commits and a hold has no resume, so the picker leaves it out and
  the read before sending refuses it. The fixed version is listed after the hold, often in another
  tab, so the panel looks for successors again when asked; where the site's record did not have
  this listing yet (its mirror trailed the opening) or could not be read, looking again reads the
  record first.
  **What the page says, and from what** (owner decision, 2026-11-24; `client/src/lib/pageSays.js`).
  Three parts. *Only a read says what the listing is.* That it is on hold, since when, and what
  its maker may do because of it (push the fix, the order of steps, roll forward, close) are shown
  from a read that is one snapshot of one block, and from nothing else: no receipt of a transaction
  the page sent stands in for a read, not the hold's and not the opening's. *Off the page at once,
  back only from a read.* Each transaction the page sends and sees mined (every action, on every
  path that sends: a call the wallet sent again at a higher fee, a replacement, a revert), and
  each read through the wallet that refuses a top-up, a renewal, a hold, a close or a roll forward
  because it has the listing otherwise than the page shows it, tells the page that the read it
  shows is behind. That read asks the count first (`listingAt` in `client/src/chain/wallet.js`),
  for all five, so a listing the wallet's node does not have at that block is an
  answer, and a disagreement like any other. Where an action reads something besides the
  listing (a roll its successor, a renewal its fee, a hold the hold's time), the listing is read
  first and the other only when the listing alone does not rule the action out, so what the
  wallet has of this listing is never lost to a failure of the other read. A read
  that fails on the way (the node, the network) is the action's failure, and tells the page
  nothing. From that instant, before
  any new read answers, the page shows nothing that says the listing is on hold or what its maker
  may do because of it, and nothing that shows it as taking claims: its state, "open until", the
  commit offer, the hold's section, the roll-forward panel and the forms of the opening, top-up,
  renew and close are off. Each action's line for its own transaction stays as it was drawn (a
  top-up's "The listing is open again", from its receipt's `Reopened` event, among them). Its own error is shown where its
  section is drawn, and no further. As before this node, the opening, top up, renewal and close
  draw no section for a listing the page's read rules the action out on, and a withdrawal none for
  a wallet that is held nothing, unless that action's own transaction line is there: an error of
  theirs that arrives then is not shown (verdikta-applications issue 240). The hold and the roll
  forward draw theirs while the listing is on the page and has opened (one refusal apart, the
  roll's "that successor is on hold", which is drawn only with the panel). The page
  then reads the listing again, a fixed number of times, until a read is of that block or a later
  one (`readFrom` in `client/src/lib/poll.js`), and everything comes back from that read alone.
  While it reads it says so; when its reads are over and none was taken, it names the block its
  next read has to reach, with "Read again", and stays as it is. A re-read through a wallet that
  is on another network is such a read: the page does not name the network there
  (verdikta-applications issue 247). That block is the floor (the newest block the
  page was told of or has shown a read of, whichever is later), never an earlier block it was
  told of: a read between the two was not taken, and the page does not say it has not read that
  far. A read that fails on load is the page's failed-read state
  ("The listing could not be read", with Read again). *Never backward.* No read of an earlier
  block is taken after a later one was shown, or after the page was told of a later one: a node
  that trails the one that answered before cannot put an earlier state of the listing back. One
  pure function, `pageSays`, decides all of it from one record the page keeps (the read on
  display, the newest block it was told of, whether it knows that read is behind, whether it is
  reading), and `pageAfter` moves that record on for each thing that happens; the components
  decide none of it. `client/test/pageSays.test.js` holds the function to a table with a row for
  each case, walks every sequence of up to four events drawn from twelve fixed ones, from one
  start (a held listing read at one block), against the three parts, and holds the components to
  it. The walk has no "no such listing" read and no contract without a hold; the table has rows
  for both. A refusal by the wallet's read that arrives once the page shows another
  listing under the id sets the floor and takes nothing of the listing now shown off the page;
  the page still says it is reading, and offers Read again when no read was taken. So does the
  "no such listing" page, when an action that was still out when that read was taken asks for
  another.
  Against a contract with no hold there is no line of a hold to take off, and nothing is: the
  page reads again from the block and shows the listing it read meanwhile, as the site did before;
  when its reads are over and none reached the block, it says which block it has not read.
  **The page's own transactions** are shown as the site showed them before this node: the transaction,
  and the values that go with it. A close's refund and a top-up's amounts are taken from the
  receipt's events (each with a fallback only for a receipt without its event); an opening's and
  a renewal's date are a read through the wallet after the receipt; a withdrawal's amount is the
  one read through the wallet before it was sent. Such a line is kept while its listing is on the page,
  through every re-read of it, and is not checked against a later read. A read that says the
  listing is gone takes the page with its actions, and one that says it has not opened takes the
  hold's and the roll's, whose panel is an opened listing's. The opening's form (the escrow
  field and its button) is the read's all along: it is drawn only while the listing on display is
  Listed, so a listing read again as open has none, whenever the opening's receipt arrived.
  Whether a line should outlive
  that, and how those lines hold up when the site's reader trails the wallet, a second tab acts
  or a block is replaced, is separate work (verdikta-applications issue 240), with a design
  first.
  **One read is one block, and a block is its hash, never its number** (`snapshot` in
  `client/src/chain/snapshot.js`). Every read of a hold goes through it, with the listing the
  hold is of: the page's read (the count, the listing and `heldAt`), the hold's read through the
  wallet just before sending, the roll panel's read of its successors, and the roll's read just
  before sending. It takes the latest block and makes its calls at that block, on a contract made
  for that snapshot and for nothing else. How the block is named is fixed by where the provider
  was made, and never learned from what a node answers. The site's read address
  (`VITE_SA_RPC_URL`) is asked at the block's hash (an EIP-1898 block parameter, `{blockHash,
  requireCanonical: true}`): a node that does not have that block as the chain's refuses the
  call, that refusal or a refusal of the form itself is a failed read, and nothing is read by
  number in its place. A wallet's node
  is asked at the block's number, and is never sent the hash form. Either way the answers are
  taken only when the block at that number still has the hash it had before the calls; otherwise
  the read is made again, three times in all at most, and then it is a failed read.
  A wallet can change network at any moment, so a read through one is also held to the site's
  chain (`VITE_SA_CHAIN_ID`): in every try, once the closing header has answered, the wallet is
  asked its chain, and any other chain fails the read there, with no further try of it. The
  page's first read and an action's read say that failure with the wallet's wrong-network
  message; a re-read of the page does not name the network (above; verdikta-applications issue
  247). A try during which the wallet reported a change of network (its `chainChanged` event) is
  not taken either, since the wallet may have gone to another network and come back: the read is
  made again, as for a replaced block. When the closing header request itself is rejected,
  as the node of another network may reject it, the read fails with that node's error: the chain
  is not asked, the reported change is not looked at, and no further try is made
  (verdikta-applications issue 248). The site's read address is one chain's by how it is
  made, and is asked neither.
  `test/snapshot.test.js` runs it against nodes whose blocks are replaced under it, and fails
  when a hold is read outside a snapshot.
  **The page reads; it does not watch.** It reads on load, after each of its own transactions and
  each such refusal by the wallet's read (until it has read that block, or its reads are over),
  and when asked. A block replaced after its latest read is seen at its next read, not before;
  what another tab or another sender did is left to the read before sending and to the contract's
  own checks; a
  node is taken to answer truly for the block it names; and the nodes behind one address are
  taken to agree on the chain (owner decision, 2026-11-24). What the page holds all the same,
  where a read address is configured (`VITE_SA_RPC_URL`): a hold's state and its next step, as the
  page shows them, come from one read tied to one block's hash, and a node without that block
  refuses the read. A wallet's node is asked by the block's number, so none of that is held for
  it: the read just before something is sent, and every read of the page where no read address
  is configured, are tied to their block only by its hash read before and after the calls, and
  for the rest stand on the assumption alone, that the nodes behind the wallet's address agree on
  the chain. Such a read is held to the site's chain all the same, where its closing header
  answers: a wallet that is on another network when it is asked, after that header, fails the
  read (a closing header request that is rejected: issue 248, above). A site that wants what it shows of a
  hold tied to a block's hash configures the read address. The case that is left: a hold whose block is replaced after the page read it, and
  after the maker acted on it. The design's order for the maker is "once the hold is mined, push
  the fix", and a page cannot undo a push; it says what the chain has at its next read.
  **How the page knows.** It reads `heldAt(listingId)` in the snapshot it reads the listing in. A
  call the contract refuses means a contract from before the hold: the page then draws no hold
  section, and the roll-forward panel says what it said before the hold existed, character for
  character (`STRINGS.roll.fix`: keep the fix private until the listing is closed, when it can be
  closed; with no claim pending, close first; with one pending, push, validate, list, fund and
  roll forward in one sitting, the listing taking claims as before until it has rolled (none
  while it is Depleted or its paid period is over)). A read that fails any other way is a failed
  read of the page, never "not on hold": ethers reports every JSON-RPC error on a call as
  `CALL_EXCEPTION`, so the reader goes by the contract's own refusal and not by that code: the
  revert's data, or, with no data, the node's error of code 3 whose message is exactly
  `execution reverted: unknown function`. That is the reason of the contract's own fallback
  (its lens's `revert("unknown function")`), which a contract that has `heldAt` never reaches
  for it, and which no failure of a node or a network says. One code and one whole message,
  compared as they are: any other code, reason or wording, and that code and message nested in a
  wallet's own error with no revert data, is a failed read.
  `test/rollGuidance.test.js` checks both sets of lines against `hold`, `close` and `rollForward`
  in the contract's source and refuses any wording that would call a roll harmless after a public
  push; `test/hold.test.js` holds the warning's three statements to the source, one by one, and
  the reader to that rule against the answers nodes give; `e2e/hold.spec.js` runs the page
  through the wallet, with a reader that trails the wallet's node, and against a node that
  refuses the call.
  The same page carries the rest of a listing's life, each read again through the wallet before it
  is sent (`client/src/components/ListingActions.jsx`; the rules, held to the contract's source,
  in `client/src/lib/listingActions.js`):
  - **Top up**, while it is Open, Depleted or Rolled: what the escrow holds, the top award and
    what the listing owes hunters, and `fund` with `expectedFeeWei` 0, which makes it a top-up and
    nothing else (on a Listed listing the same call would be the opening fund, and the contract
    refuses it). The contract pays what is owed first, claim by claim in commit order, into each
    hunter's balance in the contract, and escrows the rest; the page says how an amount would split
    before it is sent, and that a Depleted listing reopens once nothing is owed and its escrow is
    back at the top award (its amount field starts at what that takes). The receipt's `OwedPaid`,
    `Funded` and `Reopened` events say what happened. Of a Depleted listing on hold the page says
    that its state goes back to open and that it stays on hold: the top-up is taken the same way,
    and the listing takes no claims.
  - **Renew**, while it is Open or Depleted: until when the listing fee is paid (or that the period
    has lapsed, by the chain's time), the fee for 30 more days read from `listingFeeWei()`, and
    `renew` with exactly that. A fee that moved since the page read it sends nothing. Of a listing
    on hold the page says that it takes no new claims, renewed or not.
  - **Close**, until it is Closed: what closing does and how much escrow comes back. The contract
    refuses while a claim is pending or an award is owed, so the page says which and offers nothing.
    It cannot be undone, so it takes two steps before the wallet's own. The receipt's `Closed` and
    `PaymentDeferred` events say what came back and whether the contract could send it.
  - **Withdraw**, for a connected wallet the contract holds something for (`withdrawable`): the
    amount, and `withdraw`. Listing fees reach the fee recipient this way, as does any payment the
    contract could not send directly (`_payOrCredit` forwards 120,000 gas, which a contract wallet
    may exceed). A wallet that is held nothing is shown nothing.
  The page reads the listing again after each without taking itself down, from the block the
  transaction was mined in, so what was done stays said.
- **Every listing page** (the feed, the record, a listing's own page) warns who reads a proof
  first and that the code may exist elsewhere (`shared/src/listingWarning.js`, which the hunter
  tool repeats). A listing's own page says whether the site offers a commit on it, in its
  "Commits" section (`CommitOffer` in `client/src/components/ListingExtras.jsx`): only on a
  listing that counts and takes commits now (node P47). Whether it takes commits is the
  contract's `acceptsCommits`, which the page reads in the same snapshot as the listing; a failure
  of that call is a failed read of the page. A listing that counts and takes none says so. While
  it is on hold that is the hold's own text (node P42), which names the hold and says a finding
  can still be filed as a late claim. Otherwise it is one sentence that gives no reason by state:
  the listing's state and its paid period are said elsewhere on the page. What the section says is
  as of the page's read: the page does not watch the clock, so a paid period that ends after a
  read changes it only at the next read.
- **The record** (`#/record/<hash>`, design §4.1, §13.4): from `GET /api/records/:hash`, the
  artifact (hash, kind, repository and commit from the Listed event, whether the host says it
  is a fork, how many listings of it count and how many of those are not closed, each linked by its
  page), each stake that counts (state, labels,
  award table, lowest class counted, bond, escrow, owed, declared value at risk and the top
  award's share of it, the times, days open, predecessor and successor, and the claims that failed
  integrity with each check's name, apart from its other duplicates; for a listing its maker has on
  hold, the label "on hold" and since when, from the API's `heldAt`, beside a state that stays the
  chain's and is not drawn as taking claims; a listing shown apart says its hold the same way), the history (claims,
  claims judged, verdicts by outcome, claims that failed integrity, other duplicates, released,
  expired, disputes and their outcomes, days since the last valid finding), the valid findings, what was found later (late
  claims), the bad-disclosure flags with what became of each claim, and the badge with its
  Markdown and HTML embed. Any other listing of the hash shows apart, as not counted, with why
  and no amount. Then the diligence text: what a record says and does not (design
  §4.1, §4.2, §15, without third-party figures). Only valid findings are listed; every other
  claim is a count.
- **The feed** (`#/feed`, design §15): `GET /api/feed`, every listing that takes claims, with
  its artifact, hash, labels, award table, lowest class counted, bond, windows, times, days
  open, claims so far, the claims open now and which is first in commit order (a claim committed now waits behind
  them), escrow remaining, value at risk, image, scope and where its requirements are said to be
  written (its document globs), the disclosure key in both its forms, the age recipient and the bytes32, with the sentence
  that says they are one key (`shared/src/disclosureKey.js`), the other listings of its repository (their ids, commits and
  states, each a link to its page; one that is on hold says so, with the time), and links to its record and its page.
  A listing on hold is no entry of the feed (the server leaves it out, "A held listing"), so the feed page shows one
  only there, among an entry's other listings of its repository. The record page shows each stake's globs too.
- **A claim** (`#/claim/<claimId>`): its state and times from the chain (the lens's derived
  state and `claimTimes`), and the maker's actions through the wallet, each after reading the
  claim again: **release** inside the fix window of a disclosed claim, and **dispute** of a
  judged valid verdict before `disputeDeadline`. The dispute panel shows the escalation prepay
  (the lens's `disputeFee`, the dispute panel's `maxTotalFee`) before anything is sent; the
  statement (at most 4,096 bytes) is pinned by the server after the wallet signs its challenge,
  its CID must be the raw sha2-256 CID of the bytes or nothing is sent, the prepay is read
  again and a higher figure stops the dispute until the maker has seen it, and `dispute()`
  pays it. Each claim read is of one block (the claim, its listing and the lens views). A claim still to be
  revealed shows its place in **commit order** (decision D5): first on its listing, or which claim it waits for
  (the listing's `headClaim`), with its reveal deadline as the lens has it: firm once the fix window is over, the
  latest it can be while the window is open, passed (anyone may expire it), or not set while an earlier claim is
  open (on a listing its maker has on hold the state is still Open or Depleted, so the wording that names the
  roll-forward is the one shown: a roll from the hold ends the window as from any other); an undisclosed claim past its
  disclose window is said to be expirable by anyone, whatever its place
  (erratum E5), and a claim whose round ended with no verdict shows until when it can be sent again, after which
  anyone may expire it. For a claim that waits, the release panel says that a release ends the fix window and not
  that wait, and names the claim that comes first, before and after the release; if the claim it waits for was
  settled or expired while the page was open, nothing is sent and the claim is read again
  (`lib/claimActions.js` `queueView`, `queueRows`, `retriggerRow`; `client/test/commitOrder.test.js` tests which
  sentence each state gets and checks the rules behind them in the contract's source). A
  **pending evaluation** (a Revealed claim, or a Disputed one) is read every 5 seconds for up to
  15 minutes, each read given at most 30 seconds and never past the 15 minutes; then the page
  says plainly that no verdict was recorded in that time and offers a re-check.
- **Disclosure key.** "Generate" makes an age X25519 pair in the page with
  `@verdikta/common/src/codeReview/disclosure.js`, common's browser-safe entry, which Vite
  bundles as it is (no shim: @noble takes randomness from `globalThis.crypto`). Only the public
  half enters the listing. The private half is shown once, offered as a key file in
  age-keygen's format (stock `age -d -i` reads it) and dropped from the page when the maker
  says it is saved. It is never sent, logged or stored: the client uses no browser storage at
  all (`test/noStore.test.js`), and a Playwright test records every request of a whole maker
  session and fails if any carries the key in any encoding. A maker with an age key already
  enters its public half instead. The panel also shows the bytes32 `list()` will store for it,
  the form the feed shows, and that the two are one key.
- **Decrypt-and-check** (`#/check/<claimId>`): reads the claim and its listing from the chain,
  fetches the disclosed ciphertext from the gateways of `VITE_IPFS_GATEWAY` (in order, the next only
  when one fails to deliver, never because its bytes are wrong), checks its SHA-256 against the
  commitment, decrypts it with the maker's private key (pasted or loaded from the key file)
  using common's `decryptDisclosure`, and compares the plaintext's SHA-256 with the committed
  archive hash, all in the browser. A key that is not the listing's is the maker's mistake and
  is reported as such. A copy that fails, or that cannot be fetched, may be flagged with
  `flagBadDisclosure` through the wallet while the chain's clock is inside the grace period.
- **For agents** (node P27). An agent given only the site's URL learns what to do from two plain-text files in
  `client/public/`, which Vite copies to the build's root and nginx serves as `text/plain; charset=utf-8`:
  `client/public/agents.txt`, the hunter's guide (what a listing, a claim and the record are, the outcomes and what
  each pays, reading `/api/feed` and the listing archive, a claim's life and deadlines from the contract, costs read
  live, getting and running `verdikta-attest` from `main`, the claim folder, pinning and the wallet, `check`,
  keeping `.verdikta-claim/`) and, as its Part 2 (node P49), the maker's: every step a maker takes, in order, with
  the API routes and the contract calls that exist today, and `client/public/llms.txt`, an index in the llms.txt format (a title, a summary and
  lists of links) that points to it. Every page's footer links both, and so does the page as a fetch that runs no
  JavaScript gets it (node P29): `client/index.html` has an `alternate` link to each and a description naming
  `/agents.txt` in `<head>`, and inside `#root` a short paragraph linking both, with a `<noscript>` holding the same
  links, so a tool that turns the page into text and drops `<head>` and `<noscript>` still finds them. React's first
  render replaces everything in `#root`, so a browser shows the paragraph only until the app mounts. It is static
  markup the Content-Security-Policy allows as it is. Neither document states a listing's value as a fact: each
  names the field that holds it. They stay true by `client/test/agentDocs.test.js`, which fails when a command, flag,
  environment variable, exit code, API route, contract function or constant, file, `@verdikta/common` version in a
  link or host they name stops matching the code (the CLI's own lists, the tool's exit table, `server/src`'s routes,
  the tool's merged ABI, the Solidity source, common's installed release). It names the branches they send an agent to
  once each, both `main`: `TOOL_REF` for the tool's clone line, the one place a document names this repository's
  branch (a file of the repository is named by its path in that clone, and a link to one at a branch fails), and
  `ARBITER_DOCS_REF` for the code-runner link, a constant of its own and not the arbiter pin's branch (see "Moving the
  arbiter pin"). It fails a document that names the integration branch anywhere, and it holds the copies the test
  site's install rewrites ("The test site") to the same rules.
  `client/test/agentDocsBuild.test.js` builds the client and reads both files in the build, and the build's
  `index.html`: its two links and description, the text left once `<head>`, `<noscript>` and tags are stripped, and
  each path it names in `client/public/`. CI's deploy job reads both files back through nginx with the kit's headers. So a change to what they name fails the client's tests until the
  documents say it.

**Config** is Vite's build environment: `VITE_SA_CHAIN_ID`, `VITE_SA_CONTRACT`,
`VITE_SA_RPC_URL` (reads; without it, reads go through the wallet) and `VITE_IPFS_GATEWAY` (one
gateway origin or several, comma-separated; the record page links to the first).
The read address has to take a block's hash on `eth_call` (EIP-1898, `{blockHash,
requireCanonical: true}`), as Base's public endpoints do: a listing's page reads the listing and
its hold at one block's hash, and a refusal is a failed read of the page, with no fallback to
the block's number. Against a contract from before the hold, the page knows there is no hold
from the contract's own refusal of `heldAt`: the revert's data where the node hands it over, and
where it does not, the node's error of code 3 whose message is exactly `execution reverted:
unknown function`, the reason of the contract's own fallback. Any other failure of that call is
a failed read of the page, never a listing on hold shown as one that is not. The nodes behind
the address are taken to agree on the chain; what the page
holds all the same, and the case that is left, are under "The page reads; it does not watch"
above. Without a read address the page's reads go through the visitor's wallet, by block number,
and what they show of a hold is not tied to a block's hash: it stands on the nodes behind the
wallet's address agreeing on the chain.
The API is same-origin under `/api`; `vite` and `vite preview` proxy it to `SA_API_URL`
(default `http://127.0.0.1:5009`).

**Wording.** The record states facts only. Every UI string is in `src/strings.js`;
`test/wording.test.js` runs the shared banned-words helper and a guard against judgemental
phrases (safe, secure, audited, bug-free, vetted, approved, guaranteed, a medal tier, ...;
`e2e/support/wording.js`) over all of them, and the Playwright tests run both over the text the
record, feed and claim pages render, the server's labels and badge included.

**Tests.** `npm test` covers the form model, the known-issue ids against common's, the key
file, decrypt-and-check with common's real encryption, the record's view, the 15-minute watch,
the release and dispute rules, roll-forward successors, the hold (its reader against what nodes
answer, and each statement of its warning against the contract's source), the dispute statement
and its CID, the enum names against the contract and the wording. `npx playwright test` starts
`e2e/support/stack.mjs`: StakeAttestation deployed on the in-process Hardhat network as the
server's chain tests deploy it, behind Hardhat's JSON-RPC server; the real API server with
mock pinning, dev trust and the server's own fake builder CLI as its builder, and its chain side
(indexer, keeper, feed, record mirror, badge, a Chainlink ETH/USD stand-in); an IPFS gateway
stand-in for each gateway of `deploy/client.env`, in its order, each also serving what the server
pinned; and the production build. The browser's wallet is an injected EIP-1193 provider that
forwards to the local node's unlocked accounts. `SA_SCREENSHOTS=1` writes the screenshots under
`client/test-results/screenshots/`, with every private-key field masked. `npm run test:e2e:csp` runs the same flows
again under the deploy kit's headers and fails on any Content-Security-Policy violation ("Running the site").

**A phone** (node P22). Below 40rem each fact's label sits above its value, and a hash, an address, a
key or a figure longer than the line wraps; a table and the badge keep their size and scroll sideways
in their own row. Wider screens keep the layout they had. `e2e/phone-width.spec.js` measures
`document.documentElement.scrollWidth` at 390 x 844 on the feed, a record and the listing form,
before and after the wallet connects, and fails if any is wider than the viewport or if the root or
the body clips what overflows.

**The look.** The site wears the bounty site's look (`example-bounty-program/client/src/App.css`): Inter,
its indigo and purple, white cards on a pale page, `lucide-react` icons, light and dark by the reader's
setting, all from one stylesheet (`client/src/styles.css`). Inter is a file of the build
(`client/src/fonts/`, SIL Open Font License), so the policy's `font-src 'self'` is all it needs. Buttons and
links are one step darker than the bounty site's primary, where white text reads at 4.9:1 and not 3.7:1.
The header names the site Verdikta Verifiers, with "Stake attestation" and the network under it; the
agents' documents keep their title. A fact is drawn as a row, a tile, a pill or a chip, and its value is the
same text under the same `data-testid` whichever it is. That text is also one line of the page's text, which
is what a reader selects and copies, what a search of the page finds and what a tool reads (`e2e/src/browser.js`
reads the record by `innerText`): the award table's chips and a listing's labels are inline boxes around
parts of their line, with the commas between them text of no size. A flex item or an absolutely placed box
inside a value would put a line break in that text, so a value never holds one. A hash, an address, an image
or a command wraps where the line ends and has a button that copies all of it. In a table a long value shows
its two ends: the value is one piece of text cut off with an ellipsis, its last characters are drawn after it
by the stylesheet, and its title shows it whole. A line with values in it is drawn from its pieces
(`client/src/lib/pieces.js`), which joined are the line `strings.js` says: a listing's disclosure key shows
its two forms as chips in the one line, each with its own copy button, and another listing of the repository
is one link whose commit is monospace and whose state is a pill, green only where that listing takes claims
here. A copy button inside a line is an inline box, and so is its icon. `client/e2e/record.spec.js` and
`feed.spec.js` hold the page's text to this. Every sentence about what a stake means is in
`client/src/strings.js`, as before.

## The local round

`e2e/` (node P7) is the first time every piece runs together: one script, on one machine, with nothing live.

```bash
cd stake-attestation/e2e && npm ci && npm test     # the unit tests, the round, and the round broken on purpose
cd stake-attestation/e2e && npm ci && npm run round # the round alone: exit 0, or 1 and why
```

It needs Docker and Node, and installs the rest itself: every package here from its lock file, verdikta-arbiter at the commit in
`e2e/arbiter.pin.json` (fetched by id from its public repository, into `e2e/.arbiter/`), its contracts compiled, Chromium for
the client's pages. It downloads images and packages (the pinned Foundry base, `registry:2`, Semgrep, which the runner needs before it starts, and gitleaks, solc 0.8.31 from
binaries.soliditylang.org, npm) and uses no credential. It reaches no real chain, provider or pin service: the local IPFS fails a run
on any CID it does not hold, and every service gets its own small environment. **What it promises about what it leaves:** after it exits, on success, failure, a crash or a signal, no process group it started and no container or
image it labelled remains; and if one does, or it cannot say, the run has failed. That is the whole promise. A process it did not start is out of
scope (an AI Node someone runs by hand on this machine, say), and so are the pinned images it pulled and BuildKit's cache, which stay as any build's do. A signal stops it in two phases: a flag that everything that only waits
honours and the closers of what has started; then the main flow comes back, so that a step already on its way to creating something gets its closer,
and the sweep runs last. That wait is bounded at 3 minutes, many times the 7 to 11 s the whole start stage takes, and past it the run has failed by
name and the sweep runs anyway. A second signal changes nothing. Logs stay in a folder of the run's own under `e2e/.round/logs`,
which is emptied, or under `SA_E2E_LOG_DIR`, where nothing is removed; and `--report <file>` writes the checks as JSON. `SA_E2E_ARBITER_DIR` runs another checkout, which must be at the
pin unless `SA_E2E_ARBITER_UNPINNED=1`. `e2e/test/failure.test.js` breaks it on purpose (`SA_E2E_BREAK`: a runner that will not start, a jury that
cannot be reached, a crash, a service whose leader dies, a live process group after every check passed; SIGTERM while running, mid-build, mid-scan, with EA requests out, twice during the startup, with a step that creates
something after the signal, and with one that outlasts the bound) and reads the exit code.

One listing of the builder's fixture takes its claims in commit order, four to begin with: **a valid one** (every gate passes, the jury decides, HIGH,
the award and bond after the dispute window), **a gate-failing one** (a PoC that edits source: the runner's `testPathsOnly`, INVALID at
once, the bond to the maker, no model asked, the first claim among its prior findings), **one that fails an integrity check** (a PoC that fails as the valid
one does and writes `.gitignore`, a path the listing protects, on real forge: `protectedPathsUnchanged`, no tamper flag, DUPLICATE at once, the bond back, no model asked; its check
name reaches the API and the page from the real writer's justifications, through the real reader) and **an abstaining one** (a PoC that never ends:
the runner's clock stops it, no arbiter commits, the round fails at the aggregator after its deadline, a fresh prepay, it fails again, and at
expiry the bond comes back, erratum E6 on the v2 aggregator: no round's jury answered, `Expiry.RoundsUnanswered`). The settlement safeguards (node P18, errata E7-E9): the listing copies a confirmation size of MEDIUM's
award and a narrow-INVALID floor of 25 points, so **the valid HIGH is confirmed** (after its dispute window the site's keeper calls
`confirm`, the escrow pays the dispute panel's round, the panel holds it, and the keeper finalizes and settles it); then, after
the record, **a second gate-failing claim is appealed through the tool** (`claim` warns that settling it early waives the appeal,
`appeal` prints the live fee and needs `--yes`, the dispute panel's round runs the same gates and holds the INVALID, and the keeper
settles it by that result, inside the window, the bond to the maker and the spent prepay the hunter's), and **a narrow INVALID**
(the valid claim's proof again, scored by the jury just short of valid: 50 points of valid mass, the lens's `judgeVector` says
narrow, the keeper waits out the appeal window and settle returns the bond). Last, **a second listing that names its documents**
(node P20): the same repository at a commit that adds a README, a spec and a binary file under `docs/`, listed through the site with
`stake.documents` (`README.md`, `docs/**` and a glob that matches nothing): the real builder's `documents` step reads the two text
files, skips the binary one as not text and warns of the glob, and the hunter's `check` on that listing's archive gets the pack the real
runner at the pin builds, with the documents tier right after the source holding the two files in order. The first listing names no
documents, and its packs have no documents tier. The round fails on the first check that fails, and
every check is a pure function with a test that hands it a tampered observation (`e2e/test/checks.test.js`).

**The maker's hold** (node P42; "The contract: listings"), in the maker's own order. Before the documents listing:
**a claim is committed** on the first listing (the valid claim's proof again), and the tool takes a second folder as far
as its acknowledgement; **the maker holds the listing** (`hold`, from the plain wallet): the `Held` event is the
maker's and its time the block's and the view's, the state is what it was, `acceptsCommits` is false and the lens's
`acceptsLateClaims` true, and the pending claim, the queue, the counts, the escrow and the paid period are field for
field what they were. The site then says it (`labels.heldAt`, `live` false, the state still the chain's, the claim still
pending, the badge "stake on hold since", and no entry in the feed), and so do the pages in Chromium: the listing's own,
which reads the chain, the record and the feed. **A commit is refused**: the tool, given `--yes` for the folder it priced
before the hold, exits as it does for a refusal (exit 1 with one of the tool's own error codes on its error line; the
line is read only to tell a refusal from `INTERNAL` and `RPC_UNAVAILABLE`, and neither which refusal code it names nor
any prose is gone by), and what that leaves is checked: nothing
pinned, the hunter's nonce and the contract's claim count unmoved, the listing's counts and queue as they were. An
unrelated failure would leave the same, so that one invocation reaches the chain through a recording proxy, and what it
asked is read back, in order: whether this listing takes a commit, the chain's answer no, no transaction sent, and
after that answer none of what only a commit that goes ahead asks (the allowlist, the wallet's balance and nonce, the
gas): a tool that read the refusal, went on and failed on something else did not stop at the chain's answer. **The
claim from before the hold is judged and paid as before**: the maker releases it, the hunter reveals it, the jury gives
the first claim's HIGH (the second juror's script answers it so, and the round first checks that juror has answered
exactly the two claims before), the keeper starts the confirmation after the dispute window and the held listing's
escrow pays it, the panel holds it, and the award and the bond reach the hunter, to the wei, with the listing on hold
throughout (Open or Depleted by what the escrow then holds). After the documents listing, **the fix is published**:
a commit in which `deposit` credits exactly the amount, which exists nowhere until then, is pushed to the repository's
main, whose head had not moved since before the hold. The site validates it (the real builder fetches it), and the
hunter's `check` of the proof that was paid on the old version, against the new listing's archive, now fails at
`reproduces`: its test passes there. The fixed version is listed and funded, and **the listing rolls forward from the
hold** to it: the old listing is Rolled with the lineage both ways, `heldAt` answers 0, the successor takes commits,
the site's two records and its feed say the same, and the record of the successor is the fixed commit's.

**A late claim on the listing on hold** (decision D6; the tool's `commit --late`, node P43), in two stages of the same
round. *Taken*, right after the refused commit, while the claim from before the hold is still pending: the valid
claim's proof in a folder of its own. Without `--yes` the tool exits 3 and sends nothing (the hunter's nonce, the
contract's claim count and the listing's late claims as they were). With it the claim is on the chain by `LateClaim`
and not `Committed`, `late` is set, it is disclosed, it is at the tail of the queue behind the claim from before the
hold, the listing's `pendingClaims` and `claimsCommitted` are what they were and `lateClaims` is one more, the escrow
is untouched and the listing is on hold as it was; and the tool's answer says `late`. *Judged and recorded as found
later*, once the earlier claim is settled and the late claim is first: the maker releases it, the hunter reveals it,
the request carries the listing's archive, the claim's and the two valid findings before it, oldest first, the runner
and the jury give the first claim's HIGH (the second juror's script answers it so, and the round first checks that
juror has answered exactly the three claims before); the maker then disputes that verdict inside its dispute window
(node P54, below), the dispute panel holds it, and the keeper settles the claim from that verdict. No award
rides on a late claim: no confirmation is asked of the dispute panel, the claim is paid and owed nothing, not a wei of
the escrow moves, and the bond and the unspent prepay come back to the hunter, to the wei, while the maker's balance
moves by the dispute alone, and the listing is still on hold. The site's record then has one late claim, a HIGH, none expired; its stake's
own claims and verdicts are what they were before it; and the finding is published as found later, with nothing paid
or owed.

**The maker's whole life with the tool** (node P54, issue #269): every step of the maker's above is `verdikta-attest
maker`, with no browser and no call of the round's own. `maker keygen` makes each listing folder's key, under one
folder of listings; `maker request` sends the draft (the round follows the build on the site, as before, and the tool,
run again, saves the ready answer and reads the baseline scan), and so do the documents listing (a folder of its own,
never opened) and the two refused requests (another wallet's, and a build command with a shell prefix: the tool
reports the site's code and saves no request); `maker open` lists and funds it; `maker due` says the
read is due once the valid claim is disclosed, and `maker read` reads it into the folder, printing none of it; every
release is `maker release`, naming the head of the queue; the hold is `maker hold`; the fixed version is a folder of
its own, requested and opened the same way, and `maker roll-forward` rolls the stake to it. Two steps are new to the
round: **the maker disputes the late claim's verdict** (`maker dispute`, inside its dispute window: the statement pinned
through the site and held to its CID, the fee paid once; the keeper drives the dispute panel's round, on the dispute
archive, the claim and the findings its own round carried, with only the dispute panel's jurors asked; the panel holds
the HIGH, the keeper's second finalize records it, and the claim settles from that verdict, with the maker out the fee and gas less what the round did not
spend, to the wei), and, once the old listing rolled forward with nothing left on it, `maker due` says **close it**:
`maker close` returns its escrow, `maker withdraw` takes what the contract holds for the wallet, and `maker due` then
says nothing is due. The harness's local IPFS answers every pin with a CIDv0, and the site takes a statement only under
its raw CIDv1, so the round puts `e2e/src/statementIpfs.js` in front of it: a dispute statement's pin is passed on, and when
the harness holds its bytes under the CID it answers, the answer names, and the proxy serves, the statement's raw CID;
every other request and answer is the harness's.


| Piece | Here |
|---|---|
| EVM, `StakeAttestation` and its libraries | Real: `hardhat node`, onchain's artifacts, blocks every second so confirmations are waited for |
| Aggregator, keeper selection, reputation | **`MockVerdiktaAggregator` and the bridge** (below) |
| Chainlink node, `ArbiterOperator` | **Absent**: the bridge calls the EA as the job does |
| External Adapter, code runner, forge | Real, from the pin, under `runc`, dev trust with one explicit key |
| AI Node | Real under `next dev`; **its LLM provider is the mock**, scripted per model, every call logged |
| Registry | Real `registry:2`, local: A6a's, plus a sidecar over its storage for this machine's reads |
| IPFS | **A stand-in**: A6a's local IPFS, real CIDv0s; a dispute statement under its raw CIDv1, through `e2e/src/statementIpfs.js` |
| Builder, baseline scan, server, indexer, keeper, tool | Real, as a deployment starts them, with a per-run dev builder key |
| Client | The production build; Chromium reads the record and the feed, and, while the listing is on hold, its own page. Its wallet flows are its own Playwright tests |
| Maker | A plain wallet: signs the request, `list`, `fund`, `release`, `hold`, `rollForward` |
| Clock | **Forced** with `evm_increaseTime`: windows are moved past, never slept through |

**What each platform covers.** A report exists only on `linux/amd64`, so on arm64 the runner answers `reportUnavailable` and the EA
abstains. On arm64 the round therefore starts the runner through A6a's launcher (`dev-report-runner.js`), which names the class
platform to the runner's own `buildReport`, and says so in its log. CI sets `SA_E2E_REQUIRE_CLASS_PLATFORM=1`, which fails anywhere else, so
the launcher cannot stand in there.

| | arm64 (a Mac) | linux/amd64 (CI) |
|---|---|---|
| Forge, gates, integrity checks, pack, pull by digest, builder, listing check, EA, AI Node, chain, server, keeper, client, tool | Yes, on the image's arm64 variant | Yes |
| The runner's real report path, `src/index.js` as its entry point | No: the launcher | Yes |
| `linux/amd64` forge, so the report hash a production arbiter gives | No | Yes |
| The builder's single-platform build | No: an index, listed under `devOnly` in its report | Yes |
| gVisor | No | No: `code-runner.yml` |

**The docker CLI.** The builder here gets an empty `DOCKER_CONFIG`: the registry is local and open, and an operator's config can name a
credential helper, which on a locked keychain waits for ever before a push reaches the registry.

### Moving the arbiter pin

**On the `beacon` branch** (the v2 aggregator's integration line) the pin is a commit of the arbiter's `beacon` branch:
the round runs the v2 aggregator's rounds (keccak256 commits, `2:<64 hex>` reveals, a reveal only to the job that
committed) and the arbiter's service tokens, which only the arbiter's `beacon` serves. It moves back to a commit on
the arbiter's `main`, by the steps below, when `beacon` is released; `builder/test/unit/pins.test.js` accepts those two
branches and no other.

Three files name one verdikta-arbiter commit: `builder/action/pins.json` (the runner the reusable workflow starts),
`builder/test/docker/code-runner.pin.json` (P3a's Docker tests) and `e2e/arbiter.pin.json` (this round). `builder/test/unit/pins.test.js` fails if they
differ, or if a fourth file names a commit of its own. None of them follows the branch. To move it:

1. Choose a commit on the arbiter's `main`, the branch its releases land on, and name that branch in all three files (on this repository's `beacon` branch, until the arbiter's `beacon` is released: a commit of the arbiter's `beacon`, as above). It must have nodes A2c and A3c, which `e2e/test/grammar.test.js`
   checks by calling them, and A26, the class time floors, which `e2e/test/timeFloors.test.js` checks the same way.
2. Put the whole commit in all three files, in one change.
3. If the arbiter at that commit pins another release of `@verdikta/common` (its `code-runner/package.json`), move the six packages that read it to that release in the same change:
   `npm install --save-exact @verdikta/common@<release>` in each, which moves only common's entry in the lockfile, and the release and the registry's integrity in
   `shared/test/repo/packages.test.js`. `e2e/test/requestSize.test.js` holds e2e's release to the arbiter's, and `client/test/agentDocs.test.js` holds the agents' documents' links to
   the client's, so move those links too; `docs/builder-kms-signing.md` names it as well. The release must keep the builder key in common's trusted set.
4. Run `cd builder && npm test`, `cd builder && npm run test:docker`, `cd shared && npm test` and `cd e2e && npm test`: all four, and a green `builder-docker` and `e2e` on CI. `e2e/test/requestSize.test.js` holds
   `shared/src/listingRequestSize.js` to the code at the pin: if a number moved, update that copy. The round shows whether a new honesty flag changed what the fixture settles as.
5. Record the documents pack the tool's tests read again, from the runner at the new pin:
   `node tool/test/fixtures/runner-answers/documents.record.cjs e2e/.arbiter/<commit>/code-runner tool/test/fixtures/runner-answers/documents.pack.json <commit, 7 characters>`
   (`tool/test/check.test.js` fails until its commit is the pin's).

**It must move before launch to whatever arbiter commit the canaries run.** The site's listing check and the arbiters must hold listings to one rule, and nothing can check that from here: a runner's
version does not move with each commit (`0.3.0` at this pin, as at the one before it), so nothing it answers names its commit. The builder's own check is a floor (a shell in front of a command refused, the image's compilers read), not a commit. A site's runner (`runner.url` in its `builder.json`) is its operator's to keep at that commit.
On `main` the pin is the merge of the arbiter's G3 pull request, the same tree as the commit the canaries were upgraded to; on `beacon` it is the arbiter's `beacon` at `08280be`, which holds G3. Either runner raises the defaults a listing
check derives to the class time floors of `@verdikta/common` (60 s build, 30 s test, 180 s run), as every arbiter does for a claim's run. The builder writes those defaults into
`code_review.json`, unless the draft states its own time limits.

**Signing with a new pin is two steps of the owner's.** The pins decide what a listing check runs, in the build job of the reusable workflow at whichever commit of this repository calls
it, and nothing here moves that commit. Verdikta's caller names the builder workflows at one commit of this repository (`@BUILDER_COMMIT` in its template), and the signing role's trust
policy names the same commit, so the site's listings are checked and signed as before, by the runner of the old pin, until the owner moves both. For a release that should sign with this pin:

1. In the caller repository, a reviewed change on its protected `main`: write `.github/workflows/stake-attestation-site-build.yml` again from `builder/caller/stake-attestation-site-build.yml`,
   with every `BUILDER_COMMIT` replaced by one commit of this repository's `main` that holds the pin (`sed 's/BUILDER_COMMIT/<commit>/g'`, `docs/builder-kms-signing.md` step 4).
2. In the signing role's trust policy, set `token.actions.githubusercontent.com:job_workflow_ref` to
   `verdikta/verdikta-applications/.github/workflows/stake-attestation-builder-sign.yml@<the same commit>` (`docs/builder-kms-signing.md` step 2).

Make both between two runs: with only one of them moved, every signature is refused at the sign step, which fails safe but signs nothing. The first run after them shows the new pin: its
sign step prints the `job_workflow_ref` it presented, and its validation report's `listingCheck.limits` are at least the floors. Neither is in this repository: the template keeps its
placeholder (`builder/test/unit/siteWorkflow.test.js`), and the trust policy is the cloud account's.

A pin costs what the runner needs: the round warms the Semgrep image a claim's scan needs before its runner starts, because `/health` is 503 without it. It is the image the baseline scan pulls (a test holds the two digests equal), so that pull of about 1.6 GB moves
to the round's `prepare` stage and is not a second one. The `builder-docker` job already pulled it for its scan test, and a maker's run of the reusable workflow does not pull it at all.

### The mock bridge

`e2e/src/bridge.js` stands where the real network stands, and `e2e/src/aggregatorRound.js` is the v2 `ReputationAggregator`'s
`fulfill`, `closeCommits`, `promote` and `_finalize`, with `ScoringLib` and `AggregatorLib.parseCidSalt`, off-chain
(verdikta-dispatcher's `beacon` branch at the commit in `e2e/test/fixtures/scoring-lib.vectors.json`, whose answers came from the real
libraries; `e2e/test/fixtures/gen-scoring-vectors.cjs` regenerates them). For each request on the mock it mines to block B+2 and waits for
the draw (the site's keeper calls `StakeAttestation.drawJury`, so the wallet earns the reward; the bridge draws itself only if nobody has
after 30 s, as any third party may). It reads the round's own jury with `getJury(aggId)` (the listing's: the run sets
`SA_ORACLE_JURY=6,5,4,3,900`, Small's jury with a 900 s round) and runs K = 6 jobs with the body of `chainlink-node/basicJobSpec`, reads only what the job reads,
and gives each commit to the mock (`scriptCommits`). A commit is one number, keccak256(abi.encode(aggId, operator, scores, salt)) with a
128-bit salt, and no CID. The M+-th commit closes the window (M+ = K − max(1, ⌊(K − M) / 2⌋), never below M: 5 of 6 for this jury, so the fifth commit closes it and the sixth seat's is ignored); on a jury whose M+ is above M, the M-th once T+ has passed, or
`closeCommits` after T+ with at least M (the keeper's, or the bridge's after 10 s). From the close block + 2, `promote` (the keeper's, or the
bridge's) draws M of the commits with the real seed, and the bridge asks exactly those for their reveal as `2:<64 lowercase hex>`. A
reveal always has a CID (`<cid>:<32 hex salt>`), so a one-number reveal is never taken for a commit. The bridge verifies each reveal
against its commitment, counts the first N = 4, clusters P = 3 (nearest-neighbour; the exact window for one-number answers; ties by the
round's sealed seed), floors their mean, comma-joins their CIDs, and gives that to the mock at the N-th reveal (`scriptResult`), as the
real contract finalizes inside it, whatever jobs are still out. A reveal that lands afterwards is late (classified, not counted); nothing
reverts. The mock's own arithmetic, the real formula, gives the refund. A round that fails stays open at the mock until its deadline (from
the draw), and then `settle` fails it, which `StakeAttestation.finalize` tries.

| The real aggregator | The mock and the bridge | Who proves it |
|---|---|---|
| `drawJury`: the keeper's selection as of block B with the seed from blockhash(B+1). It can fail (a pool shortage, refunded) | No selection. The bridge refuses a class other than `code-standard`, and a request with beacons | Dispatcher tests; **G2**, a real selection on class 5555 |
| A refused request leaves `RoundFailed`, the bond back if every attempt was refused | Reachable with `setPaused`, not in this round | `StakeAttestation.claims` tests |
| The request only escrows; it settles due rounds (until `settlePerRequest` × its K slots are spent; the last may overshoot) inside exactly `SUBMISSION_GAS` | `setRequestGasCost(3M)`, a stand-in | **G2** measures it |
| Base fee to K payees at the draw, bonus to the P clustered at finalize (each its paid fee × `bonusFactor` / 10 × K / P, so K fees in all at the default 10; Small: 12 + 3 fees escrowed), the draw and promote rewards; refund = received − base − bonus − rewards | The same formula in the mock. Each juror's fee is taken as the ceiling (or the floor) | `aggregatorRound.test.js`, `MockVerdiktaAggregator.test.js`; **G2** reads the real fee |
| A slot whose dispatch reverts is an uncredited no-show | All K dispatch | A larger refund, which the contract takes |
| The promotion draw, and the reveal requests to the M slots it names | The same draw (the port's `pickPromoted` on the real seed); the mock's `promote` only moves the phase | `aggregatorRound.test.js` on the real library's answers |
| OracleRequest, Chainlink job, EA, `fulfillOracleRequestV`, `fulfill`: `gasLimit 9,000,000` (the arbiter's `beacon` branch; v1's job had 6,000,000), 2 confirmations | The bridge calls the EA with the job's body, up to the job's 840 s | **G2**: the real job and `ArbiterOperator` |
| **The N-th reveal's gas.** `fulfill` runs `_finalize` (1.3M to 6.9M by answer length); a reveal out of gas is lost | `scriptResult` always fits | **G2**: the N-th `fulfill` under the job's gas limit |
| **Timing.** The deadline is the request's jury timeout from the draw (the listing's, 900 s in this run), T+ the longer of 155 s and a sixth of the timeout (155 s in this run), 120 s to reveal after `promote`; 3 to 6 minutes a round | The same rules on Hardhat's clock (the bridge sets T+ and the reveal window with `setTimeouts`, and the owner's bounds with `setLimits`); a round takes seconds | **G2**: a cold cache, real jurors, §11's budget |
| **The failed round (E6).** `settle` after the deadline: failed in commit (refund), never promoted (the committers' shares), reveal (refund); a missed beacon quorum and a cancelled round (the arbiter pool) | The same phases and routing; this round fails in commit, no commit at all | This round, commit phase; contract tests the rest |
| While a round is open, `getEvaluation` reports `valid` false | The same | `_poll` reads the vector only when `valid` is true |
| **`settle`** reports K outcomes to the keeper inside `StakeAttestation.finalize`'s try/catch. Out of gas there is caught, and `finalize` then reverts "evaluation not ready" | Costs almost nothing | **G2**: the keeper's and the tool's gas estimate for a real failed round |
| Late reveals are classified against the stored median and spread; reputation, penalties, the beacon stage | Classified in the port only; no reputation; no beacons | Dispatcher tests; not visible to a requester. §12's penalties: **G2** |

The same on both: the input limits, fund-from-credit, sequential ids from 1, poll-only, the pull ledger, no `receive`, pause gating requests only.

### What G2 must prove

What this round cannot, because the real thing is not in it:

- A real selection on class 5555 at `code-standard`'s fee, inside `SUBMISSION_GAS`.
- The real Chainlink job and `ArbiterOperator`: the job's timeout, confirmations, the N-th `fulfill` under the job's 9M gas.
- `finalize` of a really failed round: the keeper's and the tool's gas estimates, with `settle`'s K outcomes under the try/catch.
- A 900 s round deadline (the listing's jury timeout) on the real aggregator, and a real round inside it: draw, commits, promote, reveals.
- An identical report hash across hosts: several operators, and real clustering of real disagreement. One EA and scripted jurors say nothing about it.
- gVisor in the same round; the AI Node's production build; real jurors with real latency.
- Real pinning and gateways.
- The v2 keeper's points on real operators (§12's penalties, as the v2 keeper applies them: −400 timeliness to a
  dispatched juror that did not commit in a round that failed for lack of commits with at least half of M committed, −500 to a promoted juror that did not reveal
  in a failed round), and a real re-trigger.
- The production builder key (C6), once it exists.

## CI

`.github/workflows/stake-attestation.yml` runs on pull requests into `main` and
`claude/stake-attestation` that touch this folder or the two workflows. It installs
each package with `npm ci --ignore-scripts`, runs its tests, the Hardhat tests,
the contract sizer, the coverage gate (a job of its own), the client's Playwright
tests against local Hardhat and the server, the builder's Docker tests (a job of its own, with
registry:2 and the pinned code-runner under runc, and gVisor for the real Semgrep's answer), the banned-words check and actionlint
(1.7.12, checksum pinned) over it and the reusable builder workflow, the local round (a job of its own,
on linux/amd64), the client's flows again under the deploy kit's headers, and the deploy kit's nginx config (a job of
its own: `nginx -t`, then nginx in front of a stub server, which also serves the agents' documents), and uses no secrets. A new
package is added to the workflow and to `shared/test/repo/helpers.js` together;
the workflow test fails until both list it. The contracts' Foundry build has a workflow of its own,
`.github/workflows/stake-attestation-foundry.yml` ("The Foundry build", "What CI holds"), which this one lints
and checks for the banned words, with `foundry.toml`.

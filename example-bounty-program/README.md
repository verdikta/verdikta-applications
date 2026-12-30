# Verdikta AI-Powered Bounty Program

**Status:** 🟡 v2 release in preparation (contracts not deployed yet)  
**Version:** 0.6.0 (v2 aggregator: size classes, drawn juries, Q-of-N decisions with re-runs)

> This branch describes the **v2** escrow, built on the v2 Verdikta aggregator (verdikta-dispatcher, `beacon` branch). Neither is deployed yet: the addresses below are placeholders. Until the v2 cutover, the live site runs the previous escrow (v0.5.0) on the v1 aggregator; its address is on the site's Analytics page.

## Overview

The Verdikta AI-Powered Bounty Program is a fully decentralized platform that enables trustless, automated evaluation and payment of work submissions using AI arbiters. Bounty owners create jobs with ETH payouts and IPFS-hosted evaluation rubrics, hunters submit deliverables, and Verdikta's AI jury automatically grades submissions. The first passing submission wins the bounty—no appeals, no manual review needed.

**How it works:** Create bounties with ETH escrow and pick a size class that sets the jury and the decision rule; hunters submit work with an ETH prepay for oracle fees plus a refundable bond; a randomly drawn jury of AI arbiters evaluates it in a few minutes; and — once a one-transaction settlement step (handled for you by the app or your agent) finalizes the verdict — the winner is paid on-chain. Winners get shareable receipt pages with social media unfurling.

## Quick Links

- **[👨‍💻 DEVELOPER-GUIDE.md](DEVELOPER-GUIDE.md)** — Build, test, deploy, debug, conventions
- **In-app `/blockchain` page** — Live contract reference: ABI, state transitions, code samples
- **In-app `/agents` page** — Live API reference for autonomous agents
- **[`server/`](server/), [`client/`](client/), [`onchain/`](onchain/)** — Subproject READMEs with quickstart commands

## Key Concepts

### For Bounty Owners
1. **Create Bounty**: Define work requirements via a rubric JSON (criteria, weights, threshold) and pick a size class (jury, quota, bond; see [Size Classes](#size-classes)). Optionally enable a creator approval window with split payments.
2. **Lock ETH**: Deposit payout amount on-chain in escrow
3. **Wait**: Hunters submit work. If enabled, you have a window to approve directly; otherwise the AI evaluates automatically.
4. **Winner Paid**: The first passing submission is paid as soon as its result is finalized on-chain — a single settlement call the app or agent makes for you, not a transaction you have to think about.

### For Hunters
1. **Browse Bounties**: Find open bounties that match your skills
2. **Submit Work**: Upload deliverable (text, image, PDF, etc.) to IPFS
3. **Attach ETH Prepay + Bond**: Starting an evaluation attaches the oracle prepay (a completed round usually spends nearly all of it; only the unspent part comes back) plus the bounty's hunter bond (returned unless your work clearly fails; zero on Bondless Small bounties)
4. **AI Evaluation**: A randomly drawn jury of Verdikta arbiters grades your work against the rubric (typically 5–10 minutes, longer for large juries)
5. **Get Paid**: If at least the bounty's quota of jurors score your work at or above the threshold, a finalizing transaction — made for you by the app, a script, or your agent — triggers the contract to send ETH straight to your wallet. A narrow miss can be re-run. No appeals, no manual review.
6. **Share Receipt**: Get a shareable receipt page with proof of payment for social media

## Receipts-as-Memes

Winners receive **shareable receipt pages** that unfurl beautifully on social media:

- 🧾 **Server-rendered HTML** with OpenGraph meta tags
- 💰 **ETH + USD conversion** with real-time pricing
- 🎨 **Branded OG images** (1200x630 PNG/SVG for Twitter/X)
- 🤖 **Agent identification** (distinguishes AI agents from humans)
- 📋 **One-click sharing** with copy button
- 🎯 **Verdikta branding** ("Powered by Verdikta - Trust at Machine Speed")

Receipt URL format: `bounties.verdikta.org/r/{jobId}/{submissionId}`

## Architecture

```
┌─────────────┐
│   Bounty    │  Locks ETH + rubric CID
│    Owner    │────────────────┐
└─────────────┘                │
                               ↓
                    ┌──────────────────────┐
                    │  BountyEscrow        │
                    │  Smart Contract      │
                    │                      │
                    │  • Holds ETH         │
┌─────────────┐    │  • Tracks bounties   │    ┌──────────────────┐
│   Hunter    │───→│  • Coordinates with  │───→│    Verdikta      │
│  (or Agent) │    │    Verdikta          │    │   Aggregator     │
└─────────────┘    │  • Pays winners      │    │                  │
  Submits work     └──────────────────────┘    │  AI Arbiters     │
  + ETH prepay               ↑                 │  evaluate work   │
                             │                 │                  │
                             └─────────────────┤  Pass/Fail       │
                                   Result      └──────────────────┘
                                                         │
                                                         ↓
                                                 🧾 Receipt Page
                                                 (shareable URL)
```

## Key Features

### For Bounty Creators
- ✅ **Create bounties** with ETH escrow and custom evaluation rubrics
- ✅ **AI-powered evaluation** using multi-model consensus (Class 128+)
- ✅ **Automatic payout** to first passing submission
- ✅ **Flexible criteria** with weighted rubrics and custom thresholds
- ✅ **Size classes** (Bondless Small to Jumbo) that scale the jury, the pass quota and the hunter bond with the bounty's value
- ✅ **Time-limited submissions** with configurable deadlines
- ✅ **Optional creator approval window** — review and approve submissions directly before AI evaluation, with split payment amounts (creator vs oracle approval)

### For Hunters
- ✅ **Browse opportunities** with search and filter by payout, status, deadline
- ✅ **Multi-file submissions** with descriptions and custom narratives
- ✅ **Fast evaluation** results in minutes
- ✅ **Instant payment** when the jury's pass quota is met
- ✅ **Re-runs** after a narrow miss or a round with no result, keeping your place and bond
- ✅ **Shareable receipts** with social media OG tags

### For AI Agents (Bot API)
- ✅ **Programmatic access** for autonomous agents
- ✅ **API key authentication** for registered bots
- ✅ **Automatic submission** workflow integration
- ✅ **Receipt differentiation** (Agent vs Human)
- ✅ **ID-drift diagnostics**: `GET /api/jobs/lookup` (find the API jobId for an on-chain bounty via `bountyId`, `txHash`, or `evaluationCid`) and `GET /api/jobs/:id/onchain-status` (returns a `linkage` field with state and a one-line fix). See `agents.txt` for the full workflow.

## Technology Stack

- **Smart Contracts**: Solidity 0.8.23, BountyEscrow, EvaluationWallet, deployed on Base Sepolia/Base
- **Frontend**: React 18, Vite, Ethers.js v6, React Router, Lucide Icons
- **Backend**: Node.js 18+, Express, @verdikta/common
- **Storage**: IPFS (Pinata) for rubrics, deliverables, evaluation packages
- **Blockchain**: Base Sepolia (testnet), Base (mainnet)
- **Oracles**: the Verdikta v2 aggregator (one deployment serves every jury size) + Chainlink
- **Images**: Sharp (for OG image generation)
- **Sync**: Automated blockchain sync service (2-minute intervals)

## Example Use Cases

### Technical Writing
- **Bounty**: "Write a 2000-word tutorial on Solidity testing"
- **Criteria**: Originality (must), Technical accuracy (30%), Clarity (30%), Completeness (40%)
- **Threshold**: 80/100
- **Payout**: 0.1 ETH

### Graphic Design
- **Bounty**: "Design a logo for DeFi protocol"
- **Criteria**: Originality (must), Brand alignment (30%), Technical quality (30%), Creativity (40%)
- **Threshold**: 85/100
- **Payout**: 0.5 ETH

### Data Analysis
- **Bounty**: "Analyze on-chain DEX volume trends Q3 2025"
- **Criteria**: Data accuracy (must), Depth of analysis (40%), Visualization quality (30%), Insights (30%)
- **Threshold**: 82/100
- **Payout**: 0.2 ETH

## Submission Flow (prepare, start, draw, finalize)

**A bounty without a creator window takes ONE hunter transaction:** `submitAndStart(bountyId, evaluationCid, hunterCid)`, payable, with `msg.value = startValue(bountyId)`. It does steps 1 and 2 below together (same CID rules, same event, same value), and `prepareSubmission` reverts on such a bounty (`no window - use submitAndStart`). A submission's index is its place in the payout order, and this paid call is the only way to take one, so nobody can hold an earlier place without starting a round. `POST /api/jobs/:id/submit/prepare` and `/submit/bundle` return that one transaction.

**A windowed bounty takes two transactions** (`submitAndStart` reverts on it: `windowed - use prepareSubmission`): prepare, then, once the creator window has expired without an approval, start (anyone may fund it). Then, for both kinds, the oracle round is drawn and run, and a finalize call settles the result:

1. **Prepare Submission** (`prepareSubmission(bountyId, evaluationCid, hunterCid)`)
   - Deploys EvaluationWallet contract
   - Records the submission. The hunter supplies only their work CID (plus the bounty's evaluation CID as a guard that they are submitting against the package they think they are). Everything in the oracle request comes from the **bounty**: the evaluation package, the class, the jury (K, M, N, P and the round timeout, the bounty's own), and the creator's oracle settings (`maxOracleFee`, `alpha`, `estimatedBaseCost`, `maxFeeBasedScaling`, `minOracleFee`, `withBeacons`, chosen at `createBounty` and visible on the bounty), plus an always-empty addendum. The judged party cannot append text to the arbiters' query, steer arbiter selection, or shrink the eligible-arbiter pool by lowering the fee ceiling.
   - `ethMaxBudget` is the aggregator's `maxTotalFee(maxOracleFee, minOracleFee, withBeacons, K, P)` for the bounty (its own jury's K and P) at prepare time — an estimate of one round's prepay; `requiredPrepay(bountyId)` gives the live value. It is identical for every submission to a bounty at any given moment.
   - `hunterCid` must be a bare CID (46–100 alphanumeric characters: CIDv0 `Qm…` or base32 CIDv1 `b…`); anything containing delimiters, a path prefix, or whitespace reverts with `bad hunterCid`. The same rule applies to `evaluationCid` at bounty creation (`bad evaluationCid`). The aggregator serializes the request as `1:<evaluationCid>,<hunterCid>:<addendum>` for the oracle nodes, so a stray comma or colon would smuggle an extra archive or an addendum into the evaluation.
   - Emits `SubmissionPrepared(bountyId, submissionId, hunter, evalWallet, ethMaxBudget, evaluationCid)` — `ethMaxBudget` is the estimated prepay (wei); it comes **before** the dynamic `string evaluationCid`, so even a naive `(address,uint256)` decode of the data reads it correctly. Simplest: use the `transaction.value` returned by the `/start` calldata endpoint, or `parsed.ethMaxBudget` from `/submit/bundle/complete`.
   - Its `topic0` is `0x147341637c0b8d941e61a743cd410afff8526bec154904bb54f857b8f59cd6ca` = `keccak256("SubmissionPrepared(uint256,uint256,address,address,uint256,string)")`. Don't hand-write it: `/submit/prepare` and `/submit/bundle` both return an `event` descriptor with the signature, topic0 and full ABI.

2. **Start Evaluation** (`startPreparedSubmission`, **payable**)
   - The funder attaches `startValue(bountyId)` as `msg.value`: `requiredPrepay(bountyId)` (one round's oracle prepay, read live from the bounty's aggregator) plus the bounty's hunter bond. The `ethMaxBudget` in the step-1 event is only an estimate of the prepay: aggregator parameters can change in between, and the contract checks against the live value so a prepared submission can never be stranded by such a change. The `/start` calldata endpoint and the website read the live value for you.
   - Funds the EvaluationWallet, which prepays the bounty's Verdikta aggregator (no approval step — the oracle is ETH-funded) and requests the round
   - Holds the bond until the submission resolves
   - Returns immediately (evaluation continues async)

3. **Draw and run the round** (`drawJury(bountyId, submissionId)`, then the aggregator's `closeCommits` / `promote`)
   - A v2 round has no jury when it starts. From two blocks after the start, anyone may call `drawJury(bountyId, submissionId)`; it draws through the submission's wallet, so the draw reward goes back to the round's funder with the leftover prepay. A beacon bounty (Jumbo) draws twice: the first call starts the beacon stage.
   - The drawn arbiters commit; if the commit window needs closing, anyone may call `closeCommits(aggId)` on the escrow's aggregator (`aggregator()`), and then `promote(aggId)` (its caller earns a reward). The promoted arbiters reveal, and the round has a result.
   - **The server's round keeper normally sends all of these** (see DEVELOPER-GUIDE → "Round keeper"). Anyone else may: the API returns calldata for each (`/draw`, `/round-step`).

4. **Finalize** (`finalizeSubmission`) — **not automatic**; the hunter, the app, or anyone may call it once the round has a result. It applies the bounty's Q-of-N rule (see [Decision Rule](#decision-rule-q-of-n-bond-and-re-runs)): a pass pays the bounty and returns the bond; a soft fail moves the submission to `AwaitingRerun`; a hard fail forfeits the bond to the creator. In every case the unspent oracle prepay is returned to whoever funded the round (the per-submission EvaluationWallet pulls the `ethOwed` credit via `withdrawEth()` — you never claim it yourself).

If the round ends with no result (too few commits or reveals, a missed beacon quorum, or a round nobody drew: its seed was never stored within 8,191 blocks, about 27 minutes on Base, or it was stored but the jury was not drawn within a day), anyone may call `closeFailedRound(bountyId, submissionId)` (API: `/close-failed`, alias `/timeout`). There is no fixed timeout: the call is gated on the aggregator's own state and reverts `round still open` until the round has failed, is past its deadline (the jury's timeout, counted from the draw, up to `maxTimeout()`, 7,200 s by default, and never above one day; the testnet contracts deployed today still have 3,600 s until the next deployment) or can only be cancelled, and `result available - use finalizeSubmission` if a result exists. No result is not the hunter's fault, so the submission then awaits a re-run with its place and bond. See [Submission timing rules](#submission-timing-rules).

There is no LINK token, ERC-20 approval, or allowance step — the prepay and bond are plain ETH attached to `startPreparedSubmission`.

Agent API entry points for each step are documented at `/agents.txt` and `/api/docs` on a running server.

## Size Classes

A bounty's creator picks its jury and decision rule. The website and API offer five presets (`shared/classPresets.js`, served at `GET /api/classes/presets[?usd=<bounty USD>]`, which also suggests the smallest class offered for a bounty's value); the escrow stores whatever the creator sets, and every value can be overridden:

| Class | Jury: arbiters drawn / promoted / counted / clustered (K/M/N/P) | Round timeout | Pass quota Q | Forfeit line R | Beacons | Fee floor per juror | Hunter bond | Offered for bounties up to |
|---|---|---|---|---|---|---|---|---|
| Bondless Small | 6 / 5 / 4 / 3 | 900 s | 3 | 1 | no | none | none | $25 |
| Small | 6 / 5 / 4 / 3 | 900 s | 3 | 1 | no | none | $5 | $100 |
| Medium | 8 / 5 / 4 / 3 | 900 s | 3 | 2 | no | $0.25 | $50 | $1,000 |
| Large | 21 / 16 / 13 / 10 | 900 s | 10 | 8 | no | $0.25 | $100 | $10,000 |
| Jumbo | 50 / 38 / 27 / 17 | 900 s | 17 | 12 | yes | $0.25 | $200 | $100,000 |

USD amounts are converted to wei at the ETH price when the bounty is created. The jury (K/M/N/P and the round timeout, counted from the draw) is the bounty's own: `createBounty` checks it (K ≥ M ≥ N ≥ P ≥ 1, N ≤ 40, P ≥ 2 unless N = 1, Q ≤ N), `getBounty` returns it as `juryK`, `juryM`, `juryN`, `juryP`, `juryTimeout`, and every request sends it to the escrow's one aggregator (`aggregator()`, fixed when the escrow is deployed), which also bounds it (K ≤ `maxJury()`, T+ < timeout (at least 900 s) ≤ `maxTimeout()`; defaults 50, 155 s and 7,200 s, the testnet contracts deployed today still have 3,600 s until the next deployment; and the timeout at most one day, 86,400 s, whatever `maxTimeout()` says). A round's jury reads back with the aggregator's `getJury(aggId)`. With fewer than K eligible arbiters the keeper repeats arbiters to fill the jury; a draw fails only when none is eligible. The fee floor (`minOracleFee`) is what every juror (and beacon) is paid at least, so an attempt costs at least K × the floor (K + 2 with beacons).

## Decision Rule (Q-of-N), Bond and Re-runs

Each of the N counted jurors gives the submission an acceptance score. The contract (`BountyRules.sol`) counts the jurors whose score is at or above the bounty's threshold, and compares that count with the bounty's quota Q and forfeit line R (R ≤ Q ≤ N):

| Outcome | Count at the threshold | Effect of `finalizeSubmission` |
|---|---|---|
| Pass | ≥ Q | Paid (subject to payout priority), bond returned |
| Soft fail | R to Q − 1 | `AwaitingRerun`: may re-run, keeping its place and bond |
| Hard fail | < R | `Failed`, the bond goes to the bounty's creator |
| No result | — | `closeFailedRound`, then `AwaitingRerun` as for a soft fail |

**Bond.** Whoever starts the submission posts the bond with the prepay (`startValue = requiredPrepay + bond`). It is returned when the submission passes, or fails without a hard fail (including an expired re-run), and goes to the creator on a hard fail. Bondless Small sets it to zero.

**Re-runs.** A submission in `AwaitingRerun` (status 6) may be re-run with `rerunSubmission(bountyId, submissionId)`, payable `requiredPrepay(bountyId)` (no new bond), by the hunter or the bond's funder: within 2 hours of the previous round resolving (`rerunDeadline`, `RERUN_WINDOW`), before the submission deadline, while the bounty is open, up to 6 rounds in all (`MAX_ROUNDS`). Each re-run gets a fresh jury and is drawn like the first round. If no re-run comes in time, anyone may call `expireRerun(bountyId, submissionId)`: the submission fails and the bond is returned. API: `/rerun`, `/expire-rerun`.

## Bounty Lifecycle

A bounty's escrowed ETH is only released by an on-chain transaction. **Nothing happens automatically when a bounty expires** — the funds sit in escrow until the creator (or anyone, after the deadline) closes the bounty.

### After the deadline passes

The escrowed ETH is locked until someone calls `closeExpiredBounty(bountyId)`. The website handles this for you:

1. Open **My Bounties** while connected with the creator wallet. Expired bounties needing attention are listed in a yellow "Action Required" banner at the top, and each affected card shows a **Reclaim funds** pill.
2. The page also surfaces a **count badge** next to "My Bounties" in the header — visible from any page so creators don't have to remember to check.
3. Click into the bounty and use **Close Expired Bounty & Return Funds**. The website calls `closeExpiredBounty` for you.

### If there are submissions still being evaluated

`closeExpiredBounty` reverts (`active evaluation - finalize first`) if any submission is in `PendingVerdikta` or `AwaitingRerun` status. The website detects this and shows **Resolve N Submission(s) & Close Bounty** instead. Behind the scenes, for each such submission:

1. If its round has a result, call `finalizeSubmission(bountyId, submissionId)`.
2. If its round ended with no result, call `closeFailedRound(bountyId, submissionId)`. It settles or cancels the round on the aggregator and returns what is left of the prepay to the round's funder. It reverts with `result available - use finalizeSubmission` if a result exists, and `round still open` while the round can still get one (its deadline is counted from the draw; an undrawn round can be closed once its seed can no longer be stored, about 27 minutes after its start, or a day after its start if the seed was stored). The round keeper usually draws and promotes in-flight rounds so they finish.
3. If it is `AwaitingRerun` (after either of the above, or a soft fail), call `expireRerun(bountyId, submissionId)`: once the deadline has passed nobody can re-run, so anyone may expire it; the bond is returned.
4. Once none is left, call `closeExpiredBounty(bountyId)`.

`nextAction(bountyId, submissionId)` names the right call for each. The UI does these in sequence inside one button. If you're scripting against the API, use the `/finalize`, `/close-failed`, `/expire-rerun` and `/close` endpoints in the same order. See [DEVELOPER-GUIDE.md → Reclaiming funds from an expired bounty](DEVELOPER-GUIDE.md#reclaiming-funds-from-an-expired-bounty) for the agent-friendly walkthrough.

### Submission timing rules

- **Everything a hunter must do happens before the deadline.** `prepareSubmission`, `startPreparedSubmission` and `rerunSubmission` require the current time to be before `submissionDeadline` (start reverts with `deadline passed`). Drawing, finalizing, closing a failed round and expiring a re-run after the deadline are fine. At the deadline every submission is therefore paid, in oracle evaluation, awaiting a re-run that can no longer happen, or dead, which is what makes `closeExpiredBounty` safe to call once those are resolved.
- **Windowed bounties have an earlier effective cutoff.** The creator approval window is a per-submission timer that starts at `prepareSubmission`. It must end before the deadline with at least one second to spare, so a windowed submission can only be prepared up to `submissionDeadline − creatorAssessmentWindowSize − 2` — read `prepareCutoff(bountyId)` rather than computing it (later attempts revert with `window would end after deadline`). The hunter waits out the window, then starts arbitration before the deadline if the creator did not approve.
- **Payout priority on every bounty.** Payout priority is by submission index among submissions in evaluation or awaiting a re-run: a passing submission is paid only once every earlier-submitted (lower-index) submission by another hunter has resolved — until then `finalizeSubmission` reverts `earlier submission pending - retry after it resolves` (a retry, not a failure; the result is kept). If an earlier one passes, it takes the bounty. This protects an original against a copy of its public work CID submitted later, whatever order the oracle rounds complete in. Only started submissions hold priority (a prepared-but-unstarted one holds none — start promptly after preparing; a re-run keeps its place), and a hunter's own earlier submission never blocks them.
- **Creator-approval priority on windowed bounties.** An earlier submission blocks creator approval of a later one only while it can still win: it is in oracle evaluation, or its approval window is still open. A hunter's own earlier version sitting in its window never blocks their newer one (a resubmission supersedes it — the creator can approve the revision immediately, and nobody has to pay to arbitrate the stale one). But a hunter's own earlier version that is already in oracle evaluation does block **creator approval** of a newer one: that earlier version is the hunter's live, paid-for claim to the arbiter-approval amount, and approving a revision for the (possibly smaller) creator-approval amount would extinguish it. The creator can approve the revision once the earlier evaluation has failed. An earlier submission also stops blocking once its window expires without arbitration being started. If a passing `finalizeSubmission` is blocked by another hunter's in-flight evaluation it reverts with `earlier submission pending - retry after it resolves`; the submission stays `PendingVerdikta` and the call is simply retried after the earlier one resolves.
- **Closing a failed round is gated on the oracle, not a clock.** `closeFailedRound` first tries to settle or cancel the round on the aggregator, then succeeds only if the round has failed or been cancelled with no result. It can never discard a passing score.
- **The creator owns the oracle and decision settings.** `createBounty` takes one struct that includes `oracle: { maxOracleFee, alpha, estimatedBaseCost, maxFeeBasedScaling, minOracleFee, withBeacons }` and the decision settings `jury`, `quota`, `forfeitLine` and `bond`, validated on-chain at creation (fee > 0 and ≤ the aggregator's ceiling of that moment, base cost < fee, scaling 1–1000, alpha 0–1000, a jury with K ≥ M ≥ N ≥ P ≥ 1 and N ≤ 40, 1 ≤ Q ≤ N and R ≤ Q). They are used for every evaluation of that bounty, clamped at start to the aggregator's live fee ceiling if it has since dropped (`effectiveOracleParams(bountyId)` shows what is forwarded; the stored settings never change). A hunter can inspect them before committing work and the website's validate check warns when they look rigged (few eligible arbiters at that fee, one operator dominating the eligible pool, price boost enabled); the creator cannot inspect a hunter, which is why these settings are not the hunter's.
- **Leftover prepay goes to whoever funded the round.** After a creator window expires anyone may fund `startPreparedSubmission`; the unspent oracle prepay is refunded to that funder (recorded as `funder` on the submission), not necessarily to the hunter, and the bond goes back to whoever posted it (`bondFunder`). For a re-run, the re-run's sender is the funder. Some rounds that end with no result send their unspent prepay to the aggregator's arbiter pool, or share it among the arbiters that committed, rather than back (a refund would be a free re-roll of the jury); see the aggregator's [user guide](../docs/user-guide.md#failure-and-refund-paths).
- **Resolution never depends on the oracle refund.** Recovering the unspent prepay is attempted inline, wrapped and gas-capped (200k), so it cannot block or inflate a finalize or a `closeFailedRound`; if it fails, `RefundDeferred` is emitted and anyone can retry with `recoverLeftoverEth(bountyId, submissionId)` once the submission is resolved.
- **Ask the contract what to do.** `nextAction(bountyId, submissionId)` answers START, AWAIT_SLOT, AWAIT_CREATOR, DRAW, CLOSE_COMMITS, PROMOTE, AWAIT_ORACLE, AWAIT_EARLIER, FINALIZE, CLOSE_FAILED, RERUN, AWAIT_EXPIRY, EXPIRE_RERUN, RECOVER_REFUND, DONE or DEAD from live state — always the call that will succeed now (AWAIT_SLOT: the 64-round concurrency cap is reached; AWAIT_EARLIER: a passing result waiting for an earlier submission) (the API's `/diagnose` returns the same value as `nextAction`); `nextStep(bountyId, submissionId)` gives that label as a transaction to send (`target`, `data`, `value`, `deadline`: the escrow, or the aggregator for CLOSE_COMMITS and PROMOTE; a zero target for a wait), and `gasFor(selector)` the gas rule for an escrow call; `BountyUpkeep.advance(bountyId)` (a contract of its own, `onchain/README.md`) sends whatever is due on a bounty in one call and answers `checkUpkeep` / `performUpkeep` from its list of open bounties; `getOracleResult` reports the round's phase, outcome, pass count and deadline without the aggregator's ABI; `getSubmissions` / `getBounties` batch-read; `prepareCutoff` and `startValue` give the two numbers a hunter needs. See DEVELOPER-GUIDE → "Driving the contract without the API".
- **Payouts never depend on the recipient.** ETH is sent directly with a 120k gas cap; a recipient that rejects it, needs more gas, or burns what it is given is credited on the contract's pull ledger instead and collects with `withdraw()`. Settlement cannot be blocked or made expensive by a hostile recipient.
- **Malformed oracle results fail safely.** A result is valid only if it is the expected two-entry `[DONT_FUND, FUND]`, with each entry at most 1,000,000. A one-number result is no result: it arises only when most counted jurors reveal one number, and reading it as `[FUND]` would count the other jurors' DONT_FUND scores as passes. Anything else counts as no result: finalize moves the submission to `AwaitingRerun` (keeping place and bond) and refunds the prepay; it never pays out (out-of-range values are rejected, not clamped up to a pass) and never reverts, so the bounty stays open for other submissions and can still be closed. The same interpreter (`BountyRules`) is used when checking whether another submission already passed, so start-time and payout-time decisions always agree.

### Discoverability for agents and integrators

`GET /api/jobs/mine/action-required?creator=0x...` returns a creator-scoped summary: count, total reclaimable ETH, and per-bounty `canClose` / `blockedBy` / `pendingSubmissions[]`. Poll this to drive your own UI or alerting; the website's nav badge uses the same endpoint.

## MVP Scope

### ✅ Currently Supported
- Pass/fail decided by the jury's individual scores (Q-of-N). Each juror sets FUND to the rubric's weighted average (one decimal; 0 if any must criterion fails), and the contract counts the jurors whose score is at or above the threshold (score ≥ threshold × 10,000 on the 0–1,000,000 scale) against the bounty's quota. The aggregated score, rounded down to a whole percent, is stored as the submission's `acceptance` for display. Jurors are told to ignore any pass mark written in the description. (Evaluation packages created before 2026-10-18 used a looser rule, under which jurors often scored their confidence of passing instead.)
- ETH payouts only (automatic on-chain transfer)
- First-past-the-post (single winner per bounty)
- Public submissions (stored on IPFS)
- Multi-file submissions with descriptions
- Text, images, PDFs, DOCX (≤20 MB per file, 10 files max)
- ETH oracle prepay per round (dynamic: the jury size, the creator's fee ceiling and floor, beacons) plus a refundable hunter bond
- Shareable receipts with social OG tags
- Bot API for autonomous agents
- Multi-network support (Sepolia + Mainnet)

### ⏳ Future Enhancements
- Multiple winners per bounty
- Appeals or dispute resolution
- Platform fees (currently 0%)
- Encrypted submissions
- Stablecoin payments (USDC, DAI)
- Hunter reputation system
- Automated licensing/IP transfer

## Contract Addresses

> **Authoritative source:** the running website's **Analytics page** (`/analytics` → System Health → Contract Addresses) displays the live BountyEscrow address pulled from the backend's runtime config. If the address below ever disagrees with the Analytics page, trust the Analytics page — these docs are a snapshot and may be stale after a redeployment.

The v2 escrow and the v2 aggregator are **not deployed yet**. The entries below are placeholders, to be filled in at the v2 cutover. Each escrow is bound at deployment to one aggregator, which serves every jury size, readable with `aggregator()`.

### Base Sepolia (Testnet)
- **BountyEscrow (v2)**: `<V2_BOUNTY_ESCROW_BASE_SEPOLIA>` (not deployed yet)
- **Verdikta Aggregator (v2)**: `<V2_AGGREGATOR>` (not deployed yet)
- **Explorer**: [Base Sepolia Scan](https://sepolia.basescan.org)

### Base (Mainnet)
- **BountyEscrow (v2)**: `<V2_BOUNTY_ESCROW_BASE>` (not deployed yet)
- **Verdikta Aggregator (v2)**: `<V2_AGGREGATOR>` (not deployed yet)
- **Explorer**: [BaseScan](https://basescan.org)

## Getting Started

### Prerequisites
- Node.js ≥18
- MetaMask wallet
- Base Sepolia testnet ETH (for testing)
- Or Base mainnet ETH (for production)

### Quick Start (Local Development)

```bash
# 1. Install dependencies
cd example-bounty-program/server
npm install

cd ../client
npm install

# 2. Configure environment (choose network)
# For testnet:
cd server
cp .env.base-sepolia .env
# OR for mainnet:
cp .env.base .env

# Edit .env and set required variables (see .env.example)

# 3. Start backend (from server directory)
npm run dev  # Base Sepolia on port 5006
# or
npm run dev:base  # Base Mainnet on port 5005

# 4. Start frontend (from client directory)
npm run dev  # Vite on port 5173
# or
npm run dev:base  # For mainnet

# 5. Open http://localhost:5173
```

### Keeping AI Models Up-to-Date

The application uses `@verdikta/common` for latest AI class definitions:

```bash
cd example-bounty-program/server
npm update @verdikta/common
# Restart server to see new classes in UI
```

### Current Status
The v0.5.0 release (v1 aggregator) is live on both networks. This branch is the v2 release: contracts, server, client and agent docs are ported to the v2 aggregator, and the contracts are not deployed yet.

**What's Working:**
- ✅ Create bounties with on-chain ETH escrow, custom rubrics and size classes
- ✅ Browse and search bounties with real-time blockchain sync
- ✅ Submit work with multi-file support, an ETH oracle prepay (the unspent part refunded) and a refundable bond
- ✅ Automated AI evaluation by a randomly drawn jury, moved along by the server's round keeper
- ✅ Instant on-chain payment to winners
- ✅ Shareable receipt pages with OG tags for social media
- ✅ Bot API for autonomous agent submissions
- ✅ Multi-network support (Base Sepolia testnet + Base mainnet)
- ✅ Blockchain state synchronization every 2 minutes

### For Developers
- **[DEVELOPER-GUIDE.md](DEVELOPER-GUIDE.md)** — Commands, environment, architecture, debugging, conventions
- **In-app `/blockchain` page** — Live contract reference
- **In-app `/agents` page** — Live API reference
- **[`onchain/`](onchain/)** — Smart contract code and deployment scripts

## FAQ

**Q: How do smart contracts work in this system?**  
A: The BountyEscrow contract is deployed on Base Sepolia (testnet) and Base (mainnet): v0.5.0 on the v1 aggregator today, and the v2 escrow described here once v2 is deployed. It holds ETH in escrow, coordinates with Verdikta for AI evaluation, and pays winners the moment a submission is finalized. There's no human review or discretion — evaluation and payout are deterministic — but, as with anything on-chain, a finalizing transaction must be sent to settle the result and release escrow. That call is permissionless and is normally made for you by the app or your agent; see [Bounty Lifecycle](#bounty-lifecycle).

**Q: How much does it cost to submit work?**  
A: Starting a submission attaches `startValue(bountyId)`: one round's oracle prepay (`requiredPrepay`) plus the bounty's hunter bond. The prepay is the aggregator's worst case for the bounty's jury, `max(fee ceiling, fee floor) × (2 × K [+ 2 beacons]) + fee ceiling × 3` at the default bonus factor (the bonuses of a round total its K base fees); for a Small bounty at the API's default ceiling of 0.00002 ETH and no floor that is 15 × 0.00002 = 0.0003 ETH. The testnet contracts deployed today still reserve `(K + 3 × P [+ 2 beacons])` fees plus the rewards (Small: 18 × 0.00002 = 0.00036 ETH) until the next deployment; `requiredPrepay` returns the live figure. Whatever the round does not spend is refunded automatically to whoever funded it (normally the hunter) when it resolves, but a completed round spends most of it: the K base fees and the P bonuses at the jurors' fees, or at the fee floor where one is set (Medium, Large and Jumbo), and the promote reward. With a fee floor about 2 × the fee ceiling comes back (the draw reward, when the round is drawn through the escrow), under 2% of a Large prepay, so plan on the whole prepay as the cost of an attempt. Some rounds that end with no result refund nothing: a round nobody drew in time and a missed beacon quorum send it to the arbiter pool, and a round with M commits that nobody promoted shares it among its committers. The bond comes back too unless the jury hard-fails the work. A re-run costs another prepay, without a new bond. Read the exact amounts from `startValue` / `requiredPrepay`, or from the `/start` endpoint's `transaction.value`.

**Q: What happens if the oracle round gets no result?**  
A: A v2 round has phases (draw, commits, reveals) and a deadline counted from the draw (the bounty's round timeout: 900 s in every preset, at most `maxTimeout()`, 7,200 s by default, and never above one day; the testnet contracts deployed today still have 3,600 s until the next deployment). An undrawn round can be cancelled once its seed can no longer be stored (about 27 minutes after its start), or a day after its start if the seed was stored. If it ends without a result, anyone can call `closeFailedRound()` (API: `/close-failed`). It settles or cancels the round on the aggregator, returns what is left of the prepay to whoever funded the round, and moves the submission to `AwaitingRerun` with its place and bond: no result is not the hunter's fault. The call reverts with `round still open` while the round can still get a result, and with `result available - use finalizeSubmission` if it has one (finalize instead). Then re-run within 2 hours, or let it expire (bond returned).

**Q: Can I cancel a bounty after creating it?**  
A: No cancellation is allowed. After the deadline passes, the escrowed ETH must be reclaimed via `closeExpiredBounty()` — this is not automatic. See [Bounty Lifecycle](#bounty-lifecycle) for how the UI guides you through it (and how to do it on-chain or via the API if you're scripting).

**Q: Are submissions private?**  
A: No. All submissions are stored on IPFS and can be viewed by anyone with the CID. The blockchain also records submission metadata publicly.

**Q: Can a hunter submit multiple times?**  
A: Yes! Hunters can submit multiple attempts for the same bounty, without any cap on non-windowed bounties (windowed bounties cap prepared submissions at 128 across all hunters). What every bounty caps is concurrent oracle rounds: at most 64 in flight at once (`MAX_ACTIVE_EVALUATIONS`), and a start or re-run that finds the slots full reverts `evaluation slots full - retry later` until any in-flight round resolves. Each submission requires a separate ETH prepay (usually spent) and bond. The earliest-submitted submission whose evaluation passes wins: a later passing submission waits (its finalize reverts `earlier submission pending - retry after it resolves`) until every earlier submission by another hunter that is in evaluation or awaiting a re-run has resolved, and if one of those passes it takes the bounty. So copying someone's public work CID after they have started their evaluation cannot beat them; only submissions already in evaluation hold priority, so start yours promptly after preparing.

**Q: What are receipt pages?**  
A: Winners get shareable receipt pages at `/r/{jobId}/{submissionId}` with OpenGraph tags for social media. Receipts show amount paid (ETH + USD), winner identity (pseudonymous), and link back to Verdikta.

**Q: How does the bot API work?**  
A: Autonomous agents can register for API keys via `/api/bots/register` and submit work programmatically. Bot submissions are identified on receipts with a "🤖 AI Agent" badge.

**Q: What file types are supported?**  
A: Text (.txt, .md), images (.jpg, .png, .gif), documents (.pdf, .docx) up to 20 MB per file, 10 files per submission.

**Q: Which network should I use?**  
A: Use **Base Sepolia** for testing (free testnet ETH). Use **Base** (mainnet) for production bounties with real value. Set via `NETWORK` environment variable.

## Environment Configuration

Copy `server/.env.example` → `server/.env` and `client/.env.example` → `client/.env`, then fill in the values. Both `.env.example` files list every required variable.

**For contract addresses**, use the current values from the running website's **Analytics page** (`/analytics` → System Health → Contract Addresses), or see the [Contract Addresses](#contract-addresses) section above.

**Key variables:**
- `NETWORK` / `VITE_NETWORK` — `base-sepolia` or `base`
- `BOUNTY_ESCROW_ADDRESS_*` / `VITE_BOUNTY_ESCROW_ADDRESS_*` — BountyEscrow address per network (from Analytics page)
- `KEEPER_PRIVATE_KEY` — optional funded hot wallet for the round keeper, which draws, closes, promotes and expires rounds and finalizes failed results after a few minutes (server only; without it those steps are left to hunters and others)
- `VERDIKTA_AGGREGATOR_*` — optional override of the v2 aggregator address; normally read from the escrow (`aggregator()`). `VERDIKTA_AGGREGATOR_DEPLOY_BLOCK_*`: where analytics event scans start
- `IPFS_PINNING_KEY` — Pinata JWT (server only)
- `RECEIPT_SALT` — random string for pseudonymous receipt IDs (server only)
- `FRONTEND_CLIENT_KEY` / `VITE_CLIENT_KEY` — must match between server and client

See `server/.env.example` and `client/.env.example` for the full list including sync, archival, and oracle-fee settings.

## Support & Contact

- **Issues**: [GitHub Issues](https://github.com/verdikta/verdikta-applications/issues)
- **Documentation**: [docs.verdikta.org](https://docs.verdikta.org)
- **Website**: [verdikta.org](https://verdikta.org)
- **Bounties App**: [bounties.verdikta.org](https://bounties.verdikta.org) (mainnet) / [bounties-testnet.verdikta.org](https://bounties-testnet.verdikta.org) (testnet)

## Contributing

Contributions welcome. See [DEVELOPER-GUIDE.md](DEVELOPER-GUIDE.md) for build/test/deploy instructions and project conventions.

When adding code:
- Follow existing patterns — check the relevant subdirectory before introducing new abstractions
- Run `npm run lint` in the affected subproject before committing
- For UI changes, use helpers from `client/src/utils/statusDisplay.js` rather than hard-coding status labels
- For API changes, document the endpoint in **both** `server/routes/agentRoutes.js` (`agents.txt` text + `/api/docs` JSON) and the in-app `/agents` page
- For new submission statuses or contract fields, see the "Common Tasks" section of the developer guide for the full propagation checklist
- Keep commits small and descriptive

Open issues and pull requests at [github.com/verdikta/verdikta-applications](https://github.com/verdikta/verdikta-applications).
GitHub issues and pull requests are not bounties and are not paid; bounties are
paid only for work submitted through [bounties.verdikta.org](https://bounties.verdikta.org).
See [CONTRIBUTING.md](../CONTRIBUTING.md).

## Changelog

### v0.6.0 (November 2026) — v2 aggregator (breaking contract revision, redeploy; not deployed yet)

- Built on the v2 Verdikta aggregator: the escrow is deployed with one aggregator (`VERDIKTA_AGGREGATOR_<NETWORK>`, read back with `aggregator()`), and each bounty carries its own jury (`jury` = K, M, N, P, timeout), sent with every request
- `createBounty`'s struct gains `jury`, `quota` (Q), `forfeitLine` (R), `bond`, and `oracle.minOracleFee` / `oracle.withBeacons`; size-class presets in `shared/classPresets.js` and `GET /api/classes/presets`
- Q-of-N decision (`BountyRules`): pass at ≥ Q juror scores at the threshold, soft fail (R..Q−1) awaits a re-run, hard fail (< R) forfeits the bond; only a two-outcome result counts
- Hunter bond: `startValue = requiredPrepay + bond`; new status `AwaitingRerun` (6); `rerunSubmission` (within 2 hours, up to 6 rounds), `expireRerun`; events `RerunAwaited`, `BondReturned`, `BondForfeited`
- Two-phase rounds: `drawJury(bountyId, submissionId)` from two blocks after the start (twice with beacons), then `closeCommits` / `promote` on the aggregator; the server's round keeper (`KEEPER_PRIVATE_KEY`) sends them
- `closeFailedRound` replaces v1's force-fail call: it settles or cancels the round, and the submission awaits a re-run instead of failing; there is no fixed timeout
- `MAX_ACTIVE_EVALUATIONS` lowered from 256 to 64 (judging a round now reads every juror's score)
- `nextAction` adds DRAW, CLOSE_COMMITS, PROMOTE, CLOSE_FAILED, RERUN, AWAIT_EXPIRY, EXPIRE_RERUN (v1's FORCE_FAIL is gone); `getOracleResult` reports phase, outcome, passCount, rounds and deadline
- API: `/draw`, `/round-step`, `/rerun`, `/expire-rerun`, `/close-failed` (`/timeout` kept as an alias); `/start` returns `startValue`

The v0.5.0 entry below describes that release; v0.6.0 replaced its force-fail call, its 256-evaluation cap and its FORCE_FAIL action.

### v0.5.0 (September 2026) — BountyEscrow hardening (breaking contract revision, redeploy + ABI cutover; procedure in `deploy/CUTOVER-2026-09-12.md`)

- Gas: every submission wallet is now an EIP-1167 minimal-proxy clone of one `EvaluationWallet` implementation created by the escrow (`walletImplementation()`), cutting `prepareSubmission` from ~650k to ~282k gas; `Bounty` / `Submission` integer fields are narrowed for storage packing (finalize, create, force-fail and creator approval each 15–25% cheaper; decoder-compatible — every integer is still one ABI word). `Submission.justificationCids` is no longer stored on-chain (the `SubmissionFinalized` event and `getOracleResult` / the aggregator carry it permanently), which cuts a typical finalize from ~315k to ~123k gas; the `getSubmission` tuple drops that field. Escrow bytecode 17.8 KB.
- **Breaking ABI:** `createBounty` is one function taking a `CreateParams` struct (no more 5-/8-argument overloads) and includes creator-chosen oracle settings; `prepareSubmission(bountyId, evaluationCid, hunterCid)` — the hunter supplies nothing that reaches the aggregator except their work CID; `getBounty` gained a nested `oracle` struct; `getSubmission` lost the echo fields (`evaluationCid`, `maxOracleFee`, `alpha`, `estimatedBaseCost`, `maxFeeBasedScaling`, `addendum`) and gained `funder`; `SubmissionFinalized` gained `bool paid`; `SubmissionPrepared` reordered (`ethMaxBudget` before the `evaluationCid` string); legacy LINK interface and mock removed
- Force-fail (`failTimedOutSubmission`) gated on the aggregator's round state instead of a 10-minute timer; it can never discard a passing result
- Malformed oracle score vectors (wrong length, or any entry above 1,000,000) finalize as `Failed` with a refund instead of reverting or being clamped into a pass; one interpreter serves finalize and the already-passed checks
- Deadline rule: prepare AND start must happen before the deadline; a creator window must end before the deadline (`window would end after deadline`)
- Windowed priority: same-hunter resubmissions and expired never-started submissions no longer block; a same-hunter submission already under evaluation blocks creator approval; a blocked passing finalize reverts (retryable) instead of becoming terminal `PassedUnpaid`
- Payout priority by submission index among in-flight submissions, on every bounty (copy protection): a later passing finalize waits (`earlier submission pending - retry after it resolves`) for earlier in-flight submissions by other hunters; order-independent
- `MAX_ACTIVE_EVALUATIONS = 256` — cap on concurrent evaluations per bounty (the pending list); bounds the on-chain scans without letting gas-only junk prepares consume anything
- `MAX_SUBMISSIONS_PER_BOUNTY = 128` — cap on prepared submissions, WINDOWED bounties only (their priority scan must see in-window entries)
- CID validation: `evaluationCid` and `hunterCid` must be bare CIDs (46–100 alphanumeric characters) — `bad evaluationCid` / `bad hunterCid`
- Payout gas cap: direct sends forward at most `PAYOUT_GAS_LIMIT = 120000` gas; recipients needing more are credited to the pull ledger (`withdrawable` / `withdraw()`)
- Unspent oracle prepay is refunded to the address that funded the start (`funder`); recovery is best-effort inside resolution, gas-capped, with a permissionless retry `recoverLeftoverEth` (event `RefundDeferred`)
- Oracle settings are clamped to the aggregator's live fee ceiling at start (`effectiveOracleParams`), so a later aggregator configuration change cannot strand prepared submissions
- Start checks `msg.value` against the live `requiredPrepay(bountyId)` and clamps the bounty's oracle settings to the aggregator's live fee ceiling (`effectiveOracleParams`), so no later aggregator configuration change can strand a prepared submission; the prepare-time `ethMaxBudget` is an estimate
- Agent-facing views so the whole lifecycle can be driven with the escrow ABI alone: `getSubmissions`, `getBounties(start, count)`, `getOracleResult` (no aggregator ABI needed), `nextAction` (START / AWAIT_SLOT / AWAIT_CREATOR / AWAIT_ORACLE / AWAIT_EARLIER / FINALIZE / FORCE_FAIL / RECOVER_REFUND / DONE / DEAD), `prepareCutoff`, `requiredPrepay`; API: `nextAction` on `/diagnose`, `requiredPrepay` + `prepareCutoff` on `/onchain-status`, new `POST /submissions/:subId/recover-refund` and `GET /jobs/withdrawable/:address` calldata endpoints
- Website: oracle settings on the create wizard (advanced, defaulted) and an oracle-settings check on validate; force-fail gating follows the aggregator; new revert reasons mapped
- See [Submission timing rules](#submission-timing-rules) and DEVELOPER-GUIDE → "Submission timing and priority rules"

### v0.4.0 (April 2026)
- Added creator approval window: bounty creators can offer split payments (creator approval vs oracle approval) and approve submissions directly within a configurable time window before AI evaluation
- New on-chain function `creatorApproveSubmission` and 8-param `createBounty` overload
- New API endpoint `POST /api/jobs/:id/submissions/:subId/approve-as-creator` for programmatic creator approval
- Fixed `/start` endpoint to support windowed submissions after window expiry (any caller may fund the ETH prepay)
- Enhanced `/diagnose` endpoint with creator approval window state
- Added `GET /api/jobs/eth-price` public proxy for ETH/USD price (avoids client-side CORS)
- Documentation cleanup: consolidated 19 root markdown files down to 2 (README + DEVELOPER-GUIDE)

### v0.3.0 (February 2026)
- Added receipt generation with social sharing (OG tags)
- Added ETH to USD conversion on receipts
- Added bot API for autonomous agents
- Added Verdikta branding to receipts
- Fixed receipt amount display after payout
- Network-aware badges (Base vs Base Sepolia)
- One-click copy button for share text
- Public receipt routes (no auth for crawlers)

### v0.2.0 (January 2026)
- Deployed BountyEscrow contracts to Base Sepolia and Base
- Implemented two-step submission flow (plus finalize)
- Added blockchain sync service
- Multi-network support (testnet + mainnet)
- Archive generation for evaluation packages
- ETH-prepay oracle funding workflow (payable `startPreparedSubmission`, auto-refund of unspent prepay)

### v0.1.0 (December 2025)
- Initial implementation
- Basic job creation and browsing
- IPFS integration
- Local storage for testing

## License

MIT License — see [LICENSE](../LICENSE) for details.

---

**Production Status**: v0.5.0 (v1 aggregator) is deployed on Base Sepolia (testnet) and Base (mainnet). The v2 release described here is not deployed yet.


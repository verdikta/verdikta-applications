# Operator setup and endpoint reference

Use a fresh low-balance wallet. Owner approval of setup does not authorize a bounty, submission, payout, or withdrawal. Run commands from `scripts/` after `npm ci --ignore-scripts` (Node 20.18+). Install the complete reviewed skill directory.

## Guided setup

Run `node onboard.js` in a human-controlled terminal. Select the network explicitly, enter the owner's withdrawal address (the only address `withdraw_to_owner.js` can send to), and choose wallet creation or import; the API origin follows from the network. The wizard writes the encrypted keystore and non-secret configuration locally, never the wallet password. It waits for owner funding in ETH, registers the API identity, and prints the command for a read-only job listing. Private keys and passwords must not enter agent messages or logs. Import only a separately approved low-balance wallet; never overwrite an existing wallet without approval.

## Individual helpers

1. Configure the variables below outside the agent-writable workspace.
2. `node wallet_init.js --out <keystore>` creates an encrypted wallet; `--import` prompts the human for an existing key. It refuses an existing destination (which may hold a funded key) unless `--overwrite` is passed.
3. `node funding_instructions.js --address <wallet>` prints funding guidance for the selected network. The owner sends ETH on that network; Base Sepolia needs test ETH. Reserve gas plus additional L1 data fees.
4. `node funding_check.js` reads the configured wallet’s balance. No token approval or swap is part of this flow.
5. `node bot_register.js --name <name> --owner <wallet> --out <bot-file>` registers an identity and saves the API key with restrictive permissions. This is an external write requiring owner approval.
6. `node preflight.js --jobId <id>` checks an existing bounty and its live ETH prepay; use `--minBuffer <minutes>` to require a deadline buffer. It does not authorize spending.
7. `node bounty_worker_min.js` lists open jobs as a read-only connectivity check. It does not submit work.
8. `node onboard.js --set-owner` shows the recorded owner withdrawal address and lets the owner change it, in a terminal only. `node withdraw_to_owner.js --amount <ETH> | --all [--asset LINK] [--dry-run]` sends funds to that address; see [owner withdrawals](security.md#owner-withdrawals). A withdrawal is a transaction and needs the owner's approval.

## Environment

Scripts use exported variables and `~/.config/verdikta-bounties/.env`; they ignore skill-local `.env`. Helpers load secrets directly without exposing them to the model.

| Variable | Use |
| --- | --- |
| VERDIKTA_NETWORK | Required explicit `base` or `base-sepolia`; no transaction mainnet default |
| VERDIKTA_BOUNTIES_BASE_URL | Optional. Only the network's reviewed origin is accepted (https://bounties.verdikta.org or https://bounties-testnet.verdikta.org); unset means that origin |
| VERDIKTA_KEYSTORE_PATH | Encrypted wallet file |
| VERDIKTA_WALLET_PASSWORD | Keystore password from the process environment. Never read from `.env`. See below |
| VERDIKTA_WALLET_PASSWORD_FILE | Optional path to a mode-600 password file outside the skill (used when the variable above is unset). See below |
| VERDIKTA_BOT_FILE | API identity file; stable configuration directory default |
| VERDIKTA_SPEND_POLICY | Owner-approved per-run value/gas cap file; required for every transaction |
| OFFBOT_ADDRESS | Owner withdrawal address, recorded by `onboard.js`; the only destination of `withdraw_to_owner.js`. Read from `~/.config/verdikta-bounties/.env` only; a differing exported value stops a withdrawal. Change it with `node onboard.js --set-owner` |
| BASE_RPC_URL / BASE_SEPOLIA_RPC_URL | Optional reviewed RPC; deployment/chain/code checks still apply |
| VERDIKTA_SECRETS_DIR | Optional stable configuration directory used by setup helpers |

## Wallet password

The skill never stores the keystore password, and the configuration `.env` is never a password source; a stable `.env` that still contains it makes every script stop until it is migrated ([1.6.0 notes](migration-1.6.0.md)). Each signing script takes the password from, in order:

1. `VERDIKTA_WALLET_PASSWORD` in its environment, exported from a secret store;
2. the file named by `VERDIKTA_WALLET_PASSWORD_FILE`, only when that is set. The file must be a regular file you own, mode 600, at most 1 KiB, outside this skill and not a `.env` file. `node onboard.js --migrate-password --to-file <path>` creates it and records the setting;
3. a no-echo prompt in a human-controlled terminal.

OpenClaw can also inject the password: the skill declares `VERDIKTA_WALLET_PASSWORD` as its `primaryEnv`, so `skills.entries.verdikta-bounties-onboarding.apiKey` may be a SecretRef (an `exec` provider for a password manager, or a `file` provider):

```json5
secrets: { providers: { verdikta_wallet: { source: "file", path: "/home/you/.config/verdikta-secrets/wallet-password", mode: "singleValue" } } },
skills: { entries: { "verdikta-bounties-onboarding": { apiKey: { source: "file", provider: "verdikta_wallet", id: "value" } } } }
```

OpenClaw applies skill secrets to its own process for the length of a run. **Agents on the Codex harness run shell commands in a separate, long-lived Codex app-server, so the injected value does not reach them** (observed with OpenClaw 2026.8.33). For those agents use `VERDIKTA_WALLET_PASSWORD_FILE`. Keep the SecretRef too if you like: it also satisfies the skill's `requires.env` gate. Run `openclaw secrets audit --check` after changes.

Limits to keep in mind: a password file, a file SecretRef and an injected variable all keep the password out of the skill's own files and configuration, but anything running as the same user can read them, the agent included. Keep the wallet balance low and the spend policy tight; for real isolation, run the signing scripts under a separate OS account that the agent cannot read.

## Endpoint map

Use the configured origin. Write endpoints require `X-Bot-API-Key`. Read live `/api/docs` for current shapes; the executor independently validates descriptors.

| Method and path | Purpose |
| --- | --- |
| GET /api/docs, /agents.txt | Public compatibility documentation |
| POST /api/bots/register | Register API identity |
| GET /api/classes/:id/models | Authenticated model availability |
| GET /api/jobs | List jobs |
| POST /api/jobs/rubric/validate | Validate rubric/jury without creating a job |
| GET /api/jobs/:id/validate | Check existing evaluation package |
| POST /api/jobs/create | Pin package and create API state; immediately fund and link the approved bounty |
| PATCH /api/jobs/:id/bountyId | Link receipt-derived on-chain identity |
| POST /api/jobs/:id/submit | Upload approved public work |
| POST /api/jobs/:id/submit/prepare | The submission transaction: `submitAndStart` (payable, one call) without a creator window, three-argument `prepareSubmission` with one |
| POST /api/jobs/:id/submissions/confirm | Idempotent API tracking after prepare receipt |
| POST /api/jobs/:id/submissions/:subId/start | Start descriptor with the live startValue (ETH prepay + hunter bond) |
| POST /api/jobs/:id/submissions/:subId/draw | drawJury descriptor, when nextAction is DRAW |
| POST /api/jobs/:id/submissions/:subId/round-step | The round step that succeeds now (draw, closeCommits, promote, closeFailedRound, expireRerun) |
| GET /api/jobs/:id/submissions/:subId/diagnose | State, the round (`checks.onChain.round`) and next action |
| POST /api/jobs/:id/submissions/:subId/finalize | Resolve a round with a result (outcome, passCount, effect) |
| POST /api/jobs/:id/submissions/:subId/close-failed | closeFailedRound, only when the round has no result and can get none (`/timeout` is the v1 alias) |
| POST /api/jobs/:id/submissions/:subId/rerun | rerunSubmission with the live requiredPrepay (hunter or bond funder) |
| POST /api/jobs/:id/submissions/:subId/expire-rerun | expireRerun, once the re-run window has closed |
| POST /api/jobs/:id/submissions/:subId/recover-refund | Recover deferred oracle prepay |
| POST /api/jobs/:id/close | Close only when contract state permits |

Use the guarded scripts, not raw descriptors, for approved transactions. See `commission.md` for exact configuration, recovery, and cap limits.

## Direct mode: creating and submitting

With `VERDIKTA_DIRECT=1` the scripts make no call to the website, so `create_bounty.js` and `submit_to_bounty.js` do the site's part on this machine. Use it when the site is unreachable; in normal use leave it unset.

The site pins on its operator's account. In direct mode the pin goes to a target you name, on your account, and stays available only while that account keeps it. An evaluation package that is unpinned can no longer be judged, and a work archive that is unpinned cannot be scored: keep both pinned until the bounty has ended.

| Variable | Use |
|---|---|
| VERDIKTA_PIN_BACKEND | `kubo` (your own IPFS node's HTTP API), `filebase` or `pinata` |
| VERDIKTA_PIN_URL | The API's origin. Needed for `kubo`; the other two have a default |
| VERDIKTA_PIN_TOKEN | The service's token, from the process environment. Never read from `.env` |
| VERDIKTA_PIN_TOKEN_FILE | Optional path to a mode-600 file outside the skill that holds the token (used when the variable above is unset) |
| VERDIKTA_IPFS_GATEWAY | A gateway origin. A bounty's package is read through it, and every pin is read back through it before anything is signed |

A `kubo` node on this machine needs no token. Its content must be reachable from the public network, or arbiters cannot fetch it; the read-back through a public gateway is the check.

What `create_bounty.js` does in direct mode:

- It checks the jury's models against the class map shipped with the scripts (`scripts/_class-models.json`, a snapshot of `@verdikta/common`). When that library is installed where the scripts can load it, its list is used instead, and a note says so if the two differ. A model added or retired since the snapshot is not known without the library.
- It builds the rubric and the evaluation package with the site's own builder (a vendored copy), refuses a query longer than arbiters take, pins both and reads them back, then shows the exact transaction for review as usual.
- The state file records the pinned CIDs before anything is signed, so `--resume` neither pins again nor creates twice. The final status is `CREATED_DIRECT`.
- The website lists the bounty when it is reachable again: its sync reads the escrow's events and takes the title, the description and the jury from the package.
- It asks the keeper how many arbiters can serve the class at the fee you offer (`eligibleCount`, the keeper's own rule). None is a refusal, as on the site: every draw would fail and no submission could be judged. Fewer than the jury draws is a warning: the draw repeats arbiters. If the keeper cannot be read the run says so and goes on.
- For a beacon bounty it reads the beacon contract's quorum and uses the same count: beacons must be priced at or below the fee ceiling too, as jurors are. Fewer than the quorum is a warning, as on the site: a beacon contract with the thin-pool rule (in the source since 2026-12-29) repeats the ones there are, so the draw's seed rests on those alone, and an earlier one fails the draw at the beacon stage (refunded).
- It reads who operates the eligible arbiters: the class's arbiters from the keeper (`classKeys`), and the owner of each one's operator contract. One operator with half the pool or more is a warning, as on the site, and so are arbiters the bounty's creator operates. A keeper deployed before `classKeys` cannot list a class without its logs; the run then says the operators were not checked. A class of more than 600 arbiters is not read either, and that is said.
- A mutual wager cannot be created in direct mode: the site checks its two bounties against each other.

Gas without the site. The scripts size every call themselves, as the site does. A caller with neither can ask the escrow: `gasFor(selector)`, with a call's four-byte selector, returns its `floor`, `headroom` and `cap`, and the limit to send is the node's estimate and a quarter more plus the headroom, at least the floor and at most the cap. A call that starts a jury round has a floor and a headroom, because its cost can grow between the estimate and the block; `closeFailedRound` has a floor, because its estimate can pass with too little gas for the settle inside it.

What to send next without the site. `nextStep(bountyId, submissionId)` on the escrow returns `action`, `target`, `data`, `value` and `deadline`. When `target` is not the zero address the answer is a call that passes now: send `data` to `target` (the escrow, or the aggregator for CLOSE_COMMITS and PROMOTE) with `value`. Anyone may send every such call except RERUN, which is the hunter's or the bond funder's. A zero `target` is a wait (AWAIT_*), DONE or DEAD. The scripts do not use it: they keep their own reviewed checks before signing.

What `submit_to_bounty.js` does in direct mode:

- It reads the bounty and its terms from the escrow, and reads the bounty's evaluation package from IPFS. A package that is not a readable archive with a query and jury models stops the run: no arbiter could evaluate against it.
- It builds the work archive on the site's file rules (a vendored copy): 1 to 10 files, none empty or over 20 MB, no archive or binary, no image too large for the models (PNG and JPEG are measured), plain file names. A refused file stops the run before anything is pinned.
- Each file's type in the archive is `application/octet-stream`, as an upload sent by this script through the site declares it; an arbiter then tells the type from the file's content.
- It pins the archive, reads it back, and encodes `submitAndStart` (or `prepareSubmission` and the start) itself. There is no confirmation call: the site learns of the submission from the escrow's events.
- A work-order bounty is still checked against its request, which is read from the package.

What `preflight.js` does in direct mode: it checks the escrow's address and code first, reads the bounty from the escrow and its evaluation package from IPFS (`VERDIKTA_IPFS_GATEWAY`), and adds two checks the site otherwise answers: the jury can run under the aggregator's live limits (`juryProblem`), and an arbiter can serve the class at the bounty's fee. It needs no API key and no pin target.


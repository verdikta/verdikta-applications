#!/usr/bin/env node
/**
 * A bounty keeper that uses nothing but the chain: no website, no database, no event index.
 *
 * A v2 round needs outside calls: the jury is drawn, the commit window may need closing, promote is
 * due two blocks after it closes, a dead round is closed, and a re-run that was not taken is
 * expired. Anyone may send each of them. The website's server does (server/utils/roundKeeper.js);
 * this script does the same from any funded account when the website is down, or beside it. It walks
 *
 *   bountyCount()  ->  pendingSubmissionIds(bountyId)  ->  nextAction(bountyId, submissionId)
 *
 * and sends the call the escrow's lens names, after simulating it:
 *
 *   DRAW          escrow.drawJury(bountyId, submissionId)   the draw reward goes to the round's funder
 *   CLOSE_COMMITS aggregator.closeCommits(aggId)            pays nothing
 *   PROMOTE       aggregator.promote(aggId)                 the sender earns one fee (ethOwed)
 *   CLOSE_FAILED  escrow.closeFailedRound(bountyId, submissionId)
 *   EXPIRE_RERUN  escrow.expireRerun(bountyId, submissionId)
 *   FINALIZE      escrow.finalizeSubmission(bountyId, submissionId)
 *
 * The rules are the site keeper's. A passing result is left to its hunter, who finalizes to be paid
 * (--finalize-passes sends it too: finalize pays the hunter whoever sends it). A result that does
 * not pass is finalized once this keeper has seen it unfinalized for --finalize-after seconds
 * (300), which leaves the hunter time to do it first. A step is sent at most 4 times for one round.
 *
 * Usage (from onchain/):
 *   KEEPER_PRIVATE_KEY=0x... node scripts/chain-keeper.js --rpc <url> --escrow <address> [options]
 *   node scripts/chain-keeper.js --rpc <url> --escrow <address> --dry-run     (no key: prints what is due)
 *
 *   --once                 one pass, then exit (default: a pass every --interval seconds)
 *   --interval <s>         seconds between passes (10)
 *   --from-bounty <id>     first bounty to look at (0). Each pass costs one view call per bounty.
 *   --finalize-after <s>   wait before finalizing a result that does not pass (300)
 *   --finalize-passes      also finalize passing results, after the same wait
 *   --withdraw             withdraw this account's rewards from the aggregator, then exit
 *   --code-hash <0x...>    refuse to run unless keccak256 of the escrow's code is this value
 *   --dry-run              send nothing
 *
 * The key is read from KEEPER_PRIVATE_KEY only, never from the command line. The account needs gas
 * money and nothing else: it is given no role by any contract.
 */
const fs = require("fs");
const path = require("path");

// Per-transaction gas cap (2^24, EIP-7825) less headroom: a limit above it is refused by the node.
const TX_GAS_CAP = 16_500_000n;
const GAS_MARGIN_PCT = 25n;
const MAX_SENDS_PER_STEP = 4;
const ATTEMPT_TTL_MS = 24 * 60 * 60_000;
// closeFailedRound and finalize may settle the round inside a try/catch: with too small a limit the
// inner call runs out of gas, the catch swallows it and the transaction fails with no reason, though
// the estimate passed. Unused gas is not charged.
const ACTIONS = Object.freeze({
  DRAW: { target: "escrow", fn: "drawJury", args: (b, s) => [b, s] },
  CLOSE_COMMITS: { target: "agg", fn: "closeCommits", args: (b, s, aggId) => [aggId] },
  PROMOTE: { target: "agg", fn: "promote", args: (b, s, aggId) => [aggId] },
  CLOSE_FAILED: { target: "escrow", fn: "closeFailedRound", args: (b, s) => [b, s], minGas: 2_500_000n },
  EXPIRE_RERUN: { target: "escrow", fn: "expireRerun", args: (b, s) => [b, s] },
  FINALIZE: { target: "escrow", fn: "finalizeSubmission", args: (b, s) => [b, s], minGas: 300_000n },
});
const OUTCOME_PASS = 2n;
const AGG_ABI = [
  "function closeCommits(bytes32 aggId)",
  "function promote(bytes32 aggId)",
  "function ethOwed(address) view returns (uint256)",
  "function withdrawEth()",
];
const reason = (e) => String(e.reason || e.shortMessage || e.message || e).slice(0, 160);

class ChainKeeper {
  /**
   * @param escrow  ethers Contract at the escrow address with the merged escrow + lens ABI (abi/BountyEscrow.json)
   * @param agg     ethers Contract at the escrow's aggregator() (closeCommits, promote)
   * @param signer  the account that sends; null with dryRun
   */
  constructor(escrow, agg, signer, { finalizeAfterMs = 300_000, finalizePasses = false, fromBounty = 0, dryRun = false,
    now = Date.now, log = () => {} } = {}) {
    this.escrow = signer ? escrow.connect(signer) : escrow;
    this.agg = signer ? agg.connect(signer) : agg;
    Object.assign(this, { signer, finalizeAfterMs, finalizePasses, fromBounty, dryRun, now, log });
    this.resultSeen = new Map();   // `${b}:${s}:${aggId}` -> ms this keeper first saw the result unfinalized
    this.attempts = new Map();     // `${b}:${s}:${aggId}:${action}` -> { count, first }
    this.stats = { passes: 0, reads: 0, sent: {}, gasUsed: 0n, failed: [], skipped: {} };
  }

  _skip(why) { this.stats.skipped[why] = (this.stats.skipped[why] || 0) + 1; return null; }

  /** Whether FINALIZE is this keeper's to send now (the site keeper's rule). */
  async _finalizeDue(b, s, aggId) {
    const r = await this.escrow.getOracleResult(b, s); this.stats.reads++;
    if (!r.hasResult) return this._skip("finalize_no_result_yet");
    if (r.outcome === OUTCOME_PASS && !this.finalizePasses) return this._skip("finalize_left_to_hunter");
    const key = `${b}:${s}:${aggId}`;
    const first = this.resultSeen.get(key);
    if (first === undefined) { this.resultSeen.set(key, this.now()); if (this.finalizeAfterMs > 0) return this._skip("finalize_wait"); }
    else if (this.now() - first < this.finalizeAfterMs) return this._skip("finalize_wait");
    return true;
  }

  async _send(act, b, s, aggId) {
    const spec = ACTIONS[act];
    const contract = spec.target === "escrow" ? this.escrow : this.agg;
    const args = spec.args(b, s, aggId);
    const attemptKey = `${b}:${s}:${aggId}:${act}`;
    const prior = this.attempts.get(attemptKey);
    if (prior && prior.count >= MAX_SENDS_PER_STEP) return this._skip("send_cap_reached");
    if (this.dryRun) { this.log(`due: ${act} bounty ${b} submission ${s}`); return { act, b, s, aggId, dryRun: true }; }
    let gasLimit;
    try {
      const est = await contract[spec.fn].estimateGas(...args); this.stats.reads++;
      gasLimit = (est * (100n + GAS_MARGIN_PCT)) / 100n;
      if (spec.minGas && gasLimit < spec.minGas) gasLimit = spec.minGas;
      if (gasLimit > TX_GAS_CAP) gasLimit = TX_GAS_CAP;
    } catch (err) {
      // Some nodes cannot estimate a call that needs most of the cap (a 50-juror draw). Simulate at the cap.
      try { await contract[spec.fn].staticCall(...args, { gasLimit: TX_GAS_CAP }); this.stats.reads++; gasLimit = TX_GAS_CAP; }
      catch { this.stats.failed.push(`${act} b${b} s${s}: ${reason(err)}`); return null; }   // not due after all: someone else sent it
    }
    try {
      this.attempts.set(attemptKey, { count: (prior ? prior.count : 0) + 1, first: prior ? prior.first : this.now() });
      const tx = await contract[spec.fn](...args, { gasLimit });
      const rc = await tx.wait();
      this.stats.sent[act] = (this.stats.sent[act] || 0) + 1;
      this.stats.gasUsed += rc.gasUsed;
      this.log(`sent: ${act} bounty ${b} submission ${s} tx ${rc.hash} gas ${rc.gasUsed}`);
      return { act, name: act, b, s, aggId, rc };
    } catch (err) { this.stats.failed.push(`${act} b${b} s${s}: ${reason(err)}`); return null; }
  }

  /** One pass over every bounty from `fromBounty`. Returns what was sent: [{ act, b, s, aggId, rc }]. */
  async pass() {
    const done = [];
    this.stats.passes++;
    const cutoff = this.now() - ATTEMPT_TTL_MS;
    for (const [k, v] of this.attempts) if (v.first < cutoff) this.attempts.delete(k);
    for (const [k, at] of this.resultSeen) if (at < cutoff) this.resultSeen.delete(k);
    const n = Number(await this.escrow.bountyCount()); this.stats.reads++;
    for (let b = this.fromBounty; b < n; b++) {
      const ids = await this.escrow.pendingSubmissionIds(b); this.stats.reads++;
      for (const s of ids) {
        const act = await this.escrow.nextAction(b, s); this.stats.reads++;
        if (!ACTIONS[act]) continue;   // the hunter's, the arbiters' or nobody's move
        const aggId = (await this.escrow.getSubmission(b, s)).verdiktaAggId; this.stats.reads++;
        if (act === "FINALIZE" && !(await this._finalizeDue(b, s, aggId))) continue;
        const r = await this._send(act, b, s, aggId);
        if (r) done.push(r);
      }
    }
    return done;
  }

  /** Withdraw this account's rewards (promote) from the aggregator. Returns the amount, 0n if none. */
  async withdrawRewards() {
    const owed = await this.agg.ethOwed(await this.signer.getAddress());
    if (owed === 0n || this.dryRun) return owed;
    await (await this.agg.withdrawEth()).wait();
    return owed;
  }
}

async function main() {
  const { ethers } = require("ethers");
  const argv = process.argv.slice(2);
  const flag = (name) => argv.includes(`--${name}`);
  const opt = (name, dflt) => { const i = argv.indexOf(`--${name}`); return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : dflt; };
  const rpc = opt("rpc", process.env.RPC_URL), escrowAddr = opt("escrow", process.env.BOUNTY_ESCROW_ADDRESS);
  if (flag("help") || !rpc || !escrowAddr) {
    console.log(fs.readFileSync(__filename, "utf8").split("\n").slice(2, 41).map((l) => l.replace(/^ \*\/?( |$)/, "")).join("\n"));
    process.exit(flag("help") ? 0 : 1);
  }
  const int = (name, dflt) => { const v = opt(name, String(dflt)); if (!/^\d+$/.test(v)) throw new Error(`--${name} takes a whole number`); return Number(v); };
  const dryRun = flag("dry-run");
  const provider = new ethers.JsonRpcProvider(rpc);
  const key = process.env.KEEPER_PRIVATE_KEY;
  if (!dryRun && !key) throw new Error("Set KEEPER_PRIVATE_KEY (or pass --dry-run to only print what is due)");
  const signer = dryRun ? null : new ethers.Wallet(key, provider);
  const code = await provider.getCode(escrowAddr);
  if (code === "0x") throw new Error(`No contract at ${escrowAddr} on this chain`);
  const want = opt("code-hash");
  if (want && ethers.keccak256(code).toLowerCase() !== want.toLowerCase()) throw new Error("The escrow's code is not the code named by --code-hash");
  const abi = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "abi", "BountyEscrow.json"), "utf8"));
  const escrow = new ethers.Contract(escrowAddr, abi, provider);
  const agg = new ethers.Contract(await escrow.aggregator(), AGG_ABI, provider);
  const log = (m) => console.log(`${new Date().toISOString()} ${m}`);
  const keeper = new ChainKeeper(escrow, agg, signer, { finalizeAfterMs: int("finalize-after", 300) * 1000, finalizePasses: flag("finalize-passes"),
    fromBounty: int("from-bounty", 0), dryRun, log });
  log(`escrow ${escrowAddr}, aggregator ${agg.target}, account ${signer ? signer.address : "(none: dry run)"}`);
  if (flag("withdraw")) {
    if (!signer) throw new Error("--withdraw needs KEEPER_PRIVATE_KEY");
    log(`withdrew ${ethers.formatEther(await keeper.withdrawRewards())} ETH of rewards`);
    return;
  }
  const interval = int("interval", 10) * 1000;
  for (;;) {
    try {
      await keeper.pass();
      for (const f of keeper.stats.failed.splice(0)) log(`not sent: ${f}`);
    } catch (err) { log(`pass failed: ${reason(err)}`); }
    if (flag("once")) break;
    await new Promise((r) => setTimeout(r, interval));
  }
}

module.exports = { ChainKeeper, ACTIONS, TX_GAS_CAP, MAX_SENDS_PER_STEP };
if (require.main === module) main().catch((err) => { console.error(reason(err)); process.exit(1); });

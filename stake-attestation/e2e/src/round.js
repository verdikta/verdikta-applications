// The round itself: every piece running together, on this machine, against a local chain, a local
// registry and a local IPFS, with no key that means anything. Node P54: every step of the maker's is the tool's
// (verdikta-attest maker), with no browser: keygen, request, open, read, release, hold, the fixed version's request
// and open, roll-forward, a dispute of the late claim's verdict, close and withdraw, and what is due between them. list -> fund -> commit -> release ->
// reveal -> judge (finalize) -> settle -> record, for a claim the jury decides, one the gates settle, one
// a non-tamper integrity check settles and one every arbiter abstains on. Node P18 adds the settlement
// safeguards (errata E7-E9): the valid HIGH is above the listing's confirmation size, so the keeper starts
// the dispute panel's confirmation after the dispute window; a second gate-failing claim is appealed through
// the tool and settles by the panel's result; and a claim the jury scores just short of valid is a narrow
// INVALID whose bond comes back. Node P42 adds the maker's hold (StakeAttestation.hold): a claim is committed, the
// maker holds the listing, a commit is then refused, the claim from before the hold is judged and paid from the held
// listing's escrow as the first was, and only then is the fix published, validated, listed and funded, and the
// listing rolled forward to it from the hold.
// The first failed check, a service that will not start, or any
// error ends the round: exit 1, with everything it started stopped and removed.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { formatEther } from 'ethers';

import { codeReview } from './common.js';
import { AggregatorRound, REAL_CONFIG } from './aggregatorRound.js';
import { createBridge, evaluateOver } from './bridge.js';
import { readHoldPages, readPages } from './browser.js';
import { startChain } from './chain.js';
import {
  abstainEndChecks, abstainRunChecks, abstainedRoundChecks, cleanupVerdict, documentsListingChecks, documentsPackChecks, evidenceChecks, gateSettledChecks, heldSiteChecks, holdChecks, holdPageChecks, judgedEscrowChecks, lateNoAwardChecks, integrityPageChecks, integrityRecordChecks, integrityRunChecks, juryPathChecks, lateClaimChecks, laterRecordChecks, moneyChecks, pageChecks,
  noDocumentsTierChecks, recordChecks, refusedCommitChecks, requestChecks, rolledFromHoldChecks, servedRoundChecks, settlementChecks,
} from './checks.js';
import {
  AWARDS_WEI, BOND_WEI, DOCUMENT_GLOBS, DOCUMENTS_EXPECTED, ESCROW_WEI, GIT_HOST, JURY_AVERAGE, JUROR_SCORES, JUSTIFIER, NARROW_AVERAGE, NARROW_SCORES, POC_MARKER, REPORT_MARKER, WINDOWS, claimFolder, draftSpec, makeRepository,
} from './fixtures.js';
import { RoundStopped, groupAlive, liveGroups, requestStop, sleep, stopProcessGroups, stopProcessesNaming, throwIfStopping, unlessStopped, waitUntil, within } from './proc.js';
import {
  arbiterHarness, cleanDockerConfig, leftovers, newRunnerToken, removeRunContainers, removeRunImages, startClient, startIpfs, startLateContainer, startRegistryPair, startServer, startSurvivor, warmSemgrep, LISTING_JURY,
} from './services.js';
import { APP_DIR, arbiterCheckout, browserReady, compileContracts, E2E_DIR, installSiblings } from './setup.js';
import { withStatements } from './statementIpfs.js';
import { createMakerTool, createTool } from './tool.js';

const CLASS_PLATFORM = codeReview.CLASS_HARD_LIMITS.platform;
const OPERATOR = '0x0000000000000000000000000000000000000001';
/**
 * The round's timeout, from the draw: G2's 900 s (design §7.2). On v2 it is the listing's jury's (the request carries
 * it), set here through the server's SA_ORACLE_JURY (services.js, LISTING_JURY); REAL_CONFIG keeps T+ and the reveal window.
 */
const RESPONSE_TIMEOUT_SECONDS = LISTING_JURY.timeout;
/** Stands in for the keeper's selection and K dispatches inside the request: L4 ran out at 3M with 30 identities. */
const REQUEST_GAS_STAND_IN = 3_000_000;
/** The EA's deadline (design §11): the job's 840 s less the commit reserve. */
const EA_DEADLINE_LIMIT_MS = 780_000;
const OUTCOMES = ['INVALID', 'DUPLICATE', 'LOW', 'MEDIUM', 'HIGH', 'CRITICAL'];
const INVALID_VECTOR = Object.freeze([1000000n, 0n, 0n, 0n, 0n, 0n]);
const DUPLICATE_VECTOR = Object.freeze([0n, 1000000n, 0n, 0n, 0n, 0n]);
/** What the integrity claim's proof changes: it writes .gitignore, which the round's draft protects. */
const INTEGRITY_CHECK = 'protectedPathsUnchanged';
const CLAIM_STATES = ['Committed', 'Revealable', 'Revealed', 'Judged', 'Disputed', 'Settled', 'Expired', 'RoundFailed'];
const LISTING_STATES = ['Listed', 'Open', 'Depleted', 'Rolled', 'Closed'];
/** A listing's state as the client's pages word it (client/src/strings.js). */
const STATE_WORDS = Object.freeze({ Open: 'open', Depleted: 'depleted' });
const DISPUTE_RESULTS = ['None', 'Pending', 'Held', 'Overturned', 'NoVerdict'];
const DISPUTE_KINDS = ['None', 'Maker', 'Confirmation', 'Appeal'];
const EXPIRIES = ['None', 'Undisclosed', 'Unrevealed', 'RoundsFailed', 'SubmissionsRefused', 'RoundsUnanswered'];
const DEFAULT_LOG_ROOT = path.join(E2E_DIR, '.round', 'logs');
/**
 * How long a stop waits for the main flow to come back, so that what it started gets its closer. Everything that
 * only waits gives up at the flag, so this waits on what cannot be interrupted and can still create something: a
 * step on its way to a container or a process (a registry image's pull, A6a's starters). The whole start stage takes
 * 7 to 11 s, here and on CI with cold caches, and its slowest step can have a first pull in it: three minutes is
 * many times that. A6a's own limits are longer (next dev has 300 s), but a step that long is hung, and someone is
 * waiting at a terminal. Past it the run has failed, by name, and the sweep runs anyway.
 */
const STOP_BOUND_MS = 180_000;
/** One closer's limit: what holds a closer is a stuck daemon or node, and the ones after it still run. The longest of them is a docker rm, 60 s or 120 s. */
const CLOSER_BOUND_MS = 150_000;
const LISTING_TIMEOUT_MS = 900_000;
const CHAIN_WAIT_MS = 120_000;

class CheckFailed extends Error {}

/**
 * @param {object} [o]
 * @param {(line: string) => void} [o.log]
 * @param {string|null} [o.breakName] - SA_E2E_BREAK: break the round on purpose (runner-start, valid-claim-abstains, signal-in-build, signal-in-scan, signal-in-start, crash-in-start, leader-dies, group-survives)
 * @param {boolean} [o.requireClassPlatform] - SA_E2E_REQUIRE_CLASS_PLATFORM=1: anything but linux/amd64 is a failure
 * @param {string} [o.logDir] - SA_E2E_LOG_DIR: the run's logs go in a new folder inside it, and nothing there is removed
 * @param {number} [o.stopBoundMs] - SA_E2E_STOP_BOUND_MS: STOP_BOUND_MS, shorter for the test of running past it
 * @param {(report: object) => void} [o.onFinished] - called with the report, on a signal too: a signal ends the process here
 * @returns {Promise<object>} the report
 */
export async function runRound({ log = (s) => process.stderr.write(`${s}\n`), breakName = process.env.SA_E2E_BREAK || null, requireClassPlatform = process.env.SA_E2E_REQUIRE_CLASS_PLATFORM === '1', logDir: logRoot = process.env.SA_E2E_LOG_DIR || null, stopBoundMs = Number(process.env.SA_E2E_STOP_BOUND_MS) || STOP_BOUND_MS, onFinished = () => {} } = {}) {
  const started = Date.now();
  const instance = `sae2e${crypto.randomBytes(4).toString('hex')}`;
  const workDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'sa-e2e-'));
  const report = { ok: false, instance, workDir, breakName, stages: [], checks: [], pids: [], platform: null, classPlatform: null, arbiter: null, failure: null, signal: null, leftovers: null, stopped: null, cancelledJobs: null, cleanupFailures: [], stopDrainMs: null, lateStep: null, seconds: null };
  // Its own folder under a directory someone named, which may hold anything: only the default, ours, is emptied.
  if (!logRoot) fs.rmSync(DEFAULT_LOG_ROOT, { recursive: true, force: true });
  const logDir = path.join(logRoot ?? DEFAULT_LOG_ROOT, instance);
  fs.mkdirSync(logDir, { recursive: true });
  report.logDir = logDir;

  // What the run started, stopped last first; and last of all the sweep: what none of them could stop for itself.
  const closers = [];
  let sweep = null;
  const noteCleanupFailure = (err) => {
    report.cleanupFailures.push(err.message);
    log(`[round] cleanup: ${err.message}`);
  };
  const runClosers = async () => {
    while (closers.length) {
      try {
        await within(closers.pop()(), CLOSER_BOUND_MS, 'a closer');
      } catch (err) {
        noteCleanupFailure(err);
      }
    }
  };
  let closing = null;
  const closeDown = () => {
    closing ??= (async () => {
      await runClosers();
      try {
        await sweep?.();
      } catch (err) {
        noteCleanupFailure(err);
      }
      try {
        fs.rmSync(workDir, { recursive: true, force: true });
      } catch (err) {
        noteCleanupFailure(err);
      }
    })();
    return closing;
  };
  const finish = () => {
    report.seconds = Math.round((Date.now() - started) / 1000);
    // Whatever the checks said, a run that left something behind, or cannot say that it did not, did not pass.
    const notClean = cleanupVerdict({ cleanupFailures: report.cleanupFailures, inventoryDue: sweep !== null, leftovers: report.leftovers });
    if (notClean) {
      report.ok = false;
      report.failure = report.failure ? `${report.failure}; ${notClean}` : notClean;
    }
    onFinished(report);
  };

  /**
   * The two-phase stop, for a signal or a crash at any moment. First the flag, which everything that only waits
   * honours, and the closers of what has started. Then the main flow comes back, within the bound: a step
   * that was already on its way may still create something, and it gets its closer when it arrives. Then
   * those closers, and the sweep last, when nothing of the run is left to create anything. A sweep that ran
   * before the main flow came back would have nothing to say about what came after it.
   */
  let mainFlow = Promise.resolve();
  let stopReason = null;
  const stopFor = async (reason, exitCode) => {
    if (stopReason) {
      log(`[round] ${reason} as well: already stopping`);
      return;
    }
    stopReason = reason;
    report.ok = false;
    report.failure = `stopped by ${reason}`;
    log(`[round] ${report.failure}: stopping everything`);
    requestStop();
    await runClosers();
    const startedDrain = Date.now();
    const cameBack = await Promise.race([mainFlow.then(() => true), sleep(stopBoundMs).then(() => false)]);
    report.stopDrainMs = Date.now() - startedDrain;
    if (!cameBack) noteCleanupFailure(new Error(`the main flow had not stopped ${stopBoundMs} ms after the signal: what it was doing may still finish`));
    await closeDown();
    try {
      finish();
      log(`[round] ${report.failure}`);
    } finally {
      process.stderr.write('', () => process.exit(exitCode));
    }
  };
  const SIGNALS = Object.freeze({ SIGHUP: 129, SIGINT: 130, SIGTERM: 143 });
  const onSignal = (signal) => {
    report.signal ??= signal;
    stopFor(signal, SIGNALS[signal]);
  };
  const onCrash = (err) => {
    report.crash ??= `${err?.name}: ${err?.message}`;
    log(err?.stack ?? String(err));
    stopFor(`a crash: ${report.crash}`, 1);
  };
  for (const signal of Object.keys(SIGNALS)) process.on(signal, onSignal);
  process.on('uncaughtException', onCrash);
  process.on('unhandledRejection', onCrash);

  let stageChecks = 0;
  const stage = (name) => {
    throwIfStopping();
    if (report.stages.length && stageChecks === 0) throw new CheckFailed(`the stage ${report.stages[report.stages.length - 1].name} made no check`);
    stageChecks = 0;
    report.stages.push({ name, atSeconds: Math.round((Date.now() - started) / 1000) });
    log(`[round] ${name}`);
  };
  const expect = (...lists) => {
    for (const c of lists.flat()) {
      report.checks.push(c);
      stageChecks += 1;
      if (!c.ok) throw new CheckFailed(`${c.name}: ${c.detail}`);
    }
  };
  const one = (name, ok, detail = '') => expect([{ name, ok: Boolean(ok), detail: String(detail) }]);
  const track = (svc) => {
    const pid = svc?.pid ?? svc?.child?.pid;
    if (pid) report.pids.push({ name: svc.name, pid });
    return svc;
  };
  /**
   * A step that starts something: awaited to its end whatever happens, because it may be creating something,
   * then its closer, and only then the flag. So nothing it made is ever without a closer.
   */
  const owned = async (starting, closerOf) => {
    const started_ = await starting;
    closers.push(() => closerOf(started_));
    throwIfStopping();
    return started_;
  };
  /** A transaction's receipt: only waited on, and a provider that was closed never answers. */
  const mined = (sent) => unlessStopped(Promise.resolve(sent).then((tx) => tx.wait()));

  let h;
  let docker;
  let chain;
  let bridge;
  let server;
  let aiNode;
  const run = async () => {
    stage('prepare');
    installSiblings(log);
    const arbiter = arbiterCheckout(log);
    report.arbiter = { commit: arbiter.commit, pinned: arbiter.pinned };
    one('arbiter.pinned', arbiter.pinned || process.env.SA_E2E_ARBITER_UNPINNED === '1', arbiter.commit);
    compileContracts(log);
    const chromium = await browserReady(log);
    h = arbiterHarness(arbiter.dir);
    report.platform = h.platform;
    report.classPlatform = h.platform === CLASS_PLATFORM;
    if (requireClassPlatform && !report.classPlatform) throw new CheckFailed(`this host runs ${h.platform}, and SA_E2E_REQUIRE_CLASS_PLATFORM=1 refuses the local report substitution`);
    const dockerSettings = h.dockerHelpers.dockerTestConfig();
    docker = h.dockerHelpers.dockerFor(dockerSettings);
    const dockerInfo = await h.runText(docker, ['info', '--format', '{{.ServerVersion}}'], { timeoutMs: 30000 });
    one('docker.reachable', dockerInfo.exitCode === 0, dockerInfo.exitCode === 0 ? dockerInfo.stdout.trim() : dockerInfo.stderr);
    sweep = async () => {
      // With every service stopped and the main flow back: what they could not stop for themselves. Every group this
      // run started, by its id, whether or not its leader is there; then what names the run, a builder step's group.
      const ownGroups = liveGroups().filter((pgid) => pgid !== report.survivor);
      const groups = await stopProcessGroups(ownGroups);
      report.stopped = await stopProcessesNaming([workDir, instance], { except: [logDir] });
      const named = report.stopped.containers;
      await removeRunContainers(h, docker, instance, named);
      // A docker CLI that was cut off can have a create on its way through the daemon: again, a moment later.
      if (groups.stopped.length || report.stopped.groups.length || report.stopped.singles.length) {
        await sleep(2000);
        await removeRunContainers(h, docker, instance, named);
      }
      await removeRunImages(h, docker, instance);
      report.leftovers = {
        ...await leftovers(h, docker, instance, named),
        groups: [...new Set([...liveGroups(), ...report.stopped.groups.filter(groupAlive)])],
      };
      fs.rmSync(dockerSettings.dockerConfigDir, { recursive: true, force: true });
    };
    log(`[round] instance ${instance}, platform ${h.platform}, ${report.classPlatform ? 'the runner\'s real entry point' : 'the A6a launcher in front of the runner (report built with the class platform named)'}`);
    const semgrep = await warmSemgrep(h, docker, { platform: h.platform });
    throwIfStopping();
    one('semgrep.warmed', semgrep.problem === null && semgrep.present === true, semgrep.problem ?? `${semgrep.image}, ${semgrep.platform}`);

    stage('start');
    chain = await owned(startChain({ logDir }), (c) => c.close());
    track(chain.node);
    if (breakName === 'crash-in-start') setTimeout(() => { throw new Error('a crash on purpose'); }, 0);
    if (breakName === 'signal-in-start') {
      const late = startLateContainer({ instance, seconds: Number(process.env.SA_E2E_LATE_SECONDS) || 5, dockerConfigDir: dockerSettings.dockerConfigDir });
      report.lateStep = { name: late.name, pid: late.pid };
      process.kill(process.pid, 'SIGTERM');
      await owned(late.done, (name) => h.runText(docker, ['rm', '--force', '--volumes', name], { timeoutMs: 60000 }));
    }
    await mined(chain.aggregator.setRequestGasCost(REQUEST_GAS_STAND_IN));
    // the harness's local IPFS, with a dispute's statement taken under its raw CID (node P54, statementIpfs.js)
    const ipfs = await owned(startIpfs(h).then(withStatements), (i) => i.close());
    const registry = await owned(startRegistryPair(h, docker, instance), (r) => r.remove());
    one('registry.up', Boolean(registry.host && registry.apiUrl), `${registry.host}, read at ${registry.apiUrl}`);

    const runnerToken = newRunnerToken();
    const stateDir = fs.mkdtempSync(path.join(workDir, 'runner-state-'));
    const runner = track(await owned(h.startCodeRunner({
      logDir,
      stateDir,
      token: runnerToken,
      platform: breakName === 'runner-start' ? 'linux/not-a-platform' : h.platform,
      allowlist: registry.host,
      classPlatform: report.classPlatform,
      instance,
    }), (r) => r.close()));
    // Two proxies, so what the EA sent and what the hunter's check sent are told apart.
    const runnerProxy = await owned(h.startRecordingProxy(runner.url), (p) => p.close());
    const hunterRunner = await owned(h.startRecordingProxy(runner.url), (p) => p.close());

    const panel = codeReview.CODE_STANDARD_PANEL.AI_NODES.map((n) => ({ provider: n.AI_PROVIDER, model: n.AI_MODEL, weight: n.WEIGHT }));
    // the listing's dispute archive carries the dispute panel: the valid claim's confirmation (erratum E9) asks it
    const disputePanel = codeReview.CODE_STANDARD_DISPUTE_PANEL.AI_NODES.map((n) => ({ provider: n.AI_PROVIDER, model: n.AI_MODEL, weight: n.WEIGHT }));
    const juror = (model, scores) => ({ scores: [...scores], justification: `Mock juror ${model}: the deposit over-credits.` });
    const script = {
      [panel[0].model]: juror(panel[0].model, JUROR_SCORES[0]),
      // the valid claim's K jobs, one call each, then the narrow claim's K, then the claim committed before the maker's
      // hold and the late claim filed on the listing on hold, which it answers as the first (the last entry repeats):
      // fixtures.js
      [panel[1].model]: [
        ...Array.from({ length: LISTING_JURY.K }, () => juror(panel[1].model, JUROR_SCORES[1])),
        ...Array.from({ length: LISTING_JURY.K }, () => juror(panel[1].model, NARROW_SCORES)),
        juror(panel[1].model, JUROR_SCORES[1]),
      ],
      [JUSTIFIER.model]: { reply: 'Mock justification: the panel finds the over-credit a HIGH.' },
    };
    // the dispute panel's other jurors answer as the claim panel's second: the confirmation's average is the claim's
    for (const n of disputePanel) script[n.model] ??= juror(n.model, JUROR_SCORES[1]);
    const callLog = path.join(logDir, 'provider-calls.jsonl');
    // Service tokens (verdikta-arbiter #210): the AI Node and the EA each refuse a caller without
    // their own; one for each, never the same. An arbiter from before them ignores both.
    const aiToken = crypto.randomBytes(32).toString('hex');
    const eaToken = crypto.randomBytes(32).toString('hex');
    aiNode = track(await owned(h.startAiNode({ logDir, callLog, script, justifierModel: `${JUSTIFIER.provider}:${JUSTIFIER.model}`, aiToken }), (a) => a.close()));
    const aiProxy = await owned(h.startRecordingProxy(aiNode.url), (p) => p.close());
    const providerCalls = () => (fs.existsSync(callLog) ? fs.readFileSync(callLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

    const maker = chain.accounts.maker;
    const repository = makeRepository({ workDir, maker: maker.address });
    const dockerConfig = cleanDockerConfig(workDir);
    server = track(await owned(startServer({ workDir, logDir, chain, ipfs, registry, runnerProxyUrl: runnerProxy.url, runnerToken, platform: h.platform, repository, dockerConfig, instance }), (v) => v.close()));
    const client = track(await owned(startClient({ workDir, logDir, chain, ipfs, serverUrl: server.url }), (c) => c.close()));
    one('client.up', (await fetch(`${client.url}/`)).ok, client.url);
    one('client.apiProxied', (await fetch(`${client.url}/api/status`)).ok, 'the client reaches the server under /api');
    log('[round] services up');
    if (breakName === 'leader-dies') {
      // The leader alone: next dev's next-server stays in its group, still answering, and nothing names the run.
      const leader = aiNode.child.pid;
      process.kill(leader, 'SIGKILL');
      await waitUntil('the leader to die', async () => aiNode.exited() !== null, { timeoutMs: 15000 });
      await sleep(500);
      one('break.groupOutlivesItsLeader', groupAlive(leader), `group ${leader} ${groupAlive(leader) ? 'still has members' : 'is gone with its leader'}`);
      throw new CheckFailed('leader-dies: ended here on purpose, as any failure ends a round');
    }
    if (breakName === 'group-survives') {
      // Every check so far has passed and the main flow ends: only what is left can fail this run.
      report.survivor = startSurvivor().pid;
      return;
    }

    const settleOutcome = async (fn, what, timeoutMs = CHAIN_WAIT_MS) => waitUntil(what, fn, { timeoutMs, everyMs: 300, proc: server });

    // ---------------------------------------------------------------- the project's proof and the listing
    stage('list');
    // Node P54: the maker's whole life goes through the tool, with no browser: its listing folders, under one folder,
    // whose disclosure key the tool makes and keeps, and each of its calls, from the request to the withdrawal.
    const makerTool = createMakerTool({ chain, ipfs, siteUrl: server.url, log });
    const listingsDir = path.join(workDir, 'listings');
    const firstDir = path.join(listingsDir, 'first');
    const stateIn = (dir, name) => JSON.parse(fs.readFileSync(path.join(dir, '.verdikta-listing', name), 'utf8'));
    const makerDone = (name, r, ok = true) => one(`maker.${name}`, r.code === 0 && ok, `exit ${r.code}: ${r.stderr.slice(0, 400)}`);
    const keygen = await makerTool('maker', 'keygen', firstDir);
    makerDone('keygen', keygen, /^age1/.test(keygen.json?.recipient ?? ''));
    const disclosure = { recipient: keygen.json.recipient };
    const draft = draftSpec({ repo: repository.url, baseCommit: repository.baseCommit, disclosureKey: disclosure.recipient });
    fs.writeFileSync(path.join(firstDir, 'code_review.json'), `${JSON.stringify(draft, null, 2)}\n`);
    // signal-in-build: the site says the builder is at work (its status is set as the builder is called), and on the
    // second look, a second after the first, the builder's own process is surely there
    let looksAtBuilding = 0;
    const follow = async (id) => waitUntil('waiting for the listing', async () => {
      const { json } = await server.get(`/api/listings/${id}`);
      if (breakName === 'signal-in-build' && json.status === 'building' && (looksAtBuilding += 1) === 2) process.kill(process.pid, 'SIGTERM');
      if (breakName === 'signal-in-scan' && json.status === 'scanning') process.kill(process.pid, 'SIGTERM');
      return ['ready', 'refused', 'error'].includes(json.status) ? json : null;
    }, { timeoutMs: LISTING_TIMEOUT_MS, everyMs: 1000, proc: server });

    // A refused request, through the tool too (node P54): a folder of its own, outside the folder of listings, whose
    // draft the tool sends as it is and whose refusal it reports by the site's code, saving no request.
    // The folder's draft is the first listing's, with the folder's own key (draftSpec puts it in stake.disclosureKey,
    // which the tool holds to the folder's key before it asks the site) and what `change` makes of it.
    const refusedRequest = async (name, runTool, change = (spec) => spec) => {
      const dir = path.join(workDir, 'refused', name);
      const key = await runTool('maker', 'keygen', dir);
      if (key.code !== 0) throw new Error(`maker keygen for ${name}: exit ${key.code}: ${key.stderr.slice(0, 300)}`);
      const spec = change(draftSpec({ repo: repository.url, baseCommit: repository.baseCommit, disclosureKey: key.json.recipient }));
      fs.writeFileSync(path.join(dir, 'code_review.json'), `${JSON.stringify(spec, null, 2)}\n`);
      const r = await runTool('maker', 'request', dir, '--yes', '--wait');
      const site = r.json?.id ? (await server.get(`/api/listings/${r.json.id}`)).json : null;
      // a refusal leaves no request saved: no state.json, or one with no request in it
      const statePath = path.join(dir, '.verdikta-listing', 'state.json');
      return { r, site, saved: fs.existsSync(statePath) ? (stateIn(dir, 'state.json').request ?? null) : null };
    };
    // Q34: another wallet's tool names that wallet as the maker: the repository's file says otherwise, nothing is built.
    const other = chain.accounts.other;
    const otherTool = createMakerTool({ chain, ipfs, siteUrl: server.url, log, key: chain.keys.other });
    const refused = await refusedRequest('another-wallet', otherTool);
    one('listing.proofRefusesAnotherWallet', refused.r.code === 1 && refused.r.json?.status === 'refused' && refused.r.json.code === 'PROOF_NAMES_ANOTHER_ADDRESS' && refused.r.json.maker === other.address && refused.site?.refusal?.code === 'PROOF_NAMES_ANOTHER_ADDRESS' && refused.saved === null, `exit ${refused.r.code}: ${JSON.stringify(refused.r.json ?? refused.r.stderr.slice(0, 300))}`);

    // Q31, on the site's whole path: a command a claim's runner refuses is refused here by the same code, and nothing is built.
    const shell = await refusedRequest('shell-prefix', makerTool, (spec) => ({ ...spec, commands: { ...spec.commands, build: 'true; forge build' } }));
    one('listing.shellPrefixRefused', shell.r.code === 1 && shell.r.json?.status === 'refused' && shell.r.json.code === 'COMMAND_NOT_ALLOWED' && shell.site?.validationReport?.refusals?.[0]?.code === 'COMMAND_NOT_ALLOWED' && shell.site.validationReport.steps?.length === 1 && shell.saved === null, `exit ${shell.r.code}: ${JSON.stringify(shell.r.json ?? shell.r.stderr.slice(0, 300)).slice(0, 400)}`);

    // the tool signs in with the maker's wallet and sends the folder's draft; the round follows the build on the site
    // as before; and the tool, run again, reads the ready answer and the baseline scan into the folder
    const firstAsked = await makerTool('maker', 'request', firstDir, '--yes');
    const requestId = stateIn(firstDir, 'state.json').request?.id;
    one('listing.accepted', [0, 4].includes(firstAsked.code) && /^[0-9a-f]{32}$/.test(requestId ?? ''), `exit ${firstAsked.code}: ${firstAsked.stderr.slice(0, 400)}`);
    const view = await follow(requestId);
    const requested = await makerTool('maker', 'request', firstDir, '--yes');
    makerDone('request.ready', requested, requested.json?.status === 'ready' && requested.json.listMatches === true && JSON.stringify(stateIn(firstDir, 'list.json')) === JSON.stringify(view.list));
    one('listing.ready', view.status === 'ready', JSON.stringify({ status: view.status, error: view.error, refusal: view.refusal, refusals: view.validationReport?.refusals }));
    const validation = view.validationReport;
    one('listing.commandsAskedFirst', validation.commands?.canary === 'COMMAND_NOT_ALLOWED' && validation.commands.issues?.length === 0 && validation.steps[0]?.name === 'spec', JSON.stringify(validation.commands ?? null));
    const stepNames = validation.steps.filter((s) => s.status === 'ok').map((s) => s.name);
    one('listing.realBuilder', ['spec', 'control', 'fetch', 'build', 'size', 'push', 'registry', 'listingCheck', 'finalSpec'].every((s) => stepNames.includes(s)), stepNames.join(', '));
    const checkAnswer = runnerProxy.post('/v1/listing-checks').find((c) => c.status === 200)?.response;
    one('listing.onTheRunner', checkAnswer?.listing?.status === 'accepted', `the runner's listing check: ${checkAnswer?.listing?.status}, on ${checkAnswer?.runner?.platform}`);
    one('listing.officialCompiler', (checkAnswer?.listing?.compilers?.checked ?? []).some((c) => c.release === '0.8.31'), JSON.stringify(checkAnswer?.listing?.compilers?.checked ?? null));
    one('listing.imageByDigest', validation.image.ref.startsWith(`${registry.host}/${instance}/env@sha256:`), validation.image.ref);
    one('listing.devTrustExplicit', view.trust === 'dev' && view.devTrust?.dev === true && view.devTrust.keys.length === 1, `trust ${view.trust}`);
    const devKey = view.devTrust.keys[0].publicKey;

    // The bytes the chain will point at are the listing flow's, byte for byte, and hold only under dev trust.
    const archive = (cid) => ipfs.get(cid);
    const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
    one('listing.archiveBytes', sha256(archive(view.list.listingCid)) === view.archives.listing.sha256 && sha256(archive(view.list.disputeCid)) === view.archives.dispute.sha256, 'both archives on the local IPFS hash to what the listing flow reported');
    const { readSignedListing } = await import(path.join(APP_DIR, 'shared', 'src', 'builderSignature.js'));
    one('listing.notProductionTrust', readSignedListing(archive(view.list.listingCid), { codeReview }).signed === false && readSignedListing(archive(view.list.listingCid), { codeReview, devKeys: view.devTrust.keys }).signed === true, 'the attestation verifies under this run\'s dev key and under no production key');

    // The baseline scan: the maker's, through the wallet.
    one('scan.done', view.scan?.status === 'done', JSON.stringify(view.scan));
    const scanAnswer = stateIn(firstDir, 'scan.json');
    one('scan.makerReads', requested.json?.scan === 'saved' && scanAnswer.status === 'done' && Boolean(scanAnswer.scan), `the tool's scan ${requested.json?.scan}, ${scanAnswer.status}`);

    const sa = chain.sa;
    const parsedLogs = (receipt) => receipt.logs.map((l) => { try { return sa.interface.parseLog(l); } catch { return null; } }).filter(Boolean);
    // list() and the opening fund(), each once, through the tool's send-once rule
    const opened = await makerTool('maker', 'open', firstDir, '--escrow-wei', String(ESCROW_WEI), '--yes', '--wait');
    makerDone('open', opened, opened.json?.status === 'opened' && /^0x[0-9a-f]{64}$/.test(opened.json.fundTx ?? ''));
    const listingId = BigInt(opened.json.listingId);
    const listed = (await sa.queryFilter(sa.filters.Listed(listingId), chain.fromBlock))[0];
    const artifactHash = listed.args.artifactHash;
    one('list.artifactHash', artifactHash === view.artifactHash && listed.args.maker === maker.address, artifactHash);

    stage('fund');
    const listingNow = await sa.getListing(listingId);
    one('fund.opened', Number(listingNow.state) === 1 && listingNow.escrowWei === ESCROW_WEI, `state ${listingNow.state}, escrow ${listingNow.escrowWei}`);
    const inFeed = await settleOutcome(async () => {
      const { json } = await server.get('/api/feed');
      return json.listings?.find((l) => l.listingId === String(listingId)) ? json : null;
    }, 'waiting for the feed to count the listing');
    one('feed.counted', inFeed.notCounted.length === 0, `${inFeed.listings.length} counted, ${inFeed.notCounted.length} not`);

    // The EA starts now, with the key the listing was signed by: dev trust is one explicit key.
    const adapter = track(await owned(h.startAdapter({ logDir, aiNodeUrl: aiProxy.url, aiToken, eaToken, runnerUrl: runnerProxy.url, runnerToken, ipfsUrl: ipfs.url, pinKey: ipfs.pinKey, devKey, operator: OPERATOR }), (a) => a.close()));
    one('ea.devTrust', adapter.health.codeReview.trust === 'dev' && adapter.health.codeReview.devKeyCount === 1 && adapter.health.codeReview.chainId === 31337, JSON.stringify(adapter.health.codeReview));
    bridge = createBridge({
      mock: chain.aggregator,
      evaluate: evaluateOver(adapter.url, { token: eaToken }),
      operator: OPERATOR,
      requestedClass: codeReview.CODE_CLASSES['code-standard'].classId,
      config: REAL_CONFIG,
      log,
    });
    closers.push(async () => { report.cancelledJobs = await bridge.stop(); });
    await bridge.start(chain.fromBlock);
    const probeFee = 10n ** 14n;
    one('mock.realFee', (await chain.aggregator.maxTotalFee(probeFee, 0n, false, LISTING_JURY.K, LISTING_JURY.P)) === AggregatorRound.required(probeFee, { K: LISTING_JURY.K, P: LISTING_JURY.P }), 'maxTotalFee = fee x (K + K x bonusFactor / 10) + fee x (draw + promote rewards), for the listing\'s K and P');

    // The builder pushed from this daemon: off it, or no run ever pulls. From here on the only copy
    // is in the registry, as on an arbiter's host. (The builder removes its own tag; the listing check's
    // reference goes too, and this says so whichever of them left what.)
    await removeRunImages(h, docker, instance);
    const onTheDaemon = (await leftovers(h, docker, instance)).images;
    one('image.offTheDaemon', onTheDaemon.length === 0, onTheDaemon.join(', ') || 'only in the registry');
    const tool = createTool({ chain, ipfs, runnerUrl: hunterRunner.url, runnerToken, devKey, log });
    const hunter = chain.accounts.hunter;
    const provider = chain.provider;
    const balance = (who) => provider.getBalance(who.address);
    // A balance as of a transaction's block: what the keeper does next, however soon, is not in it.
    const balanceAfterTx = async (who, hash) => provider.getBalance(who.address, (await provider.getTransactionReceipt(hash)).blockNumber);
    const claimStateOf = async (id) => CLAIM_STATES[Number(await sa.claimState(id))];
    const stateIs = (id, ...states) => settleOutcome(async () => {
      if (bridge.failure()) throw bridge.failure();
      return states.includes(await claimStateOf(id));
    }, `waiting for claim ${id} to be ${states.join(' or ')}`);
    const eventOf = async (name, id) => {
      const events = await sa.queryFilter(sa.filters[name](id), chain.fromBlock);
      return events;
    };
    const senderOf = async (event) => (event ? (await provider.getTransaction(event.transactionHash)).from : null);
    const uploadsOf = (list) => String(list).split(',').map((cid) => {
      const bytes = ipfs.get(cid);
      return bytes ? JSON.parse(bytes.toString('utf8')) : null;
    });
    const { readExecutionEvidence } = await import(path.join(APP_DIR, 'tool', 'src', 'index.js'));
    const toolDone = (name, r) => one(`tool.${name}`, r.code === 0, `exit ${r.code}: ${r.stderr.slice(0, 400)}`);
    /** The maker's release through the tool: the head of the listing's queue named as the chain has it now. */
    const makerRelease = async (id) => {
      const head = (await sa.getListing((await sa.getClaim(id)).listingId)).headClaim;
      const r = await makerTool('maker', 'release', firstDir, '--claim', String(id), '--expect-head', String(head), '--yes', '--wait');
      makerDone(`release.${id}`, r, r.json?.status === 'released');
      return r;
    };
    const counts = () => ({ runner: runnerProxy.post('/v1/runs').length, ai: aiProxy.post('/api/rank-and-justify').length, provider: providerCalls().length });
    const since = (before) => ({
      runnerCalls: runnerProxy.post('/v1/runs').slice(before.runner),
      aiCalls: aiProxy.post('/api/rank-and-justify').slice(before.ai),
      providerCalls: providerCalls().slice(before.provider),
    });
    // The whole addendum, strictly: a claim round's is the one line and nothing else (erratum E1).
    const parsedLine = (addendum) => {
      const parsed = codeReview.parseAddendum(String(addendum));
      return parsed.ok && parsed.dispute === null ? parsed.disclosure : null;
    };
    /** The claim's latest round, once every job of it has answered: what the checks read is the whole of it. */
    const roundOf = async (claimId) => {
      const events = await sa.queryFilter(sa.filters.EvaluationRequested(claimId), chain.fromBlock);
      const aggId = events[events.length - 1].args.requestId;
      await bridge.done(aggId);
      return bridge.quiet(aggId);
    };
    const recordView = async () => (await server.get(`/api/records/${artifactHash}`)).json;

    // ---------------------------------------------------------------- a claim the jury decides
    stage('valid: check and commit');
    const validDir = claimFolder(workDir, 'valid');
    const validCheck = await tool('check', validDir, '--listing', String(listingId));
    one('valid.check.passes', validCheck.code === 0 && validCheck.json?.forecast?.verdict === 'pass', `${validCheck.json?.forecast?.verdict}: ${JSON.stringify(validCheck.json?.forecast?.abstain ?? validCheck.stderr.slice(0, 300))}`);
    one('valid.check.platform', validCheck.json.forecast.runner.platform === h.platform, validCheck.json.forecast.runner.platform);
    const runsBeforeCommit = runnerProxy.post('/v1/runs').length;
    const validCommit = await tool('commit', validDir, '--listing', String(listingId), '--yes');
    toolDone('commit', validCommit);
    const validId = BigInt(validCommit.json.claimId);
    const onChain = await sa.getClaim(validId);
    one('valid.commit.hashes', onChain.archiveHash === validCommit.json.archiveSha256 && onChain.ciphertextSha256 === validCommit.json.ciphertextSha256, onChain.archiveHash);
    one('valid.commit.disclosed', onChain.disclosedAt !== 0n && onChain.ciphertextCid === validCommit.json.ciphertextCid, onChain.ciphertextCid);

    // The maker reads the proof first: the ciphertext is theirs to decrypt, nothing readable is public.
    const ciphertext = ipfs.get(onChain.ciphertextCid);
    one('valid.disclosure.ciphertextOnIpfs', `0x${sha256(ciphertext)}` === onChain.ciphertextSha256, onChain.ciphertextCid);
    // what is due says so, and the maker's tool reads the proof into the listing folder alone, printing none of it
    const dueToRead = await makerTool('maker', 'due', listingsDir);
    one('maker.due.read', dueToRead.code === 6 && dueToRead.json?.folders?.[0]?.claims?.some((c) => c.claimId === String(validId) && c.due.some((x) => x.action === 'read')), `exit ${dueToRead.code}: ${JSON.stringify(dueToRead.json?.folders?.[0]?.claims ?? dueToRead.stderr).slice(0, 400)}`);
    const proofRead = await makerTool('maker', 'read', firstDir, '--claim', String(validId));
    const plaintext = fs.readFileSync(path.join(firstDir, '.verdikta-listing', `claim-${validId}-archive.zip`));
    one('valid.disclosure.makerDecrypts', proofRead.code === 0 && proofRead.json?.verdict === 'match' && `0x${sha256(plaintext)}` === onChain.archiveHash, `the tool's read: ${proofRead.json?.verdict}; the archive it kept hashes to the commitment`);
    one('maker.read.printsNoProof', ![proofRead.stdout, proofRead.stderr].some((t) => t.includes(POC_MARKER) || t.includes(REPORT_MARKER)) && fs.readFileSync(path.join(firstDir, '.verdikta-listing', `claim-${validId}-report.md`), 'utf8').includes(REPORT_MARKER), 'the report is in the folder, and on neither stream');
    one('valid.disclosure.notReadable', !ciphertext.includes(POC_MARKER) && !ciphertext.includes(REPORT_MARKER), 'the pinned bytes hold neither the proof nor the report');
    one('valid.embargo.noArbiterYet', runnerProxy.post('/v1/runs').length === runsBeforeCommit && aiProxy.post('/api/rank-and-justify').length === 0 && bridge.rounds.size === 0, 'no arbiter has seen it');

    // Embargo: the tool refuses before the fix window ends; the chain would too.
    const early = await tool('reveal', validDir);
    one('valid.embargo.revealRefused', early.code !== 0 && /NOT_REVEALABLE_YET/.test(early.stderr), `exit ${early.code}: ${early.stderr.slice(0, 200)}`);
    const pinnedBeforeReveal = [...ipfs.pins];

    // A second claim commits behind it: commit order (D5).
    stage('gate: check and commit behind the first');
    const gateDir = claimFolder(workDir, 'gate');
    const gateCheck = await tool('check', gateDir, '--listing', String(listingId));
    const forecastGate = gateCheck.json?.forecast?.gates?.find((g) => g.name === 'testPathsOnly');
    one('gate.check.forecast', gateCheck.code === 1 && gateCheck.json?.forecast?.verdict === 'fail' && forecastGate?.status === 'fail' && gateCheck.json.forecast.settlesAs?.outcome === 'INVALID', `${gateCheck.json?.forecast?.verdict}, testPathsOnly ${forecastGate?.status}, settles as ${gateCheck.json?.forecast?.settlesAs?.outcome}`);
    const gateCommit = await tool('commit', gateDir, '--listing', String(listingId), '--yes');
    toolDone('commit', gateCommit);
    const gateId = BigInt(gateCommit.json.claimId);
    await makerRelease(gateId);
    const outOfOrder = await tool('reveal', gateDir);
    one('gate.order.waitsItsTurn', outOfOrder.code !== 0 && /OUT_OF_ORDER/.test(outOfOrder.stderr), `exit ${outOfOrder.code}: ${outOfOrder.stderr.slice(0, 200)}`);

    // ---------------------------------------------------------------- back to the first: release, reveal, judge, settle
    stage('valid: release and reveal');
    await makerRelease(validId);
    one('valid.release.released', (await eventOf('Released', validId)).length === 1, 'Released on the chain');
    if (breakName === 'valid-claim-abstains') {
      log('[round] break: the AI Node goes down, so the jury cannot be reached');
      await aiNode.close();
    }
    const validReveal = await tool('reveal', validDir, '--yes');
    toolDone('reveal', validReveal);
    const hunterAfterReveal = await balanceAfterTx(hunter, validReveal.json.tx);
    const makerBeforeJudge = await balanceAfterTx(maker, validReveal.json.tx);
    const before1 = { runner: runsBeforeCommit, ai: 0, provider: 0 };
    const validRound = await roundOf(validId);
    const validClaim = await sa.getClaim(validId);
    one('valid.plaintext.pinnedOnlyAtReveal', !pinnedBeforeReveal.includes(validClaim.bcid) && ipfs.pins.includes(validClaim.bcid) && pinnedBeforeReveal.includes(validClaim.ciphertextCid), `${pinnedBeforeReveal.length} pins before the reveal: the ciphertext among them, the archive not`);
    expect(requestChecks('valid', validRound, {
      listingCid: view.list.listingCid,
      bcid: validClaim.bcid,
      requestedClass: codeReview.CODE_CLASSES['code-standard'].classId,
      oracle: view.list.params.oracle,
      disclosure: { parsed: parsedLine(validRound.addendum), archiveSha256: validClaim.archiveHash, ciphertextSha256: validClaim.ciphertextSha256, ciphertextCid: validClaim.ciphertextCid },
    }));
    expect(servedRoundChecks('valid', validRound, { vector: JURY_AVERAGE }));

    stage('valid: judge');
    const validPath = since(before1);
    const validAnswer = validPath.runnerCalls[0]?.response;
    expect(juryPathChecks('valid', {
      ...validPath,
      panel,
      justifier: JUSTIFIER,
      disclosureKeys: [parsedLine(validRound.addendum)?.contentKey, parsedLine(validRound.addendum)?.ephemeralKey].filter(Boolean),
      markers: [REPORT_MARKER, POC_MARKER],
      average: JURY_AVERAGE,
      maxTokens: codeReview.CODE_CLASSES['code-standard'].envelope.jurorOutputTokens,
      report: { classPlatform: report.classPlatform, classPlatformName: CLASS_PLATFORM },
      jury: LISTING_JURY,
    }));
    // Node P20: this listing names no documents, so its pack has no documents tier and every rank is what it was.
    expect(noDocumentsTierChecks('valid', validAnswer?.contextPack));
    // A6a's own checks on what the EA sent the AI Node and on the report's gates, for every job.
    one('valid.report.everyGatePassed', h.gatesPassed(validAnswer?.report).ok, h.gatesPassed(validAnswer?.report).detail);
    validPath.aiCalls.forEach((call, i) => {
      for (const c of h.aiRequestChecks(call, { pack: validAnswer?.contextPack, reportSha256: validAnswer?.reportSha256, deadlineLimitMs: EA_DEADLINE_LIMIT_MS, validate: codeReview.validateCodeReviewRequest })) one(`valid.job${i}.${c.name}`, c.ok, c.detail);
    });
    const validWatch = await tool('status', validDir, '--wait', '--max-wait-ms', String(CHAIN_WAIT_MS));
    one('tool.statusWait', validWatch.code === 0 && ['Judged', 'Revealed'].includes(validWatch.json?.state), `exit ${validWatch.code}, ${validWatch.json?.state}`);
    await stateIs(validId, 'Judged');
    const judgedEvent = (await eventOf('Judged', validId))[0];
    one('valid.judged.outcome', OUTCOMES[Number(judgedEvent.args.outcome)] === 'HIGH', OUTCOMES[Number(judgedEvent.args.outcome)]);
    const uploaded = uploadsOf(judgedEvent.args.justificationCid);
    const judgedStatus = await tool('status', validDir);
    expect(evidenceChecks('valid', {
      uploads: uploaded,
      evidences: uploaded.map((u) => readExecutionEvidence(u?.justification)),
      settlement: 'jury',
      source: 'code-review-jury',
      reportSha256: validAnswer.reportSha256,
      expectedCount: LISTING_JURY.P,
    }));
    one('valid.status.evidence', judgedStatus.json?.evidence?.settlement === 'jury', JSON.stringify(judgedStatus.json?.evidence));
    one('valid.refund.atFinalize', (await eventOf('LeftoverRefunded', validId))[0]?.args.amountWei === validRound.required - validRound.spent, `${(await eventOf('LeftoverRefunded', validId))[0]?.args.amountWei}`);

    stage('valid: dispute window, then settle');
    // Erratum E9 (node P18): the HIGH award is above the listing's size, so it waits for the dispute panel
    const [confirmOpensAt, confirmDeadline] = await sa.confirmWindow(validId);
    one('valid.confirm.awaits', confirmDeadline > 0n && (await sa.settleableAt(validId)) === confirmDeadline && confirmDeadline - confirmOpensAt === BigInt(WINDOWS.reveal), `confirm from ${confirmOpensAt} until ${confirmDeadline}; settleable at ${await sa.settleableAt(validId)}`);
    const keeperRunsBefore = (await server.get('/api/status')).json.keeper?.lastRun?.at ?? 0;
    await settleOutcome(async () => ((await server.get('/api/status')).json.keeper?.lastRun?.at ?? 0) > keeperRunsBefore + 1000, 'waiting for keeper cycles');
    one('valid.settle.waitsDisputeWindow', (await claimStateOf(validId)) === 'Judged' && (await eventOf('ConfirmationRequested', validId)).length === 0, 'the keeper leaves a valid verdict alone inside the dispute window, and starts no confirmation in it');
    const escrowBeforeConfirm = (await sa.getListing(listingId)).escrowWei;
    await chain.advance(WINDOWS.dispute + 1);
    // the keeper starts the confirmation, the listing's escrow paying it
    const confirmEvent = await settleOutcome(async () => (await eventOf('ConfirmationRequested', validId))[0] ?? null, 'waiting for the keeper to call confirm');
    one('valid.confirm.byKeeper', (await senderOf(confirmEvent)) === chain.accounts.keeper.address, `confirm from ${await senderOf(confirmEvent)}`);
    const confirmRound = await bridge.quiet(confirmEvent.args.requestId);
    one('valid.confirm.request.disputeArchive', confirmRound.cids[0] === view.list.disputeCid && confirmRound.cids[1] === validClaim.bcid && confirmRound.cids.length === 2, JSON.stringify(confirmRound.cids));
    one('valid.confirm.request.noDisputeLine', parsedLine(confirmRound.addendum) !== null && JSON.stringify(parsedLine(confirmRound.addendum)) === JSON.stringify(parsedLine(validRound.addendum)), `the claim's E1 line alone: ${String(confirmRound.addendum).slice(0, 120)}`);
    const escrowAtConfirm = (await sa.getListing(listingId, { blockTag: confirmEvent.blockNumber })).escrowWei;
    one('valid.confirm.escrowPaid', confirmEvent.args.prepayWei === confirmRound.required && escrowAtConfirm === escrowBeforeConfirm - confirmEvent.args.prepayWei, `prepay ${confirmEvent.args.prepayWei}, the live fee ${confirmRound.required}; escrow ${escrowBeforeConfirm} -> ${escrowAtConfirm}`);
    await stateIs(validId, 'Settled');
    const confirmJudged = (await eventOf('DisputeJudged', validId))[0];
    one('valid.confirm.held', DISPUTE_RESULTS[Number(confirmJudged?.args.result)] === 'Held' && OUTCOMES[Number(confirmJudged?.args.outcome)] === 'HIGH' && DISPUTE_KINDS[Number((await sa.getClaim(validId)).disputeKind)] === 'Confirmation', `${DISPUTE_RESULTS[Number(confirmJudged?.args.result)]}: ${OUTCOMES[Number(confirmJudged?.args.outcome)]}`);
    one('valid.confirm.keeperFinalized', (await senderOf(confirmJudged)) === chain.accounts.keeper.address, `the second finalize from ${await senderOf(confirmJudged)}`);
    const settledValid = (await eventOf('Settled', validId))[0];
    one('valid.confirm.settledAfter', settledValid.blockNumber >= confirmJudged.blockNumber && (await provider.getBlock(settledValid.blockNumber)).timestamp < Number(confirmDeadline), `settled at block ${settledValid.blockNumber}, the panel's verdict at ${confirmJudged.blockNumber}, before the deadline`);
    // what the round spent of the escrow: its prepay less what came back as a top-up
    const confirmRefund = (await eventOf('ConfirmationRefunded', validId))[0];
    const confirmSpent = confirmEvent.args.prepayWei - (confirmRefund ? confirmRefund.args.toOwedWei + confirmRefund.args.toEscrowWei + confirmRefund.args.toMakerWei : 0n);
    const hunterAfterSettle = await balance(hunter);
    const validFinal = await sa.getClaim(validId);
    expect(settlementChecks('valid', {
      state: await claimStateOf(validId),
      outcome: OUTCOMES[Number(validFinal.outcome)],
      expectedOutcome: 'HIGH',
      finalizeFrom: await senderOf(judgedEvent),
      settleFrom: await senderOf(settledValid),
      keeper: chain.accounts.keeper.address,
      vector: validFinal.vector.map((v) => BigInt(v)),
      expectedVector: [...JURY_AVERAGE],
    }));
    expect(moneyChecks('valid', [
      { name: 'hunter', before: hunterAfterReveal, after: hunterAfterSettle, expected: AWARDS_WEI.HIGH + BOND_WEI + (validRound.required - validRound.spent) },
      { name: 'makerUntouched', before: makerBeforeJudge, after: await balance(maker), expected: 0n },
    ]));
    const hunterClaim = await tool('claim', validDir);
    toolDone('claim', hunterClaim);
    one('valid.tool.claimNothingDue', hunterClaim.json?.sent?.length === 0 && (await balance(hunter)) === hunterAfterSettle, `sent ${JSON.stringify(hunterClaim.json?.sent)}`);
    const recordAfterValid = await settleOutcome(async () => {
      const r = await recordView();
      return r.record?.history?.outcomes?.[4] === '1' ? r : null;
    }, 'waiting for the record to show the settled finding');
    expect(recordChecks('valid', recordAfterValid, {
      artifactHash,
      listingId,
      outcomes: [0, 0, 0, 0, 1, 0],
      claims: 2,
      released: 2,
      noVerdict: 0,
      findings: [{ claimId: String(validId), outcome: 'HIGH', paidWei: AWARDS_WEI.HIGH.toString(), owedWei: '0', bcid: validFinal.bcid }],
      escrowWei: ESCROW_WEI - AWARDS_WEI.HIGH - confirmSpent,
      bondWei: BOND_WEI,
      awards: [AWARDS_WEI.LOW, AWARDS_WEI.MEDIUM, AWARDS_WEI.HIGH, AWARDS_WEI.CRITICAL],
    }).filter((c) => !c.name.endsWith('.record.claims')));
    const confirmedHistory = recordAfterValid.record.history;
    one('valid.record.confirmations', confirmedHistory.confirmationRounds === '1' && confirmedHistory.confirmationsHeld === '1' && confirmedHistory.confirmationsNoVerdict === '0' && recordAfterValid.record.findings[0]?.disputeKind === 'Confirmation' && recordAfterValid.record.listings[0]?.confirmAboveWei === AWARDS_WEI.MEDIUM.toString(), `rounds ${confirmedHistory.confirmationRounds}, held ${confirmedHistory.confirmationsHeld}; the finding's round ${recordAfterValid.record.findings[0]?.disputeKind}`);
    one('valid.record.pendingIsTheNextClaim', recordAfterValid.record.history.claims === '2' && recordAfterValid.record.history.pending === '1', `claims ${recordAfterValid.record.history.claims}, pending ${recordAfterValid.record.history.pending}`);
    const badge = await fetch(`${server.url}/api/records/${artifactHash}/badge.svg`);
    one('valid.badge', badge.ok && recordAfterValid.badge?.state === 'finding', recordAfterValid.badge?.message);

    // ---------------------------------------------------------------- a claim the gates settle
    stage('gate: reveal, INVALID, the appeal window, the bond to the maker');
    const before2 = counts();
    const gateReveal = await tool('reveal', gateDir, '--yes');
    toolDone('reveal', gateReveal);
    const hunterAfterGateReveal = await balanceAfterTx(hunter, gateReveal.json.tx);
    const makerBeforeGate = await balanceAfterTx(maker, gateReveal.json.tx);
    const gateRound = await roundOf(gateId);
    const gateClaim = await sa.getClaim(gateId);
    expect(requestChecks('gate', gateRound, {
      listingCid: view.list.listingCid,
      bcid: gateClaim.bcid,
      priorBcids: [validFinal.bcid],
      requestedClass: codeReview.CODE_CLASSES['code-standard'].classId,
      oracle: view.list.params.oracle,
      disclosure: { parsed: parsedLine(gateRound.addendum), archiveSha256: gateClaim.archiveHash, ciphertextSha256: gateClaim.ciphertextSha256, ciphertextCid: gateClaim.ciphertextCid },
    }));
    expect(servedRoundChecks('gate', gateRound, { vector: INVALID_VECTOR }));
    expect(gateSettledChecks('gate', { ...since(before2), gate: 'testPathsOnly', jury: LISTING_JURY }));
    // A claim round's INVALID waits out its appeal window, the dispute window, before anyone but its hunter
    // may settle it (erratum E7, node P16): the keeper leaves it alone until then. The hunter does not appeal
    // here (the tool's appeal is node P18's).
    await stateIs(gateId, 'Judged');
    const gateKeeperRunsBefore = (await server.get('/api/status')).json.keeper?.lastRun?.at ?? 0;
    await settleOutcome(async () => ((await server.get('/api/status')).json.keeper?.lastRun?.at ?? 0) > gateKeeperRunsBefore + 1000, 'waiting for keeper cycles');
    one('gate.settle.waitsAppealWindow', (await claimStateOf(gateId)) === 'Judged', 'the keeper leaves a claim round\'s INVALID alone inside its appeal window');
    await chain.advance(WINDOWS.dispute + 1);
    await stateIs(gateId, 'Settled');
    const gateJudged = (await eventOf('Judged', gateId))[0];
    const gateSettled = (await eventOf('Settled', gateId))[0];
    const gateFinal = await sa.getClaim(gateId);
    const gateUploads = uploadsOf(gateJudged.args.justificationCid);
    expect(evidenceChecks('gate', { uploads: gateUploads, evidences: gateUploads.map((u) => readExecutionEvidence(u?.justification)), settlement: 'INVALID (testPathsOnly)', source: 'code-review-runner', expectedCount: LISTING_JURY.P }));
    expect(settlementChecks('gate', {
      state: await claimStateOf(gateId),
      outcome: OUTCOMES[Number(gateFinal.outcome)],
      expectedOutcome: 'INVALID',
      finalizeFrom: await senderOf(gateJudged),
      settleFrom: await senderOf(gateSettled),
      keeper: chain.accounts.keeper.address,
      vector: gateFinal.vector.map((v) => BigInt(v)),
      expectedVector: [...INVALID_VECTOR],
    }));
    const secondsToSettle = (await provider.getBlock(gateSettled.blockNumber)).timestamp - (await provider.getBlock(gateJudged.blockNumber)).timestamp;
    one('gate.settled.afterAppealWindow', secondsToSettle >= WINDOWS.dispute, `${secondsToSettle} s on the chain's clock after the verdict: a claim round's INVALID waits out the ${WINDOWS.dispute} s appeal window`);
    expect(moneyChecks('gate', [
      { name: 'bondToMaker', before: makerBeforeGate, after: await balance(maker), expected: BOND_WEI },
      { name: 'hunter', before: hunterAfterGateReveal, after: await balance(hunter), expected: gateRound.required - gateRound.spent },
    ]));

    // ---------------------------------------------------------------- a claim a non-tamper integrity check settles
    stage('integrity: check, commit, release');
    const integrityDir = claimFolder(workDir, 'integrity');
    const integrityCheck = await tool('check', integrityDir, '--listing', String(listingId));
    one('integrity.check.forecast', integrityCheck.code === 1 && integrityCheck.json?.forecast?.verdict === 'fail' && integrityCheck.json.forecast.settlesAs?.outcome === 'DUPLICATE' && integrityCheck.json.forecast.settlesAs?.bond === 'returned', `${integrityCheck.json?.forecast?.verdict}, settles as ${integrityCheck.json?.forecast?.settlesAs?.outcome}, bond ${integrityCheck.json?.forecast?.settlesAs?.bond}: ${integrityCheck.stderr.slice(0, 200)}`);
    const integrityCommit = await tool('commit', integrityDir, '--listing', String(listingId), '--yes');
    toolDone('commit', integrityCommit);
    const integrityId = BigInt(integrityCommit.json.claimId);
    await makerRelease(integrityId);

    stage('integrity: reveal, DUPLICATE, the bond back');
    const beforeIntegrity = counts();
    const integrityReveal = await tool('reveal', integrityDir, '--yes');
    toolDone('reveal', integrityReveal);
    const hunterAfterIntegrityReveal = await balanceAfterTx(hunter, integrityReveal.json.tx);
    const makerBeforeIntegrity = await balanceAfterTx(maker, integrityReveal.json.tx);
    const integrityRound = await roundOf(integrityId);
    const integrityClaim = await sa.getClaim(integrityId);
    expect(requestChecks('integrity', integrityRound, {
      listingCid: view.list.listingCid,
      bcid: integrityClaim.bcid,
      priorBcids: [validFinal.bcid],
      requestedClass: codeReview.CODE_CLASSES['code-standard'].classId,
      oracle: view.list.params.oracle,
      disclosure: { parsed: parsedLine(integrityRound.addendum), archiveSha256: integrityClaim.archiveHash, ciphertextSha256: integrityClaim.ciphertextSha256, ciphertextCid: integrityClaim.ciphertextCid },
    }));
    expect(servedRoundChecks('integrity', integrityRound, { vector: DUPLICATE_VECTOR }));
    const integrityPath = since(beforeIntegrity);
    expect(integrityRunChecks('integrity', { ...integrityPath, failedCheck: INTEGRITY_CHECK, jury: LISTING_JURY }));
    await stateIs(integrityId, 'Settled');
    const integrityJudged = (await eventOf('Judged', integrityId))[0];
    const integritySettled = (await eventOf('Settled', integrityId))[0];
    const integrityFinal = await sa.getClaim(integrityId);
    // The real writer's bytes, read by the reader the record and the tool use: the first time they meet.
    const integrityUploads = uploadsOf(integrityJudged.args.justificationCid);
    const integrityEvidences = integrityUploads.map((u) => readExecutionEvidence(u?.justification));
    expect(evidenceChecks('integrity', { uploads: integrityUploads, evidences: integrityEvidences, settlement: 'DUPLICATE (integrity)', source: 'code-review-integrity', reportSha256: integrityPath.runnerCalls[0]?.response?.reportSha256 ?? null, expectedCount: LISTING_JURY.P }));
    one('integrity.evidence.failedChecks', integrityEvidences.every((e) => JSON.stringify(e?.integrityFailedChecks) === JSON.stringify([INTEGRITY_CHECK]) && e?.tamperFlags === 'none'), JSON.stringify(integrityEvidences.map((e) => [e?.integrityFailedChecks, e?.tamperFlags])));
    const integrityStatus = await tool('status', integrityDir);
    one('integrity.status.readsTheBlock', integrityStatus.json?.evidence?.settlement === 'DUPLICATE (integrity)' && integrityStatus.json.evidence.integrityFailedChecks?.includes(INTEGRITY_CHECK), JSON.stringify(integrityStatus.json?.evidence));
    expect(settlementChecks('integrity', {
      state: await claimStateOf(integrityId),
      outcome: OUTCOMES[Number(integrityFinal.outcome)],
      expectedOutcome: 'DUPLICATE',
      finalizeFrom: await senderOf(integrityJudged),
      settleFrom: await senderOf(integritySettled),
      keeper: chain.accounts.keeper.address,
      vector: integrityFinal.vector.map((v) => BigInt(v)),
      expectedVector: [...DUPLICATE_VECTOR],
    }));
    const secondsToSettleIntegrity = (await provider.getBlock(integritySettled.blockNumber)).timestamp - (await provider.getBlock(integrityJudged.blockNumber)).timestamp;
    one('integrity.settled.noDisputeWindow', secondsToSettleIntegrity < WINDOWS.dispute, `${secondsToSettleIntegrity} s on the chain's clock after the verdict: a DUPLICATE does not wait out the ${WINDOWS.dispute} s window`);
    expect(moneyChecks('integrity', [
      { name: 'bondBack', before: hunterAfterIntegrityReveal, after: await balance(hunter), expected: BOND_WEI + (integrityRound.required - integrityRound.spent) },
      { name: 'makerUntouched', before: makerBeforeIntegrity, after: await balance(maker), expected: 0n },
    ]));
    // The record reads the justifications beside the indexer, so it says this a moment after the chain does.
    const recordWithIntegrity = await settleOutcome(async () => {
      const r = await recordView();
      const read = r.integrity?.listings?.[String(listingId)];
      return read && read.failed + read.otherDuplicates === 1 && read.unread === 0 ? r : null;
    }, 'waiting for the record to read the claim\'s justifications');
    const { INTEGRITY_NOTE } = await import(path.join(APP_DIR, 'shared', 'src', 'executionEvidence.js'));
    expect(integrityRecordChecks('integrity', recordWithIntegrity, { listingId, failed: 1, checks: [{ check: INTEGRITY_CHECK, count: 1 }], note: INTEGRITY_NOTE }));

    // ---------------------------------------------------------------- a claim every arbiter abstains on (E6)
    stage('abstain: check, commit, reveal');
    const abstainDir = claimFolder(workDir, 'abstain');
    const abstainCheck = await tool('check', abstainDir, '--listing', String(listingId));
    one('abstain.check.forecast', abstainCheck.code === 1 && abstainCheck.json?.forecast?.verdict === 'abstain' && abstainCheck.json.forecast.abstain?.cause === 'step_timeout', `${abstainCheck.json?.forecast?.verdict}, ${abstainCheck.json?.forecast?.abstain?.cause}`);
    const abstainCommit = await tool('commit', abstainDir, '--listing', String(listingId), '--yes');
    toolDone('commit', abstainCommit);
    const abstainId = BigInt(abstainCommit.json.claimId);
    await makerRelease(abstainId);
    const before3 = counts();
    const pinsBeforeAbstain = ipfs.pins.length;
    const abstainReveal = await tool('reveal', abstainDir, '--yes');
    toolDone('reveal', abstainReveal);
    const hunterAfterAbstainReveal = await balanceAfterTx(hunter, abstainReveal.json.tx);
    const firstRound = await roundOf(abstainId);
    expect(abstainedRoundChecks('abstain.first', firstRound));
    expect(abstainRunChecks('abstain.first', { round: firstRound, ...since(before3), cause: 'step_timeout' }));

    stage('abstain: the round fails at the aggregator after its deadline (from the draw)');
    one('abstain.first.stillOpen', (await claimStateOf(abstainId)) === 'Revealed', 'an open round: nobody can finalize it yet');
    await chain.advance(RESPONSE_TIMEOUT_SECONDS + 1);
    await stateIs(abstainId, 'RoundFailed');
    const failed = await eventOf('EvaluationFailed', abstainId);
    one('abstain.first.failedBy', (await senderOf(failed[0])) === chain.accounts.keeper.address, 'the keeper finalized the failed round');
    const baseOnly = firstRound.required - firstRound.spent;
    expect(moneyChecks('abstain.first', [{ name: 'refundAtFinalize', before: hunterAfterAbstainReveal, after: await balance(hunter), expected: baseOnly }]));
    const failedStatus = await tool('status', abstainDir);
    one('abstain.status.saysRetrigger', failedStatus.json?.state === 'RoundFailed' && /--retrigger/.test(failedStatus.json?.next ?? ''), failedStatus.json?.next);

    stage('abstain: re-trigger, a fresh prepay, and it fails again');
    // it pays, so, as commit and appeal, it says what it costs and sends nothing without --yes (node P19)
    const unasked = await tool('reveal', abstainDir, '--retrigger');
    one('abstain.retrigger.asksYes', unasked.code === 3 && /--yes/.test(unasked.stderr) && /Re-trigger claim/.test(unasked.stderr) && (await claimStateOf(abstainId)) === 'RoundFailed', `exit ${unasked.code}: ${unasked.stderr.slice(0, 400)}`);
    const before4 = counts();
    const retrigger = await tool('reveal', abstainDir, '--retrigger', '--yes');
    toolDone('retrigger', retrigger);
    const afterRetrigger = await balanceAfterTx(hunter, retrigger.json.tx);
    const retriggerTx = await provider.getTransaction(retrigger.json.tx);
    const prepaid = (await sa.queryFilter(sa.filters.EvaluationRequested(abstainId), chain.fromBlock)).pop().args;
    one('abstain.retrigger.freshPrepay', retriggerTx.value === firstRound.required && prepaid.prepayWei === firstRound.required && (await chain.aggregator.getRoundInfo(prepaid.requestId)).received === firstRound.required, `sent ${retriggerTx.value}, the aggregator received ${(await chain.aggregator.getRoundInfo(prepaid.requestId)).received}, the live fee is ${firstRound.required}`);
    one('abstain.retrigger.isTheHuntersTx', retriggerTx.from === hunter.address, retriggerTx.from);
    await stateIs(abstainId, 'Revealed');
    const secondRound = await roundOf(abstainId);
    expect(abstainedRoundChecks('abstain.second', secondRound));
    expect(abstainRunChecks('abstain.second', { round: secondRound, ...since(before4), cause: 'step_timeout' }));
    await chain.advance(RESPONSE_TIMEOUT_SECONDS + 1);
    await stateIs(abstainId, 'RoundFailed');
    expect(moneyChecks('abstain.second', [{ name: 'refundAtFinalize', before: afterRetrigger, after: await balance(hunter), expected: secondRound.required - secondRound.spent }]));

    // E6 on v2: no round's jury answered (no commit at all; each round failed at the aggregator), so the bond
    // comes back (Expiry.RoundsUnanswered). Only a result that is no verdict forfeits it.
    stage('abstain: expiry, the bond back');
    const makerBeforeExpiry = await balance(maker);
    const hunterBeforeExpiry = await balance(hunter);
    const deadline = await sa.retriggerDeadline(abstainId);
    // The second failed round was waited out on the chain's clock (900 s from its draw since the aggregator's
    // minimum timeout), which can already be past this deadline: the clock only moves forward.
    await chain.advance(Math.max(1, Number(deadline) - await chain.latest() + 1));
    await stateIs(abstainId, 'Expired');
    one('abstain.keeper.expired', (await senderOf((await eventOf('Expired', abstainId))[0])) === chain.accounts.keeper.address, 'the keeper expired it, with SA_KEEPER_EXPIRE=on');
    expect(moneyChecks('abstain.expiry', [
      { name: 'makerGetsNothing', before: makerBeforeExpiry, after: await balance(maker), expected: 0n },
      { name: 'bondBack', before: hunterBeforeExpiry, after: await balance(hunter), expected: BOND_WEI },
    ]));

    // ---------------------------------------------------------------- the record
    stage('record');
    const abstainFinal = await sa.getClaim(abstainId);
    const finalView = await settleOutcome(async () => {
      const r = await recordView();
      return r.record?.history?.noVerdict === '1' && r.record?.history?.outcomes?.[0] === '1' ? r : null;
    }, 'waiting for the record to show all four claims');
    expect(abstainEndChecks('abstain', {
      state: await claimStateOf(abstainId),
      expiry: EXPIRIES[Number(abstainFinal.expiry)],
      judgedEvents: (await eventOf('Judged', abstainId)).length,
      settledEvents: (await eventOf('Settled', abstainId)).length,
      record: finalView.record,
      // the reveal pinned the claim itself, and the site keeps the claim's ciphertext and claim under their CIDs
      // (server/src/site/keepContent.js) whenever its indexer reaches them, which can be after the count above
      // was taken; the arbiters, nothing
      uploads: ipfs.pins.slice(pinsBeforeAbstain).filter((cid) => cid !== abstainFinal.bcid && cid !== abstainFinal.ciphertextCid),
    }));
    expect(recordChecks('final', finalView, {
      artifactHash,
      listingId,
      outcomes: [1, 1, 0, 0, 1, 0],
      claims: 4,
      released: 4,
      noVerdict: 1,
      findings: [{ claimId: String(validId), outcome: 'HIGH', paidWei: AWARDS_WEI.HIGH.toString(), owedWei: '0', bcid: validFinal.bcid }],
      escrowWei: ESCROW_WEI - AWARDS_WEI.HIGH - confirmSpent,
      bondWei: BOND_WEI,
      awards: [AWARDS_WEI.LOW, AWARDS_WEI.MEDIUM, AWARDS_WEI.HIGH, AWARDS_WEI.CRITICAL],
    }));
    const lensRecord = await sa.recordByHash(artifactHash, { blockTag: finalView.block.number });
    const apiHistory = finalView.record.history;
    one('final.record.isTheChains', String(lensRecord.history.claims) === apiHistory.claims && String(lensRecord.history.noVerdict) === apiHistory.noVerdict && String(lensRecord.history.released) === apiHistory.released
      && JSON.stringify(lensRecord.history.outcomes.map(String)) === JSON.stringify(apiHistory.outcomes)
      && JSON.stringify(lensRecord.findings.map((f) => f.bcid)) === JSON.stringify(finalView.record.findings.map((f) => f.bcid)), `at block ${finalView.block.number}: the lens and the API agree: outcomes ${apiHistory.outcomes}, findings ${lensRecord.findings.length}`);

    const events = (await server.get('/api/feed/events?limit=500')).json.events;
    const fullOf = (claimId) => events.filter((e) => e.claimId === String(claimId) && e.name === 'Judged');
    one('final.events.validPublished', fullOf(validId)[0]?.args?.justificationCid === judgedEvent.args.justificationCid, 'a valid finding\'s events are in full');
    one('final.events.invalidHidden', !JSON.stringify(events.filter((e) => e.claimId === String(gateId))).includes(gateFinal.bcid), 'an INVALID claim\'s events keep only their ids');
    one('final.events.duplicateHidden', !JSON.stringify(events.filter((e) => e.claimId === String(integrityId))).includes(integrityFinal.bcid), 'so do a DUPLICATE\'s');
    const status = (await server.get('/api/status')).json;
    one('final.keeper.noError', status.keeper?.enabled === true && status.keeper?.error === null && status.keeper?.address === chain.accounts.keeper.address, JSON.stringify(status.keeper?.error));
    one('final.indexer.confirms', status.indexer?.confirmations === 2 && status.indexer?.fresh === true, `confirmations ${status.indexer?.confirmations}, fresh ${status.indexer?.fresh}`);

    const pages = await readPages(chromium, client.url, { artifactHash, listingId, onBrowser: (b) => closers.push(() => b.close()) });
    one('final.page.confirmations', pages.record.confirmations === '1' && pages.record.confirmationResults.includes('same outcome 1'), `${pages.record.confirmations}: ${pages.record.confirmationResults}`);
    expect(integrityPageChecks('final', pages, { failed: 1, check: INTEGRITY_CHECK, count: 1, note: INTEGRITY_NOTE, bcid: integrityFinal.bcid }));
    expect(pageChecks('final', pages, {
      artifactHash,
      claims: 4,
      judged: 3,
      released: 4,
      state: 'open',
      verdicts: ['INVALID: 1', 'DUPLICATE: 1', 'LOW: 0', 'MEDIUM: 0', 'HIGH: 1', 'CRITICAL: 0'],
      noVerdict: 1,
      findingBcid: validFinal.bcid,
      invalidBcid: gateFinal.bcid,
    }));

    // ---------------------------------------------------------------- a claim its hunter appeals (E7, node P18)
    stage('appeal: check, commit, reveal, INVALID');
    const appealDir = claimFolder(workDir, 'appeal');
    const appealCheck = await tool('check', appealDir, '--listing', String(listingId));
    one('appeal.check.forecast', appealCheck.code === 1 && appealCheck.json?.forecast?.verdict === 'fail' && appealCheck.json.forecast.settlesAs?.outcome === 'INVALID', `${appealCheck.json?.forecast?.verdict}, settles as ${appealCheck.json?.forecast?.settlesAs?.outcome}`);
    const appealCommit = await tool('commit', appealDir, '--listing', String(listingId), '--yes');
    toolDone('commit', appealCommit);
    const appealId = BigInt(appealCommit.json.claimId);
    await makerRelease(appealId);
    const appealReveal = await tool('reveal', appealDir, '--yes');
    toolDone('reveal', appealReveal);
    const appealClaimRound = await roundOf(appealId);
    expect(servedRoundChecks('appeal', appealClaimRound, { vector: INVALID_VECTOR }));
    await stateIs(appealId, 'Judged');
    const appealJudged = (await eventOf('Judged', appealId))[0];
    const appealClaim = await sa.getClaim(appealId);

    stage('appeal: the waiver, the cost, the appeal through the tool');
    // the hunter's own settle inside the window waives the appeal: the tool says so and sends nothing without the flag
    const waiverRun = await tool('claim', appealDir);
    one('appeal.waiver.warned', waiverRun.code === 0 && /waives the appeal/.test(waiverRun.stderr) && /--waive-appeal/.test(waiverRun.stderr) && (waiverRun.json?.sent ?? []).every((x) => x.action !== 'settle') && (await claimStateOf(appealId)) === 'Judged', `exit ${waiverRun.code}, sent ${JSON.stringify(waiverRun.json?.sent)}: ${waiverRun.stderr.slice(0, 300)}`);
    const liveFee = await sa.disputeFee(listingId);
    const noYes = await tool('appeal', appealDir);
    one('appeal.tool.needsYes', noYes.code === 3 && noYes.stderr.includes(`${formatEther(liveFee)} ETH`) && /--yes/.test(noYes.stderr) && (await eventOf('Appealed', appealId)).length === 0, `exit ${noYes.code}: ${noYes.stderr.slice(0, 300)}`);
    const appealRun = await tool('appeal', appealDir, '--yes');
    toolDone('appeal', appealRun);
    one('appeal.tool.appealed', appealRun.json?.action === 'appeal' && appealRun.json?.disputeKind === 'Appeal', JSON.stringify(appealRun.json));
    const appealTx = await provider.getTransaction(appealRun.json.tx);
    const appealed = (await eventOf('Appealed', appealId))[0];
    one('appeal.tool.paidTheLiveFee', appealTx.value === liveFee && appealTx.from === hunter.address && appealed?.args.prepayWei === liveFee, `sent ${appealTx.value} from ${appealTx.from}, the live dispute fee ${liveFee}`);
    const hunterAfterAppeal = await balanceAfterTx(hunter, appealRun.json.tx);
    const makerBeforeAppeal = await balanceAfterTx(maker, appealRun.json.tx);

    stage('appeal: the dispute panel holds it, and it settles by that result');
    const appealRound = await bridge.quiet(appealed.args.requestId);
    one('appeal.request.disputeArchive', appealRound.cids[0] === view.list.disputeCid && appealRound.cids[1] === appealClaim.bcid && JSON.stringify(parsedLine(appealRound.addendum)) === JSON.stringify(parsedLine(appealClaimRound.addendum)), `${JSON.stringify(appealRound.cids)}, the E1 line alone`);
    await stateIs(appealId, 'Settled');
    const appealPanel = (await eventOf('DisputeJudged', appealId))[0];
    one('appeal.panel.held', DISPUTE_RESULTS[Number(appealPanel?.args.result)] === 'Held' && OUTCOMES[Number(appealPanel?.args.outcome)] === 'INVALID', `${DISPUTE_RESULTS[Number(appealPanel?.args.result)]}: ${OUTCOMES[Number(appealPanel?.args.outcome)]}`);
    one('appeal.keeper.finalized', (await senderOf(appealPanel)) === chain.accounts.keeper.address, `the second finalize from ${await senderOf(appealPanel)}`);
    const appealSettled = (await eventOf('Settled', appealId))[0];
    one('appeal.keeper.settledByThePanel', (await senderOf(appealSettled)) === chain.accounts.keeper.address && appealSettled.blockNumber >= appealPanel.blockNumber, `settle from ${await senderOf(appealSettled)} at block ${appealSettled.blockNumber}, the panel's verdict at ${appealPanel.blockNumber}`);
    const appealSeconds = (await provider.getBlock(appealSettled.blockNumber)).timestamp - (await provider.getBlock(appealJudged.blockNumber)).timestamp;
    one('appeal.settled.insideTheWindow', appealSeconds < WINDOWS.dispute, `${appealSeconds} s after the claim round's verdict: the panel's verdict settled it, not the end of the ${WINDOWS.dispute} s window`);
    expect(moneyChecks('appeal', [
      { name: 'bondToMaker', before: makerBeforeAppeal, after: await balance(maker), expected: BOND_WEI },
      // the hunter bears the round's spent prepay: only its unspent part came back, at finalize
      { name: 'hunterBearsThePrepay', before: hunterAfterAppeal, after: await balance(hunter), expected: appealRound.required - appealRound.spent },
    ]));
    const appealStatus = await tool('status', appealDir);
    one('appeal.status.kind', appealStatus.json?.disputeKind === 'Appeal' && appealStatus.json?.dispute === 'Held' && appealStatus.json?.bond === 'forfeited' && appealStatus.json?.state === 'Settled', `${appealStatus.json?.disputeKind}, ${appealStatus.json?.dispute}, bond ${appealStatus.json?.bond}`);
    const recordAfterAppeal = await settleOutcome(async () => {
      const r = await recordView();
      // appeals counts at appeal(), its result at finalize, the outcome at settle: wait for the last
      return r.record?.history?.appealsHeld === '1' && r.record?.history?.outcomes?.[0] === '2' ? r : null;
    }, 'waiting for the record to count the appeal and its settlement');
    const appealHistory = recordAfterAppeal.record.history;
    one('appeal.record.appeals', appealHistory.appeals === '1' && appealHistory.appealsHeld === '1' && appealHistory.appealsOverturned === '0' && appealHistory.outcomes[0] === '2' && appealHistory.disputes === '0', `appeals ${appealHistory.appeals}, held ${appealHistory.appealsHeld}; INVALID ${appealHistory.outcomes[0]}; maker's disputes ${appealHistory.disputes}`);

    // ---------------------------------------------------------------- a narrow INVALID (E8, node P18)
    stage('narrow: commit, reveal, the jury short of valid');
    const narrowDir = claimFolder(workDir, 'narrow');
    const narrowCommit = await tool('commit', narrowDir, '--listing', String(listingId), '--yes');
    toolDone('commit', narrowCommit);
    const narrowId = BigInt(narrowCommit.json.claimId);
    await makerRelease(narrowId);
    const narrowReveal = await tool('reveal', narrowDir, '--yes');
    toolDone('reveal', narrowReveal);
    const narrowRound = await roundOf(narrowId);
    expect(servedRoundChecks('narrow', narrowRound, { vector: NARROW_AVERAGE }));
    await stateIs(narrowId, 'Judged');
    const narrowJudged = (await eventOf('Judged', narrowId))[0];
    one('narrow.judged.outcome', OUTCOMES[Number(narrowJudged.args.outcome)] === 'INVALID', OUTCOMES[Number(narrowJudged.args.outcome)]);
    const narrowVector = [...(await sa.getClaim(narrowId)).vector].map(BigInt);
    const judgement = await sa.judgeVector(listingId, narrowVector);
    const listingNow2 = await sa.getListing(listingId);
    one('narrow.judged.narrow', judgement.wellFormed && Number(judgement.outcome) === 0 && judgement.narrow === true, `the lens's judgeVector: ${OUTCOMES[Number(judgement.outcome)]}, narrow ${judgement.narrow}, valid mass ${narrowVector.slice(2).reduce((a, b) => a + b, 0n)} at the listing's floor ${listingNow2.narrowInvalidFloor}`);
    const narrowStatus = await tool('status', narrowDir);
    one('narrow.status.narrow', narrowStatus.json?.narrow === true && /bond comes back/.test(narrowStatus.json?.next ?? '') && BigInt(narrowStatus.json?.times?.appealDeadline ?? 0) > 0n, `narrow ${narrowStatus.json?.narrow}: ${narrowStatus.json?.next}`);

    stage('narrow: the appeal window, then the bond back');
    const narrowRunsBefore = (await server.get('/api/status')).json.keeper?.lastRun?.at ?? 0;
    await settleOutcome(async () => ((await server.get('/api/status')).json.keeper?.lastRun?.at ?? 0) > narrowRunsBefore + 1000, 'waiting for keeper cycles');
    one('narrow.settle.waitsAppealWindow', (await claimStateOf(narrowId)) === 'Judged', 'the keeper leaves a claim round\'s INVALID alone inside its appeal window');
    const hunterBeforeNarrow = await balance(hunter);
    const makerBeforeNarrow = await balance(maker);
    await chain.advance(WINDOWS.dispute + 1);
    await stateIs(narrowId, 'Settled');
    const narrowEvent = (await eventOf('NarrowInvalid', narrowId))[0];
    one('narrow.event', Boolean(narrowEvent) && narrowEvent.args.validMass === narrowVector.slice(2).reduce((a, b) => a + b, 0n) && (await senderOf(narrowEvent)) === chain.accounts.keeper.address, `NarrowInvalid, valid mass ${narrowEvent?.args.validMass}, settled by ${await senderOf(narrowEvent)}`);
    expect(moneyChecks('narrow', [
      { name: 'bondBack', before: hunterBeforeNarrow, after: await balance(hunter), expected: BOND_WEI },
      { name: 'makerUntouched', before: makerBeforeNarrow, after: await balance(maker), expected: 0n },
    ]));
    const recordAfterNarrow = await settleOutcome(async () => {
      const r = await recordView();
      return r.record?.history?.narrowInvalid === '1' ? r : null;
    }, 'waiting for the record to count the narrow INVALID');
    const narrowHistory = recordAfterNarrow.record.history;
    one('narrow.record.narrowInvalid', narrowHistory.narrowInvalid === '1' && narrowHistory.outcomes[0] === '3' && recordAfterNarrow.record.listings[0]?.narrowInvalidFloor === listingNow2.narrowInvalidFloor.toString() && !recordAfterNarrow.record.findings.some((f) => f.claimId === String(narrowId)), `narrow ${narrowHistory.narrowInvalid} within INVALID ${narrowHistory.outcomes[0]}, floor ${recordAfterNarrow.record.listings[0]?.narrowInvalidFloor}, not published`);

    // ---------------------------------------------------------------- the maker's hold (node P42; StakeAttestation.hold)
    // A hold is the first half of a roll forward: it stops new commits at once, before the fix is public, and leaves
    // every pending claim alone. The maker's order is the round's: a claim is pending; hold; and only then the fix is
    // published, validated, listed and funded, and the listing rolled forward to it (after the documents listing,
    // below). Each step is read back from the chain and from the site.
    /** A listing at one block: its state by name, its hold, whether it takes a commit or a late claim, and what a hold must leave as it was. */
    const listingOnChain = async (id) => {
      const at = { blockTag: await provider.getBlockNumber() };
      const [l, heldAt, acceptsCommits, acceptsLateClaims] = await Promise.all([sa.getListing(id, at), sa.heldAt(id, at), sa.acceptsCommits(id, at), sa.acceptsLateClaims(id, at)]);
      return {
        state: LISTING_STATES[Number(l.state)], heldAt, acceptsCommits, acceptsLateClaims, pendingClaims: l.pendingClaims, headClaim: l.headClaim, tailClaim: l.tailClaim,
        claimsCommitted: l.claimsCommitted, lateClaims: l.lateClaims, escrowWei: l.escrowWei, fundedUntil: l.fundedUntil, successor: l.successor, predecessor: l.predecessor,
      };
    };
    const bigToString = (_k, v) => (typeof v === 'bigint' ? v.toString() : v);
    /** Every field of a claim, its times and its state as the lens derives it, as one comparable value. */
    const claimFields = async (id) => JSON.stringify([(await sa.getClaim(id)).toArray(true), (await sa.claimTimes(id)).toArray(), await claimStateOf(id)], bigToString);

    stage('hold: a claim committed before it');
    const heldDir = claimFolder(workDir, 'held');
    const heldCommit = await tool('commit', heldDir, '--listing', String(listingId), '--yes');
    toolDone('commit', heldCommit);
    const heldId = BigInt(heldCommit.json.claimId);
    const pendingAtHold = await listingOnChain(listingId);
    one('held.commit.pending', pendingAtHold.pendingClaims === 1n && pendingAtHold.headClaim === heldId && (await claimStateOf(heldId)) === 'Committed' && (await sa.getClaim(heldId)).disclosedAt !== 0n, `claim ${heldId}: ${await claimStateOf(heldId)}, first of ${pendingAtHold.pendingClaims} pending, its fix window open`);
    // A second claim the tool would take here: it goes as far as the acknowledgement, and nothing is sent without --yes.
    // The same folder is what the tool refuses once the listing is on hold.
    const onHoldDir = claimFolder(workDir, 'onHold');
    const takenBeforeHold = await tool('commit', onHoldDir, '--listing', String(listingId));
    one('held.commit.takenBeforeTheHold', takenBeforeHold.code === 3 && /--yes/.test(takenBeforeHold.stderr) && (await sa.getListing(listingId)).tailClaim === heldId, `exit ${takenBeforeHold.code}: before the hold the tool prices this claim and asks for --yes: ${takenBeforeHold.stderr.slice(-200)}`);
    const heldClaimBeforeHold = await claimFields(heldId);

    stage('hold: the maker holds the listing');
    const beforeHold = await listingOnChain(listingId);
    const held = await makerTool('maker', 'hold', firstDir, '--yes', '--wait');
    makerDone('hold', held, held.json?.status === 'held' && /^0x[0-9a-f]{64}$/.test(held.json.tx ?? ''));
    const holdReceipt = await provider.getTransactionReceipt(held.json.tx);
    const heldEvent = parsedLogs(holdReceipt).find((e) => e.name === 'Held');
    const afterHold = await listingOnChain(listingId);
    const heldAt = afterHold.heldAt;
    expect(holdChecks('held', {
      event: heldEvent ? { listingId: heldEvent.args.listingId, heldAt: heldEvent.args.heldAt, from: holdReceipt.from, blockTimestamp: (await provider.getBlock(holdReceipt.blockNumber)).timestamp } : null,
      maker: maker.address,
      before: beforeHold,
      after: afterHold,
    }));
    one('held.hold.claimUntouched', (await claimFields(heldId)) === heldClaimBeforeHold, 'the claim committed before the hold is field for field what it was: its fix window, its place in commit order, its times');
    // the site: on hold since that time, not live, no feed entry, the claim still pending, and the badge says the hold
    const siteOnHold = await settleOutcome(async () => {
      const record = await recordView();
      const feed = (await server.get('/api/feed')).json;
      const said = record.labels?.listings?.[String(listingId)]?.heldAt === Number(heldAt);
      const left = Array.isArray(feed.listings) && !feed.listings.some((l) => l.listingId === String(listingId));
      return said && left ? { record, feed } : null;
    }, 'waiting for the site to say the listing is on hold');
    expect(heldSiteChecks('held', { ...siteOnHold, listingId, heldAt, state: afterHold.state, pending: 1 }));
    // the pages: the listing's own reads the chain, the record and the feed read the site
    const holdPages = await readHoldPages(chromium, client.url, { artifactHash, listingId, onBrowser: (b) => closers.push(() => b.close()) });
    expect(holdPageChecks('held', holdPages, { heldAt, state: STATE_WORDS[afterHold.state] }));

    stage('hold: a commit is refused');
    // By what a refusal leaves, and not by which error code it names or by any prose: no claim, nothing pinned, nothing
    // sent, the listing's counts and queue as they were.
    const commitCounts = async () => {
      const l = await sa.getListing(listingId);
      return {
        pins: ipfs.pins.length, nonce: await provider.getTransactionCount(hunter.address, 'pending'), claimCount: await sa.claimCount(),
        claimsCommitted: l.claimsCommitted, pendingClaims: l.pendingClaims, lateClaims: l.lateClaims, tailClaim: l.tailClaim, acceptsCommits: await sa.acceptsCommits(listingId),
      };
    };
    // An unrelated failure would leave the same things untouched. So this one invocation reaches the chain through a
    // recording proxy, and what it asked is read back, in order: whether this listing takes a commit (the
    // acceptsCommits view, or the hold's own), the chain's answer, that it sent no transaction, and that after the
    // refusing answer it asked nothing only a commit that goes ahead needs (checks.js refusedCommitChecks).
    const hunterRpc = await owned(h.startRecordingProxy(chain.rpcUrl), (p) => p.close());
    const watchedTool = createTool({ chain: { ...chain, rpcUrl: hunterRpc.url }, ipfs, runnerUrl: hunterRunner.url, runnerToken, devKey, log });
    const beforeRefusal = await commitCounts();
    const refusedCommit = await watchedTool('commit', onHoldDir, '--listing', String(listingId), '--yes');
    const toolRpc = hunterRpc.post('/');
    // this listing's eligibility, by the exact call: the view asked, and what the chain said
    const eligibility = new Map(['acceptsCommits', 'heldAt'].map((name) => [sa.interface.encodeFunctionData(name, [listingId]), name]));
    const answerOf = (name, response) => (typeof response?.result === 'string' && response.result !== '0x' ? sa.interface.decodeFunctionResult(name, response.result)[0] : null);
    // each JSON-RPC call of the invocation, in the order the node answered; a batch's calls share its number
    const toolCalls = toolRpc.flatMap((c, batch) => {
      const requests = Array.isArray(c.request) ? c.request : [c.request];
      const responses = Array.isArray(c.response) ? c.response : [c.response];
      return requests.filter(Boolean).map((request) => {
        const call = { method: request.method, batch };
        const to = request.params?.[0];
        if (request.method !== 'eth_call' || String(to?.to).toLowerCase() !== chain.contract.toLowerCase()) return call;
        const data = String(to.data ?? to.input ?? '');
        call.view = sa.interface.getFunction(data.slice(0, 10))?.name ?? data.slice(0, 10);
        const asks = eligibility.get(data);
        if (asks) Object.assign(call, { asks, answer: answerOf(asks, responses.find((r) => r?.id === request.id)) });
        return call;
      });
    });
    const asked = { calls: toolCalls };
    one('held.commit.toolWasWatched', toolRpc.length > 0 && toolRpc.every((c) => c.status === 200) && toolCalls.every((c) => typeof c.method === 'string'), `${toolCalls.length} JSON-RPC calls of this invocation recorded: ${toolCalls.map((c) => c.asks ?? c.view ?? c.method).join(', ')}`);
    expect(refusedCommitChecks('held', { run: refusedCommit, before: beforeRefusal, after: await commitCounts(), asked }));

    stage('hold: a late claim is taken');
    // A finding can still be filed on a listing on hold, as a late claim (decision D6): through the tool's
    // commit --late (node P43), in a folder of its own. Without --yes the tool prints its terms and sends nothing.
    // With it the claim is taken by lateClaim: behind the claim from before the hold in the same queue, never one of
    // the listing's pending claims, with the escrow untouched and the listing on hold as it was.
    const lateDir = claimFolder(workDir, 'late');
    const beforeLateTerms = await commitCounts();
    const lateTerms = await tool('commit', lateDir, '--listing', String(listingId), '--late');
    const afterLateTerms = await commitCounts();
    one('held.late.asksYes', lateTerms.code === 3 && !lateTerms.json?.claimId && afterLateTerms.nonce === beforeLateTerms.nonce && afterLateTerms.claimCount === beforeLateTerms.claimCount && afterLateTerms.lateClaims === beforeLateTerms.lateClaims,
      `exit ${lateTerms.code} without --yes; the hunter's nonce ${beforeLateTerms.nonce} then ${afterLateTerms.nonce}, claims on the contract ${beforeLateTerms.claimCount} then ${afterLateTerms.claimCount}, late claims ${beforeLateTerms.lateClaims} then ${afterLateTerms.lateClaims}`);
    const beforeLate = await listingOnChain(listingId);
    const lateCommit = await tool('commit', lateDir, '--listing', String(listingId), '--late', '--yes');
    const lateId = /^[1-9]\d*$/.test(String(lateCommit.json?.claimId ?? '')) ? BigInt(lateCommit.json.claimId) : 0n;
    const afterLate = await listingOnChain(listingId);
    expect(lateClaimChecks('held', {
      run: lateCommit,
      claimId: lateId,
      claim: lateId > 0n ? await sa.getClaim(lateId) : null,
      events: { late: (await eventOf('LateClaim', lateId)).length, committed: (await eventOf('Committed', lateId)).length },
      before: beforeLate,
      after: afterLate,
      earlier: heldId,
      listingId,
    }));
    // the tool says which kind it filed, by the chain's word
    one('held.late.toolSaysLate', lateCommit.json?.late === true, `the tool's answer: late ${lateCommit.json?.late}`);

    stage('hold: the earlier claim is judged and paid as before');
    // The jury's script is a sequence by call (fixtures.js): the second juror answers this claim as it answered the
    // first only if it has answered the two claims before it and nothing else.
    const secondJurorCalls = providerCalls().filter((c) => c.model === panel[1].model).length;
    one('held.jury.scriptInStep', secondJurorCalls === 2 * LISTING_JURY.K, `${panel[1].model} has answered ${secondJurorCalls} calls, ${2 * LISTING_JURY.K} expected: the valid claim's K and the narrow claim's K`);
    // the maker's own moves on a claim are open on a listing on hold: the release
    await makerRelease(heldId);
    one('held.release.released', (await eventOf('Released', heldId)).length === 1, 'Released on the chain, with the listing on hold');
    const beforeHeld = counts();
    const heldReveal = await tool('reveal', heldDir, '--yes');
    toolDone('reveal', heldReveal);
    const hunterAfterHeldReveal = await balanceAfterTx(hunter, heldReveal.json.tx);
    const makerBeforeHeldJudge = await balanceAfterTx(maker, heldReveal.json.tx);
    const heldRound = await roundOf(heldId);
    const heldClaim = await sa.getClaim(heldId);
    expect(requestChecks('held', heldRound, {
      listingCid: view.list.listingCid,
      bcid: heldClaim.bcid,
      priorBcids: [validFinal.bcid],
      requestedClass: codeReview.CODE_CLASSES['code-standard'].classId,
      oracle: view.list.params.oracle,
      disclosure: { parsed: parsedLine(heldRound.addendum), archiveSha256: heldClaim.archiveHash, ciphertextSha256: heldClaim.ciphertextSha256, ciphertextCid: heldClaim.ciphertextCid },
    }));
    expect(servedRoundChecks('held', heldRound, { vector: JURY_AVERAGE }));
    const heldPath = since(beforeHeld);
    one('held.jury.reached', heldPath.runnerCalls.length === 1 && heldPath.runnerCalls[0].response?.outcome === 'definitive' && heldPath.aiCalls.length === LISTING_JURY.K && heldPath.aiCalls.every((c) => c.status === 200), `${heldPath.runnerCalls.length} run(s), ${heldPath.aiCalls.length} AI Node calls for K = ${LISTING_JURY.K} jobs`);
    await stateIs(heldId, 'Judged');
    const heldJudged = (await eventOf('Judged', heldId))[0];
    one('held.judged.outcome', OUTCOMES[Number(heldJudged.args.outcome)] === 'HIGH', OUTCOMES[Number(heldJudged.args.outcome)]);
    // The award is above the listing's confirmation size, as the first HIGH was: after the dispute window the keeper
    // starts the dispute panel's round, the held listing's escrow pays it, the panel holds it, and it settles.
    const escrowBeforeHeldConfirm = (await sa.getListing(listingId)).escrowWei;
    // and that balance is the one from before this claim's release (held to the hold's by held.late.escrowUntouched):
    // a debit while the claim was released, revealed or judged would be on both sides of the payout's check below
    expect(judgedEscrowChecks('held', { baseline: afterLate.escrowWei, judged: escrowBeforeHeldConfirm }));
    await chain.advance(WINDOWS.dispute + 1);
    const heldConfirm = await settleOutcome(async () => (await eventOf('ConfirmationRequested', heldId))[0] ?? null, 'waiting for the keeper to call confirm on the listing on hold');
    one('held.confirm.byKeeper', (await senderOf(heldConfirm)) === chain.accounts.keeper.address, `confirm from ${await senderOf(heldConfirm)}`);
    await stateIs(heldId, 'Settled');
    const heldPanel = (await eventOf('DisputeJudged', heldId))[0];
    one('held.confirm.held', DISPUTE_RESULTS[Number(heldPanel?.args.result)] === 'Held' && OUTCOMES[Number(heldPanel?.args.outcome)] === 'HIGH', `${DISPUTE_RESULTS[Number(heldPanel?.args.result)]}: ${OUTCOMES[Number(heldPanel?.args.outcome)]}`);
    const heldSettled = (await eventOf('Settled', heldId))[0];
    const heldRefund = (await eventOf('ConfirmationRefunded', heldId))[0];
    const heldConfirmSpent = heldConfirm.args.prepayWei - (heldRefund ? heldRefund.args.toOwedWei + heldRefund.args.toEscrowWei + heldRefund.args.toMakerWei : 0n);
    const heldFinal = await sa.getClaim(heldId);
    expect(settlementChecks('held', {
      state: await claimStateOf(heldId),
      outcome: OUTCOMES[Number(heldFinal.outcome)],
      expectedOutcome: 'HIGH',
      finalizeFrom: await senderOf(heldJudged),
      settleFrom: await senderOf(heldSettled),
      keeper: chain.accounts.keeper.address,
      vector: heldFinal.vector.map((v) => BigInt(v)),
      expectedVector: [...JURY_AVERAGE],
    }));
    expect(moneyChecks('held', [
      { name: 'hunter', before: hunterAfterHeldReveal, after: await balance(hunter), expected: AWARDS_WEI.HIGH + BOND_WEI + (heldRound.required - heldRound.spent) },
      { name: 'makerUntouched', before: makerBeforeHeldJudge, after: await balance(maker), expected: 0n },
    ]));
    // paid in full from the held listing's escrow, which also paid the confirmation; and the listing is on hold as it was
    const afterHeldPaid = await listingOnChain(listingId);
    one('held.paid.fromTheEscrow', heldFinal.paidWei === AWARDS_WEI.HIGH && heldFinal.owedWei === 0n && afterHeldPaid.escrowWei === escrowBeforeHeldConfirm - heldConfirmSpent - AWARDS_WEI.HIGH, `paid ${heldFinal.paidWei}, owed ${heldFinal.owedWei}; escrow ${escrowBeforeHeldConfirm} -> ${afterHeldPaid.escrowWei}, the confirmation cost ${heldConfirmSpent}`);
    // an award can leave the escrow below the top award: the state is then Depleted, and it is a hold all the same
    const stateAfterHeld = afterHeldPaid.escrowWei >= AWARDS_WEI.CRITICAL ? 'Open' : 'Depleted';
    one('held.paid.stillOnHold', afterHeldPaid.heldAt === heldAt && afterHeldPaid.acceptsCommits === false && afterHeldPaid.pendingClaims === 0n && afterHeldPaid.state === stateAfterHeld, `heldAt ${afterHeldPaid.heldAt}, ${afterHeldPaid.state} with ${afterHeldPaid.escrowWei} wei of escrow, ${afterHeldPaid.pendingClaims} pending`);
    const recordAfterHeld = await settleOutcome(async () => {
      const r = await recordView();
      return r.record?.history?.outcomes?.[4] === '2' ? r : null;
    }, 'waiting for the record to show the finding paid on the listing on hold');
    const heldFinding = recordAfterHeld.record.findings.find((f) => f.claimId === String(heldId));
    const heldLabels = recordAfterHeld.labels?.listings?.[String(listingId)];
    one('held.record.finding', heldFinding?.outcome === 'HIGH' && heldFinding.paidWei === AWARDS_WEI.HIGH.toString() && heldFinding.owedWei === '0' && recordAfterHeld.record.history.pending === '0', `claim ${heldId}: ${heldFinding?.outcome}, paid ${heldFinding?.paidWei}, owed ${heldFinding?.owedWei}; pending ${recordAfterHeld.record.history.pending}`);
    one('held.record.stillOnHold', heldLabels?.heldAt === Number(heldAt) && heldLabels.live === false && recordAfterHeld.record.listings.find((l) => l.listingId === String(listingId))?.state === stateAfterHeld, `labels.heldAt ${heldLabels?.heldAt}, live ${heldLabels?.live}`);

    stage('hold: the late claim is judged and recorded as found later');
    // The late claim waited behind the claim from before the hold: with that one settled it is first, and from here
    // it takes a claim's own path (the maker's release, the reveal, the runner and the jury, the dispute window, the
    // keeper's settle), with the listing on hold throughout. What differs is what the contract says of a late claim:
    // no award at any class, so no confirmation is asked, the escrow is untouched and the bond comes back; and it is
    // counted under the record's late claims and published as found later, never among the stake's own claims.
    one('held.late.waitedItsTurn', (await listingOnChain(listingId)).headClaim === lateId && (await claimStateOf(lateId)) === 'Committed', `claim ${lateId} is ${await claimStateOf(lateId)} and first in the queue once claim ${heldId} is settled`);
    // the second juror's script is a sequence by call: it answers this claim as the first only after the three before it
    const jurorCallsBeforeLate = providerCalls().filter((c) => c.model === panel[1].model).length;
    one('held.late.jury.scriptInStep', jurorCallsBeforeLate === 3 * LISTING_JURY.K, `${panel[1].model} has answered ${jurorCallsBeforeLate} calls, ${3 * LISTING_JURY.K} expected: the valid claim's K, the narrow claim's K and the K of the claim from before the hold`);
    // The stake's own claims as the site counted them before the late claim was filed (a server that counted a late
    // claim among them at filing would show here), and its verdicts as they are after the earlier claim settled.
    const claimsBeforeLate = siteOnHold.record.record.history.claims;
    const outcomesBeforeLate = recordAfterHeld.record.history.outcomes;
    await makerRelease(lateId);
    one('held.late.released', (await eventOf('Released', lateId)).length === 1, 'Released on the chain: the maker\'s own move on a late claim, with the listing on hold');
    const beforeLateRun = counts();
    const lateReveal = await tool('reveal', lateDir, '--yes');
    toolDone('reveal', lateReveal);
    const hunterAfterLateReveal = await balanceAfterTx(hunter, lateReveal.json.tx);
    const makerBeforeLateJudge = await balanceAfterTx(maker, lateReveal.json.tx);
    const lateRound = await roundOf(lateId);
    const lateRevealed = await sa.getClaim(lateId);
    // the request is a claim's: the listing's archive, this claim's, and the two valid findings before it, oldest first
    expect(requestChecks('late', lateRound, {
      listingCid: view.list.listingCid,
      bcid: lateRevealed.bcid,
      priorBcids: [validFinal.bcid, heldFinal.bcid],
      requestedClass: codeReview.CODE_CLASSES['code-standard'].classId,
      oracle: view.list.params.oracle,
      disclosure: { parsed: parsedLine(lateRound.addendum), archiveSha256: lateRevealed.archiveHash, ciphertextSha256: lateRevealed.ciphertextSha256, ciphertextCid: lateRevealed.ciphertextCid },
    }));
    expect(servedRoundChecks('late', lateRound, { vector: JURY_AVERAGE }));
    const latePath = since(beforeLateRun);
    one('held.late.jury.reached', latePath.runnerCalls.length === 1 && latePath.runnerCalls[0].response?.outcome === 'definitive' && latePath.aiCalls.length === LISTING_JURY.K && latePath.aiCalls.every((c) => c.status === 200), `${latePath.runnerCalls.length} run(s), ${latePath.aiCalls.length} AI Node calls for K = ${LISTING_JURY.K} jobs`);
    await stateIs(lateId, 'Judged');
    const lateJudged = (await eventOf('Judged', lateId))[0];
    one('held.late.judged.outcome', OUTCOMES[Number(lateJudged.args.outcome)] === 'HIGH', OUTCOMES[Number(lateJudged.args.outcome)]);
    const lateJudgedListing = await listingOnChain(listingId);
    // Node P54: the maker disputes the late claim's verdict with the tool, inside its dispute window: the statement
    // pinned through the site and held to its CID, the dispute fee paid once. The keeper drives the dispute panel's
    // round, the panel holds the HIGH, and the claim settles from that verdict, with no wait for the window's end.
    const statementFile = path.join(workDir, 'dispute-statement.txt');
    fs.writeFileSync(statementFile, 'This late claim repeats the finding paid twice on this version: the panel is asked to judge it again.\n');
    const disputeFee = await sa.disputeFee(listingId);
    const beforeLateDispute = counts();
    const disputed = await makerTool('maker', 'dispute', firstDir, '--claim', String(lateId), '--statement', statementFile, '--max-fee-wei', String(disputeFee), '--yes', '--wait');
    makerDone('dispute', disputed, disputed.json?.status === 'disputed' && disputed.json.feeWei === String(disputeFee));
    const disputedEvent = (await eventOf('Disputed', lateId))[0];
    one('maker.dispute.statement', disputedEvent?.args.statementCid === disputed.json.statementCid && Buffer.from(ipfs.get(disputed.json.statementCid) ?? []).equals(fs.readFileSync(statementFile)), `the chain names ${disputedEvent?.args.statementCid}, pinned as the statement's bytes`);
    await bridge.done(disputedEvent.args.requestId);
    const lateDisputeRound = await bridge.quiet(disputedEvent.args.requestId);
    one('maker.dispute.addendum', codeReview.parseAddendum(String(lateDisputeRound.addendum)).dispute?.statementCid === disputed.json.statementCid, 'the panel\'s request names the statement in its dispute line');
    // the dispute panel's round: the dispute archive, the claim and the findings its own round carried, the claim's
    // E1 line again, and only the dispute panel's models asked (its first juror is on no claim panel)
    const disputeCids = [view.list.disputeCid, lateRevealed.bcid, validFinal.bcid, heldFinal.bcid];
    one('maker.dispute.request.disputeArchive', JSON.stringify(lateDisputeRound.cids) === JSON.stringify(disputeCids), JSON.stringify(lateDisputeRound.cids));
    one('maker.dispute.request.disclosureLine', JSON.stringify(codeReview.parseAddendum(String(lateDisputeRound.addendum)).disclosure) === JSON.stringify(parsedLine(lateRound.addendum)), `the claim's E1 line, then the dispute line: ${String(lateDisputeRound.addendum).slice(0, 160)}`);
    const disputeCalls = since(beforeLateDispute).providerCalls.filter((c) => c.model !== JUSTIFIER.model);
    const disputeModels = disputePanel.map((p) => p.model);
    one('maker.dispute.byTheDisputePanel', disputeCalls.length > 0 && disputeCalls.every((c) => disputeModels.includes(c.model)) && disputeModels.filter((m) => !panel.some((p) => p.model === m)).every((m) => disputeCalls.some((c) => c.model === m)), `${disputeCalls.length} juror calls, by ${[...new Set(disputeCalls.map((c) => c.model))].join(', ')}; the dispute panel is ${disputeModels.join(', ')}`);
    const disputeGas = (await provider.getTransactionReceipt(disputed.json.tx)).fee;
    await stateIs(lateId, 'Settled');
    const lateSettled = (await eventOf('Settled', lateId))[0];
    const lateFinal = await sa.getClaim(lateId);
    expect(settlementChecks('late', {
      state: await claimStateOf(lateId),
      outcome: OUTCOMES[Number(lateFinal.outcome)],
      expectedOutcome: 'HIGH',
      finalizeFrom: await senderOf(lateJudged),
      settleFrom: await senderOf(lateSettled),
      keeper: chain.accounts.keeper.address,
      vector: lateFinal.vector.map((v) => BigInt(v)),
      expectedVector: [...JURY_AVERAGE],
    }));
    // No award rides on a late claim. The same HIGH that waited for the dispute panel's confirmation and was paid from
    // the escrow, twice, asks no confirmation here and moves no wei of the escrow: the bond and the unspent prepay
    // come back to the hunter, and nothing else moves.
    const afterLateSettle = await listingOnChain(listingId);
    const lateVerdicts = await eventOf('DisputeJudged', lateId);
    one('held.late.noConfirmation', (await eventOf('ConfirmationRequested', lateId)).length === 0 && lateVerdicts.length === 1 && DISPUTE_RESULTS[Number(lateVerdicts[0].args.result)] === 'Held' && OUTCOMES[Number(lateVerdicts[0].args.outcome)] === 'HIGH', `${(await eventOf('ConfirmationRequested', lateId)).length} confirmation(s) asked for claim ${lateId}; the maker's dispute: ${lateVerdicts.map((e) => DISPUTE_RESULTS[Number(e.args.result)]).join(', ')}`);
    one('maker.dispute.held', DISPUTE_KINDS[Number(lateFinal.disputeKind)] === 'Maker' && (await senderOf(lateVerdicts[0])) === chain.accounts.keeper.address && lateSettled.blockNumber >= lateVerdicts[0].blockNumber, `a ${DISPUTE_KINDS[Number(lateFinal.disputeKind)]} dispute, its second finalize from ${await senderOf(lateVerdicts[0])} at block ${lateVerdicts[0].blockNumber}, settled at ${lateSettled.blockNumber}`);
    // the baseline is the escrow once the earlier claim was paid, before this claim's release: a debit while it was
    // revealed or judged shows at Judged, and one at the settle shows at Settled
    expect(lateNoAwardChecks('held', { paidWei: lateFinal.paidWei, owedWei: lateFinal.owedWei, baseline: afterHeldPaid.escrowWei, judged: lateJudgedListing.escrowWei, settled: afterLateSettle.escrowWei }));
    expect(moneyChecks('late', [
      { name: 'bondBack', before: hunterAfterLateReveal, after: await balance(hunter), expected: BOND_WEI + (lateRound.required - lateRound.spent) },
      // the maker's dispute: its fee and gas, less what the panel's round did not spend, which comes back
      { name: 'makerPaysTheDispute', before: makerBeforeLateJudge, after: await balance(maker), expected: -disputeGas - disputedEvent.args.prepayWei + (lateDisputeRound.required - lateDisputeRound.spent) },
    ]));
    one('held.late.settled.stillOnHold', afterLateSettle.heldAt === heldAt && afterLateSettle.acceptsCommits === false && afterLateSettle.state === stateAfterHeld && afterLateSettle.pendingClaims === 0n && afterLateSettle.headClaim === 0n, `heldAt ${afterLateSettle.heldAt}, ${afterLateSettle.state}, ${afterLateSettle.pendingClaims} pending, first in the queue ${afterLateSettle.headClaim}`);
    // the site's record: one late claim, a HIGH, none expired; the stake's own claims and verdicts as they were before
    // it; and the finding published as found later, with no wei paid or owed
    const recordAfterLate = await settleOutcome(async () => {
      const r = await recordView();
      return r.record?.history?.lateOutcomes?.[4] === '1' ? r : null;
    }, 'waiting for the record to count the late claim');
    expect(laterRecordChecks('held', {
      record: recordAfterLate,
      lateClaims: 1,
      lateOutcomes: [0, 0, 0, 0, 1, 0],
      claims: claimsBeforeLate,
      outcomes: outcomesBeforeLate,
      findings: [{ claimId: String(lateId), outcome: 'HIGH' }],
    }));
    const lateLabels = recordAfterLate.labels?.listings?.[String(listingId)];
    one('held.late.record.stillOnHold', lateLabels?.heldAt === Number(heldAt) && lateLabels.live === false, `labels.heldAt ${lateLabels?.heldAt}, live ${lateLabels?.live}`);

    // ---------------------------------------------------------------- a listing that names its documents (node P20)
    // The same repository at a commit that adds the maker's documents, listed through the site with stake.documents:
    // the real builder chooses them as the runner does and reports it, and the hunter's check on that listing gets
    // the pack the real runner at the pin builds, with the documents tier right after the source.
    stage('documents: a listing that names them');
    // The pull check below is of the first listing's image: after its push, the runs pulled it by digest. This listing
    // pushes an image of its own, so what the registry was asked is read before it.
    const firstListingManifests = await registry.manifestRequests();
    // requested through the tool, in a folder of its own outside the folder of listings: it is never opened
    const docsDir = path.join(workDir, 'documents-listing');
    const docsKeygen = await makerTool('maker', 'keygen', docsDir);
    makerDone('documents.keygen', docsKeygen, /^age1/.test(docsKeygen.json?.recipient ?? ''));
    const docsDraft = draftSpec({ repo: repository.url, baseCommit: repository.documentsCommit, disclosureKey: docsKeygen.json.recipient, documents: DOCUMENT_GLOBS });
    fs.writeFileSync(path.join(docsDir, 'code_review.json'), `${JSON.stringify(docsDraft, null, 2)}\n`);
    const docsAsked = await makerTool('maker', 'request', docsDir, '--yes');
    const docsRequestId = stateIn(docsDir, 'state.json').request?.id;
    one('documents.listing.accepted', [0, 4].includes(docsAsked.code) && /^[0-9a-f]{32}$/.test(docsRequestId ?? ''), `exit ${docsAsked.code}: ${docsAsked.stderr.slice(0, 400)}`);
    const docsView = await follow(docsRequestId);
    expect(documentsListingChecks('documents', docsView, DOCUMENTS_EXPECTED));
    const docsReady = await makerTool('maker', 'request', docsDir, '--yes');
    makerDone('documents.request.ready', docsReady, docsReady.json?.status === 'ready' && JSON.stringify(stateIn(docsDir, 'list.json')) === JSON.stringify(docsView.list));
    const docsKey = docsView.devTrust?.keys?.[0]?.publicKey;
    const docsTool = docsKey === devKey ? tool : createTool({ chain, ipfs, runnerUrl: hunterRunner.url, runnerToken, devKey: docsKey, log });
    const docsArchive = path.join(workDir, 'documents-listing.zip');
    fs.writeFileSync(docsArchive, archive(docsView.list.listingCid));
    const runsBeforeDocs = hunterRunner.post('/v1/runs').length;
    const docsCheck = await docsTool('check', claimFolder(workDir, 'documents'), '--listing-archive', docsArchive);
    const docsRun = hunterRunner.post('/v1/runs').slice(runsBeforeDocs)[0];
    expect(documentsPackChecks('documents', { check: docsCheck, runnerAnswer: docsRun?.response, sent: docsRun?.request, globs: [...DOCUMENT_GLOBS], files: DOCUMENTS_EXPECTED.read, omitted: DOCUMENTS_EXPECTED.omitted }));
    // as after the first listing: the image lives in the registry only
    await removeRunImages(h, docker, instance);

    // ---------------------------------------------------------------- the fix, and the roll forward from the hold (node P42)
    // Only now, with the old listing on hold, is the fix published: until this line the commit exists nowhere, and the
    // public repository's main is the commit it was at when the listing went on hold. Then the maker's order: the
    // fixed commit is validated through the site (the real builder fetches it from the repository), listed and funded,
    // and the old listing rolls forward to it.
    stage('hold: the fix is published, validated, listed and funded');
    const mainBeforeFix = repository.mirrorHead();
    const fixCommit = repository.publishFix();
    one('held.fix.publishedAfterTheHold', mainBeforeFix === repository.documentsCommit && repository.mirrorHead() === fixCommit && ![repository.baseCommit, repository.documentsCommit].includes(fixCommit) && (await sa.heldAt(listingId)) === heldAt,
      `the repository's main was ${mainBeforeFix} from before the hold until now, and is ${repository.mirrorHead()} with the fix; the listing has been on hold since ${heldAt}`);
    // a folder of its own, with a key of its own, beside the first one
    const fixDir = path.join(listingsDir, 'fixed');
    const fixKeygen = await makerTool('maker', 'keygen', fixDir);
    makerDone('fix.keygen', fixKeygen, /^age1/.test(fixKeygen.json?.recipient ?? ''));
    fs.writeFileSync(path.join(fixDir, 'code_review.json'), `${JSON.stringify(draftSpec({ repo: repository.url, baseCommit: fixCommit, disclosureKey: fixKeygen.json.recipient }), null, 2)}\n`);
    const fixAsked = await makerTool('maker', 'request', fixDir, '--yes');
    const fixRequestId = stateIn(fixDir, 'state.json').request?.id;
    one('held.fix.accepted', [0, 4].includes(fixAsked.code) && /^[0-9a-f]{32}$/.test(fixRequestId ?? ''), `exit ${fixAsked.code}: ${fixAsked.stderr.slice(0, 400)}`);
    const fixView = await follow(fixRequestId);
    const fixRequested = await makerTool('maker', 'request', fixDir, '--yes');
    makerDone('fix.request.ready', fixRequested, fixRequested.json?.status === 'ready' && fixRequested.json.listMatches === true);
    const fixSteps = (fixView.validationReport?.steps ?? []).filter((x) => x.status === 'ok').map((x) => x.name);
    one('held.fix.validated', fixView.status === 'ready' && ['control', 'fetch', 'build', 'listingCheck'].every((x) => fixSteps.includes(x)) && fixView.list?.params?.artifact?.baseCommit === fixCommit,
      JSON.stringify({ status: fixView.status, steps: fixSteps, commit: fixView.list?.params?.artifact?.baseCommit, refusals: fixView.validationReport?.refusals, error: fixView.error }).slice(0, 500));
    // It is the fix: the proof that was paid twice on the old version, checked against this listing's archive by the
    // real runner, no longer fails where it did. Its test passes at the fixed commit, so it reproduces nothing.
    const fixArchive = path.join(workDir, 'fixed-listing.zip');
    fs.writeFileSync(fixArchive, archive(fixView.list.listingCid));
    const fixKey = fixView.devTrust?.keys?.[0]?.publicKey;
    const fixTool = fixKey === devKey ? tool : createTool({ chain, ipfs, runnerUrl: hunterRunner.url, runnerToken, devKey: fixKey, log });
    const fixedCheck = await fixTool('check', claimFolder(workDir, 'fixed'), '--listing-archive', fixArchive);
    const fixedGates = fixedCheck.json?.forecast?.gates ?? [];
    const gateOf = (name) => fixedGates.find((g) => g.name === name)?.status;
    one('held.fix.proofNoLongerFails', fixedCheck.code === 1 && fixedCheck.json?.forecast?.verdict === 'fail' && gateOf('reproduces') === 'fail' && gateOf('testPathsOnly') === 'pass' && gateOf('build') === 'pass',
      `the old proof against the fixed version: ${fixedCheck.json?.forecast?.verdict}; ${fixedGates.map((g) => `${g.name} ${g.status}`).join(', ') || fixedCheck.stderr.slice(0, 300)}`);
    // as after the other listings: the image lives in the registry only
    await removeRunImages(h, docker, instance);
    const fixOpened = await makerTool('maker', 'open', fixDir, '--escrow-wei', String(ESCROW_WEI), '--yes', '--wait');
    makerDone('fix.open', fixOpened, fixOpened.json?.status === 'opened');
    const successorId = BigInt(fixOpened.json.listingId);
    const successorListed = (await sa.queryFilter(sa.filters.Listed(successorId), chain.fromBlock))[0];
    const successorHash = successorListed.args.artifactHash;
    await settleOutcome(async () => {
      const { json } = await server.get('/api/feed');
      return json.listings?.some((l) => l.listingId === String(successorId)) ? json : null;
    }, 'waiting for the feed to count the fixed version');
    one('held.fix.listed', successorListed.args.baseCommit === fixCommit && successorHash === fixView.artifactHash && successorHash !== artifactHash, `listing ${successorId} is of ${successorListed.args.baseCommit}, artifact hash ${successorHash}`);

    stage('hold: roll forward to the fixed version');
    const beforeRoll = await listingOnChain(listingId);
    one('held.roll.fromOnHold', beforeRoll.heldAt === heldAt && beforeRoll.state === stateAfterHeld && beforeRoll.pendingClaims === 0n, `the old listing is ${beforeRoll.state} and on hold since ${beforeRoll.heldAt} when it rolls`);
    const rolledForward = await makerTool('maker', 'roll-forward', firstDir, '--successor', fixDir, '--yes', '--wait');
    makerDone('rollForward', rolledForward, rolledForward.json?.status === 'rolled' && rolledForward.json.successorId === String(successorId));
    const rollReceipt = await provider.getTransactionReceipt(rolledForward.json.tx);
    const rolledEvent = parsedLogs(rollReceipt).find((e) => e.name === 'RolledForward');
    const rolledOnChain = { old: await listingOnChain(listingId), successor: await listingOnChain(successorId) };
    const rolledSite = await settleOutcome(async () => {
      const record = await recordView();
      const { json: successorRecord } = await server.get(`/api/records/${successorHash}`);
      const { json: feed } = await server.get('/api/feed');
      const rolled = record.record?.listings?.find((l) => l.listingId === String(listingId))?.state === 'Rolled';
      const linked = successorRecord?.record?.listings?.find((l) => l.listingId === String(successorId))?.predecessor === String(listingId);
      return rolled && linked ? { record, successorRecord, feed } : null;
    }, 'waiting for the site to say the roll forward');
    expect(rolledFromHoldChecks('held', {
      event: rolledEvent ? { from: rollReceipt.from, successorListingId: rolledEvent.args.successorListingId } : null,
      maker: maker.address,
      listingId,
      successorId,
      artifactHash,
      successorHash,
      ...rolledOnChain,
      ...rolledSite,
    }));
    // the version the record now names as the one that fixed this one is the commit published after the hold
    one('held.roll.toTheFix', rolledEvent?.args.successorArtifactHash === successorHash && rolledSite.successorRecord.artifact?.baseCommit === fixCommit, `rolled to artifact hash ${rolledEvent?.args.successorArtifactHash}, the record of commit ${rolledSite.successorRecord.artifact?.baseCommit}`);

    // ---------------------------------------------------------------- the maker's last steps (node P54)
    // The old listing rolled forward with nothing left on it: what is due says close it; the tool closes it, its escrow
    // comes back, and the wallet withdraws what the contract holds for it. Then nothing is due on either listing.
    stage('maker: close the old listing, and withdraw');
    const dueAfterRoll = await makerTool('maker', 'due', listingsDir);
    const firstDue = dueAfterRoll.json?.folders?.find((f) => f.listingDir === firstDir);
    one('maker.due.close', dueAfterRoll.code === 6 && firstDue?.due?.some((x) => x.action === 'close'), `exit ${dueAfterRoll.code}: ${JSON.stringify(firstDue?.due ?? dueAfterRoll.stderr).slice(0, 400)}`);
    const escrowAtClose = (await sa.getListing(listingId)).escrowWei;
    const makerBeforeClose = await balance(maker);
    const closed = await makerTool('maker', 'close', firstDir, '--yes', '--wait');
    makerDone('close', closed, closed.json?.status === 'closed' && closed.json.escrowReturnedWei === String(escrowAtClose) && LISTING_STATES[Number((await sa.getListing(listingId)).state)] === 'Closed');
    const closeGas = (await provider.getTransactionReceipt(closed.json.tx)).fee;
    const owedToMaker = await sa.withdrawable(maker.address);
    expect(moneyChecks('close', [{ name: 'escrowBack', before: makerBeforeClose, after: await balanceAfterTx(maker, closed.json.tx), expected: escrowAtClose - closeGas }]));
    const withdrew = await makerTool('maker', 'withdraw', firstDir, '--yes', '--wait');
    makerDone('withdraw', withdrew, withdrew.json?.status === (owedToMaker > 0n ? 'withdrawn' : 'nothing') && (await sa.withdrawable(maker.address)) === 0n);
    const dueAtEnd = await makerTool('maker', 'due', listingsDir);
    one('maker.due.nothing', dueAtEnd.code === 0 && dueAtEnd.json?.due === 0 && dueAtEnd.json.folders.length === 2, `exit ${dueAtEnd.code}: ${JSON.stringify(dueAtEnd.json?.folders?.map((f) => f.due) ?? dueAtEnd.stderr).slice(0, 400)}`);

    // ---------------------------------------------------------------- nothing live
    stage('nothing live');
    one('live.noHostApi', new URL(repository.url).host === GIT_HOST && finalView.fork?.status === 'unknown' && finalView.fork?.host === null, `the fork label: status ${finalView.fork?.status}, host ${finalView.fork?.host}: a host with no API (null is the checker's answer before any request), so it asked nobody`);
    one('live.ipfsNoMisses', ipfs.misses.length === 0, ipfs.misses.join(', ') || `${ipfs.fetches.length} fetches, ${ipfs.pins.length} pins, all here`);
    const everyProviderCall = providerCalls();
    one('live.providerIsTheMock', everyProviderCall.length > 0 && everyProviderCall.every((c) => [...panel.map((p) => p.model), ...disputePanel.map((p) => p.model), JUSTIFIER.model].includes(c.model) && c.outcome === 'answered'), `${everyProviderCall.length} calls, every one logged by the mock provider`);
    const firstCheck = hunterRunner.post('/v1/runs')[0]?.response;
    for (const c of h.pullChecks(firstCheck, firstListingManifests, validation.image.ref)) one(`live.${c.name}`, c.ok, c.detail);
  };

  // The main flow never rejects: a stop waits on it, and what ends it is the report's.
  mainFlow = run().then(
    () => {
      if (!stopReason) report.ok = true;
    },
    (err) => {
      if (stopReason) return; // what failed is what the stop stopped
      report.failure = err instanceof CheckFailed ? err.message : `${err.name}: ${err.message}`;
      log(`[round] FAILED: ${report.failure}`);
      if (!(err instanceof CheckFailed) && !(err instanceof RoundStopped)) log(err.stack ?? '');
      for (const svc of report.pids) {
        const file = path.join(logDir, `${svc.name}.log`);
        if (fs.existsSync(file)) log(`--- ${svc.name} (last lines)\n${fs.readFileSync(file, 'utf8').slice(-2500)}`);
      }
    },
  ).catch(noteCleanupFailure);
  await mainFlow;
  // A stop that came at any point owns the ending: it reports and exits with its own code.
  if (stopReason) await new Promise(() => {});
  await closeDown();
  if (stopReason) await new Promise(() => {});
  for (const signal of Object.keys(SIGNALS)) process.removeListener(signal, onSignal);
  process.removeListener('uncaughtException', onCrash);
  process.removeListener('unhandledRejection', onCrash);
  finish();
  return report;
}

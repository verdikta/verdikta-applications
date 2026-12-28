#!/usr/bin/env node
// No creator window: ONE transaction, submitAndStart, with the LIVE startValue (ETH prepay + hunter bond) -> confirm.
// With a window: prepare -> creator window -> start with the live startValue (anyone) -> confirm. No LINK.
// After the start the round is drawn and moved on (claim_bounty.js, or the server's keeper), then finalized.
// Before anything is uploaded it prints the bounty's terms from the escrow (_hunter-terms.js) and stops on an open
// bounty with a creator window (--accept-creator-trust) or a jury the creator narrowed (--accept-narrowed-jury).
import fs from 'node:fs/promises';
import { saveState } from './_state.js';
import path from 'node:path';
import { isMain } from './_cli.js';
import { Contract, formatEther } from 'ethers';

import { abi, iface, deployments, verifyTransaction, reviewedApiOrigin, escrowAddress } from './_transaction-guards.js';
import { checkWorkOrderResult } from './_work-order-result.js';
import { hunterTerms, reviewHunterTerms } from './_hunter-terms.js';
import { readEvaluationPackage, submissionArchive } from './_direct.js';
import { pinConfigFromEnv, gatewayFromEnv, createPinner, pinVerified } from './_pin.js';

export async function runSubmit(lib, { contract = (address, abi, provider) => new Contract(address, abi, provider), fetchApi = globalThis.fetch, baseUrl: configuredBaseUrl = process.env.VERDIKTA_BOUNTIES_BASE_URL || '', pause = ms => new Promise(resolve => setTimeout(resolve, ms)),
  // Direct mode (VERDIKTA_DIRECT=1): no call to the website. The bounty and its terms come from the escrow, its
  // evaluation package is read from IPFS, the work archive is built here, pinned to the owner's pin target and read
  // back, and every transaction is encoded here. `pinTarget` replaces the environment's (tests): { pinner, gateway, options }.
  direct = process.env.VERDIKTA_DIRECT === '1', pinTarget = null } = {}) {
  const { arg, argAll, getNetwork, providerFor, loadWallet, loadApiKey, isDryRun,
    preflightDeployment, loadSpendPolicy, sendTx, confirmSpendOrExit } = lib;
  for (const name of ['alpha','maxOracleFee','estimatedBaseCost','maxFeeBasedScaling','confirm-first','skip-confirm','bundle']) {
    if (process.argv.includes(`--${name}`)) throw new Error(`--${name} is not supported by this current-generation flow; stop rather than changing transaction semantics`);
  }
  const jobId = arg('jobId');
  if (!/^[0-9]+$/.test(jobId || '')) throw new Error('Usage: submit_to_bounty.js --jobId ID --file report.md --state submission.json [--yes] [--accept-creator-trust] [--accept-narrowed-jury]; --dry-run requires --hunterCid CID; --resume SUBMISSION_ID only starts an existing prepare');
  const network = getNetwork(), escrowAt = escrowAddress(network), provider = providerFor(network);
  try {
    const baseUrl = configuredBaseUrl ? configuredBaseUrl.replace(/\/+$/, '') : reviewedApiOrigin(network);
    await preflightDeployment(network, provider, baseUrl);
    const policy = await loadSpendPolicy();
    const signer = (await loadWallet()).connect(provider), hunter = signer.address;
    const apiKey = direct ? null : await loadApiKey();
    if (!direct && !apiKey) throw new Error('API identity required');
    const headers = { 'X-Bot-API-Key': apiKey, 'Content-Type': 'application/json' };
    async function api(route, body) {
      if (direct) throw new Error('Direct mode makes no call to the website');
      const res = await fetchApi(`${baseUrl}/api/jobs/${jobId}${route}`, { method: body ? 'POST' : 'GET', headers, body: body ? JSON.stringify(body) : undefined, redirect: 'error' });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        const error = new Error(`API ${route}: HTTP ${res.status}; retain existing IDs, do not prepare another submission`);
        error.status = res.status; error.code = data?.code || data?.error?.code; throw error;
      }
      let data;
      try { data = await res.json(); }
      catch { throw new Error(`API ${route}: invalid JSON (HTTP ${res.status}); retain existing IDs, do not prepare another submission`); }
      return data;
    }
    const escrow = contract(escrowAt, abi, provider);
    const bounty = await escrow.getBounty(jobId);
    const gateway = direct ? (pinTarget?.gateway ?? gatewayFromEnv()) : null;
    let job;
    if (direct) {
      // the description (a work order is checked against it) from the package the bounty itself names
      job = await readEvaluationPackage({ cid: bounty.evaluationCid, gateway, fetch: fetchApi });
    } else {
      job = (await api('')).job;
      if (!job || String(job.jobId) !== String(jobId) || !(job.onChain || job.syncedFromBlockchain) || job.evaluationCid !== bounty.evaluationCid) throw new Error('API/on-chain job identity mismatch');
    }
    if (bounty.targetHunter !== '0x0000000000000000000000000000000000000000' && bounty.targetHunter.toLowerCase() !== hunter.toLowerCase()) throw new Error('Bounty targets a different supplier');
    if (!direct) {
      const validation = await api('/validate');
      if (validation.valid !== true) throw new Error('Evaluation package validation failed or unavailable; do not upload');
    }
    if (arg('resume') == null && !await escrow.isAcceptingSubmissions(jobId)) throw new Error('Bounty is not accepting submissions');
    // The aggregator's live, owner-set limits can refuse a bounty's jury; every start would revert, so do not do the work
    // (review 2026-11-26 #19: hunters check a bounty's terms; the chain's own answer, not the API's).
    if (arg('resume') == null) {
      const juryProblem = await escrow.juryProblem(jobId);
      if (juryProblem) throw new Error(`Bounty's jury cannot run under the aggregator's current limits (${juryProblem}); every start would revert. Do not work on it.`);
    }
    const windowed = BigInt(bounty.creatorAssessmentWindowSize ?? 0n) > 0n;
    // The terms a hunter decides on, from the escrow itself (security review 2026-12-09, H5/H6): creator trust, the
    // bond's destination, a jury the creator narrowed by excluding classes, and M = K. Printed on every run, dry-run
    // and resume included; an open windowed bounty and a narrowed jury stop here without the owner's flag, before
    // anything is uploaded or signed. A failed read stops too: silence must not pass for "not narrowed".
    let excludedPacked;
    try { excludedPacked = await escrow.excludedClasses(jobId); }
    catch (error) { throw new Error(`Cannot read the bounty's excluded classes from the escrow (${error.shortMessage ?? error.message}); not submitting without knowing whether the jury was narrowed`, { cause: error }); }
    const hasFlag = name => (typeof lib.hasFlag === 'function' && lib.hasFlag(name)) || process.argv.includes(`--${name}`);
    const termLines = reviewHunterTerms(hunterTerms({ bounty, excludedPacked, formatEther }), { hasFlag, jobId });
    let submissionId = arg('resume'), hunterCid = arg('hunterCid');
    const statePath = arg('state');
    let state;
    if (submissionId == null) {
      if (!isDryRun()) {
        if (!statePath || !argAll('file').length) throw new Error('--state and --file are required; preserve the state file for recovery');
        // A work-order bounty (the description commits a request) takes only a result.json that validates against it: the
        // evaluator's structural gates would fail anything else, so the upload is refused here first.
        const workOrder = await checkWorkOrderResult({ description: job.description, files: argAll('file') });
        if (workOrder.workOrder && workOrder.errors.length) throw new Error(`Work-order result check failed (${workOrder.templateId}): ${workOrder.errors.join('; ')}`);
        // Direct mode: the archive is built, and every file rule applied, before any review, state file or pin.
        const archive = direct ? await submissionArchive({ files: argAll('file'), narrative: arg('narrative') }) : null;
        const target = direct ? (pinTarget ?? (() => { const c = pinConfigFromEnv(); return { pinner: createPinner(c, { fetch: fetchApi }), gateway: c.gateway, options: {} }; })()) : null;
        await confirmSpendOrExit([...(direct ? [`Direct mode: no website call. The work files are pinned to your pin target (${target.pinner.backend}), which makes them public`] : []), `Publish files and ${windowed ? "prepare a submission" : "submit and start an evaluation"} for bounty ${jobId}; network ${network}`, `Starting the evaluation attaches ETH: the round's prepay plus the bounty's hunter bond ${formatEther(bounty.bond ?? 0n)} ETH (returned unless a hard fail forfeits it to the creator), limited by the owner policy ${policy.maxValueWei} wei; a creator window may defer start.`, ...termLines]);
        state = { network, jobId, hunter, status: 'UPLOAD_PENDING' };
        await fs.writeFile(statePath, JSON.stringify(state), { flag: 'wx', mode: 0o600 });
        if (direct) {
          hunterCid = await pinVerified(target.pinner, archive, 'submission.zip', { gateway: target.gateway, fetch: fetchApi, ...(target.options ?? {}) });
          console.log(`Work archive pinned and read back: ${hunterCid}. Keep it pinned until the submission is finalized.`);
        } else {
        const form = new FormData(); form.append('hunter', hunter);
        if (arg('narrative')) form.append('submissionNarrative', arg('narrative'));
        for (const file of argAll('file')) form.append('files', new Blob([await fs.readFile(file)]), path.basename(file));
        const res = await fetchApi(`${baseUrl}/api/jobs/${jobId}/submit`, { method: 'POST', headers: { 'X-Bot-API-Key': apiKey }, body: form, redirect: 'error' });
        if (!res.ok) throw new Error(`Upload HTTP ${res.status}`);
        const upload = await res.json(); hunterCid = upload.submission?.hunterCid;
        }
        state.hunterCid = hunterCid;
        await saveState(statePath, state);
      }
      if (!/^[a-zA-Z0-9]{46,100}$/.test(hunterCid || '')) throw new Error('A bare work CID is required; dry-run uploads nothing');
      // Encode locally for dry-run: do not call mutation-shaped preparation endpoints.
      const args = [BigInt(jobId), bounty.evaluationCid, hunterCid];
      // A bounty without a creator window takes the submission and its start in one payable call (submitAndStart): the
      // index, which is the place in the payout order, is taken only by a paid start. prepareSubmission reverts there.
      const method = windowed ? 'prepareSubmission' : 'submitAndStart';
      let value = 0n, review = [];
      if (!windowed) {
        // startValue = requiredPrepay (the round's oracle prepay; the unspent part comes back) + the hunter bond (held by
        // the escrow: back on a pass, a soft fail that runs out of re-runs or no result; to the creator on a hard fail).
        const prepay = await escrow.requiredPrepay(jobId);
        value = await escrow.startValue(jobId);
        review = [`Submit and start in one transaction; value ${formatEther(value)} ETH = prepay ${prepay} wei + hunter bond ${value - prepay} wei`,
          `Bond: returned on a pass, or when the submission fails without a hard fail; forfeited to the creator if fewer than ${bounty.forfeitLine ?? '?'} juror scores reach the threshold (a pass needs ${bounty.quota ?? '?'})`];
      }
      state && (state.method = method);
      const transaction = isDryRun() || direct ? { to: escrowAt, chainId: deployments[network].chainId, value: value.toString(), data: iface.encodeFunctionData(method, args) } : (await api('/submit/prepare', { hunter, hunterCid })).transaction;
      const receipt = await sendTx(signer, method, transaction, { network, args, policy, ...(windowed ? {} : { exactValueWei: value, review }),
        onSigned: async ({ rawTransaction, hash }) => { state.prepareTxHash = hash; state.prepareRawTransaction = rawTransaction; await saveState(statePath, state); },
        onBroadcast: async hash => { state.prepareTxHash = hash; await saveState(statePath, state); } });
      if (!receipt) { return; }
      const event = receipt.logs.filter(l => l.address.toLowerCase() === escrowAt.toLowerCase()).map(l => { try { return iface.parseLog(l); } catch { return null; } })
        .find(e => e?.name === 'SubmissionPrepared' && e.args.bountyId === BigInt(jobId) && e.args.hunter.toLowerCase() === hunter.toLowerCase());
      if (!event) throw new Error('No matching SubmissionPrepared; recover from saved hash, never repeat prepare blindly');
      submissionId = event.args.submissionId.toString(); state.submissionId = submissionId;
      await saveState(statePath, state);
      console.log(windowed ? `Prepared submission ${submissionId}. Estimated prepay ${event.args.ethMaxBudget} wei (not a locked price).`
        : `Submitted and started submission ${submissionId}. The round must now be drawn (DRAW, from two blocks on; twice on a beacon bounty) and moved on: the server's keeper usually does it, or run claim_bounty.js --jobId ${jobId} --submissionId ${submissionId}, one step per run.`);

    }
    // An RPC node behind the prepare receipt reverts "bad submissionId" for a submission that
    // exists. Retry only that read, with backoff; never prepare again.
    let sub;
    for (let attempt = 0; ; attempt++) {
      try { sub = await escrow.getSubmission(jobId, submissionId); break; }
      catch (error) {
        const lagging = /bad submissionId/i.test(`${error.reason ?? ''} ${error.shortMessage ?? ''} ${error.message ?? ''}`);
        if (!lagging || attempt >= 4) {
          if (arg('resume') == null && state?.submissionId != null) throw new Error(`Submission ${submissionId} is prepared and saved in ${statePath}, but the chain read failed: ${error.shortMessage ?? error.message}. Re-run with --resume ${submissionId} --state ${statePath}; do not prepare again.`, { cause: error });
          throw error;
        }
        await pause(1000 * 2 ** attempt);
      }
    }
    if (sub.hunter.toLowerCase() !== hunter.toLowerCase()) throw new Error('Submission belongs to another hunter');
    if (arg('resume') && statePath) {
      state = JSON.parse(await fs.readFile(statePath, 'utf8'));
      if (state.network !== network || String(state.jobId) !== String(jobId) || state.hunter?.toLowerCase() !== hunter.toLowerCase() || state.hunterCid !== sub.hunterCid) throw new Error('Submission recovery state does not match chain/network/hunter');
      if (state.submissionId == null) {
        if (!state.prepareTxHash) throw new Error('Recovery state lacks prepare hash; reconcile it manually');
        const tx = await provider.getTransaction(state.prepareTxHash);
        const receipt = await provider.getTransactionReceipt(state.prepareTxHash);
        if (!tx || tx.from.toLowerCase() !== hunter.toLowerCase() || receipt?.status !== 1 || receipt.hash !== state.prepareTxHash) throw new Error('Prepare transaction not confirmed for this hunter');
        // the saved first transaction: prepareSubmission (no value) on a windowed bounty, submitAndStart (the start value of its time) otherwise
        const first = state.method ?? (windowed ? 'prepareSubmission' : 'submitAndStart');
        verifyTransaction(tx, { network, method: first, args: [BigInt(jobId), bounty.evaluationCid, state.hunterCid], value: first === 'prepareSubmission' ? 0n : BigInt(tx.value), maxValueWei: policy.maxValueWei });
        const event = receipt.logs.filter(l => l.address.toLowerCase() === escrowAt.toLowerCase()).map(l => { try { return iface.parseLog(l); } catch { return null; } })
          .find(e => e?.name === 'SubmissionPrepared' && e.args.bountyId === BigInt(jobId) && e.args.submissionId === BigInt(submissionId) && e.args.hunter.toLowerCase() === hunter.toLowerCase() && e.args.evaluationCid === bounty.evaluationCid);
        if (!event) throw new Error('Recovered submission ID does not match the saved prepare receipt');
        state.submissionId = String(submissionId);
        if (!isDryRun()) await saveState(statePath, state);
      } else if (String(state.submissionId) !== String(submissionId)) throw new Error('Submission recovery state has a different submission ID');

    }
    if (hunterCid && hunterCid !== sub.hunterCid) throw new Error('Submission CID does not match chain');
    hunterCid = sub.hunterCid;
    if (!isDryRun() && !direct && !state?.confirmed) {
      // Confirmation is idempotent. Retry only indexing/temporary failures; never prepare again.
      for (let attempt = 0; ; attempt++) {
        try {
          const result = await api('/submissions/confirm', { submissionId: Number(submissionId), hunter, hunterCid });
          if (result.success !== true) throw new Error('Confirmation response is not successful');
          if (state) { state.confirmed = true; await saveState(statePath, state); }
          break;
        } catch (error) {
          const transient = error.code === 'SUBMISSION_BAD_ID' || [429,500,502,503,504].includes(error.status);
          if (!transient || attempt >= 3) throw error;
          await pause(1000 * 2 ** attempt);
        }
      }
    }
    const next = await escrow.nextAction(jobId, submissionId);
    console.log(`Submission ${submissionId}: ${next}`);
    if (next === 'START') {
      // startValue = requiredPrepay (the round's oracle prepay; the unspent part comes back) + the hunter bond (held by
      // the escrow: back on a pass, a soft fail that runs out of re-runs or no result; to the creator on a hard fail).
      const [value, prepay] = await Promise.all([escrow.startValue(jobId), escrow.requiredPrepay(jobId)]);
      const bond = value - prepay;
      const args = [BigInt(jobId), BigInt(submissionId)];
      const transaction = isDryRun() || direct ? { to: escrowAt, chainId: deployments[network].chainId, value: value.toString(), data: iface.encodeFunctionData('startPreparedSubmission', args) } : (await api(`/submissions/${submissionId}/start`, { hunter })).transaction;
      const review = [`Start value ${formatEther(value)} ETH = prepay ${prepay} wei + hunter bond ${bond} wei`,
        `Bond: returned on a pass, or when the submission fails without a hard fail; forfeited to the creator if fewer than ${bounty.forfeitLine ?? '?'} juror scores reach the threshold (a pass needs ${bounty.quota ?? '?'})`];
      const receipt = await sendTx(signer, 'startPreparedSubmission', transaction, { network, args, exactValueWei: value, policy, review });
      if (receipt) console.log(`Started. The round must now be drawn (DRAW, from two blocks on; twice on a beacon bounty) and moved on: the server's keeper usually does it, or run claim_bounty.js --jobId ${jobId} --submissionId ${submissionId}, one step per run, until FINALIZE.`);
    } else {
      console.log(`No start transaction sent. AWAIT_* means wait. claim_bounty.js --jobId ${jobId} --submissionId ${submissionId} performs DRAW, CLOSE_COMMITS, PROMOTE, FINALIZE, CLOSE_FAILED, EXPIRE_RERUN or RECOVER_REFUND, and RERUN with --rerun. Re-run --resume with this submission ID, not a new prepare.`);
    }
  } finally { provider.destroy(); }
}

if (isMain(import.meta.url)) {
  await runSubmit(await import('./_lib.js'));
}

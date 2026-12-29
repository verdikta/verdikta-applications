#!/usr/bin/env node
// Authorized commissioning only. Local/no-wallet preview is in verdikta-discover.
import fs from 'node:fs/promises';
import { saveState } from './_state.js';
import { createHash } from 'node:crypto';
import { isMain } from './_cli.js';
import { Contract, formatEther } from 'ethers';

import { creationTerms, bindCreation, verifyTransaction, iface, abi, verifyCreatedBounty, verifySignedTransaction, reviewedApiOrigin, escrowAddress, decisionBody } from './_transaction-guards.js';
import { validateRubric } from './rubric.cjs';
import { applyWorkOrder } from './_work-order.js';
import { supportedModels, directCreation, evaluationFiles, classCoverage } from './_direct.js';
import { pinConfigFromEnv, createPinner } from './_pin.js';

// beforeBroadcast (optional): awaited right before any createBounty is signed or a saved signed transaction is
// rebroadcast, never before linking one already sent; it throws to stop. wager.js re-checks the scheduled start there.
export async function runCreate(lib, { contract = (address, abi, provider) => new Contract(address, abi, provider), fetchApi = globalThis.fetch, baseUrl: configuredBaseUrl = process.env.VERDIKTA_BOUNTIES_BASE_URL || '', pause = ms => new Promise(resolve => setTimeout(resolve, ms)), beforeBroadcast = async () => {},
  // Direct mode (VERDIKTA_DIRECT=1): no call to the website. The jury is checked against the class map, the rubric and
  // the evaluation package are built here, pinned to the owner's pin target and read back, and the bounty is created
  // and verified on the escrow. `pinTarget` replaces the environment's pin target (tests): { pinner, gateway, options }.
  direct = process.env.VERDIKTA_DIRECT === '1', pinTarget = null, classLibrary } = {}) {
  const { arg, getNetwork, providerFor, loadWallet, loadApiKey, confirmSpendOrExit,
    isDryRun, preflightDeployment, loadSpendPolicy, getSupportedModelsForClass,
    validateAndNormalizeJuryNodes, sendTx } = lib;
  const configPath = arg('config');
  if (!configPath) throw new Error('Usage: create_bounty.js --config approved.json [--dry-run --prepared response.json] [--resume state.json]');
  const raw = await fs.readFile(configPath, 'utf8');
  const config = await applyWorkOrder(JSON.parse(raw));
  if (config.fixture_only) throw new Error('Synthetic config cannot commission real work; replace it with an owner-reviewed non-fixture request');
  const configHash = createHash('sha256').update(raw + (config.workOrderDraftSha256 || '')).digest('hex');
  const terms = creationTerms(config);
  // An exact deadline (terms that name a date) goes to the API as submissionDeadline; otherwise the whole-hour window.
  const windowText = terms.submissionDeadline != null ? `exact deadline ${new Date(Number(terms.submissionDeadline) * 1000).toISOString()}` : `original window ${config.submissionWindowHours} hours`;
  const rubric = validateRubric(config.rubricJson);
  if (!rubric.valid) throw new Error(rubric.errors.join('; '));
  if (!config.title || !config.description || !Array.isArray(config.juryNodes) || !config.juryNodes.length) throw new Error('Title, description and juryNodes required');
  if ('threshold' in config.rubricJson) throw new Error('Threshold belongs outside rubricJson');
  const network = getNetwork(), escrowAt = escrowAddress(network), provider = providerFor(network);
  const d = terms.decision;
  // What a hunter faces on this bounty (item 12's rule): shown in every review.
  const decisionText = `Decision: ${d.className} preset${config.bountyClass == null ? ' (default)' : ''}; jury K ${d.jury.K} drawn, M ${d.jury.M} promoted, N ${d.jury.N} counted, P ${d.jury.P} clustered, round timeout ${d.jury.timeout} s; each juror answers with ${d.outcomes === 1n ? 'one number, the FUND score' : 'two scores, [DONT_FUND, FUND]'}; a round passes with ${d.quota} juror score(s) at or above the threshold, fewer than ${d.forfeitLine} forfeits the bond to you; hunter bond ${formatEther(d.bond)} ETH (${d.bond} wei); fee floor ${d.minOracleFee} wei; beacons ${d.withBeacons ? 'on' : 'off'}`;
  try {
    const baseUrl = configuredBaseUrl ? configuredBaseUrl.replace(/\/+$/, '') : reviewedApiOrigin(network);
    await preflightDeployment(network, provider, baseUrl);
    const policy = await loadSpendPolicy();
    if (terms.value > BigInt(policy.maxValueWei) || terms.value > BigInt(policy.maxTotalWei)) throw new Error('Reward exceeds owner cap');
    // The escrow's aggregator (one for every jury size; the jury is this bounty's own): its live fee ceiling and jury
    // limits, as createBounty and every request check them.
    const aggregatorAddress = await contract(escrowAt, ['function aggregator() view returns(address)'], provider).aggregator();
    const aggregator = contract(aggregatorAddress, ['function maxOracleFee() view returns(uint256)', 'function maxJury() view returns(uint8)', 'function maxTimeout() view returns(uint40)', 'function tPlus() view returns(uint40)'], provider);
    const [ceiling, maxJury, maxTimeout, tPlus] = await Promise.all([aggregator.maxOracleFee(), aggregator.maxJury(), aggregator.maxTimeout(), aggregator.tPlus()]);
    const jury = terms.params.jury;
    if (terms.params.oracle.maxOracleFee > ceiling) throw new Error(`Oracle fee exceeds the aggregator's live ceiling (${ceiling} wei)`);
    if (jury.K > BigInt(maxJury)) throw new Error(`jury.K ${jury.K} exceeds the aggregator's maxJury (${maxJury}): every request would revert BadJury`);
    // AggregatorLib also caps every timeout at one day (MAX_TIMEOUT), whatever maxTimeout says
    if (!(jury.timeout > BigInt(tPlus) && jury.timeout >= 900n && jury.timeout <= BigInt(maxTimeout) && jury.timeout <= 86400n)) throw new Error(`jury.timeout ${jury.timeout} s must be above T+ (${tPlus} s), at least 900 s, and at most the aggregator's maxTimeout (${maxTimeout} s) and one day (86400 s): every request would revert BadJury`);
    const wallet = (await loadWallet()).connect(provider);
    const apiKey = direct ? null : await loadApiKey();
    if (!direct && !apiKey) throw new Error('Configured API identity required');
    const headers = { 'Content-Type': 'application/json', 'X-Bot-API-Key': apiKey };
    async function api(path, body, method = 'POST') {
      const res = await fetchApi(`${baseUrl}/api${path}`, { method, headers, body: JSON.stringify(body), redirect: 'error' });
      if (!res.ok) {
        // The server's code and problems (a wager's WAGER_* refusal lists every one) say what to fix.
        const data = await res.json().catch(() => ({}));
        const problems = Array.isArray(data?.problems) ? data.problems.map(p => p?.message ?? String(p)) : [data?.details ?? data?.message ?? data?.error].filter(Boolean);
        const error = new Error(`API ${path}: HTTP ${res.status}${data?.code ? ` ${data.code}` : ''}${problems.length ? `: ${problems.join('; ')}` : ''}; do not create a replacement job`);
        error.status = res.status; error.code = data?.code ?? null; throw error;
      }
      return res.json();
    }
    const statePath = arg('resume') || `${configPath}.state.json`;
    async function link(state, receipt) {
      try {
        if (receipt.hash !== state.txHash) throw new Error('Creation receipt hash mismatch');
        if (receipt.status !== 1) throw new Error('Creation did not succeed; inspect saved transaction');
        const event = receipt.logs.filter(l => l.address.toLowerCase() === escrowAt.toLowerCase())
          .map(l => { try { return iface.parseLog(l); } catch { return null; } }).find(l => l?.name === 'BountyCreated');
        if (!event) throw new Error('No escrow BountyCreated event; inspect saved transaction');
        const bound = bindCreation(config, state.response, { recovery: true });
        let bounty;
        for (let attempt = 0; ; attempt++) {
          try { bounty = await contract(escrowAt, abi, provider).getBounty(event.args.bountyId, { blockTag: receipt.blockNumber }); break; }
          catch (error) { if (attempt >= 3) throw error; await pause(1000 * 2 ** attempt); }
        }
        verifyCreatedBounty(bounty, bound.params, wallet.address);
        if (state.response?.direct) {
          // no API job to link: the bounty is on the escrow, and the website reads it from the escrow's events
          state.bountyId = event.args.bountyId.toString(); state.status = 'CREATED_DIRECT';
          await saveState(statePath, state);
          console.log(`Created on-chain bounty ${state.bountyId} with no website call (transaction ${receipt.hash}). Evaluation package ${state.response.job.evaluationCid}; rubric ${state.response.job.rubricCid}. Keep both pinned until the bounty has ended: a package that cannot be fetched cannot be judged.`);
          return;
        }
        const result = await api(`/jobs/${state.response.job.jobId}/bountyId`, { bountyId: Number(event.args.bountyId), txHash: receipt.hash, blockNumber: receipt.blockNumber }, 'PATCH');
        if (!result.success || result.job?.jobId == null || String(result.job.jobId) !== event.args.bountyId.toString()) throw new Error('API link response drift; keep the saved transaction and reconcile it');
        state.linkedJobId = result.job.jobId;
        await saveState(statePath, state);
        console.log(`Linked API job ${state.linkedJobId ?? '(verify API response)'}; on-chain bounty ${event.args.bountyId}`);
      } catch (error) {
        throw new Error(`Creation receipt ${receipt.hash} status ${receipt.status}; if successful, the bounty is funded. Run --resume ${statePath} to finish verification/linking: ${error.message}`, { cause: error });
      }
    }
    async function broadcast(state, bound) {
      await beforeBroadcast({ jobId: state?.response?.job?.jobId ?? null });
      const review = [`Escrow: ${escrowAt}`, `Submission deadline: ${new Date(Number(bound.params.submissionDeadline) * 1000).toISOString()}`, `Remaining submission time: ${Math.floor(Number(bound.params.submissionDeadline) - Date.now() / 1000)} seconds (${windowText})`, `Usable time before prepare cutoff: ${Math.floor(Number(bound.params.submissionDeadline - bound.params.creatorAssessmentWindowSize) - Date.now() / 1000 - 2)} seconds`, `Supplier: ${config.procurementMode} ${bound.params.targetHunter}`, decisionText];
      const receipt = await sendTx(wallet, 'createBounty', bound.transaction, {
        network, args: [bound.params], exactValueWei: bound.value, policy, review,
        onSigned: async ({ rawTransaction, hash }) => { state.rawTransaction = rawTransaction; state.txHash = hash; state.status = 'BROADCAST_PENDING'; await saveState(statePath, state); },
        onBroadcast: async hash => { state.txHash = hash; state.status = 'BROADCAST'; await saveState(statePath, state); },
      });
      if (receipt) await link(state, receipt);
    }
    if (arg('resume')) {
      if (isDryRun()) throw new Error('Resume performs linking; use --prepared for a non-mutating dry-run');
      const state = JSON.parse(await fs.readFile(statePath, 'utf8'));
      if (state.configHash !== configHash || state.network !== network) throw new Error('Recovery needs the matching config/network and a saved broadcast hash; inspect chain/API before further action');
      if (!state.txHash) {
        if (state.status === 'API_REJECTED') throw new Error(`The API refused this creation (${state.apiError?.message ?? 'no detail saved'}); nothing was created or signed, so there is nothing to resume`);
        if (state.status === 'DIRECT_PIN_PENDING') throw new Error('The rubric or the evaluation package was not pinned and read back in the earlier run, and nothing was signed: remove the state file and run the creation again');
        if (!['API_CREATED', 'DIRECT_PINNED'].includes(state.status) || state.creator?.toLowerCase() !== wallet.address.toLowerCase()) throw new Error('No safe pre-broadcast recovery state; reconcile chain/API manually');
        const bound = bindCreation(config, state.response, { apiCreatedAt: state.apiCreatedAt });
        await broadcast(state, bound);
        return;
      }
      const saved = bindCreation(config, state.response, { recovery: true });
      if (state.rawTransaction) verifySignedTransaction(state.rawTransaction, { network, method: 'createBounty', args: [saved.params], value: saved.value }, wallet.address, policy, state.txHash);
      const tx = await provider.getTransaction(state.txHash);
      let receipt = await provider.getTransactionReceipt(state.txHash);
      if (tx) {
        if (tx.from.toLowerCase() !== wallet.address.toLowerCase()) throw new Error('Saved transaction has wrong creator');
        verifyTransaction(tx, { network, method: 'createBounty', args: [saved.params], value: saved.value, maxValueWei: policy.maxValueWei });
      } else if (!receipt) {
        if (!state.rawTransaction) throw new Error('Saved transaction missing; reconcile its hash manually');
        bindCreation(config, state.response, { apiCreatedAt: state.apiCreatedAt });
        await beforeBroadcast({ jobId: state.response?.job?.jobId ?? null });
        await confirmSpendOrExit([`Rebroadcast exactly the saved signed transaction ${state.txHash}. No new nonce or API job.`, `Escrow: ${escrowAt}; reward ${config.bountyAmount} ETH`, `Submission deadline: ${new Date(Number(saved.params.submissionDeadline) * 1000).toISOString()}`, decisionText]);
        const sent = await provider.broadcastTransaction(state.rawTransaction);
        if (sent.hash !== state.txHash) throw new Error('RPC returned a different transaction hash');
        state.status = 'BROADCAST'; await saveState(statePath, state);
        receipt = await sent.wait();
      }
      if (!receipt) throw new Error('Transaction still pending; retry --resume later');
      await link(state, receipt); // Existing hash only; never creates another API job.
    } else if (direct) {
      const known = supportedModels(config.classId, classLibrary === undefined ? {} : { library: classLibrary });
      for (const note of known.notes) console.log(note);
      // the site's coverage check, from the keeper itself: no eligible arbiter is a refusal, as the site's is
      const coverage = await classCoverage({ provider, aggregatorAddress, classId: config.classId, maxOracleFee: terms.params.oracle.maxOracleFee, K: jury.K, contract, withBeacons: Boolean(terms.decision.withBeacons), creator: wallet.address });
      if (coverage.refusal) throw new Error(coverage.refusal);
      for (const warning of coverage.warnings) console.log(`Warning: ${warning}`);
      if (coverage.checked) console.log(`Class ${config.classId}: ${coverage.eligible} arbiter(s) eligible at this fee, read from the keeper${coverage.operators?.checked ? `, run by ${coverage.operators.distinct} operator(s)` : ''}.${coverage.beacons?.quorum != null && coverage.beacons.selectable != null ? ` Beacons: ${coverage.beacons.selectable} selectable for a quorum of ${coverage.beacons.quorum}.` : ''}`);
      const juryNodes = validateAndNormalizeJuryNodes({ classId: config.classId, juryNodes: config.juryNodes, supported: known.supported })
        .map((node, i) => ({ ...node, provider: String(config.juryNodes[i].provider).trim() }));
      if (config.iterations != null && (!Number.isInteger(config.iterations) || config.iterations < 1 || config.iterations > 10)) throw new Error('iterations must be an integer from 1 to 10');
      const common = { config, terms, network, juryNodes, maxQueryChars: known.maxQueryChars };
      // what can be refused from the request alone is refused here, before any review, state file or pin
      evaluationFiles(config, { juryNodes, outcomes: Number(terms.decision.outcomes), rubricCid: 'Qm' + 'a'.repeat(44), maxQueryChars: known.maxQueryChars });
      if (isDryRun()) {
        // nothing is pinned or signed: the CIDs shown are the raw CIDs of the bytes, which the pin target may answer in another form
        const dry = await directCreation(common);
        await broadcast(undefined, bindCreation(config, dry.response));
        return;
      }
      const target = pinTarget ?? (() => { const c = pinConfigFromEnv(); return { pinner: createPinner(c, { fetch: fetchApi }), gateway: c.gateway, options: {} }; })();
      await confirmSpendOrExit([`Commission ${config.procurementMode} work for ${terms.params.targetHunter}`, `Reward: ${config.bountyAmount} ETH; chain: ${network}`, `Threshold ${config.threshold}; ${windowText}`, decisionText, `Direct mode: no website call. The reviewed description and rubric are pinned to your pin target (${target.pinner.backend}), which makes them public; then review the exact transaction`, `Payout follows creator approval in its window or a passing round (Q of N juror scores); finalization is required.`]);
      // Reserve before anything is pinned. Existing state always stops duplicate creation.
      const state = { configHash, network, creator: wallet.address, status: 'DIRECT_PIN_PENDING' };
      await fs.writeFile(statePath, JSON.stringify(state, null, 2), { flag: 'wx', mode: 0o600 });
      const apiCreatedAt = Math.floor(Date.now() / 1000);
      const made = await directCreation({ ...common, now: apiCreatedAt, pinner: target.pinner, gateway: target.gateway, fetch: fetchApi, pinOptions: target.options ?? {}, log: (line) => console.log(line) });
      state.response = made.response; state.apiCreatedAt = apiCreatedAt; state.status = 'DIRECT_PINNED';
      await saveState(statePath, state);
      await broadcast(state, bindCreation(config, made.response, { apiCreatedAt }));
    } else {
      const supported = await getSupportedModelsForClass(baseUrl, apiKey, config.classId);
      // Checked against the class case-insensitively, but sent with the providers as written: a wager's Jury line
      // names them as the create page does ("OpenAI"), and the server compares that line with these nodes.
      const juryNodes = validateAndNormalizeJuryNodes({ classId: config.classId, juryNodes: config.juryNodes, supported })
        .map((node, i) => ({ ...node, provider: String(config.juryNodes[i].provider).trim() }));
      if (config.iterations != null && (!Number.isInteger(config.iterations) || config.iterations < 1 || config.iterations > 10)) throw new Error('iterations must be an integer from 1 to 10');
      let response, state, apiCreatedAt;
      if (isDryRun()) {
        if (!arg('prepared')) throw new Error('Exact financial dry-run requires --prepared saved API response; no API job was created. For wallet-free drafting use verdikta-discover.');
        const prepared = JSON.parse(await fs.readFile(arg('prepared'), 'utf8'));
        response = prepared.response ?? prepared;
        apiCreatedAt = prepared.apiCreatedAt; // Prefer a saved API_CREATED state for older responses.
      } else {
        await confirmSpendOrExit([`Commission ${config.procurementMode} work for ${terms.params.targetHunter}`, `Reward: ${config.bountyAmount} ETH; chain: ${network}`, `Threshold ${config.threshold}; ${windowText}`, decisionText, `Publish the reviewed description/rubric; then review exact transaction`, `Payout follows creator approval in its window or a passing round (Q of N juror scores); finalization is required. A soft fail or a round without a result may re-run (up to 6 rounds, each within 2 hours).`]);
        // Reserve before mutation. Existing state always stops duplicate creation.
        state = { configHash, network, creator: wallet.address, status: 'API_CREATE_PENDING' };
        await fs.writeFile(statePath, JSON.stringify(state, null, 2), { flag: 'wx', mode: 0o600 });
        const o = terms.params.oracle;
        // The server's own refusal (a 4xx, or an error carrying its code, such as 503 WAGER_COUNTER_UNVERIFIED) is
        // definitive: API_REJECTED, nothing created or signed. A transport failure or a bare gateway 5xx stays
        // API_CREATE_PENDING, since the server may have created the job.
        response = await api('/jobs/create', {
          title: config.title, description: config.description, workProductType: config.workProductType || 'research',
          creator: wallet.address, bountyAmount: config.bountyAmount, threshold: config.threshold,
          classId: config.classId,
          ...(terms.submissionDeadline != null ? { submissionDeadline: Number(terms.submissionDeadline) } : { submissionWindowHours: config.submissionWindowHours }),
          procurementMode: config.procurementMode, targetHunter: terms.params.targetHunter, rubricJson: config.rubricJson, juryNodes,
          ...(config.iterations != null ? { iterations: config.iterations } : {}),
          ...(config.publicSubmissions != null ? { publicSubmissions: config.publicSubmissions === true } : {}),
          creatorDeterminationPayment: config.creatorDeterminationPayment ?? config.bountyAmount,
          arbiterDeterminationPayment: config.arbiterDeterminationPayment ?? config.bountyAmount,
          creatorAssessmentWindowSeconds: Number(terms.params.creatorAssessmentWindowSize),
          oracleMaxOracleFee: o.maxOracleFee.toString(), oracleAlpha: Number(o.alpha),
          oracleEstimatedBaseCost: o.estimatedBaseCost.toString(), oracleMaxFeeBasedScaling: Number(o.maxFeeBasedScaling),
          // Every v2 setting explicit, so the server picks no class and converts no price for this bounty.
          ...decisionBody(terms.decision),
        }).catch(async error => {
          if (error.status != null && (error.status < 500 || error.code)) { state.status = 'API_REJECTED'; state.apiError = { status: error.status, code: error.code, message: error.message }; await saveState(statePath, state); }
          throw error;
        });
        apiCreatedAt = Math.floor(Date.now() / 1000);
        state.response = response; state.apiCreatedAt = apiCreatedAt; state.status = 'API_CREATED';
        await saveState(statePath, state);
      }
      const bound = bindCreation(config, response, { apiCreatedAt });
      await broadcast(state, bound);
    }
  } finally { provider.destroy(); }
}

if (isMain(import.meta.url)) {
  await runCreate(await import('./_lib.js'));
}

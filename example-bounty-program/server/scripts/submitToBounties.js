#!/usr/bin/env node
/**
 * AI-Powered Bounty Submission Script
 *
 * Fetches open bounties, uses AI to generate content matching the rubric,
 * and submits the work. Useful for testing the full bounty workflow.
 *
 * LEARNING FEATURE: The script automatically fetches feedback from past
 * submissions (via their justification CIDs from IPFS) and uses that feedback
 * to help the AI generate better submissions. Each subsequent submission
 * should score higher as it learns from previous evaluator feedback.
 *
 * Usage:
 *   node scripts/submitToBounties.js --count 1
 *   NETWORK=base node scripts/submitToBounties.js --count 1
 *   node scripts/submitToBounties.js --count 3 --bounty-id 5
 *   node scripts/submitToBounties.js --count 1 --dry-run
 *   node scripts/submitToBounties.js --bounty-id 5 --draw   (also draw the jury if no keeper does)
 *
 * Environment Variables Required (in .env or .env.secrets):
 *   ANTHROPIC_API_KEY - API key for Claude AI
 *   PRIVATE_KEY - Private key for signing transactions (without 0x prefix)
 *   NETWORK - Network to use (base or base-sepolia)
 *   BOUNTY_ESCROW_ADDRESS_BASE / BOUNTY_ESCROW_ADDRESS_BASE_SEPOLIA - Contract addresses
 *
 * Optional:
 *   AI_MODEL - Claude model to use (default: claude-sonnet-4-20250514)
 *   API_URL / HOST+PORT - Backend API URL
 *   PINATA_GATEWAY - Pinata gateway URL for faster IPFS fetches
 */

const path = require('path');
const fs = require('fs');

// Load main .env first
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

// Load secrets file if it exists
const secretsPath = path.join(__dirname, '..', '..', '..', '..', 'secrets', '.env.secrets');
if (fs.existsSync(secretsPath)) {
  require('dotenv').config({ path: secretsPath, override: true });
  console.log('✓ Loaded secrets from:', secretsPath);
} else {
  console.log('⚠ Secrets file not found:', secretsPath);
}

const { ethers } = require('ethers');

// Use server config for network-aware settings
const { config: serverConfig } = require('../config');
const { takeEscrowOption, confirmEscrowSite } = require('./_escrowSite');

// =============================================================================
// CONFIGURATION
// =============================================================================

const buildApiUrl = () => {
  if (process.env.API_URL) return process.env.API_URL;
  const host = process.env.HOST === '0.0.0.0' ? 'localhost' : (process.env.HOST || 'localhost');
  // Use network-specific ports: base=5005, base-sepolia=5006
  const port = serverConfig.network === 'base' ? 5005 : 5006;
  return `http://${host}:${port}`;
};

const CONFIG = {
  apiUrl: buildApiUrl(),
  rpcUrl: serverConfig.rpcUrl,
  // --escrow <address> (or BOUNTY_ESCROW) names another escrow of the network: scripts/_escrowSite.js
  contractAddress: takeEscrowOption() || serverConfig.bountyEscrowAddress,
  privateKey: process.env.PRIVATE_KEY,
  chainId: serverConfig.chainId,
  network: serverConfig.network,
  anthropicApiKey: process.env.ANTHROPIC_API_KEY,
  aiModel: process.env.AI_MODEL || 'claude-sonnet-4-20250514',
  ipfsGateway: serverConfig.ipfsGateway || 'https://ipfs.io',
  botApiKey: process.env.BOT_API_KEY,
};

// =============================================================================
// RETRY HELPER
// =============================================================================

/**
 * Retry a function with exponential backoff
 * @param {Function} fn - Async function to retry
 * @param {Object} options - Retry options
 * @param {number} options.maxRetries - Maximum number of retries (default: 3)
 * @param {number} options.baseDelayMs - Base delay in milliseconds (default: 2000)
 * @param {string} options.label - Label for logging (default: 'operation')
 * @returns {Promise<any>} - Result of the function
 */
// Errors that should not be retried (definitive failures, not transient)
const NON_RETRYABLE_ERRORS = [
  'another submission already passed',
  'bounty not open',
  'deadline passed',
  'not prepared',
  'only hunter',
];

function isRetryableError(error) {
  const msg = (error.message || '').toLowerCase();
  const reason = (error.reason || '').toLowerCase();
  const combined = msg + ' ' + reason;
  return !NON_RETRYABLE_ERRORS.some(pattern => combined.includes(pattern));
}

async function withRetry(fn, { maxRetries = 3, baseDelayMs = 2000, label = 'operation' } = {}) {
  let lastError;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;

      // Don't retry on definitive failures
      if (!isRetryableError(error)) {
        throw error;
      }

      if (attempt < maxRetries) {
        const delay = baseDelayMs * Math.pow(2, attempt - 1);
        console.log(`    ⚠ ${label} failed (attempt ${attempt}/${maxRetries}): ${error.message}`);
        console.log(`    Retrying in ${delay / 1000}s...`);
        await new Promise(resolve => setTimeout(resolve, delay));
      }
    }
  }
  throw lastError;
}

// =============================================================================
// CLI ARGUMENT PARSING
// =============================================================================

function parseArgs() {
  const args = process.argv.slice(2);
  const options = {
    count: 1,
    bountyId: null,
    dryRun: false,
    draw: false,
  };

  for (let i = 0; i < args.length; i++) {
    switch (args[i]) {
      case '--count':
      case '-c':
        options.count = parseInt(args[++i]) || 1;
        break;
      case '--bounty-id':
      case '-b':
        options.bountyId = parseInt(args[++i]);
        break;
      case '--dry-run':
      case '-d':
        options.dryRun = true;
        break;
      case '--draw':
        options.draw = true;
        break;
      case '--model':
      case '-m':
        options.model = args[++i];
        break;
      case '--help':
      case '-h':
        console.log(`
AI-Powered Bounty Submission Script

Usage:
  node scripts/submitToBounties.js [options]

Options:
  --count, -c <n>       Number of submissions to make (default: 1)
  --bounty-id, -b <id>  Target specific bounty by on-chain ID
  --model, -m <model>   AI model to use (default: claude-sonnet-4-20250514)
                        Try: claude-opus-4-20250514 for higher quality
  --draw                After starting, wait (up to 3 min) and send drawJury when
                        the round is due a draw. The server's keeper usually draws
                        it; use this when the server runs without a keeper.
  --dry-run, -d         Show what would be submitted without actually submitting
  --help, -h            Show this help message
  --escrow <address>       Work on another BountyEscrow of the network (default: the one in .env).
                           API_URL must be the site that serves it; the script checks (GET /api/escrows)

The start attaches startValue(bountyId), read live: the round's prepay (the
unspent part is refunded) plus the bounty's hunter bond (returned unless a hard
fail forfeits it). The script does not wait for the result; finalize, close or
re-run later with scripts/claimResults.js.

Examples:
  node scripts/submitToBounties.js --count 1
  node scripts/submitToBounties.js --bounty-id 17 --model claude-opus-4-20250514
  node scripts/submitToBounties.js --bounty-id 17 --draw
        `);
        process.exit(0);
    }
  }

  return options;
}

// =============================================================================
// API HELPERS
// =============================================================================

function getAuthHeaders() {
  const headers = {};
  if (CONFIG.botApiKey) {
    headers['X-Bot-API-Key'] = CONFIG.botApiKey;
  }
  return headers;
}

// Backwards-compatible alias
const getBotHeaders = getAuthHeaders;

async function fetchOpenBounties() {
  const response = await fetch(`${CONFIG.apiUrl}/api/jobs?status=OPEN`, {
    headers: getBotHeaders(),
  });
  if (!response.ok) throw new Error(`Failed to fetch bounties: ${response.status}`);
  const data = await response.json();
  return data.jobs || [];
}

async function fetchBountyDetails(jobId) {
  const response = await fetch(`${CONFIG.apiUrl}/api/jobs/${jobId}?includeRubric=true`, {
    headers: getBotHeaders(),
  });
  if (!response.ok) throw new Error(`Failed to fetch bounty ${jobId}: ${response.status}`);
  const data = await response.json();
  return data.job;
}

/**
 * Check if a bounty is still winnable (no passing submissions yet)
 * Returns: { winnable: boolean, reason?: string, submission?: object }
 */
function isBountyWinnable(bounty, hunterAddress = null) {
  if (!bounty.submissions || bounty.submissions.length === 0) {
    return { winnable: true };
  }

  const threshold = bounty.threshold || 80;

  // Check if any submission has already passed (finalized)
  // Check both backend status and on-chain status
  const passingStatuses = ['PassedPaid', 'PassedUnpaid', 'APPROVED', 'ACCEPTED'];
  const passedSubmission = bounty.submissions.find(s =>
    passingStatuses.includes(s.status) || passingStatuses.includes(s.onChainStatus)
  );

  if (passedSubmission) {
    return { winnable: false, reason: 'finalized winner', submission: passedSubmission };
  }

  // Check if any submission has a passing score (even if not finalized yet)
  const passingScoreSubmission = bounty.submissions.find(s => {
    const score = s.acceptance ?? s.score;
    return score != null && score >= threshold;
  });

  if (passingScoreSubmission) {
    return { winnable: false, reason: 'passing score (not finalized)', submission: passingScoreSubmission };
  }

  // Check if this hunter already has a pending submission (avoid duplicates)
  if (hunterAddress) {
    const pendingStatuses = ['Prepared', 'PREPARED', 'PendingVerdikta', 'PENDING_EVALUATION', 'PendingCreatorApproval',
      'AwaitingRerun', 'AWAITING_RERUN', 'SOFT_FAIL_PENDING_FINALIZATION', 'NO_RESULT_PENDING_CLOSE'];
    const hunterPendingSubmission = bounty.submissions.find(s =>
      s.hunter?.toLowerCase() === hunterAddress.toLowerCase() &&
      (pendingStatuses.includes(s.status) || pendingStatuses.includes(s.onChainStatus))
    );

    if (hunterPendingSubmission) {
      return { winnable: false, reason: 'you already have a pending submission', submission: hunterPendingSubmission };
    }
  }
  // This lets multiple hunters race fairly - only the first to pass wins.

  return { winnable: true };
}

async function fetchFromIPFS(cid) {
  const pinataGateway = process.env.PINATA_GATEWAY || 'https://gateway.pinata.cloud';
  const pinataKey = process.env.IPFS_PINNING_KEY || process.env.PINATA_JWT;

  const gateways = [
    { url: pinataGateway, useAuth: true },
    { url: CONFIG.ipfsGateway, useAuth: false },
    { url: 'https://ipfs.io', useAuth: false },
  ];

  for (const { url: gateway, useAuth } of gateways) {
    try {
      const headers = {};
      // Add Pinata authentication if available and this is a Pinata gateway
      if (useAuth && pinataKey && gateway.includes('pinata')) {
        headers['Authorization'] = `Bearer ${pinataKey}`;
      }

      const response = await fetch(`${gateway}/ipfs/${cid}`, {
        headers,
        signal: AbortSignal.timeout(15000)
      });
      if (response.ok) {
        const contentType = response.headers.get('content-type') || '';
        if (contentType.includes('application/json')) {
          return await response.json();
        }
        return await response.text();
      }
    } catch (e) {
      continue;
    }
  }
  throw new Error(`Failed to fetch CID ${cid} from IPFS`);
}

/**
 * Fetch past submission feedback (justifications) for a bounty.
 * Asks the escrow's lens (getOracleResult) for submissions whose current round has a
 * result that the backend has not recorded yet (not finalized).
 * Returns an array of { score, threshold, passed, justification } objects
 */
async function fetchPastFeedback(bounty, provider, onChainBountyId) {
  if (!bounty.submissions || bounty.submissions.length === 0) {
    return [];
  }

  const threshold = bounty.threshold || 80;
  const feedback = [];

  // The escrow (merged lens ABI): getOracleResult reads the round without the aggregator ABI.
  const escrow = new ethers.Contract(CONFIG.contractAddress, BOUNTY_ESCROW_ABI, provider);

  for (const sub of bounty.submissions) {
    const subId = sub.submissionId ?? sub.onChainSubmissionId ?? '?';

    // First, check if we have justificationCids from finalized submission
    let justificationCids = sub.justificationCids || '';
    let score = sub.acceptance ?? sub.score ?? null;

    // If no justification yet but the submission was started, ask the lens for its round
    if ((!justificationCids || justificationCids === '') && sub.verdiktaAggId &&
        sub.verdiktaAggId !== '0x0000000000000000000000000000000000000000000000000000000000000000' &&
        Number.isInteger(Number(subId))) {
      try {
        console.log(`    Submission #${subId}: Checking the escrow for a round result...`);
        const r = await escrow.getOracleResult(onChainBountyId, Number(subId));

        if (r.hasResult && r.justificationCids && r.justificationCids.length > 0) {
          justificationCids = r.justificationCids;
          // scores are [reject, accept] on 0..1e6; normalize acceptance to 0-100
          const s = Array.from(r.scores).map(Number);
          score = (s.length === 2 ? s[1] : s[0]) / 10000;
          console.log(`    Submission #${subId}: Found! Score: ${score.toFixed(1)}% (outcome ${ORACLE_OUTCOMES[Number(r.outcome)]}, ${r.passCount} juror(s) at the threshold)`);
        } else {
          console.log(`    Submission #${subId}: Evaluation not ready yet`);
          continue;
        }
      } catch (e) {
        console.log(`    Submission #${subId}: Could not read the round result: ${e.message}`);
        continue;
      }
    }

    // Skip if still no justification
    if (!justificationCids || justificationCids === '') {
      console.log(`    Submission #${subId}: No justification available (status: ${sub.status})`);
      continue;
    }

    // Parse justification CIDs (can be comma-separated)
    const cids = justificationCids.split(',')
      .map(cid => cid.trim())
      .filter(cid => cid.length > 0 && cid !== '0');

    if (cids.length === 0) continue;

    // Skip if no score
    if (score === null) {
      console.log(`    Submission #${subId}: No score available`);
      continue;
    }

    const passed = score >= threshold;

    // Fetch justification content from the first CID
    try {
      console.log(`    Submission #${subId}: Fetching justification from IPFS...`);
      const content = await fetchFromIPFS(cids[0]);

      // Extract justification text
      let justificationText = '';
      if (typeof content === 'object' && content.justification) {
        justificationText = content.justification;
      } else if (typeof content === 'string') {
        justificationText = content;
      }

      if (justificationText) {
        // Also fetch the work product content if available
        let workProduct = null;
        if (sub.hunterCid) {
          try {
            console.log(`    Submission #${subId}: Fetching work product...`);
            const wpContent = await fetchFromIPFS(sub.hunterCid);
            // Work product might be JSON with files array or plain text
            if (typeof wpContent === 'object' && wpContent.files) {
              // If it's a structured submission, extract the content
              workProduct = JSON.stringify(wpContent, null, 2);
            } else if (typeof wpContent === 'string') {
              workProduct = wpContent;
            }
          } catch (wpErr) {
            console.log(`    Submission #${subId}: Could not fetch work product: ${wpErr.message}`);
          }
        }

        feedback.push({
          submissionId: subId,
          score,
          threshold,
          passed,
          justification: justificationText,
          workProduct,
          status: sub.status,
        });
      }
    } catch (e) {
      console.log(`    Submission #${subId}: Could not fetch from IPFS: ${e.message}`);
    }
  }

  return feedback;
}

// =============================================================================
// AI CONTENT GENERATION
// =============================================================================

async function generateContent(bounty, rubric, pastFeedback = [], modelOverride = null) {
  if (!CONFIG.anthropicApiKey) {
    throw new Error('ANTHROPIC_API_KEY not set in environment');
  }

  const model = modelOverride || CONFIG.aiModel;
  const prompt = buildPrompt(bounty, rubric, pastFeedback);

  const response = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': CONFIG.anthropicApiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: model,
      max_tokens: 4096,
      messages: [{ role: 'user', content: prompt }],
    }),
  });

  if (!response.ok) {
    const error = await response.text();
    throw new Error(`AI API error: ${response.status} - ${error}`);
  }

  const data = await response.json();
  return data.content[0].text;
}

function buildPrompt(bounty, rubric, pastFeedback = []) {
  let rubricText = '';

  if (rubric) {
    if (rubric.criteria) {
      rubricText = '\n\nGRADING CRITERIA:\n';
      for (const [name, criterion] of Object.entries(rubric.criteria)) {
        rubricText += `\n${name.toUpperCase()}`;
        if (criterion.mustPass) rubricText += ' (MUST PASS)';
        if (criterion.weight) rubricText += ` [Weight: ${criterion.weight}%]`;
        rubricText += `\n${criterion.description || ''}\n`;
      }
    }
    if (rubric.forbiddenContent) {
      rubricText += '\n\nFORBIDDEN CONTENT (will cause automatic failure):\n';
      rubric.forbiddenContent.forEach(item => {
        rubricText += `- ${item}\n`;
      });
    }
  }

  // Build focused feedback - simple and direct
  let feedbackText = '';
  if (pastFeedback.length > 0) {
    const threshold = pastFeedback[0].threshold || 80;
    const bestSubmission = [...pastFeedback].sort((a, b) => b.score - a.score)[0];

    feedbackText = '\n\nPREVIOUS ATTEMPT SCORED: ' + bestSubmission.score.toFixed(0) + '% (need ' + threshold + '% to pass)\n\n';

    // Extract the key criticism from the feedback
    if (bestSubmission.justification) {
      feedbackText += 'EVALUATOR FEEDBACK:\n';
      feedbackText += bestSubmission.justification;
      feedbackText += '\n\n';
    }

    feedbackText += 'YOUR TASK: Create a submission that fixes the issues mentioned above and scores ' + threshold + '%+.\n\n';
  }

  return `You are completing a bounty task. Generate high-quality content that meets ALL the requirements.

TASK TITLE: ${bounty.title}

TASK DESCRIPTION:
${bounty.description}

WORK PRODUCT TYPE: ${bounty.workProductType || 'Written Content'}
${rubricText}
${feedbackText}

INSTRUCTIONS:
1. Your response should be the ACTUAL CONTENT only - no meta-commentary or explanations
2. Address ALL grading criteria thoroughly, especially any marked "MUST PASS"
3. Avoid any forbidden content
4. Be thorough, professional, and comprehensive
5. The content should be ready to submit as-is

Generate the content now:`;
}

// =============================================================================
// SUBMISSION
// =============================================================================

async function submitWork(jobId, content, hunter, dryRun) {
  if (dryRun) {
    console.log(`  [DRY RUN] Would submit ${content.length} characters to job ${jobId}`);
    console.log(`  [DRY RUN] First 200 chars: ${content.substring(0, 200)}...`);
    return { success: true, dryRun: true };
  }

  // Create a temporary file with the content
  const tmpDir = path.join(__dirname, '..', 'tmp');
  await fs.promises.mkdir(tmpDir, { recursive: true });

  const filename = `submission-${Date.now()}.md`;
  const filepath = path.join(tmpDir, filename);
  await fs.promises.writeFile(filepath, content);

  try {
    // Submit via multipart form using axios (works better with form-data)
    const FormData = (await import('form-data')).default;
    const axios = (await import('axios')).default;

    const form = new FormData();
    form.append('hunter', hunter);
    form.append('submissionNarrative', 'AI-generated submission for testing purposes.');
    form.append('files', fs.createReadStream(filepath), { filename });
    form.append('fileDescriptions', JSON.stringify({ [filename]: 'AI-generated content' }));

    const headers = { ...form.getHeaders(), ...getBotHeaders() };
    const response = await axios.post(
      `${CONFIG.apiUrl}/api/jobs/${jobId}/submit`,
      form,
      { headers }
    );

    return response.data;
  } catch (error) {
    if (error.response) {
      throw new Error(`Submission failed: ${error.response.status} - ${JSON.stringify(error.response.data)}`);
    }
    throw error;
  } finally {
    // Clean up temp file
    await fs.promises.unlink(filepath).catch(() => {});
  }
}

// =============================================================================
// BLOCKCHAIN INTERACTION
// =============================================================================

// v2 BountyEscrow, merged escrow + lens ABI: the escrow names its one aggregator (aggregator();
// each bounty carries its own jury), and round results are read through the lens (getOracleResult, nextAction) at the escrow address.
const BOUNTY_ESCROW_ABI = require('../../onchain/abi/BountyEscrow.json');
const { PHASES, OUTCOMES: ORACLE_OUTCOMES, SUBMISSION_STATUSES } = require('../utils/aggregatorAbi');

// On-chain submission status codes (BountyEscrow.SubmissionStatus):
// 0 Prepared, 1 PendingVerdikta, 2 Failed, 3 PassedPaid, 4 PassedUnpaid,
// 5 PendingCreatorApproval, 6 AwaitingRerun
const ON_CHAIN_STATUS = Object.fromEntries(SUBMISSION_STATUSES.map((s, i) => [i, s]));

// How long --draw keeps trying to get the jury drawn after the start.
const DRAW_WAIT_MS = 3 * 60_000;
const DRAW_POLL_MS = 5_000;

async function getWallet() {
  if (!CONFIG.privateKey) {
    throw new Error('PRIVATE_KEY not set');
  }
  const provider = new ethers.JsonRpcProvider(CONFIG.rpcUrl);
  return new ethers.Wallet(CONFIG.privateKey, provider);
}

/**
 * Check on-chain if any submission has already passed (status 3 or 4)
 * Also asks the lens whether a round in flight already passes (Q-of-N, not yet finalized)
 * Returns { hasWinner, winnerInfo } where winnerInfo contains details if found
 */
async function checkOnChainWinner(provider, onChainBountyId, threshold) {
  const contract = new ethers.Contract(CONFIG.contractAddress, BOUNTY_ESCROW_ABI, provider);

  // Helper to add timeout to promises
  const withTimeout = (promise, ms, label) => {
    return Promise.race([
      promise,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error(`Timeout: ${label} took longer than ${ms}ms`)), ms)
      )
    ]);
  };

  try {
    const bounty = await withTimeout(
      contract.getBounty(onChainBountyId),
      10000,
      'getBounty'
    );
    const submissionCount = Number(bounty.submissions);
    const evaluationCid = bounty.evaluationCid;

    if (submissionCount === 0) {
      return { hasWinner: false, evaluationCid };
    }

    // Check each submission for passing status
    let checkedCount = 0;
    for (let i = 0; i < submissionCount; i++) {
      try {
        const sub = await withTimeout(
          contract.getSubmission(onChainBountyId, i),
          10000,
          `getSubmission(${i})`
        );
        const status = Number(sub.status);
        checkedCount++;

        // Status 3 = PassedPaid, 4 = PassedUnpaid (check both naming conventions)
        if (status === 3 || status === 4) {
          return {
            hasWinner: true,
            winnerInfo: {
              submissionId: i,
              hunter: sub.hunter,
              status: ON_CHAIN_STATUS[status] || `Status ${status}`,
              acceptance: Number(sub.acceptance),
            }
          };
        }

        // Status 1 = PendingVerdikta - ask the lens whether its round already passes (Q-of-N)
        if (status === 1) {
          try {
            const r = await withTimeout(
              contract.getOracleResult(onChainBountyId, i),
              10000,
              `getOracleResult(${i})`
            );

            if (r.hasResult && Number(r.outcome) === 2) {   // 2 = pass
              const s = Array.from(r.scores).map(Number);
              return {
                hasWinner: true,
                winnerInfo: {
                  submissionId: i,
                  hunter: sub.hunter,
                  status: `PendingVerdikta (passed ${r.passCount} juror(s) at ${threshold}%, awaiting finalization)`,
                  acceptance: s.length ? (s.length === 2 ? s[1] : s[0]) / 10000 : 'n/a',
                }
              };
            }
          } catch (lensError) {
            // Lens query failed, continue checking other submissions
          }
        }
      } catch (subError) {
        // Submission might have been cancelled, doesn't exist, or timed out
        // Continue checking other submissions
        continue;
      }
    }

    return { hasWinner: false, submissionCount: checkedCount, evaluationCid };
  } catch (error) {
    // Try custom error decoding
    let errorMsg = error.message;
    if (error.data) {
      try {
        const parsed = contract.interface.parseError(error.data);
        if (parsed) {
          const args = parsed.args.length ? `(${parsed.args.join(', ')})` : '';
          errorMsg = parsed.name + args;
        }
      } catch {}
    }
    // Only warn for unexpected errors (not submission fetch errors, which are handled above)
    if (!errorMsg?.toLowerCase().includes('bad submissionid') && !errorMsg?.toLowerCase().includes('badsubmissionid')) {
      console.log(`  Warning: Could not check on-chain status: ${errorMsg}`);
    }
    return { hasWinner: false, error: errorMsg };
  }
}

async function startSubmissionOnChain(wallet, bountyId, evaluationCid, hunterCid, isWindowed = false) {
  const contract = new ethers.Contract(CONFIG.contractAddress, BOUNTY_ESCROW_ABI, wallet);

  // Check ETH balance first (skipped for windowed bounties — ETH isn't attached until after window expiry)
  let ethBalance = 0n;
  if (!isWindowed) {
    ethBalance = await wallet.provider.getBalance(wallet.address);
    console.log(`    ETH balance: ${ethers.formatEther(ethBalance)} ETH`);
  }

  // No creator window: ONE call, submitAndStart, records the submission and starts its round, with
  // startValue(bountyId) as msg.value: the round's prepay (requiredPrepay; the unspent part is
  // refunded when the round resolves) plus the bounty's hunter bond (returned unless a hard fail
  // forfeits it to the creator), read live. A call that reverts leaves nothing behind, so a retry
  // cannot create an orphan. (prepareSubmission reverts on these bounties.)
  if (!isWindowed) {
  console.log('    Submitting and starting evaluation...');
  let startReceipt;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const [value, prepay] = await Promise.all([contract.startValue(bountyId), contract.requiredPrepay(bountyId)]);
      console.log(`    Start value: ${ethers.formatEther(value)} ETH (prepay ${ethers.formatEther(prepay)} + bond ${ethers.formatEther(value - prepay)})`);
      // Check if we have enough ETH (plus gas headroom is the caller's concern)
      if (ethBalance < value) {
        throw new Error(`Insufficient ETH: need ${ethers.formatEther(value)} ETH, have ${ethers.formatEther(ethBalance)} ETH`);
      }
      const startTx = await contract.submitAndStart(bountyId, evaluationCid, hunterCid, { value });
      startReceipt = await startTx.wait();
      console.log(`    Submit tx: ${startReceipt.hash}`);
      break;
    } catch (error) {
      // Try custom error decoding, then fall back to reason/message
      let decoded = null;
      if (error.data) {
        try {
          const parsed = contract.interface.parseError(error.data);
          if (parsed) {
            const args = parsed.args.length ? `(${parsed.args.join(', ')})` : '';
            decoded = parsed.name + args;
          }
        } catch {}
      }
      const msg = (decoded || error.message || '').toLowerCase();
      const reason = (error.reason || '').toLowerCase();
      // Check for non-retryable errors
      if (msg.includes('another submission already passed') || msg.includes('anothersubmissionalreadypassed') ||
          reason.includes('another submission already passed') || msg.includes('insufficient eth')) {
        throw error; // Don't retry
      }
      if (attempt < 3) {
        console.log(`    ⚠ Submit failed (attempt ${attempt}/3): ${decoded || error.reason || error.message}`);
        console.log(`    Waiting 3s before retry...`);
        await new Promise(resolve => setTimeout(resolve, 3000));
      } else {
        throw error;
      }
    }
  }

  let submissionId, evalWallet;
  for (const log of startReceipt.logs) {
    try {
      const parsed = contract.interface.parseLog(log);
      if (parsed?.name === 'SubmissionPrepared') {
        submissionId = parsed.args.submissionId;
        evalWallet = parsed.args.evalWallet;
        break;
      }
    } catch (e) {
      // Not our event
    }
  }
  if (submissionId == null) {
    throw new Error('Failed to parse SubmissionPrepared event');
  }
  console.log(`    Submission ID: ${submissionId}, EvalWallet: ${evalWallet}`);
  return {
    submissionId: submissionId.toString(),
    evalWallet,
    txHash: startReceipt.hash,
    blockNumber: startReceipt.blockNumber,
  };
  }

  // Step 1: Prepare submission on-chain (only do this ONCE, not on retry)
  //
  // The oracle request settings (maxOracleFee, alpha, estimatedBaseCost,
  // maxFeeBasedScaling) are chosen by the bounty CREATOR at createBounty and
  // applied by the contract; the hunter supplies only the two CIDs. ethMaxBudget
  // (the prepay) is derived from bounty.oracle.maxOracleFee and is the same for
  // every submission to the bounty.
  console.log('    Preparing submission on-chain...');
  const prepareTx = await contract.prepareSubmission(
    bountyId,
    evaluationCid,
    hunterCid
  );

  const prepareReceipt = await prepareTx.wait();
  console.log(`    Prepare tx: ${prepareReceipt.hash}`);

  // Parse the SubmissionPrepared event to get submissionId, evalWallet, ethMaxBudget
  let submissionId, evalWallet, ethMaxBudget;
  for (const log of prepareReceipt.logs) {
    try {
      const parsed = contract.interface.parseLog(log);
      if (parsed?.name === 'SubmissionPrepared') {
        // Named access — field order changed in the September 2026 revision.
        submissionId = parsed.args.submissionId;
        evalWallet = parsed.args.evalWallet;
        ethMaxBudget = parsed.args.ethMaxBudget;
        break;
      }
    } catch (e) {
      // Not our event
    }
  }

  if (submissionId == null) {
    throw new Error('Failed to parse SubmissionPrepared event');
  }

  console.log(`    Submission ID: ${submissionId}, EvalWallet: ${evalWallet}`);
  console.log(`    ETH prepay estimate: ${ethers.formatEther(ethMaxBudget)} ETH (the start attaches the live startValue: prepay + bond)`);

  // Stop here: the submission is in PendingCreatorApproval. The creator may approve directly, or
  // after the window expires anyone can call startPreparedSubmission (which attaches the ETH then).
  return {
    submissionId: submissionId.toString(),
    evalWallet,
    txHash: prepareReceipt.hash,
    blockNumber: prepareReceipt.blockNumber,
    windowed: true,
  };
}


/**
 * --draw: get the started round's jury drawn. The server's keeper normally does this; here the
 * hunter sends drawJury(bountyId, submissionId) itself whenever the lens says DRAW (from two blocks
 * after the start; a beacon bounty needs a second draw once its beacon values are in), until the
 * round reaches its commit phase or DRAW_WAIT_MS passes. Never throws.
 */
async function driveDraw(wallet, bountyId, submissionId) {
  const contract = new ethers.Contract(CONFIG.contractAddress, BOUNTY_ESCROW_ABI, wallet);
  const until = Date.now() + DRAW_WAIT_MS;
  let draws = 0;
  while (Date.now() < until) {
    try {
      const [action, r] = await Promise.all([
        contract.nextAction(bountyId, submissionId),
        contract.getOracleResult(bountyId, submissionId),
      ]);
      const phase = Number(r.phase);
      // 1 draw, 2 beacons; 3+ = drawn (commit, closing, reveal, ...)
      if (phase >= 3 || (action !== 'DRAW' && action !== 'AWAIT_ORACLE')) {
        console.log(`    Round phase: ${PHASES[phase] || phase}, nextAction: ${action}${draws ? ` (${draws} draw tx(s) sent)` : ''}`);
        return { drawn: phase >= 3, action: String(action) };
      }
      if (action === 'DRAW') {
        try {
          await contract.drawJury.estimateGas(bountyId, submissionId);
          const tx = await contract.drawJury(bountyId, submissionId);
          console.log(`    drawJury tx: ${tx.hash}`);
          await tx.wait();
          draws++;
          continue;
        } catch (e) {
          // Someone (the keeper) drew first, or too early: re-read and go on.
          console.log(`    drawJury not sent: ${e.reason || e.shortMessage || e.message}`);
        }
      }
    } catch (e) {
      console.log(`    Could not read the round: ${e.shortMessage || e.message}`);
    }
    await new Promise(resolve => setTimeout(resolve, DRAW_POLL_MS));
  }
  console.log('    Jury not drawn yet; the server keeper (or anyone) can draw it: POST /api/jobs/:jobId/submissions/:id/draw');
  return { drawn: false };
}

// =============================================================================
// MAIN
// =============================================================================

async function main() {
  const options = parseArgs();

  const activeModel = options.model || CONFIG.aiModel;

  console.log('============================================================');
  console.log('AI-Powered Bounty Submission Script');
  console.log('============================================================');
  console.log(`Target:    ${options.bountyId ? `Bounty #${options.bountyId}` : 'Any open bounty'}`);
  console.log(`Count:     ${options.count}`);
  console.log(`AI Model:  ${activeModel}`);
  console.log(`Dry Run:   ${options.dryRun ? 'Yes' : 'No'}`);
  console.log('============================================================\n');

  // Validate configuration
  if (!CONFIG.anthropicApiKey) {
    console.error('Error: ANTHROPIC_API_KEY not set in environment');
    process.exit(1);
  }
  // Bounty ids come from the API and go to the chain: both must be the same escrow.
  await confirmEscrowSite(CONFIG);

  // Get wallet
  let wallet, hunterAddress;
  try {
    wallet = await getWallet();
    hunterAddress = wallet.address;
    console.log(`Hunter wallet: ${hunterAddress}`);
    console.log(`RPC URL: ${CONFIG.rpcUrl}`);
    console.log(`Contract: ${CONFIG.contractAddress}\n`);
  } catch (e) {
    console.error(`Error: ${e.message}`);
    process.exit(1);
  }

  // Fetch open bounties
  console.log('Fetching open bounties...');
  const bounties = await fetchOpenBounties();

  if (bounties.length === 0) {
    console.log('No open bounties found.');
    process.exit(0);
  }

  console.log(`Found ${bounties.length} open bounties.\n`);

  // Filter to target bounty if specified
  let targetBounties = bounties;
  if (options.bountyId !== null) {
    targetBounties = bounties.filter(b => b.jobId === options.bountyId);
    if (targetBounties.length === 0) {
      console.error(`Bounty #${options.bountyId} not found or not open.`);
      process.exit(1);
    }
  }

  // Process bounties
  let submitted = 0;
  let failed = 0;
  let skipped = 0;
  let bountyIndex = 0;

  for (let i = 0; i < targetBounties.length && submitted < options.count; i++) {
    const bounty = targetBounties[i];
    bountyIndex++;
    console.log(`\n[${bountyIndex}] Checking: ${bounty.title}`);
    console.log(`  Bounty #${bounty.jobId}`);

    try {
      // Fetch full bounty details including rubric
      console.log('  Fetching bounty details...');
      const details = await fetchBountyDetails(bounty.jobId);

      // Check if bounty is still winnable based on backend data
      const winnableCheck = isBountyWinnable(details, hunterAddress);

      if (!winnableCheck.winnable) {
        const sub = winnableCheck.submission;
        const score = sub?.acceptance ?? sub?.score;
        console.log(`  ⏭️  Skipping - ${winnableCheck.reason}`);
        if (sub) {
          console.log(`     Submission #${sub.submissionId}: ${sub.hunter?.slice(0, 10)}... (Score: ${score ?? 'N/A'}%, Status: ${sub.status})`);
        }
        skipped++;
        continue;
      }

      // Double-check on-chain status (backend might be out of sync with Verdikta)
      console.log('  Checking on-chain status...');
      const onChainCheck = await checkOnChainWinner(wallet.provider, bounty.jobId, details.threshold || 70);

      // Skip bounties that don't exist on-chain (backend ID not aligned with contract)
      if (onChainCheck.error && onChainCheck.error.includes('bad bountyId')) {
        console.log(`  ⏭️  Skipping - bounty does not exist on-chain (ID: ${bounty.jobId})`);
        skipped++;
        continue;
      }

      if (onChainCheck.hasWinner) {
        const info = onChainCheck.winnerInfo;
        console.log(`  ⏭️  Skipping - on-chain winner detected`);
        console.log(`     Submission #${info.submissionId}: ${info.hunter?.slice(0, 10)}... (Score: ${info.acceptance}%, Status: ${info.status})`);
        skipped++;
        continue;
      }

      console.log(`  ✓ Bounty is winnable, proceeding with submission...`);

      // Get rubric if available
      let rubric = details.rubricContent;
      if (!rubric && details.rubricCid) {
        try {
          console.log('  Fetching rubric from IPFS...');
          rubric = await fetchFromIPFS(details.rubricCid);
        } catch (e) {
          console.log(`  Warning: Could not fetch rubric: ${e.message}`);
        }
      }

      // Fetch past feedback from previous submissions to learn from
      let pastFeedback = [];
      if (details.submissions && details.submissions.length > 0) {
        console.log(`  Fetching feedback from ${details.submissions.length} past submission(s)...`);
        pastFeedback = await fetchPastFeedback(details, wallet.provider, bounty.jobId);
        if (pastFeedback.length > 0) {
          console.log(`  ✓ Found ${pastFeedback.length} submission(s) with AI feedback to learn from`);
          pastFeedback.forEach(fb => {
            console.log(`    - Submission #${fb.submissionId}: ${fb.score.toFixed(1)}% (${fb.passed ? 'PASSED' : 'FAILED'})`);
          });
        } else {
          console.log(`  No past feedback available (evaluations may still be in progress)`);
        }
      }

      // Generate content using AI (with past feedback if available)
      console.log('  Generating content with AI...');
      if (pastFeedback.length > 0) {
        console.log('  → Using past feedback to improve submission quality');
      }
      const content = await generateContent(details, rubric, pastFeedback, activeModel);
      console.log(`  Generated ${content.length} characters`);

      // Submit the work to backend
      console.log('  Submitting work to backend...');
      const result = await submitWork(bounty.jobId, content, hunterAddress, options.dryRun);

      if (result.success) {
        const hunterCid = result.submission?.hunterCid;
        console.log(`  Backend submission successful!`);
        if (hunterCid) {
          console.log(`  Hunter CID: ${hunterCid}`);
        }

        // Now start on-chain if not dry run
        if (!options.dryRun && hunterCid) {
          console.log('  Starting on-chain submission...');
          // Use on-chain evaluationCid (authoritative) with backend fallback
          const evaluationCid = onChainCheck.evaluationCid || details.evaluationCid;
          if (!evaluationCid) {
            throw new Error('No evaluation CID found for this bounty');
          }

          // Detect windowed bounty (creator approval window)
          const windowSize = Number(details.creatorAssessmentWindowSize || 0);
          const isWindowed = windowSize > 0;

          // Call directly - startSubmissionOnChain has its own retry logic
          // Do NOT wrap in withRetry: on a windowed bounty that would re-run prepareSubmission, creating orphans
          // For windowed bounties, only step 1 (prepareSubmission) runs — the rest waits for window expiry.
          const chainResult = await startSubmissionOnChain(wallet, bounty.jobId, evaluationCid, hunterCid, isWindowed);

          // Register the on-chain submission in the backend. The confirm
          // endpoint reads chain truth internally, so for windowed bounties
          // it writes PendingCreatorApproval + creatorWindowEnd on the first
          // write — closing the bounty 46 bug where the script skipped confirm
          // entirely and left the backend with a missing-or-stale record.
          // Idempotent: returns the existing record if already present.
          try {
            const confirmResponse = await fetch(
              `${CONFIG.apiUrl}/api/jobs/${bounty.jobId}/submissions/confirm`,
              {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', ...getBotHeaders() },
                body: JSON.stringify({
                  submissionId: Number(chainResult.submissionId),
                  hunter: hunterAddress,
                  hunterCid,
                  evalWallet: chainResult.evalWallet,
                  fileCount: 1,
                  files: [],
                }),
              }
            );
            if (!confirmResponse.ok) {
              const errText = await confirmResponse.text().catch(() => '');
              console.log(`  Warning: confirm returned ${confirmResponse.status}: ${errText.slice(0, 200)}`);
            } else {
              console.log('  Backend submission confirmed');
            }
          } catch (confirmErr) {
            console.log(`  Warning: Could not confirm backend submission: ${confirmErr.message}`);
          }

          if (isWindowed) {
            const windowMin = Math.round(windowSize / 60);
            console.log(`  ✅ Submission prepared on-chain (windowed bounty)`);
            console.log(`  Status: PendingCreatorApproval — creator has ${windowMin} min to approve directly`);
            console.log(`  After window expires, anyone (including the hunter) can call startPreparedSubmission to begin AI evaluation.`);
            if (details.creatorDeterminationPayment && details.arbiterDeterminationPayment) {
              console.log(`  Payment: ${details.creatorDeterminationPayment} ETH (creator approval) / ${details.arbiterDeterminationPayment} ETH (oracle approval)`);
            }
          } else {
            console.log(`  ✅ Evaluation started on-chain!`);
            if (options.draw) {
              console.log('  Drawing the jury (--draw)...');
              await driveDraw(wallet, bounty.jobId, chainResult.submissionId);
            } else {
              console.log('  The jury is drawn next (the server keeper usually does it; or rerun with --draw).');
            }
          }
          console.log(`  On-chain submission ID: ${chainResult.submissionId}`);
          console.log(`  Transaction: ${chainResult.txHash}`);

          // Sync backend with on-chain status (with retry until status changes from Prepared)
          // The RPC can be very slow to index state changes, so we wait longer
          console.log('  Syncing backend status...');
          try {
            // Initial wait - give the RPC time to index the transaction
            console.log('    Waiting 5s for RPC to index transaction...');
            await new Promise(resolve => setTimeout(resolve, 5000));

            let syncedStatus = 'Prepared';
            for (let syncAttempt = 1; syncAttempt <= 8; syncAttempt++) {
              const refreshResponse = await fetch(
                `${CONFIG.apiUrl}/api/jobs/${bounty.jobId}/submissions/${chainResult.submissionId}/refresh`,
                { method: 'POST', headers: getBotHeaders() }
              );
              if (refreshResponse.ok) {
                const refreshData = await refreshResponse.json();
                syncedStatus = refreshData.submission?.status || refreshData.submission?.onChainStatus || 'Unknown';

                // If status is no longer Prepared, we're done
                if (syncedStatus !== 'Prepared' && syncedStatus !== 'PREPARED' && syncedStatus !== 'Submission Prepared (Not Started)') {
                  console.log(`  Backend synced: ${syncedStatus}`);
                  break;
                }
              }

              if (syncAttempt < 8) {
                console.log(`    Status still Prepared (attempt ${syncAttempt}/8), waiting 4s...`);
                await new Promise(resolve => setTimeout(resolve, 4000));
              } else {
                console.log(`  Backend status: ${syncedStatus} (RPC slow - will update on next refresh)`);
              }
            }
          } catch (e) {
            console.log(`  Warning: Could not sync backend: ${e.message}`);
          }
        } else if (options.dryRun) {
          console.log(`  ✅ [DRY RUN] Would start evaluation on-chain`);
        }

        submitted++;
      }
    } catch (error) {
      console.error(`  ❌ Error: ${error.message}`);
      failed++;
    }
  }

  // Summary
  console.log('\n============================================================');
  console.log('SUMMARY');
  console.log('============================================================');
  console.log(`Submitted: ${submitted}`);
  console.log(`Skipped:   ${skipped} (already have winners)`);
  console.log(`Failed:    ${failed}`);

  if (!options.dryRun && submitted > 0) {
    console.log('\nSubmissions are now being evaluated by Verdikta (drawn jury, Q-of-N decision).');
    console.log('Check the web UI, then run scripts/claimResults.js to finalize, close a failed round,');
    console.log('or (--rerun) re-run a soft fail within its 2-hour window.');
  }
}

main().catch(error => {
  console.error('Fatal error:', error);
  process.exit(1);
});

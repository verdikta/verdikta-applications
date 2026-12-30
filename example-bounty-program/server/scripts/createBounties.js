#!/usr/bin/env node
/**
 * Bulk Bounty Creation Script
 *
 * Creates a specified number of bounties programmatically, bypassing the GUI.
 * Handles both backend job creation and on-chain bounty creation.
 *
 * Usage:
 *   node scripts/createBounties.js --count 5
 *   node scripts/createBounties.js --count 1 --class 128 --amount 0.001 --hours 1
 *   NETWORK=base-sepolia node scripts/createBounties.js --count 1 --class 128 --amount 0.001 --hours 1
 *   node scripts/createBounties.js --count 1 --template research --class 128 --amount 0.001 --threshold 90 --hours 1
 *   node scripts/createBounties.js --count 3 --template research --class 128 --amount 0.001 --threshold 70 --hours 1
 *   NETWORK=base node scripts/createBounties.js --count 1 --template research --class 128 --amount 0.001 --threshold 70 --hours 1
 *   NETWORK=base node scripts/createBounties.js --count 1 --template research --class 128 --amount 0.001 --threshold 95 --hours 12
 *   node scripts/createBounties.js --count 3 --amount 0.001 --hours 2
 *   node scripts/createBounties.js --count 2 --template writing
 *   node scripts/createBounties.js --count 1 --threshold 50 --hours 1
 *   node scripts/createBounties.js --count 1 --dry-run
 *
 * Targeted bounties:
 *   node scripts/createBounties.js --count 1 --target 0xF6DD9256D0091c6E773EBfDFC79783f9663e65Fc
 *
 * Creator approval window (two-tier payment):
 *   node scripts/createBounties.js --count 1 --amount 0.01 --creator-pay 0.005 --window 3600
 *   node scripts/createBounties.js --count 1 --amount 0.01 --creator-pay 0.008 --arbiter-pay 0.01 --window 7200 --target 0x...
 *
 * Size class (v2 BountyEscrow: jury, pass quota Q, forfeit line R, hunter bond, fee floor, beacons;
 * presets in shared/classPresets.js). Default: the smallest class offered for the bounty's USD value.
 *   node scripts/createBounties.js --count 1 --amount 0.02 --bounty-class medium --eth-usd 2300
 *   node scripts/createBounties.js --count 1 --bounty-class small --bond 0.001 --quota 2
 *
 * Environment Variables Required:
 *   PRIVATE_KEY - Private key for signing transactions (without 0x prefix)
 *   NETWORK - base | base-sepolia (selects RPC and contract address from server config)
 *   BOUNTY_ESCROW_ADDRESS_BASE / BOUNTY_ESCROW_ADDRESS_BASE_SEPOLIA - Contract address
 *   API_URL - Backend API URL (defaults to http://localhost:5005 / 5006)
 *   ETH_USD - optional ETH price for the size-class presets (else --eth-usd or the price feed)
 */

const path = require('path');
const fs = require('fs');

// Load main .env first
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

// Load secrets file if it exists (relative path: ../../../../secrets/.env.secrets)
// This resolves to the 'secrets' folder at the verdikta root level
const secretsPath = path.join(__dirname, '..', '..', '..', '..', 'secrets', '.env.secrets');
if (fs.existsSync(secretsPath)) {
  require('dotenv').config({ path: secretsPath, override: true });
}
const { ethers } = require('ethers');

// Use server config for network-aware settings
const { config: serverConfig } = require('../config');
const { takeEscrowOption, confirmEscrowSite } = require('./_escrowSite');

// =============================================================================
// CONFIGURATION
// =============================================================================

// Build API URL from HOST/PORT if API_URL not set (0.0.0.0 means use localhost for requests)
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
  botApiKey: process.env.BOT_API_KEY,
};

// v2 BountyEscrow (merged escrow + lens ABI). createBounty takes ONE CreateParams struct
// (no overloads), with the v2 fields: oracle.minOracleFee (fee floor) and oracle.withBeacons,
// the bounty's jury struct (K, M, N, P, timeout; one aggregator serves every jury size), quota (Q),
// forfeitLine (R) and the hunter bond.
// msg.value == max(creatorDeterminationPayment, arbiterDeterminationPayment); a non-windowed
// bounty passes both payments equal to the amount and window 0.
const BOUNTY_ESCROW_ABI = require('../../onchain/abi/BountyEscrow.json');

// Size-class presets (jury, Q, R, bond, fee floor, beacons): the same ones the API and the
// website use (GET /api/classes/presets).
const { CLASS_PRESETS, presetByKey, presetForBounty, toBountyParams } = require('../../shared/classPresets');
const { getEthPriceUsd } = require('../utils/ethPrice');

/** Decimal ETH ("0.002") or integer wei ("2000000000000000"), as a wei BigInt. */
function parseEthOrWei(value, name) {
  const s = String(value ?? '').trim();
  if (/^\d+$/.test(s)) return BigInt(s);
  if (/^\d*\.\d+$/.test(s)) return ethers.parseEther(s);
  throw new Error(`${name} must be decimal ETH (e.g. 0.002) or integer wei`);
}

// Creator-chosen oracle request settings. Prefer the values the API persisted on the
// job (job.oracleSettings, returned by POST /api/jobs/create) so the on-chain bounty
// and the backend record agree; fall back to the server defaults and `cls` (the
// resolved size class).
function oracleParamsFromJob(job, cls = null) {
  const o = job?.oracleSettings;
  const d = serverConfig.submissionDefaults;
  return {
    maxOracleFee: BigInt(String(o?.maxOracleFee ?? d.maxOracleFeeWei)),
    alpha: BigInt(String(o?.alpha ?? d.alpha)),
    estimatedBaseCost: BigInt(String(o?.estimatedBaseCost ?? d.estimatedBaseCostWei)),
    maxFeeBasedScaling: BigInt(String(o?.maxFeeBasedScaling ?? d.maxFeeBasedScaling)),
    minOracleFee: BigInt(String(o?.minOracleFee ?? cls?.minOracleFee ?? '0')),
    withBeacons: Boolean(o?.withBeacons ?? cls?.withBeacons ?? false),
  };
}

/** "K,M,N,P,timeout" (the --jury flag) as { K, M, N, P, timeout }, or throws. */
function parseJuryFlag(value) {
  const parts = String(value ?? '').split(',').map((x) => Number(x.trim()));
  if (parts.length !== 5 || parts.some((n, i) => !Number.isInteger(n) || n < 1 || n > (i === 4 ? 2 ** 40 - 1 : 255))) {
    throw new Error('--jury must be K,M,N,P,timeout (e.g. 6,5,4,3,900): the bounty\'s own jury (an aggregator index is no longer used)');
  }
  const [K, M, N, P, timeout] = parts;
  return { K, M, N, P, timeout };
}

/** A jury { K, M, N, P, timeout } as the createBounty struct's (BigInts). */
const juryStruct = (j) => ({ K: BigInt(j.K), M: BigInt(j.M), N: BigInt(j.N), P: BigInt(j.P), timeout: BigInt(j.timeout) });

// The v2 decision settings the API persisted (job.decisionSettings), else `cls`. The jury is the
// bounty's own { K, M, N, P, timeout } (item 15); the Small preset's if neither names one.
function decisionParamsFromJob(job, cls = null) {
  const s = job?.decisionSettings || cls || {};
  const jury = [s.jury, cls?.jury].find((j) => j && typeof j === 'object' && Number(j.K) > 0) || presetByKey('small').jury;
  return {
    jury: juryStruct(jury),
    quota: BigInt(s.quota ?? 1),
    forfeitLine: BigInt(s.forfeitLine ?? 0),
    bond: BigInt(String(s.bond ?? '0')),
  };
}

/**
 * Resolve the size class and its overrides from the CLI: { key, ethUsd, jury, quota, forfeitLine,
 * bond, minOracleFee, withBeacons } (wei as strings). The class defaults to the smallest one offered
 * for the bounty's USD value; USD amounts convert at --eth-usd, ETH_USD, or the server's price feed.
 */
async function resolveClassSettings(options, amountEth) {
  let ethUsd = options.ethUsd || Number(process.env.ETH_USD) || null;
  if (!ethUsd) {
    try {
      const p = await getEthPriceUsd();
      if (p.usd > 0) ethUsd = p.usd;
    } catch {}
  }
  const key = options.bountyClass || (ethUsd ? presetForBounty(amountEth * ethUsd).key : 'small');
  const preset = presetByKey(key);
  if (!preset) throw new Error(`--bounty-class must be one of ${CLASS_PRESETS.map((c) => c.key).join(', ')}`);
  const needsPrice = (preset.bondUsd > 0 && options.bond == null) || (preset.feeFloorUsd > 0 && options.feeFloor == null);
  if (needsPrice && !ethUsd) {
    throw new Error(`the ETH price is unavailable, so the ${preset.name} preset's USD amounts can't be converted: pass --eth-usd <price>, or --bond and --fee-floor`);
  }
  const overrides = {
    jury: options.jury, quota: options.quota, forfeitLine: options.forfeitLine,
    bond: options.bond, minOracleFee: options.feeFloor, withBeacons: options.beacons,
  };
  return { key, ethUsd, ...toBountyParams(key, ethUsd || 1, overrides) };
}

/** The API's create-body fields for a resolved class: the class, plus only the creator's overrides. */
function classBodyFields(cls, options, amountEth) {
  return {
    bountyClass: cls.key,
    // The API prices the preset itself at bountyAmountUSD / bountyAmount (the same ETH price as here).
    ...(cls.ethUsd ? { bountyAmountUSD: Number((amountEth * cls.ethUsd).toFixed(2)) } : {}),
    ...(options.jury != null ? { jury: options.jury } : {}),
    ...(options.quota != null ? { quota: options.quota } : {}),
    ...(options.forfeitLine != null ? { forfeitLine: options.forfeitLine } : {}),
    ...(options.bond != null ? { bond: options.bond } : {}),
    ...(options.feeFloor != null ? { oracleMinOracleFee: options.feeFloor } : {}),
    ...(options.beacons != null ? { oracleWithBeacons: options.beacons } : {}),
  };
}

function describeClass(cls) {
  const p = presetByKey(cls.key);
  return `${p.name} (jury ${cls.jury.K}/${cls.jury.M}/${cls.jury.N}/${cls.jury.P}, ${cls.jury.timeout} s, Q=${cls.quota}, R=${cls.forfeitLine}, bond ${ethers.formatEther(cls.bond)} ETH, ` +
    `fee floor ${ethers.formatEther(cls.minOracleFee)} ETH, beacons ${cls.withBeacons ? 'on' : 'off'}` +
    `${cls.ethUsd ? `, at $${cls.ethUsd}/ETH` : ''})`;
}

// =============================================================================
// BOUNTY TEMPLATES
// =============================================================================

const TEMPLATES = {
  writing: {
    titlePrefix: 'Write a Blog Post',
    descriptions: [
      'Create an engaging blog post about blockchain technology and its real-world applications.',
      'Write a technical article explaining smart contracts to beginners.',
      'Compose an opinion piece on the future of decentralized finance.',
      'Write a tutorial on getting started with Web3 development.',
      'Create a comparative analysis of different blockchain platforms.',
    ],
    workProductType: 'Written Content',
    threshold: 70,
    classId: 128,
    rubric: {
      version: '1.0',
      title: 'Written Content Evaluation',
      description: 'Evaluation criteria for written content submissions',
      criteria: [
        { id: 'clarity', label: 'Clarity', must: false, weight: 0.3, description: 'Is the writing clear, well-organized, and easy to follow?' },
        { id: 'accuracy', label: 'Technical Accuracy', must: true, weight: 0, description: 'Is the technical information accurate and well-researched?' },
        { id: 'engagement', label: 'Engagement', must: false, weight: 0.3, description: 'Is the content engaging and interesting to read?' },
        { id: 'completeness', label: 'Completeness', must: false, weight: 0.4, description: 'Does the content fully address the topic?' },
      ],
    },
  },

  code: {
    titlePrefix: 'Develop a Feature',
    descriptions: [
      'Implement a user authentication system with JWT tokens.',
      'Create a REST API endpoint for data management.',
      'Build a reusable React component library.',
      'Develop a smart contract for token staking.',
      'Implement a caching layer for improved performance.',
    ],
    workProductType: 'Source Code',
    threshold: 75,
    classId: 128,
    rubric: {
      version: '1.0',
      title: 'Code Quality Evaluation',
      description: 'Evaluation criteria for code submissions',
      criteria: [
        { id: 'functionality', label: 'Functionality', must: true, weight: 0, description: 'Does the code work correctly and meet requirements?' },
        { id: 'quality', label: 'Code Quality', must: false, weight: 0.4, description: 'Is the code clean, readable, and well-structured?' },
        { id: 'testing', label: 'Testing', must: false, weight: 0.3, description: 'Are there adequate tests with good coverage?' },
        { id: 'documentation', label: 'Documentation', must: false, weight: 0.3, description: 'Is the code properly documented?' },
      ],
    },
  },

  design: {
    titlePrefix: 'Create a Design',
    descriptions: [
      'Design a modern landing page for a DeFi application.',
      'Create a mobile app UI/UX design with user flows.',
      'Design a dashboard for analytics visualization.',
      'Create brand identity assets including logo variations.',
      'Design an intuitive onboarding experience.',
    ],
    workProductType: 'Design Assets',
    threshold: 65,
    classId: 128,
    rubric: {
      version: '1.0',
      title: 'Design Evaluation',
      description: 'Evaluation criteria for design submissions',
      criteria: [
        { id: 'aesthetics', label: 'Visual Appeal', must: false, weight: 0.3, description: 'Is the design visually appealing and professional?' },
        { id: 'usability', label: 'Usability', must: false, weight: 0.35, description: 'Is the design intuitive and user-friendly?' },
        { id: 'consistency', label: 'Consistency', must: false, weight: 0.2, description: 'Is the design consistent in style and branding?' },
        { id: 'requirements', label: 'Requirements Met', must: true, weight: 0, description: 'Does the design meet all specified requirements?' },
      ],
    },
  },

  research: {
    titlePrefix: 'Research Report',
    descriptions: [
      'Analyze market trends in the NFT space for Q4.',
      'Research and compare Layer 2 scaling solutions.',
      'Investigate security best practices for smart contracts.',
      'Study user behavior patterns in DeFi protocols.',
      'Research regulatory landscape for crypto in major markets.',
    ],
    workProductType: 'Research Document',
    threshold: 70,
    classId: 128,
    rubric: {
      version: '1.0',
      title: 'Research Evaluation',
      description: 'Evaluation criteria for research submissions',
      criteria: [
        { id: 'methodology', label: 'Methodology', must: false, weight: 0.25, description: 'Is the research methodology sound and appropriate?' },
        { id: 'depth', label: 'Depth of Analysis', must: false, weight: 0.35, description: 'Is the analysis thorough and insightful?' },
        { id: 'sources', label: 'Sources', must: true, weight: 0, description: 'Are sources credible and properly cited?' },
        { id: 'conclusions', label: 'Conclusions', must: false, weight: 0.4, description: 'Are conclusions well-supported and actionable?' },
      ],
    },
  },
};

// Default jury configuration.
// The oracle network only routes a fixed list of provider/model pairs; using
// anything outside that list produces a bounty whose submissions silently
// hang in PendingVerdikta because no node accepts the work. Verified-working
// (as of 2026): gpt-5.2-2025-12-11, gpt-5-mini-2025-08-07,
// claude-3-5-haiku-20241022. Stick to one of these for the default.
const DEFAULT_JURY = [
  { provider: 'anthropic', model: 'claude-3-5-haiku-20241022', runs: 1, weight: 1.0 },
];

// =============================================================================
// UTILITY FUNCTIONS
// =============================================================================

function parseArgs() {
  const args = process.argv.slice(2);
  const options = {
    count: 1,
    amount: 0.001,
    hours: 24,
    template: 'writing',
    classId: 128,
    threshold: null,  // null means use template default
    target: null,     // null = open bounty, address = targeted
    creatorPay: null,  // null = same as amount (no window)
    arbiterPay: null,  // null = same as amount (no window)
    window: 0,         // creator approval window in seconds (0 = no window)
    // v2 size class (shared/classPresets.js) and overrides; null = preset value
    bountyClass: null, // null = smallest class offered for the bounty's USD value
    jury: null,
    quota: null,
    forfeitLine: null,
    bond: null,        // wei string
    feeFloor: null,    // wei string
    beacons: null,
    ethUsd: null,
    dryRun: false,
    help: false,
  };

  for (let i = 0; i < args.length; i++) {
    switch (args[i]) {
      case '--count':
      case '-n':
        options.count = parseInt(args[++i]) || 1;
        break;
      case '--amount':
      case '-a':
        options.amount = parseFloat(args[++i]) || 0.001;
        break;
      case '--hours':
      case '-h':
        options.hours = parseInt(args[++i]) || 24;
        break;
      case '--template':
      case '-t':
        options.template = args[++i] || 'writing';
        break;
      case '--class':
      case '-c':
        options.classId = parseInt(args[++i]) || 128;
        break;
      case '--threshold':
        options.threshold = parseInt(args[++i]);
        if (isNaN(options.threshold) || options.threshold < 0 || options.threshold > 100) {
          console.error('Error: --threshold must be a number between 0 and 100');
          process.exit(1);
        }
        break;
      case '--target':
        options.target = args[++i];
        if (!options.target || !/^0x[a-fA-F0-9]{40}$/.test(options.target)) {
          console.error('Error: --target must be a valid Ethereum address (0x + 40 hex chars)');
          process.exit(1);
        }
        break;
      case '--creator-pay':
        options.creatorPay = parseFloat(args[++i]);
        if (isNaN(options.creatorPay) || options.creatorPay <= 0) {
          console.error('Error: --creator-pay must be a positive number');
          process.exit(1);
        }
        break;
      case '--arbiter-pay':
        options.arbiterPay = parseFloat(args[++i]);
        if (isNaN(options.arbiterPay) || options.arbiterPay <= 0) {
          console.error('Error: --arbiter-pay must be a positive number');
          process.exit(1);
        }
        break;
      case '--window':
        options.window = parseInt(args[++i]);
        if (isNaN(options.window) || options.window < 0) {
          console.error('Error: --window must be a non-negative number of seconds');
          process.exit(1);
        }
        break;
      case '--bounty-class':
        options.bountyClass = args[++i];
        if (!presetByKey(options.bountyClass)) {
          console.error(`Error: --bounty-class must be one of ${CLASS_PRESETS.map((c) => c.key).join(', ')}`);
          process.exit(1);
        }
        break;
      case '--jury':
        try {
          options.jury = parseJuryFlag(args[++i]);
        } catch (e) {
          console.error(`Error: ${e.message}`);
          process.exit(1);
        }
        break;
      case '--quota':
      case '--forfeit-line': {
        const name = args[i];
        const v = Number(args[++i]);
        if (!Number.isInteger(v) || v < 0 || v > 255) {
          console.error(`Error: ${name} must be an integer between 0 and 255`);
          process.exit(1);
        }
        options[{ '--quota': 'quota', '--forfeit-line': 'forfeitLine' }[name]] = v;
        break;
      }
      case '--bond':
      case '--fee-floor': {
        const name = args[i];
        try {
          const wei = parseEthOrWei(args[++i], name).toString();
          if (name === '--bond') options.bond = wei; else options.feeFloor = wei;
        } catch (e) {
          console.error(`Error: ${e.message}`);
          process.exit(1);
        }
        break;
      }
      case '--beacons':
        options.beacons = true;
        break;
      case '--no-beacons':
        options.beacons = false;
        break;
      case '--eth-usd':
        options.ethUsd = Number(args[++i]);
        if (!(options.ethUsd > 0)) {
          console.error('Error: --eth-usd must be a positive number (USD per ETH)');
          process.exit(1);
        }
        break;
      case '--dry-run':
      case '-d':
        options.dryRun = true;
        break;
      case '--help':
        options.help = true;
        break;
    }
  }

  if (options.quota != null && options.forfeitLine != null && (options.quota < 1 || options.forfeitLine > options.quota)) {
    console.error('Error: --quota must be at least 1 and --forfeit-line at most --quota');
    process.exit(1);
  }

  // Resolve payment amounts
  // If creator-pay is set but arbiter-pay isn't, arbiter-pay defaults to amount
  // If arbiter-pay is set but creator-pay isn't, creator-pay defaults to amount
  if (options.creatorPay !== null || options.arbiterPay !== null || options.window > 0) {
    options.creatorPay = options.creatorPay ?? options.amount;
    options.arbiterPay = options.arbiterPay ?? options.amount;
    // A windowed bounty MUST have a positive window. Without it the contract
    // stores creator/arbiter determination payments but skips the
    // PendingCreatorApproval state entirely — submissions go straight to
    // Prepared, creatorWindowEnd is never set, and creatorApproveSubmission
    // can't engage. This is the bug pattern that hit bounties #151-153 on
    // Base. Reject the silent-no-op shape rather than let it on-chain.
    if (options.window <= 0) {
      console.error('Error: --window must be > 0 (in seconds) when --creator-pay or --arbiter-pay is set.');
      console.error('       A non-zero window is what enables the creator approval flow on-chain;');
      console.error('       without it the determination payments are stored but never used.');
      process.exit(1);
    }
    // amount must equal max of the two payments
    const maxPay = Math.max(options.creatorPay, options.arbiterPay);
    if (Math.abs(options.amount - maxPay) > 0.0000001) {
      console.log(`Note: --amount adjusted to ${maxPay} ETH (max of creator-pay and arbiter-pay)`);
      options.amount = maxPay;
    }
  }

  return options;
}

function showHelp() {
  console.log(`
Bulk Bounty Creation Script

Usage:
  node scripts/createBounties.js [options]

Options:
  --count, -n <number>     Number of bounties to create (default: 1)
  --amount, -a <eth>       Bounty amount in ETH (default: 0.001)
  --hours, -h <hours>      Submission window in hours (default: 24)
  --template, -t <name>    Template to use: writing, code, design, research (default: writing)
  --class, -c <id>         Verdikta class ID (default: 128)
  --threshold <percent>    Passing threshold 0-100 (default: from template)
  --target <address>       Target a specific hunter address (default: open to all)
  --creator-pay <eth>      Payment if creator approves (enables approval window)
  --arbiter-pay <eth>      Payment if arbiters approve (default: same as --amount)
  --window <seconds>       Creator approval window in seconds (required when payments differ)
  --dry-run, -d            Simulate without creating bounties
  --help                   Show this help message
  --escrow <address>       Work on another BountyEscrow of the network (default: the one in .env).
                           API_URL must be the site that serves it; the script checks (GET /api/escrows)

Size class (v2; presets in shared/classPresets.js, GET /api/classes/presets):
  --bounty-class <key>     ${CLASS_PRESETS.map((c) => c.key).join(' | ')}
                           (default: the smallest class offered for the bounty's USD value)
  --jury <K,M,N,P,timeout> The bounty's own jury (drawn, promoted, counted, clustered; round
                           timeout in seconds), overrides the preset's (e.g. 6,5,4,3,900)
  --quota <Q>              Pass quota: a round passes with >= Q juror scores at the threshold
  --forfeit-line <R>       R <= Q: fewer than R passing scores forfeits the hunter bond
  --bond <eth|wei>         Hunter bond posted at start (decimal ETH or integer wei)
  --fee-floor <eth|wei>    Fee floor (minOracleFee) every juror is paid at least
  --beacons / --no-beacons Beacon-drawn jury (the Jumbo preset sets it)
  --eth-usd <price>        ETH price for the preset's USD amounts (default: ETH_USD env,
                           else the server's price feed)

Environment Variables:
  PRIVATE_KEY              Private key for signing transactions (required)
  NETWORK                  base | base-sepolia (selects RPC and contract from server config)
  BOUNTY_ESCROW_ADDRESS_BASE / BOUNTY_ESCROW_ADDRESS_BASE_SEPOLIA  Contract address (required)
  API_URL                  Backend API URL (default: http://localhost:5005 / 5006)
  ETH_USD                  ETH price for the size-class presets (optional)

Examples:
  node scripts/createBounties.js --count 5
  node scripts/createBounties.js --count 3 --amount 0.01 --hours 48
  node scripts/createBounties.js --count 2 --template code
  node scripts/createBounties.js --count 1 --threshold 50 --hours 1
  node scripts/createBounties.js --count 1 --dry-run
  node scripts/createBounties.js --count 1 --target 0xF6DD9256D0091c6E773EBfDFC79783f9663e65Fc
  node scripts/createBounties.js --count 1 --amount 0.01 --creator-pay 0.005 --window 3600
  node scripts/createBounties.js --count 1 --amount 0.01 --creator-pay 0.008 --arbiter-pay 0.01 --window 7200 --target 0x...
  node scripts/createBounties.js --count 1 --amount 0.02 --bounty-class medium --eth-usd 2300
  node scripts/createBounties.js --count 1 --bounty-class bondless-small --quota 2 --forfeit-line 0
`);
}

function generateBountyData(template, index, classId, thresholdOverride = null) {
  const tmpl = TEMPLATES[template] || TEMPLATES.writing;
  const descIndex = index % tmpl.descriptions.length;
  const threshold = thresholdOverride !== null ? thresholdOverride : tmpl.threshold;

  const rubric = {
    ...tmpl.rubric,
    threshold: threshold,
    classId: classId,
  };

  return {
    title: `${tmpl.titlePrefix} #${index + 1}`,
    description: tmpl.descriptions[descIndex],
    workProductType: tmpl.workProductType,
    threshold: threshold,
    classId: classId,
    rubricJson: rubric,
    juryNodes: DEFAULT_JURY,
  };
}

async function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// =============================================================================
// API FUNCTIONS
// =============================================================================

function getAuthHeaders() {
  const headers = {};
  if (CONFIG.botApiKey) {
    headers['X-Bot-API-Key'] = CONFIG.botApiKey;
  }
  return headers;
}

async function createJobBackend(bountyData, creatorAddress, amount, hours, extras = {}) {
  const payload = {
    title: bountyData.title,
    description: bountyData.description,
    creator: creatorAddress,
    bountyAmount: amount,
    threshold: bountyData.threshold,
    workProductType: bountyData.workProductType,
    classId: bountyData.classId,
    submissionWindowHours: hours,
    juryNodes: bountyData.juryNodes,
    rubricJson: bountyData.rubricJson,
    iterations: 1,
    // Optional fields — passed only if provided so the backend job mirrors what the on-chain create will use
    ...(extras.targetHunter ? { targetHunter: extras.targetHunter } : {}),
    ...(extras.creatorPay != null ? {
      creatorDeterminationPayment: extras.creatorPay,
      arbiterDeterminationPayment: extras.arbiterPay,
      creatorAssessmentWindowSeconds: extras.windowSeconds,
    } : {}),
    // v2 size class + the creator's overrides (the API resolves and persists them)
    ...(extras.classFields || {}),
  };

  const headers = { 'Content-Type': 'application/json', ...getAuthHeaders() };

  const response = await fetch(`${CONFIG.apiUrl}/api/jobs/create`, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const error = await response.text();
    throw new Error(`Backend API error: ${response.status} - ${error}`);
  }

  return response.json();
}

async function updateJobBountyId(jobId, bountyId, txHash, blockNumber) {
  const headers = { 'Content-Type': 'application/json', ...getAuthHeaders() };

  const response = await fetch(`${CONFIG.apiUrl}/api/jobs/${jobId}/bountyId`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ bountyId, txHash, blockNumber }),
  });

  if (!response.ok) {
    const error = await response.text();
    throw new Error(`Failed to update bounty ID: ${response.status} - ${error}`);
  }

  return response.json();
}

// =============================================================================
// BLOCKCHAIN FUNCTIONS
// =============================================================================

async function createBountyOnChain(contract, evaluationCid, classId, threshold, hours, amountEth, options = {}) {
  const deadline = Math.floor(Date.now() / 1000) + (hours * 3600);
  const value = ethers.parseEther(amountEth.toString());
  const targetHunter = options.target || ethers.ZeroAddress;
  const oracle = options.oracle || oracleParamsFromJob(null);
  const decision = options.decision || decisionParamsFromJob(null);

  console.log(`    Sending transaction...`);

  const windowed = options.creatorPay !== null && options.creatorPay !== undefined;
  // Non-windowed: both payments equal the escrowed amount, window 0.
  const creatorPayWei = windowed ? ethers.parseEther(options.creatorPay.toString()) : value;
  const arbiterPayWei = windowed ? ethers.parseEther(options.arbiterPay.toString()) : value;
  const msgValue = creatorPayWei > arbiterPayWei ? creatorPayWei : arbiterPayWei;

  const params = {
    evaluationCid,
    requestedClass: BigInt(classId),
    threshold: BigInt(threshold),
    submissionDeadline: BigInt(deadline),
    targetHunter,
    creatorDeterminationPayment: creatorPayWei,
    arbiterDeterminationPayment: arbiterPayWei,
    creatorAssessmentWindowSize: BigInt(windowed ? options.window : 0),
    oracle: {
      maxOracleFee: oracle.maxOracleFee,
      alpha: oracle.alpha,
      estimatedBaseCost: oracle.estimatedBaseCost,
      maxFeeBasedScaling: oracle.maxFeeBasedScaling,
      minOracleFee: oracle.minOracleFee,
      withBeacons: oracle.withBeacons,
    },
    jury: decision.jury,
    quota: decision.quota,
    forfeitLine: decision.forfeitLine,
    bond: decision.bond,
  };
  const tx = await contract.createBounty(params, { value: msgValue });

  console.log(`    Tx hash: ${tx.hash}`);
  console.log(`    Waiting for confirmation...`);

  const receipt = await tx.wait();

  // Parse BountyCreated event
  const bountyCreatedEvent = receipt.logs.find(log => {
    try {
      const parsed = contract.interface.parseLog(log);
      return parsed?.name === 'BountyCreated';
    } catch {
      return false;
    }
  });

  let bountyId;
  if (bountyCreatedEvent) {
    const parsed = contract.interface.parseLog(bountyCreatedEvent);
    bountyId = parsed.args[0].toString();
  }

  return {
    txHash: receipt.hash,
    blockNumber: receipt.blockNumber,
    bountyId,
    gasUsed: receipt.gasUsed.toString(),
  };
}

// =============================================================================
// MAIN
// =============================================================================

async function main() {
  const options = parseArgs();

  if (options.help) {
    showHelp();
    process.exit(0);
  }

  // Validate configuration
  if (!options.dryRun) {
    if (!CONFIG.privateKey) {
      console.error('Error: PRIVATE_KEY environment variable is required');
      console.error('Add it to your .env file or set it in your environment');
      process.exit(1);
    }
    if (!CONFIG.contractAddress) {
      console.error(`Error: No contract address configured for network "${CONFIG.network}"`);
      console.error('Set BOUNTY_ESCROW_ADDRESS_BASE or BOUNTY_ESCROW_ADDRESS_BASE_SEPOLIA in .env');
      console.error('And run with: NETWORK=base-sepolia node scripts/createBounties.js ...');
      process.exit(1);
    }
    // The API job and the on-chain bounty must be on the same escrow.
    await confirmEscrowSite(CONFIG, { creating: true });
  }

  // Validate template
  if (!TEMPLATES[options.template]) {
    console.error(`Error: Unknown template "${options.template}"`);
    console.error(`Available templates: ${Object.keys(TEMPLATES).join(', ')}`);
    process.exit(1);
  }

  // Determine effective threshold for display
  const templateThreshold = TEMPLATES[options.template]?.threshold || 70;
  const effectiveThreshold = options.threshold !== null ? options.threshold : templateThreshold;

  console.log('='.repeat(60));
  console.log('Bulk Bounty Creation Script');
  console.log('='.repeat(60));
  console.log(`Count:     ${options.count}`);
  console.log(`Amount:    ${options.amount} ETH each`);
  console.log(`Deadline:  ${options.hours} hours`);
  console.log(`Template:  ${options.template}`);
  console.log(`Class ID:  ${options.classId}`);
  console.log(`Threshold: ${effectiveThreshold}%${options.threshold !== null ? ' (override)' : ' (from template)'}`);
  console.log(`Target:    ${options.target || 'open (anyone can submit)'}`);
  if (options.creatorPay !== null) {
    console.log(`Creator Pay:  ${options.creatorPay} ETH`);
    console.log(`Arbiter Pay:  ${options.arbiterPay} ETH`);
    console.log(`Window:       ${options.window}s (${(options.window / 3600).toFixed(1)}h)`);
  }
  let cls;
  try {
    cls = await resolveClassSettings(options, options.amount);
  } catch (e) {
    console.error(`Error: ${e.message}`);
    process.exit(1);
  }
  console.log(`Size class: ${describeClass(cls)}`);
  console.log(`Dry Run:   ${options.dryRun ? 'Yes' : 'No'}`);
  console.log('='.repeat(60));

  let wallet, contract;

  if (!options.dryRun) {
    // Setup blockchain connection
    const provider = new ethers.JsonRpcProvider(CONFIG.rpcUrl);
    wallet = new ethers.Wallet(CONFIG.privateKey, provider);
    contract = new ethers.Contract(CONFIG.contractAddress, BOUNTY_ESCROW_ABI, wallet);

    console.log(`\nWallet:    ${wallet.address}`);

    const balance = await provider.getBalance(wallet.address);
    console.log(`Balance:   ${ethers.formatEther(balance)} ETH`);

    const totalNeeded = options.count * options.amount;
    if (parseFloat(ethers.formatEther(balance)) < totalNeeded) {
      console.error(`\nError: Insufficient balance. Need at least ${totalNeeded} ETH`);
      process.exit(1);
    }
  }

  console.log('\n');

  const results = [];

  for (let i = 0; i < options.count; i++) {
    console.log(`[${i + 1}/${options.count}] Creating bounty...`);

    try {
      const bountyData = generateBountyData(options.template, i, options.classId, options.threshold);
      console.log(`  Title: ${bountyData.title}`);

      if (options.dryRun) {
        console.log(`  [DRY RUN] Would create job with:`);
        console.log(`    - Description: ${bountyData.description.substring(0, 50)}...`);
        console.log(`    - Amount: ${options.amount} ETH`);
        console.log(`    - Threshold: ${bountyData.threshold}%`);
        console.log(`    - Window: ${options.hours} hours`);
        results.push({ index: i + 1, status: 'dry-run', title: bountyData.title });
        continue;
      }

      // Step 1: Create job in backend
      console.log(`  Creating backend job...`);
      const jobResult = await createJobBackend(
        bountyData,
        wallet.address,
        options.amount,
        options.hours,
        {
          targetHunter: options.target || null,
          creatorPay: options.creatorPay,
          arbiterPay: options.arbiterPay,
          windowSeconds: options.window,
          classFields: classBodyFields(cls, options, options.amount),
        }
      );

      if (!jobResult.success) {
        throw new Error(jobResult.error || 'Backend job creation failed');
      }

      const job = jobResult.job;
      console.log(`  Job created: ID=${job.jobId}, CID=${job.evaluationCid?.substring(0, 20)}...`);
      if (job.decisionSettings) {
        const d = job.decisionSettings;
        console.log(`  Decision:  class ${d.bountyClass || '?'}, jury ${d.jury && typeof d.jury === 'object' ? `${d.jury.K}/${d.jury.M}/${d.jury.N}/${d.jury.P}, ${d.jury.timeout} s` : '?'}, Q=${d.quota}, R=${d.forfeitLine}, bond ${ethers.formatEther(String(d.bond ?? '0'))} ETH`);
      }

      // Step 2: Create bounty on-chain
      console.log(`  Creating on-chain bounty...`);
      const chainResult = await createBountyOnChain(
        contract,
        job.evaluationCid,
        bountyData.classId,
        bountyData.threshold,
        options.hours,
        options.amount,
        {
          target: options.target,
          creatorPay: options.creatorPay,
          arbiterPay: options.arbiterPay,
          window: options.window,
          // Same oracle and decision settings the API persisted on the job record.
          oracle: oracleParamsFromJob(job, cls),
          decision: decisionParamsFromJob(job, cls),
        }
      );

      console.log(`  On-chain bounty created: ID=${chainResult.bountyId}`);
      console.log(`  Gas used: ${chainResult.gasUsed}`);

      // Step 3: Update backend with bounty ID
      console.log(`  Syncing bounty ID to backend...`);
      await updateJobBountyId(
        job.jobId,
        chainResult.bountyId,
        chainResult.txHash,
        chainResult.blockNumber
      );

      results.push({
        index: i + 1,
        status: 'success',
        title: bountyData.title,
        jobId: job.jobId,
        bountyId: chainResult.bountyId,
        txHash: chainResult.txHash,
      });

      console.log(`  SUCCESS\n`);

      // Small delay between bounties to avoid rate limiting
      if (i < options.count - 1) {
        await sleep(2000);
      }

    } catch (error) {
      let errorMsg = error.message;
      if (error.data && contract) {
        try {
          const parsed = contract.interface.parseError(error.data);
          if (parsed) {
            const args = parsed.args.length ? `(${parsed.args.join(', ')})` : '';
            errorMsg = parsed.name + args;
          }
        } catch {}
      }
      if (!errorMsg && error.reason) errorMsg = error.reason;
      console.error(`  FAILED: ${errorMsg}\n`);
      results.push({
        index: i + 1,
        status: 'failed',
        error: errorMsg,
      });
    }
  }

  // Summary
  console.log('='.repeat(60));
  console.log('SUMMARY');
  console.log('='.repeat(60));

  const successful = results.filter(r => r.status === 'success').length;
  const failed = results.filter(r => r.status === 'failed').length;
  const dryRun = results.filter(r => r.status === 'dry-run').length;

  if (dryRun > 0) {
    console.log(`Dry run completed: ${dryRun} bounties would be created`);
  } else {
    console.log(`Successful: ${successful}`);
    console.log(`Failed:     ${failed}`);
  }

  if (successful > 0) {
    console.log('\nCreated Bounties:');
    results
      .filter(r => r.status === 'success')
      .forEach(r => {
        console.log(`  - Job #${r.jobId} / Bounty #${r.bountyId}: ${r.title}`);
      });
  }

  if (failed > 0) {
    console.log('\nFailed Bounties:');
    results
      .filter(r => r.status === 'failed')
      .forEach(r => {
        console.log(`  - #${r.index}: ${r.error}`);
      });
  }

  console.log('');
  process.exit(failed > 0 ? 1 : 0);
}

main().catch(error => {
  console.error('Fatal error:', error);
  process.exit(1);
});

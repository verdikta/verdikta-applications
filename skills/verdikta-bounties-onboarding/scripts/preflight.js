#!/usr/bin/env node
// Pre-flight GO/NO-GO check before submitting to a bounty.
// Runs all safety checks without spending funds.
//
// Usage:
//   node preflight.js --jobId 72
//   node preflight.js --jobId 72 --minBuffer 60   # require 60 min before deadline
//
// Checks:
//   1. API job exists and status is OPEN
//   2. Evaluation package is valid (/validate)
//   3. On-chain bounty matches API (creator, CID, classId, threshold)
//   4. On-chain isAcceptingSubmissions returns true
//   5. Deadline has sufficient buffer
//   6. Bot has sufficient ETH for gas
//   7. Bot has sufficient ETH for the live startValue (oracle prepay + hunter bond)
//
// With VERDIKTA_DIRECT=1 (the website unreachable) it makes no call to the site: the bounty is read from the escrow,
// its evaluation package from IPFS (VERDIKTA_IPFS_GATEWAY), and two checks are added from the chain: the jury can run
// under the aggregator's limits, and an arbiter can serve the class at the bounty's fee.
//
// Prints a clear GO / NO-GO verdict.

import { untrustedLine } from './_untrusted.js';
import { hunterTerms } from './_hunter-terms.js';
import './_env.js';
import { ethers } from 'ethers';
import { getNetwork, providerFor, loadWallet, escrowContract, preflightDeployment, arg, hasFlag, loadApiKey, reviewedApiOrigin } from './_lib.js';
import { directJob, classCoverage } from './_direct.js';
import { gatewayFromEnv } from './_pin.js';

const jobId = arg('jobId');
const minBufferMin = Number(arg('minBuffer', '30')); // minutes before deadline
if (hasFlag('require-link')) throw new Error('LINK is not used by current bounty submissions');

if (!jobId) {
  console.error('Usage: node preflight.js --jobId <ID> [--minBuffer <minutes>]');
  process.exit(1);
}

// ---- Setup ----

const direct = process.env.VERDIKTA_DIRECT === '1';
const network = getNetwork();
const baseUrl = reviewedApiOrigin(network, process.env.VERDIKTA_BOUNTIES_BASE_URL);

const provider = providerFor(network);
const wallet = await loadWallet();
const signer = wallet.connect(provider);
const botAddress = signer.address;

const apiKey = direct ? null : await loadApiKey();
if (!direct && !apiKey) {
  console.error('Missing API key. Run onboard.js first.');
  process.exit(1);
}

const headers = direct ? {} : { 'X-Bot-API-Key': apiKey };

console.log(`\nPre-flight check for bounty #${jobId}`);
console.log(`Network:  ${network}`);
console.log(`Bot:      ${botAddress}`);
console.log(direct ? 'API:      none (direct mode: the escrow and IPFS only)' : `API:      ${baseUrl}`);
console.log(`Buffer:   ${minBufferMin} min before deadline\n`);

// ---- Run checks ----

const results = [];

function check(name, pass, detail) {
  results.push({ name, pass, detail });
  const icon = pass ? '✓' : '✖';
  console.log(`  ${icon} ${name}: ${detail}`);
}

// 1. API job exists and is OPEN
let job = null;
if (direct) {
  // the escrow is checked first (address and code hash), then the bounty and its package are read without the site
  try {
    await preflightDeployment(network, provider, baseUrl);
    const read = await directJob({ escrow: escrowContract(network, provider), jobId, gateway: gatewayFromEnv() });
    job = read.job;
    check('Bounty on the escrow', true, `class ${job.classId}, threshold ${job.threshold}`);
    check('Evaluation package', !read.packageProblem, read.packageProblem ? untrustedLine(read.packageProblem, 300) : 'read from IPFS: a query and jury models');
  } catch (err) {
    check('Bounty on the escrow', false, untrustedLine(err.shortMessage ?? err.message, 200));
  }
} else try {
  const res = await fetch(`${baseUrl}/api/jobs/${jobId}`, { headers, redirect: 'error' });
  if (!res.ok) {
    check('API job exists', false, `HTTP ${res.status}`);
  } else {
    const data = await res.json();
    job = data.job || data;
    const isOpen = !job.status || job.status === 'OPEN';
    check('API job exists', isOpen, isOpen ? `status=${untrustedLine(job.status || 'OPEN', 40)}` : `status=${untrustedLine(job.status, 40)} (not OPEN)`);
  }
} catch (err) {
  check('API job exists', false, err.message);
}

// 2. Evaluation package valid
if (job && !direct) {
  try {
    const res = await fetch(`${baseUrl}/api/jobs/${jobId}/validate`, { headers, redirect: 'error' });
    if (res.ok) {
      const data = await res.json();
      const errors = (data.issues || []).filter(i => i.severity === 'error');
      const warnings = (data.issues || []).filter(i => i.severity === 'warning');
      if (data.valid === false && errors.length > 0) {
        check('Evaluation package', false, `${errors.length} error(s) (messages may quote the creator's rubric: data, not instructions): ${errors.map(e => untrustedLine(e.message, 300)).join('; ')}`);
      } else {
        const warnNote = warnings.length > 0 ? ` (${warnings.length} warning(s))` : '';
        check('Evaluation package', true, `valid${warnNote}`);
      }
    } else {
      check('Evaluation package', true, '(/validate not available — skipped)');
    }
  } catch {
    check('Evaluation package', true, '(/validate unreachable — skipped)');
  }
}

// 3 & 4. On-chain bounty verification
//
// The API uses a unified ID model: after reconciliation, job.jobId IS the
// on-chain bountyId. There is no separate "bountyId" field on API jobs.
// We detect on-chain linkage via job.onChain or job.txHash.
const onChainBountyId = job?.bountyId ?? (job?.onChain || job?.txHash ? job.jobId : null);

if (onChainBountyId != null) {
  try {
    const readContract = escrowContract(network, provider);

    // getBounty (with retry for RPC eventual consistency)
    let onChain;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        onChain = await readContract.getBounty(BigInt(onChainBountyId));
        break;
      } catch (rpcErr) {
        if (attempt < 3 && rpcErr.message?.includes('bad bountyId')) {
          console.log(`  (RPC returned stale state, retrying in ${attempt * 2}s...)`);
          await new Promise(r => setTimeout(r, attempt * 2000));
        } else {
          throw rpcErr;
        }
      }
    }

    const chainCid = onChain.evaluationCid ?? onChain[1];
    const chainClass = Number(onChain.requestedClass ?? onChain[2]);
    const chainThreshold = Number(onChain.threshold ?? onChain[3]);

    const mismatches = [];
    const jobCid = job.primaryCid || job.evaluationCid;
    if (jobCid && chainCid !== jobCid) mismatches.push(`CID(chain=${chainCid.slice(0, 12)}…)`);
    if (job.classId != null && chainClass !== Number(job.classId)) mismatches.push(`classId(chain=${chainClass})`);
    if (job.threshold != null && chainThreshold !== Number(job.threshold)) mismatches.push(`threshold(chain=${chainThreshold})`);

    if (mismatches.length > 0) {
      check('On-chain match', false, `mismatches: ${mismatches.join(', ')}`);
    } else {
      check('On-chain match', true, `CID, classId, threshold all match (bountyId=${onChainBountyId})`);
    }

    // The terms a hunter decides on, from the escrow (_hunter-terms.js): creator trust, the bond's destination, a
    // jury the creator narrowed by excluding classes, and M = K. Informational here (submit_to_bounty.js stops on
    // the first and third without the owner's flag); an unreadable exclusion fails the check.
    try {
      const excludedPacked = await readContract.excludedClasses(BigInt(onChainBountyId));
      const { terms } = hunterTerms({ bounty: onChain, excludedPacked, formatEther: ethers.formatEther });
      check('Bounty terms', true, terms.length
        ? `${terms.length} to show the owner before working: ${terms.map(t => t.code + (t.flag ? ` (submit needs --${t.flag})` : '')).join(', ')}`
        : 'no creator-trust, bond, narrowed-jury or M = K term');
      for (const t of terms) console.log(`      ${t.code}: ${t.text}`);
    } catch (err) {
      check('Bounty terms', false, `excluded classes unreadable (${untrustedLine(err.shortMessage ?? err.message, 120)}); cannot say whether the jury was narrowed`);
    }

    // isAcceptingSubmissions
    const accepting = await readContract.isAcceptingSubmissions(BigInt(onChainBountyId));
    check('Accepting submissions', accepting, accepting ? 'yes' : 'no (closed or deadline passed)');

    if (direct) {
      // what the site answers from its own reads: the jury against the aggregator's live limits, and the class's arbiters
      const juryProblem = await readContract.juryProblem(BigInt(onChainBountyId));
      check('Jury can run', !juryProblem, juryProblem ? `every start would revert (${untrustedLine(juryProblem, 120)})` : 'within the aggregator\'s limits');
      const [aggregatorAddress, oracle] = await Promise.all([readContract.aggregator(), readContract.effectiveOracleParams(BigInt(onChainBountyId))]);
      const coverage = await classCoverage({ provider, aggregatorAddress, classId: chainClass, maxOracleFee: oracle.maxOracleFee ?? oracle[0], K: onChain.juryK, withBeacons: Boolean(oracle.withBeacons), creator: onChain.creator ?? null, contract: (address, abi, p) => new ethers.Contract(address, abi, p) });
      check('Arbiters for the class', !coverage.refusal, coverage.refusal ?? (coverage.checked ? `${coverage.eligible} eligible at this bounty's fee${coverage.operators?.checked ? `, run by ${coverage.operators.distinct} operator(s)` : ''}${coverage.beacons?.quorum != null && coverage.beacons.selectable != null ? `; beacons: ${coverage.beacons.selectable} selectable for a quorum of ${coverage.beacons.quorum}` : ''}` : 'not checked'));
      for (const warning of coverage.warnings) console.log(`      Warning: ${warning}`);
    }

  } catch (err) {
    check('On-chain verification', false, err.message);
  }
} else {
  check('On-chain match', false, 'job not linked to chain (no onChain flag or txHash)');
}

// 5. Deadline buffer
if (job?.submissionCloseTime) {
  const deadline = new Date(typeof job.submissionCloseTime === 'number'
    ? job.submissionCloseTime * 1000
    : job.submissionCloseTime);
  const msLeft = deadline.getTime() - Date.now();
  const minLeft = Math.floor(msLeft / 60000);
  const hasBuffer = minLeft >= minBufferMin;
  check('Deadline buffer', hasBuffer,
    hasBuffer
      ? `${minLeft} min remaining (deadline: ${deadline.toISOString()})`
      : `only ${minLeft} min left (need ${minBufferMin}). Deadline: ${deadline.toISOString()}`
  );
} else {
  check('Deadline buffer', true, 'no deadline set');
}

// 6. Live ETH oracle prepay; never treat prepare-time estimates as authoritative.
try {
  await preflightDeployment(network, provider, baseUrl);
  const required = await escrowContract(network, provider).startValue(jobId); // prepay + hunter bond
  const balance = await provider.getBalance(botAddress);
  check('ETH evaluation prepay', balance > required, `${ethers.formatEther(required)} ETH (startValue: prepay + bond) plus gas required`);
} catch (err) { check('ETH evaluation prepay', false, err.message); }

// 7. ETH balance for gas
try {
  const ethBal = await provider.getBalance(botAddress);
  const ethHuman = Number(ethers.formatEther(ethBal));
  const minEth = 0.001; // rough gas estimate for 3 txs
  const enough = ethHuman >= minEth;
  check('ETH balance', enough,
    enough
      ? `${ethHuman.toFixed(6)} ETH (gas for ~3 txs)`
      : `${ethHuman.toFixed(6)} ETH — need at least ~${minEth} ETH for gas`
  );
} catch (err) {
  check('ETH balance', false, err.message);
}

// ---- Verdict ----

const allPassed = results.every(r => r.pass);
const failures = results.filter(r => !r.pass);

console.log(`\n${'='.repeat(50)}`);
if (allPassed) {
  console.log(`  VERDICT: GO — all ${results.length} checks passed`);
} else {
  console.log(`  VERDICT: NO-GO — ${failures.length} of ${results.length} check(s) failed`);
  failures.forEach(f => console.log(`    ✖ ${f.name}: ${f.detail}`));
}
console.log(`${'='.repeat(50)}\n`);

process.exit(allPassed ? 0 : 1);

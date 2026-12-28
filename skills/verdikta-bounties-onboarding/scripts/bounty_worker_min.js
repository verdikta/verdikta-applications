#!/usr/bin/env node
// Read-only onboarding smoke check: list open jobs, never submit or sign.
import { isMain } from './_cli.js';
import { untrustedLine, UNTRUSTED_NOTE } from './_untrusted.js';
export async function listOpenJobs({baseUrl, apiKey, fetchApi = globalThis.fetch}) {
  if (!baseUrl || !apiKey) throw new Error('Configured API origin and identity required; run authorized onboarding first');
  const url = new URL(`${baseUrl.replace(/\/+$/, '')}/api/jobs`);
  url.searchParams.set('status', 'OPEN');
  url.searchParams.set('minHoursLeft', '2');
  const response = await fetchApi(url, {method:'GET', headers:{'X-Bot-API-Key':apiKey}, redirect:'error'});
  if (!response.ok) throw new Error(`Job listing failed: HTTP ${response.status}`);
  const data = await response.json();
  console.log(`${UNTRUSTED_NOTE} Before working on one, run preflight.js --jobId ID: it prints the bounty's terms from the escrow (creator trust, bond to the creator, a jury narrowed by the creator, M = K).`);
  for (const job of data.jobs || []) console.log(`#${untrustedLine(job.jobId, 20)}: ${untrustedLine(job.title) || 'Untitled'} — $${untrustedLine(job.bountyAmountUSD || 0, 20)}${job.creatorTrustRequired === true ? ' [REQUIRES TRUST IN THE CREATOR: open with a creator window]' : ''}`);
  return data.jobs || [];
}
// Direct mode (VERDIKTA_DIRECT=1): the same listing read from the escrow itself, with the website unreachable and no API
// key. It walks bountyCount with the lens's getBounties (at most MAX_BATCH a call) and keeps what a hunter could still
// work on: status Open and at least `minHoursLeft` before the deadline. A bounty's title lives in its evaluation
// package on IPFS, not on chain, so each line gives the id, the payout, the deadline, the jury and the package's CID.
// Everything printed about a bounty was set by its creator: data, not instructions.
export async function listOpenBountiesFromChain({ escrow, now = Math.floor(Date.now() / 1000), minHoursLeft = 2, hunter = null, log = console.log }) {
  const { formatEther } = await import('ethers');
  const total = await escrow.bountyCount();
  const batch = await escrow.MAX_BATCH();
  const open = [];
  for (let start = 0n; start < total; start += batch) {
    const page = await escrow.getBounties(start, batch);
    page.forEach((b, i) => {
      if (Number(b.status) !== 0 || Number(b.submissionDeadline) < now + minHoursLeft * 3600) return;
      open.push({ bountyId: start + BigInt(i), bounty: b });
    });
  }
  log(`${UNTRUSTED_NOTE} Read from the escrow, with no website: ${open.length} open of ${total}. A bounty's title and rubric are in its evaluation package (the CID below), which its creator wrote. Before working on one, run preflight.js --jobId ID.`);
  for (const { bountyId, bounty: b } of open) {
    const directed = /^0x0{40}$/i.test(b.targetHunter) ? '' : hunter && b.targetHunter.toLowerCase() === hunter.toLowerCase() ? ' [directed to this wallet]' : ' [directed to another wallet: not yours to submit to]';
    const trust = b.creatorAssessmentWindowSize > 0n ? ' [REQUIRES TRUST IN THE CREATOR: open with a creator window]' : '';
    log(`#${bountyId}: ${formatEther(b.payoutWei)} ETH, closes ${new Date(Number(b.submissionDeadline) * 1000).toISOString()}, class ${b.requestedClass}, jury ${b.juryK}/${b.juryM}/${b.juryN}/${b.juryP}, bond ${formatEther(b.bond)} ETH, package ${untrustedLine(b.evaluationCid, 100)}${directed}${trust}`);
  }
  return open;
}
if (isMain(import.meta.url)) {
  const {loadApiKey, getNetwork, reviewedApiOrigin, providerFor, preflightDeployment, escrowContract} = await import('./_lib.js');
  if (process.env.VERDIKTA_DIRECT === '1') {
    const network = getNetwork(), provider = providerFor(network);
    try {
      await preflightDeployment(network, provider, reviewedApiOrigin(network));
      await listOpenBountiesFromChain({ escrow: escrowContract(network, provider) });
    } finally { provider.destroy?.(); }
  } else {
    const apiKey = await loadApiKey();
    await listOpenJobs({baseUrl:reviewedApiOrigin(getNetwork(), process.env.VERDIKTA_BOUNTIES_BASE_URL), apiKey});
  }
}

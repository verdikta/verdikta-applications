/**
 * Server configuration
 * Network-specific values are selected based on NETWORK env var.
 * Contract addresses must be set in .env file via the network-specific
 * variables BOUNTY_ESCROW_ADDRESS_BASE_SEPOLIA and BOUNTY_ESCROW_ADDRESS_BASE.
 * One server serves one BountyEscrow. Other escrows of the network have their own sites, named in
 * BOUNTY_ESCROW_OTHERS_<NETWORK> (utils/escrowSites.js).
 */

// Network definitions
const networks = {
  'base-sepolia': {
    chainId: 84532,
    name: 'Base Sepolia',
    rpcUrl: 'https://sepolia.base.org',
    explorer: 'https://sepolia.basescan.org',
    // The v2 aggregator (one serves every jury size) is the escrow's, read with escrow.aggregator()
    // at startup; VERDIKTA_AGGREGATOR_BASE_SEPOLIA overrides it.
    verdiktaAggregatorEnv: 'VERDIKTA_AGGREGATOR_BASE_SEPOLIA',
    // lower bound for analytics event scans: the v2 aggregator's deploy block
    verdiktaAggregatorDeployBlockEnv: 'VERDIKTA_AGGREGATOR_DEPLOY_BLOCK_BASE_SEPOLIA',
  },
  'base': {
    chainId: 8453,
    name: 'Base',
    rpcUrl: 'https://mainnet.base.org',
    explorer: 'https://basescan.org',
    verdiktaAggregatorEnv: 'VERDIKTA_AGGREGATOR_BASE',
    verdiktaAggregatorDeployBlockEnv: 'VERDIKTA_AGGREGATOR_DEPLOY_BLOCK_BASE',
  },
};

// Determine current network from environment
const networkKey = process.env.NETWORK || 'base-sepolia';
const networkDefaults = networks[networkKey] || networks['base-sepolia'];

// Build RPC URL - prefer explicit RPC_URL, then Infura if key available, then public RPC
function getRpcUrl() {
  if (process.env.RPC_URL) return process.env.RPC_URL;
  if (process.env.RPC_PROVIDER_URL) return process.env.RPC_PROVIDER_URL;

  // Use Infura if API key is available
  if (process.env.INFURA_API_KEY) {
    const infuraNetwork = networkKey === 'base' ? 'base-mainnet' : 'base-sepolia';
    return `https://${infuraNetwork}.infura.io/v3/${process.env.INFURA_API_KEY}`;
  }

  return networkDefaults.rpcUrl;
}

// RPC for Verdikta aggregator reads (status view + wide getLogs scans for
// agg-history). Defaults to the main RPC (Infura/RPC_URL when configured), but
// can be pointed independently at an archive/higher-limit endpoint via
// VERDIKTA_RPC_URL — keyless public RPCs (base.org, PublicNode, llama/drpc/1rpc)
// are either flaky or block datacenter IPs for this workload.
function getVerdiktaRpcUrl() {
  return process.env.VERDIKTA_RPC_URL || getRpcUrl();
}

// Select BountyEscrow address based on network
const bountyEscrowAddresses = {
  'base-sepolia': process.env.BOUNTY_ESCROW_ADDRESS_BASE_SEPOLIA || '',
  'base': process.env.BOUNTY_ESCROW_ADDRESS_BASE || '',
};

// The other BountyEscrow deployments of this network and their sites (utils/escrowSites.js), and
// whether this site's own escrow is retired: its bounties run to their end here, new ones are
// created on the escrow marked "current" in that list.
const networkEnvSuffix = networkKey === 'base' ? 'BASE' : 'BASE_SEPOLIA';
const { parseOtherEscrows } = require('./utils/escrowSites');
const otherEscrows = parseOtherEscrows(process.env[`BOUNTY_ESCROW_OTHERS_${networkEnvSuffix}`], bountyEscrowAddresses[networkKey]);
if (otherEscrows.problems.length) {
  console.warn(`[config] BOUNTY_ESCROW_OTHERS_${networkEnvSuffix}: ${otherEscrows.problems.length} entr${otherEscrows.problems.length === 1 ? 'y' : 'ies'} left out`, otherEscrows.problems);
}

// Export configuration with env overrides
// "a, b/" or a list -> trimmed, slash-stripped, de-duplicated gateway URLs.
function readGateways(env, fallback) {
  const list = env ? env.split(',') : fallback;
  return [...new Set(list.map((g) => String(g || '').trim().replace(/\/+$/, '')).filter(Boolean))];
}

const config = {
  // Network info
  network: networkKey,
  networkName: networkDefaults.name,

  // Chain configuration (from network, with env override)
  chainId: parseInt(process.env.CHAIN_ID) || networkDefaults.chainId,
  rpcUrl: getRpcUrl(),
  explorer: networkDefaults.explorer,

  // Contract addresses
  // BountyEscrow address selected based on NETWORK
  bountyEscrowAddress: bountyEscrowAddresses[networkKey] || '',
  otherEscrows: otherEscrows.entries,
  escrowRetired: process.env[`BOUNTY_ESCROW_RETIRED_${networkEnvSuffix}`] === 'true',
  // The v2 aggregator, when set for this network; otherwise server.js reads escrow.aggregator().
  // Deploy block: the lower bound for analytics event scans.
  verdiktaAggregator: String(process.env[networkDefaults.verdiktaAggregatorEnv] || '').trim(),
  verdiktaAggregatorDeployBlock: parseInt(process.env[networkDefaults.verdiktaAggregatorDeployBlockEnv]) || 0,
  verdiktaRpcUrl: getVerdiktaRpcUrl(),

  // The bounty site's public URL. A mutual wager's terms name it on their "Site" line, and
  // jurors read counter bounties there, so it comes from here, never from a request's Host
  // header. PUBLIC_SITE_URL overrides it (e.g. http://localhost:5173 when developing).
  publicSiteUrl: (process.env.PUBLIC_SITE_URL
    || (networkKey === 'base' ? 'https://bounties.verdikta.org' : 'https://bounties-testnet.verdikta.org')).replace(/\/+$/, ''),

  // Server settings
  port: parseInt(process.env.PORT) || 5005,
  // Loopback by default: nginx proxies to it. Set HOST=0.0.0.0 only to expose it without the proxy.
  host: process.env.HOST || '127.0.0.1',
  nodeEnv: process.env.NODE_ENV || 'development',

  // Blockchain sync settings
  useBlockchainSync: process.env.USE_BLOCKCHAIN_SYNC === 'true',
  syncIntervalSeconds: parseInt(process.env.SYNC_INTERVAL_SECONDS) || 20,
  // Blocks the event sync stays behind the head (utils/syncService.js syncHead): a reorg or a lagging
  // RPC node within this depth loses no events. Round state (the hot poll, the keeper) reads the head.
  syncConfirmations: process.env.SYNC_CONFIRMATIONS !== undefined && /^\d+$/.test(process.env.SYNC_CONFIRMATIONS)
    ? parseInt(process.env.SYNC_CONFIRMATIONS, 10) : 3,

  // Round keeper (utils/roundKeeper.js): a funded key that moves v2 rounds along (draw, close
  // commits, promote, close failed rounds, expire re-runs). Optional: without it every step stays
  // available to anyone through the calldata endpoints. Keep it in the secrets file, not .env.
  keeperPrivateKey: process.env.KEEPER_PRIVATE_KEY || '',
  // Seconds between the keeper's own passes over the rounds in flight (SyncService.keeperTick). It
  // runs apart from the event sync: a round with M commits but fewer than M+ needs closeCommits and then promote
  // within about 145 s of T+, which a slow or backed-off sync cycle used to miss.
  keeperIntervalSeconds: /^\d+$/.test(process.env.KEEPER_INTERVAL_SECONDS || '') && parseInt(process.env.KEEPER_INTERVAL_SECONDS, 10) >= 1
    ? parseInt(process.env.KEEPER_INTERVAL_SECONDS, 10) : 10,
  // Seconds a result that does NOT pass is left to its hunter before the keeper finalizes it (a pass
  // is never finalized by the keeper). An unfinalized result holds one of the bounty's 64 slots.
  keeperFinalizeAfterSeconds: /^\d+$/.test(process.env.KEEPER_FINALIZE_AFTER_SECONDS || '')
    ? parseInt(process.env.KEEPER_FINALIZE_AFTER_SECONDS, 10) : 300,

  // IPFS settings
  ipfsGateway: process.env.IPFS_GATEWAY || 'https://ipfs.io',
  ipfsPinningService: process.env.IPFS_PINNING_SERVICE || 'https://api.pinata.cloud',
  ipfsPinningKey: process.env.IPFS_PINNING_KEY || '',
  pinataGateway: process.env.PINATA_GATEWAY || 'https://gateway.pinata.cloud',
  // Gateways every server-side IPFS read tries, in order. IPFS_READ_GATEWAYS
  // (comma-separated) replaces the default. Filebase leads because, as of
  // 2026-10-16, gateway.pinata.cloud (Cloudflare 1015), ipfs.io, dweb.link and
  // w3s.link all answer this server with 429, and cloudflare-ipfs.com is gone.
  ipfsReadGateways: readGateways(process.env.IPFS_READ_GATEWAYS, [
    'https://ipfs.filebase.io',
    process.env.PINATA_GATEWAY || 'https://gateway.pinata.cloud',
    process.env.IPFS_GATEWAY || 'https://ipfs.io',
    'https://dweb.link',
  ]),
  pinTimeout: parseInt(process.env.PIN_TIMEOUT_MS) || 20000,

  // Rate limiting
  rateLimitWindowMs: parseInt(process.env.RATE_LIMIT_WINDOW_MS) || 900000,
  rateLimitMaxRequests: parseInt(process.env.RATE_LIMIT_MAX_REQUESTS) || 100,
  // Anonymous single-bounty reads (GET /api/jobs/:id and /:id/onchain-status, no key):
  // per-client-IP budget, and how long an anonymous onchain-status snapshot is reused.
  publicReadRateLimitWindowMs: parseInt(process.env.PUBLIC_READ_RATE_LIMIT_WINDOW_MS) || 60000,
  publicReadRateLimitMax: parseInt(process.env.PUBLIC_READ_RATE_LIMIT_MAX) || 60,
  publicOnchainStatusCacheMs: parseInt(process.env.PUBLIC_ONCHAIN_STATUS_CACHE_MS) || 30000,

  // Temp directory
  tmpDir: process.env.VERDIKTA_TMP_DIR || null, // null means use os.tmpdir()

  // Testing
  devFakeRubricCid: process.env.DEV_FAKE_RUBRIC_CID === 'true',

  // Receipts-as-memes
  // Server-side salt used to generate stable pseudonymous agent IDs for receipts.
  // REQUIRED in production if receipts are enabled.
  receiptSalt: process.env.RECEIPT_SALT || '',

  // Archival settings
  archiveTtlDays: parseInt(process.env.ARCHIVE_TTL_DAYS) || 30,
  archiveAfterRetrievalDays: parseInt(process.env.ARCHIVE_AFTER_RETRIEVAL_DAYS) || 7,
  pinVerifyIntervalHours: parseInt(process.env.PIN_VERIFY_INTERVAL_HOURS) || 1,
};

// Alias for backwards compatibility
config.rpcProviderUrl = config.rpcUrl;

// BOUNTY ORACLE DEFAULTS (the key is still `submissionDefaults` to minimise churn).
//
// These values are chosen by the CREATOR at createBounty time (the `oracle` member
// of the CreateParams struct, which also carries minOracleFee and withBeacons; those
// two come from the size-class presets in shared/classPresets.js, not from here).
// Hunters pass none of them to prepareSubmission. At start the escrow clamps the
// fee ceiling to the aggregator's live maxOracleFee (effectiveOracleParams) and
// sizes the prepay as aggregator.maxTotalFee(maxOracleFee, minOracleFee, withBeacons, K, P) for
// the bounty's own jury: juror x (K + K x bonusFactor / 10 [+ the beacon quorum]) + eff x (drawRewardFees +
// promoteRewardFees), where eff = min(maxOracleFee, the aggregator's ceiling) and
// juror = max(eff, minOracleFee).
//
// They are the defaults for POST /api/jobs/create (oracleMaxOracleFee /
// oracleAlpha / oracleEstimatedBaseCost / oracleMaxFeeBasedScaling), the create
// scripts, and the fee estimator's fallback. Canonical unit is WEI — convert with
// ethers.formatEther at the decimal-ETH call sites rather than re-typing the number.
//
// Contract bounds (checked at createBounty): maxOracleFee > 0 and <= aggregator
// ceiling (0.0004 ETH); estimatedBaseCost < maxOracleFee; 1 <= maxFeeBasedScaling
// <= 1000; 0 <= alpha <= 1000.
config.submissionDefaults = {
  maxOracleFeeWei: '20000000000000',      // 0.00002 ETH per oracle call
  estimatedBaseCostWei: '10000000000000', // 0.00001 ETH base cost per evaluation
  maxFeeBasedScaling: '3',                // x-factor cap on fee-based boost (>= 1)
  alpha: 500,                             // timeliness-vs-quality blend (0-1000)
};

// Deployment block numbers per network.
// These are the blocks at or just before the BountyEscrow deployment transactions.
// Used as the starting point for bootstrap event replay.
const deploymentBlocks = {
  'base-sepolia': 70_208_672,  // v2 BountyEscrow 0xc5f1…651e (aggregator 0x6EC2…2033), testnet fielding 2026-12-11
  'base':         51_224_966,  // ETH BountyEscrow v0.5.0 0xA741…D3f6 (lens + wallet clones), 2026-09-12
};

// BOUNTY_ESCROW_DEPLOY_BLOCK_<NETWORK> names the block for another escrow: the site of an earlier
// (or later) BountyEscrow runs this code against its own address and replays from its own block.
const deployBlockEnv = process.env[`BOUNTY_ESCROW_DEPLOY_BLOCK_${networkEnvSuffix}`];
config.deploymentBlock = /^\d+$/.test(deployBlockEnv || '') ? parseInt(deployBlockEnv, 10) : (deploymentBlocks[networkKey] || 0);

module.exports = { config, networks };

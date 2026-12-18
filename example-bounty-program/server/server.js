const express = require('express');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs').promises;
const os = require('os');
// Logger isn't initialized yet — print boot-time env diagnostics to stdout so
// they're captured in the server log file. Existence checks only — never log
// secret values.
const _envLocalPath = path.join(__dirname, '.env');
const _envLocalResult = require('dotenv').config({ path: _envLocalPath });
if (_envLocalResult.error) {
  console.warn('[boot] local .env load failed', { path: _envLocalPath, error: _envLocalResult.error.message });
} else {
  console.log('[boot] local .env loaded', { path: _envLocalPath, keysParsed: Object.keys(_envLocalResult.parsed || {}).length });
}
// Load secrets from shared secrets file (overrides local .env). VERDIKTA_SECRETS_FILE (set by the
// service, e.g. a test site's unit) points a separate deployment at its own file, so it never runs
// with production's keys.
const secretsPath = process.env.VERDIKTA_SECRETS_FILE || path.join(__dirname, '../../../secrets/.env.secrets');
// Deploy and owner keys in that file (PRIVATE_KEY, PRIVATE_KEY_2) are never loaded: utils/loadSecrets.js.
const _secretsResult = require('./utils/loadSecrets').loadSecrets(secretsPath, { override: true });
if (_secretsResult.error) {
  console.warn('[boot] secrets .env.secrets load failed — falling back to defaults (e.g. public RPC). This is the most common cause of sync trouble.', {
    path: secretsPath,
    error: _secretsResult.error.message,
    code: _secretsResult.error.code
  });
} else {
  console.log('[boot] secrets loaded', { path: secretsPath, keysParsed: Object.keys(_secretsResult.parsed || {}).length, deployKeysDropped: _secretsResult.dropped });
}
// Verify that critical keys ended up in process.env (existence only, no values).
// If any are missing, log loudly so silent fallbacks (public RPC, no IPFS auth)
// are visible at boot rather than only in a downstream RPC failure 10 hours later.
const _criticalKeys = ['INFURA_API_KEY', 'RPC_URL', 'IPFS_PINNING_KEY'];
const _envSummary = Object.fromEntries(_criticalKeys.map(k => [k, process.env[k] ? 'set' : 'unset']));
console.log('[boot] critical env keys', _envSummary);
if (!process.env.INFURA_API_KEY && !process.env.RPC_URL && !process.env.RPC_PROVIDER_URL) {
  console.warn('[boot] No INFURA_API_KEY or RPC_URL set after env load — server will fall back to the public default RPC. Sync watchdog may trip on transient RPC errors.');
}

// Load configuration (must be after dotenv)
const { config } = require('./config');

// Crash guards so we never drop the socket without a body
process.on('uncaughtException', (err) => {
  console.error('[fatal] uncaughtException:', err);
});
process.on('unhandledRejection', (reason) => {
  console.error('[fatal] unhandledRejection:', reason);
});

const { IPFSClient } = require('@verdikta/common');
const logger = require('./utils/logger');
const bountyRoutes = require('./routes/bountyRoutes');
const submissionRoutes = require('./routes/submissionRoutes');
const ipfsRoutes = require('./routes/ipfsRoutes');
const jobRoutes = require('./routes/jobRoutes');
const { initializeContractService, getContractService } = require('./utils/contractService');
const { initializeSyncService } = require('./utils/syncService');

const { initializeArchivalService } = require('./utils/archivalService');
const posterRoutes = require('./routes/posterRoutes');
const analyticsRoutes = require('./routes/analyticsRoutes');
const verdiktaRoutes = require('./routes/verdiktaRoutes');
const botRoutes = require('./routes/botRoutes');
const receiptRoutes = require('./routes/receiptRoutes');
const agentRoutes = require('./routes/agentRoutes');
const classRoutes = require('./routes/classRoutes');
const templateRoutes = require('./routes/templateRoutes');
const { initializeVerdiktaService, getVerdiktaService } = require('./utils/verdiktaService');
const { startHunterLinksService } = require('./utils/hunterLinks');
const { startScoreSpreadService, submissionRoundIds } = require('./utils/scoreSpread');
const jobStorage = require('./utils/jobStorage');
const { DEFAULT_BODY_MAX_BYTES } = require('./utils/safeZip');
const { boundFetchFromIPFS } = require('./utils/boundedIpfsFetch');
const { resolveAggregator, recheckUntilVerified } = require('./utils/aggregatorCheck');
const { getBotRegistry } = require('./utils/botRegistry');
const clientIdentification = require('./middleware/clientIdentification');

const app = express();

// Initialize IPFS client
// IPFSClient wants the bare JWT; strip any leading "Bearer " just in case
const pinningKeyForClient = config.ipfsPinningKey.replace(/^Bearer\s+/i, '');

const ipfsClient = new IPFSClient({
  // Tried in this order; @verdikta/common appends its own defaults after them.
  gateways: config.ipfsReadGateways,
  pinningService: config.ipfsPinningService,
  pinningKey: pinningKeyForClient,   // bare JWT only
  timeout: 8000,
  // Since @verdikta/common 1.8.0 a retry is a further sweep across every
  // gateway, not one more gateway: 2 sweeps of config.ipfsReadGateways is
  // about the 6 single-gateway attempts this used to allow.
  retryOptions: { retries: 1, factor: 2 },
  // The whole fetch, every gateway and sweep. The routes that wait on one give up after
  // PIN_TIMEOUT_MS (20 s); at 60 s a fetch nobody was waiting for went on reading for 40 s more.
  maxFetchMs: Number(process.env.IPFS_FETCH_MAX_MS) || 25000,
  // Stop reading at the size the server accepts (the client's own default is 64 MiB).
  maxBytes: DEFAULT_BODY_MAX_BYTES
}, logger);

// CID-keyed cache for fetchFromIPFS. CIDs are content-addressed, so the bytes
// at a given CID never change — caching is safe and turns repeat reads (every
// bounty card click after the first) into in-memory lookups instead of 3–6s
// public-gateway round trips. Bounded LRU, a byte cap handed to the client so the
// download itself stops at it, and one fetch per CID at a time: utils/boundedIpfsFetch.js.
boundFetchFromIPFS(ipfsClient, { maxBytes: DEFAULT_BODY_MAX_BYTES });

// Make ipfsClient available to routes
app.locals.ipfsClient = ipfsClient;

// Initialize archival service (after ipfsClient is created)
const archivalService = initializeArchivalService(ipfsClient);
app.locals.archivalService = archivalService;

// Constants
const UPLOAD_TIMEOUT = 60000; // 60 seconds
const CID_REGEX = /^(?:Qm[1-9A-HJ-NP-Za-km-z]{44}|b[A-Za-z2-7]{58}|B[A-Z2-7]{58}|z[1-9A-HJ-NP-Za-km-z]{48}|F[0-9A-F]{50})$/i; // grouped: the anchors bind every alternative

// Ensure tmp directory exists
const TMP_BASE = config.tmpDir || path.join(os.tmpdir(), 'verdikta');
const initializeTmpDirectory = async () => {
  try {
    await fs.mkdir(TMP_BASE, { recursive: true });
    // Expose to routes/utilities if they want to use the same temp base
    app.locals.tmpBase = TMP_BASE;
    logger.info('Temporary directory ready', { TMP_BASE });
  } catch (error) {
    logger.error('Error initializing tmp directory:', error);
    throw error;
  }
};

// ============ ADD BLOCKCHAIN SYNC INITIALIZATION ============
const initializeBlockchainSync = async () => {
  if (config.useBlockchainSync) {
    logger.info('🔗 Initializing blockchain sync (read-only)...', {
      network: config.network,
      networkName: config.networkName
    });

    try {
      // Validate required configuration
      if (!config.rpcUrl) {
        throw new Error('RPC_URL not set - check NETWORK or RPC_URL in .env');
      }
      if (!config.bountyEscrowAddress) {
        throw new Error('BOUNTY_ESCROW_ADDRESS not set in .env');
      }

      // Initialize contract service for reading blockchain
      initializeContractService(
        config.rpcUrl,
        config.bountyEscrowAddress
      );

      // Initialize Verdikta service for analytics: the escrow's v2 aggregator (one serves every
      // jury size), unless VERDIKTA_AGGREGATOR_<NETWORK> names it.
      // A configured address must BE the escrow's (utils/aggregatorCheck.js): one that is not is
      // logged as a configuration error and the escrow's own is used.
      const aggregatorCheck = await resolveAggregator({
        configured: config.verdiktaAggregator,
        readEscrowAggregator: () => getContractService().getAggregatorAddress(),
        logger
      });
      app.locals.aggregatorCheck = aggregatorCheck;
      const aggregator = aggregatorCheck.aggregator;
      if (aggregator) {
        initializeVerdiktaService(
          config.verdiktaRpcUrl,
          aggregator,
          config.verdiktaAggregatorDeployBlock
        );
        logger.info('✅ Verdikta analytics service initialized', {
          aggregator,
          rpc: config.verdiktaRpcUrl.replace(/\/v3\/.*$/, '/v3/***') // mask Infura key
        });
      } else {
        logger.info('ℹ️  Verdikta analytics disabled - no aggregator address');
      }
      // The escrow could not be read just now: keep asking until it answers, then use ITS
      // aggregator (a no-op when the start-up read succeeded).
      recheckUntilVerified({
        first: aggregatorCheck,
        configured: config.verdiktaAggregator,
        readEscrowAggregator: () => getContractService().getAggregatorAddress(),
        logger,
        onResolved: (result, { changed }) => {
          app.locals.aggregatorCheck = result;
          if (changed) {
            initializeVerdiktaService(config.verdiktaRpcUrl, result.aggregator, config.verdiktaAggregatorDeployBlock);
            logger.warn('Verdikta analytics service re-pointed at the escrow\'s aggregator', { aggregator: result.aggregator });
          }
        }
      });

      // Initialize and start sync service
      const syncService = initializeSyncService(config.syncIntervalSeconds / 60);
      syncService.start();

      logger.info('✅ Blockchain sync enabled', {
        network: config.networkName,
        chainId: config.chainId,
        contractAddress: config.bountyEscrowAddress,
        syncInterval: `${config.syncIntervalSeconds} seconds`
      });
      logger.info('ℹ️  Server is read-only: Users create jobs via MetaMask, server syncs automatically');

      return syncService;

    } catch (error) {
      logger.error('❌ Failed to initialize blockchain sync:', error);
      logger.warn('⚠️  Continuing with local storage only');
      return null;
    }

  } else {
    logger.info('📝 Blockchain sync disabled - using local storage only');
    logger.info('ℹ️  Set USE_BLOCKCHAIN_SYNC=true in .env to enable blockchain integration');
    return null;
  }
};
// ===========================================================

// Trust reverse proxy (nginx) so req.protocol and forwarded headers are correct
app.set('trust proxy', true);

// Middleware
app.use(cors());
app.options('*', cors());
// Before every route: no JSON response carries a secret (ethers errors embed the RPC URL).
app.use(require('./utils/redactSecrets').redactJsonResponses);
// Campaign owns its small JSON parser and sanitized errors before general request logging.
require('./campaign').install(app, () => require('./campaign/config').loadConfig(), config.rpcUrl, process.env.ZEALY_API_KEY);
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true }));

// Request logging middleware
app.use((req, res, next) => {
  logger.info(`${req.method} ${req.path}`, {
    ip: req.ip,
    userAgent: req.get('User-Agent')
  });
  next();
});

// Client identification middleware (after logging, before routes)
app.use(clientIdentification);

// Routes
app.use('/api/jobs', jobRoutes); // New job management routes (replaces bounty routes for MVP)
// Mutual wagers for agents: builders, checks, claim drafts and pair status (all side-effect free)
app.use('/api/wagers', require('./routes/wagerRoutes')(jobRoutes._wagerDeps));
app.use('/api/bounties', bountyRoutes);
app.use('/api/submissions', submissionRoutes);
app.use('/api', ipfsRoutes);
app.use(require('./routes/resolveBounty'));
app.use('/api/poster', posterRoutes);
app.use('/api/analytics', analyticsRoutes); // Analytics dashboard endpoints
app.use('/api/verdikta', verdiktaRoutes); // Verdikta aggregator endpoints
app.use('/api/bots', botRoutes); // Bot registration and management
app.use('/api/templates', templateRoutes); // Rubric templates for agents (public)

// Agent discovery routes (llms.txt, robots.txt, agents.txt, /api/docs, /api/jobs.txt, /sitemap.xml, /feed.xml)
app.use(agentRoutes);

// Public (non-API) routes for shareable receipts + OG images
app.use(receiptRoutes);

// ClassMap + coverage endpoints (routes/classRoutes.js)
app.use(classRoutes);

// Health check endpoint
// The process answers, so the HTTP status is always 200; `status` says whether the parts that keep
// rounds moving are working, for a monitor to alert on. Until 2026-12-01 this always said healthy,
// also with the event sync failing for hours or the round keeper stopped (a keeper outage of 27
// minutes forfeits the prepay of every round started in it).
app.get('/health', (req, res) => {
  const body = { status: 'healthy', timestamp: new Date().toISOString(), version: require('./package.json').version };
  if (process.env.USE_BLOCKCHAIN_SYNC === 'true') {
    try {
      const s = require('./utils/syncService').getSyncService().getStatus();
      const problems = [];
      if (s.consecutiveErrors >= 3) problems.push(`the event sync has failed ${s.consecutiveErrors} times in a row`);
      if (s.keeper.enabled && s.keeper.secondsSinceLastPass !== null && s.keeper.secondsSinceLastPass > 120) {
        problems.push(`the round keeper last completed a pass ${s.keeper.secondsSinceLastPass} s ago`);
      }
      if (s.keeper.enabled && s.keeper.lastSendError && Date.now() - Date.parse(s.keeper.lastSendError.at) < 10 * 60_000) {
        problems.push(`the round keeper could not send ${s.keeper.lastSendError.action}: ${s.keeper.lastSendError.error}`);
      }
      body.sync = { consecutiveErrors: s.consecutiveErrors, lastSyncTime: s.lastSyncTime };
      body.keeper = s.keeper;
      if (problems.length) { body.status = 'degraded'; body.problems = problems; }
    } catch { /* the sync service is not started yet */ }
  }
  res.json(body);
});

// --- Temp-directory diagnostics (place ABOVE error handlers and 404) ---
app.get('/api/diagnostics/tmp', (req, res) => {
  try {
    // Prefer the value set during initialization, then env, then OS tmp
    const os = require('os');
    const fs = require('fs');
    const baseFromLocals = app.locals?.tmpBase || null;
    const baseFromEnv = process.env.VERDIKTA_TMP_DIR || null;
    const fallback = require('path').join(os.tmpdir(), 'verdikta');
    const tmpBase = baseFromLocals || baseFromEnv || fallback;

    let exists = false;
    try { exists = fs.existsSync(tmpBase); } catch {}

    // The route is public (PUBLIC_PATHS: /api/diagnostics). The directory's path is the server's
    // filesystem layout (the account and the checkout it runs from): only the operator sees it.
    const { keyMatches } = require('./utils/adminAuth');
    const isOperator = keyMatches(req.headers['x-admin-key'], process.env.ADMIN_API_KEY || '');

    res.json({
      ...(isOperator ? { tmpBase } : {}),
      exists,
      // helpful breadcrumbs so you know which source populated it
      resolvedFrom: baseFromLocals ? 'app.locals.tmpBase' : (baseFromEnv ? 'VERDIKTA_TMP_DIR' : 'os.tmpdir()')
    });
  } catch (e) {
    // Even diagnostics should never crash the request (and an error text can carry the path too)
    logger.warn('[diagnostics/tmp] failed', { msg: e?.message || String(e) });
    res.status(500).json({ error: 'tmp diagnostics failed' });
  }
});



// Error handling middleware: a client mistake (bad JSON, oversized body) gets
// its own 4xx and a fix; only a genuine server fault is a 500.
const { sendError, ErrorCodes } = require('./utils/apiErrors');
app.use(require('./utils/errorHandler').apiErrorHandler(logger));

// 404 handler
app.use((req, res) => {
  sendError(res, 404, {
    code: ErrorCodes.NOT_FOUND,
    message: `No endpoint matches ${req.method} ${req.path}`,
    details: `Path "${req.path}" does not exist`,
    fix: 'Check the API documentation at GET /api/docs for available endpoints',
    tips: [
      'Agent guide: GET /agents.txt',
      'API docs: GET /api/docs',
      'List bounties: GET /api/jobs?status=OPEN'
    ]
  });
});

// Initialize server
const startServer = async () => {
  try {
    await initializeTmpDirectory();

    // Bot API keys are stored as hashes, one registry file per network: bring an older file
    // (plaintext keys, shared by both networks) to that form. Every issued key keeps working.
    getBotRegistry().migrate();

    // ============ INITIALIZE BLOCKCHAIN SYNC ============
    const syncService = await initializeBlockchainSync();
    // ====================================================

    // Arbiter score spread per evaluation round (RPC; background, cached on disk)
    // v2 round ids are per aggregator: every target names the escrow's one aggregator.
    let spreadAggregator = null;
    startScoreSpreadService(async () => {
      const r = await jobStorage.listJobs({});
      const jobs = (r.jobs || r).filter((j) => (j.submissions || []).length);
      if (!spreadAggregator) {
        try {
          spreadAggregator = await getContractService().getAggregatorAddress();
        } catch { /* RPC down: retried next pass */ }
      }
      // every round of a submission, re-runs included (sub.aggIds; older records only verdiktaAggId)
      return jobs.flatMap((j) => (j.submissions || [])
        .flatMap((sub) => submissionRoundIds(sub)
          .map((aggId) => ({ jobId: j.jobId, aggId, ts: sub.submittedAt, aggregator: spreadAggregator || undefined }))));
    }, getVerdiktaService);

    // Hunter connection analysis (RPC-heavy; runs in the background, results cached on disk)
    startHunterLinksService(async () => {
      const r = await jobStorage.listJobs({});
      return (r.jobs || r).flatMap((j) => (j.submissions || []).map((sub) => sub.hunter)).filter(Boolean);
    });

    const server = app.listen(config.port, config.host, () => {
      logger.info(`🚀 Bounty API server listening on ${config.host}:${config.port}`);
      logger.info('Configuration:', {
        network: config.networkName,
        chainId: config.chainId,
        nodeEnv: config.nodeEnv,
        ipfsPinningService: config.ipfsPinningService ? 'Set' : 'Not set',
        ipfsPinningKey: config.ipfsPinningKey ? 'Set' : 'Not set',
        bountyEscrowAddress: config.bountyEscrowAddress,
        useBlockchainSync: config.useBlockchainSync
      });
    });

    // ============ UPDATE GRACEFUL SHUTDOWN ============
    const shutdown = async () => {
      logger.info('Shutting down server...');

      // Stop sync service if running
      if (syncService) {
        try {
          logger.info('Stopping blockchain sync service...');
          syncService.stop();
        } catch (error) {
          logger.error('Error stopping sync service:', error);
        }
      }

      server.close(() => {
        logger.info('Server closed');
        process.exit(0);
      });

      // Force close after 30 seconds
      setTimeout(() => {
        logger.error('Could not close connections in time, forcefully shutting down');
        process.exit(1);
      }, 30000);
    };
    // ==================================================

    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);

  } catch (error) {
    logger.error('Failed to start server:', error);
    process.exit(1);
  }
};

startServer();

module.exports = app; // For testing


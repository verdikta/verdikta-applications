/**
 * Poster Routes
 * API endpoints for bounty creators to access and download archived submissions
 * 
 * All submissions are archived and made available to bounty posters through these endpoints.
 * Archives expire 30 days after bounty close, or 7 days after poster retrieves.
 */

const express = require('express');
const path = require('path');
const { requireAdmin } = require('../utils/adminAuth');
const { readBodyCapped, openZip, knownBadZip, readEntry } = require('../utils/safeZip');
const { isBareCid } = require('../utils/boundedIpfsFetch');
const router = express.Router();
const logger = require('../utils/logger');
const jobStorage = require('../utils/jobStorage');
const { config } = require('../config');
const { buildRetrievalMessage, verifyRetrievalAction } = require('../utils/messageAuth');

// Max bytes we'll send back as inline preview content
const PREVIEW_MAX_BYTES = 500 * 1024;
// Max ZIP size we're willing to fetch server-side for preview
const PREVIEW_ZIP_MAX_BYTES = 20 * 1024 * 1024;
// Max uncompressed size of any single entry we'll decompress (zip-bomb guard).
// Enforced by readCapped() below while inflating, whatever the entry declares.
const PREVIEW_ENTRY_MAX_BYTES = 5 * 1024 * 1024;
const MANIFEST_MAX_BYTES = 256 * 1024;

// Real-world text/markdown/json compresses 2–20x; even highly repetitive
// content rarely beats 100x. We use 100 as an "almost-always-safe" upper
// bound for legitimate previewable content.
const MAX_COMPRESSION_RATIO = 100;
// A cheap early refusal only. An entry's sizes are whatever the archive's author wrote in its
// headers: adm-zip's getData() caps its inflation at the DECLARED size and not at all when that
// is 0, so a hunter's entry declaring 0 bytes used to pass this and inflate without limit (review
// 2026-12-09, second pass). The limit itself is readCapped() below, which stops the inflation at
// `limit` bytes whatever is declared; entries are never read with getData().
function entryBombs(entry, uncompressedLimit) {
  const declared = entry?.header?.size ?? 0;
  const compressed = entry?.header?.compressedSize ?? 0;
  if (declared > uncompressedLimit) return true;
  if (compressed * MAX_COMPRESSION_RATIO > uncompressedLimit) return true;
  return false;
}

/** The entry's bytes, or null when they pass `limit` (declared or actual). Other errors throw. */
function readCapped(entry, limit) {
  try {
    return readEntry(entry, limit);
  } catch (e) {
    if (e && e.code === 'TOO_LARGE') return null;
    throw e;
  }
}

const PREVIEWABLE_EXTS = {
  '.md': 'md',
  '.markdown': 'md',
  '.txt': 'txt',
  '.json': 'json',
  '.csv': 'csv',
};

// Binary / rich-rendered formats the preview modal can render but that don't
// fit the inline-text shape. The /preview response for these returns metadata
// only; the actual bytes are fetched by the frontend via the /file endpoint,
// so a 6 MB PDF doesn't bloat the JSON 33% as a base64 blob.
//
// SECURITY NOTE on .html: rendered client-side inside an <iframe sandbox="">
// (no scripts, no same-origin, no forms). Serving with text/html is safe
// because the sandbox attribute neutralizes script execution; without that,
// a malicious submission could XSS our origin.
const RICH_PREVIEWABLE_EXTS = {
  '.pdf':  { format: 'pdf',   mimeType: 'application/pdf' },
  '.png':  { format: 'image', mimeType: 'image/png' },
  '.jpg':  { format: 'image', mimeType: 'image/jpeg' },
  '.jpeg': { format: 'image', mimeType: 'image/jpeg' },
  '.html': { format: 'html',  mimeType: 'text/html' },
  '.htm':  { format: 'html',  mimeType: 'text/html' },
};

// Allowlist of file extensions the /file streaming endpoint will return.
// Anything not in here is rejected so this endpoint can't be coerced into
// serving arbitrary file types out of submission ZIPs.
const FILE_STREAM_ALLOWED_EXTS = new Set([
  '.pdf', '.png', '.jpg', '.jpeg', '.html', '.htm'
]);

const FILE_STREAM_MAX_BYTES = 20 * 1024 * 1024;

// Lazy-load archival service to avoid circular dependency issues
function getArchivalService() {
  try {
    const { getArchivalService: getService } = require('../utils/archivalService');
    return getService();
  } catch (e) {
    logger.warn('[posterRoutes] Archival service not available', { error: e.message });
    return null;
  }
}

// IPFS gateway URLs
const IPFS_GATEWAY = process.env.IPFS_GATEWAY || 'https://ipfs.io';
const PINATA_GATEWAY = process.env.PINATA_GATEWAY || 'https://gateway.pinata.cloud';

/**
 * GET /api/poster/:address/bounties
 * List all bounties created by this address with submission summaries
 */
router.get('/:address/bounties', async (req, res) => {
  try {
    const { address } = req.params;
    const { includeExpired } = req.query;

    // Validate address format
    if (!/^0x[a-fA-F0-9]{40}$/i.test(address)) {
      return res.status(400).json({
        success: false,
        error: 'Invalid address format',
        details: 'Address must be a valid Ethereum address (0x followed by 40 hex characters)'
      });
    }

    const normalizedAddress = address.toLowerCase();
    const jobs = await jobStorage.listJobs({ creator: normalizedAddress });

    const now = Math.floor(Date.now() / 1000);

    const summaries = jobs.map(job => {
      const submissions = (job.submissions || []).map(s => {
        const isExpired = s.archiveExpiresAt ? now > s.archiveExpiresAt : false;
        const daysUntilExpiry = s.archiveExpiresAt
          ? Math.max(0, Math.ceil((s.archiveExpiresAt - now) / (24 * 60 * 60)))
          : null;

        return {
          submissionId: s.submissionId,
          hunter: s.hunter,
          status: s.status,
          score: s.score ?? s.acceptance ?? null,
          submittedAt: s.submittedAt,
          hunterCid: s.hunterCid,
          files: s.files || [],
          // Archive info
          archiveStatus: s.archiveStatus || 'pending',
          archiveExpiresAt: s.archiveExpiresAt,
          daysUntilExpiry,
          isExpired,
          retrievedByPoster: s.retrievedByPoster || false,
          retrievedAt: s.retrievedAt
        };
      });

      // Filter out expired submissions unless explicitly requested
      const filteredSubmissions = includeExpired === 'true'
        ? submissions
        : submissions.filter(s => !s.isExpired);

      return {
        jobId: job.jobId,
        title: job.title,
        description: job.description,
        status: job.status,
        bountyAmount: job.bountyAmount,
        bountyAmountUSD: job.bountyAmountUSD,
        threshold: job.threshold,
        submissionCloseTime: job.submissionCloseTime,
        createdAt: job.createdAt,
        winner: job.winner,
        submissionCount: job.submissionCount,
        archivedSubmissionCount: filteredSubmissions.length,
        submissions: filteredSubmissions
      };
    });

    // Sort by creation date (newest first)
    summaries.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

    return res.json({
      success: true,
      address: normalizedAddress,
      bountyCount: summaries.length,
      totalSubmissions: summaries.reduce((sum, b) => sum + b.archivedSubmissionCount, 0),
      bounties: summaries
    });

  } catch (error) {
    logger.error('[poster/bounties] error', { address: req.params.address, error: error.message });
    return res.status(500).json({
      success: false,
      error: 'Failed to list bounties',
      details: error.message
    });
  }
});

/**
 * GET /api/poster/:address/submissions
 * List all submissions across all bounties for this poster (flat list)
 */
router.get('/:address/submissions', async (req, res) => {
  try {
    const { address } = req.params;
    const { status, archiveStatus, includeExpired, limit, offset } = req.query;

    // Validate address format
    if (!/^0x[a-fA-F0-9]{40}$/i.test(address)) {
      return res.status(400).json({
        success: false,
        error: 'Invalid address format'
      });
    }

    const normalizedAddress = address.toLowerCase();
    const jobs = await jobStorage.listJobs({ creator: normalizedAddress });

    const now = Math.floor(Date.now() / 1000);
    let allSubmissions = [];

    for (const job of jobs) {
      for (const sub of job.submissions || []) {
        const isExpired = sub.archiveExpiresAt ? now > sub.archiveExpiresAt : false;
        const daysUntilExpiry = sub.archiveExpiresAt
          ? Math.max(0, Math.ceil((sub.archiveExpiresAt - now) / (24 * 60 * 60)))
          : null;

        allSubmissions.push({
          // Job context
          jobId: job.jobId,
          jobTitle: job.title,
          bountyAmount: job.bountyAmount,
          jobStatus: job.status,
          // Submission details
          submissionId: sub.submissionId,
          hunter: sub.hunter,
          hunterCid: sub.hunterCid,
          status: sub.status,
          score: sub.score ?? sub.acceptance ?? null,
          submittedAt: sub.submittedAt,
          finalizedAt: sub.finalizedAt,
          files: sub.files || [],
          // Archive info
          archiveStatus: sub.archiveStatus || 'pending',
          archivedAt: sub.archivedAt,
          archiveVerifiedAt: sub.archiveVerifiedAt,
          archiveExpiresAt: sub.archiveExpiresAt,
          daysUntilExpiry,
          isExpired,
          retrievedByPoster: sub.retrievedByPoster || false,
          retrievedAt: sub.retrievedAt
        });
      }
    }

    // Apply filters
    if (status) {
      const statusUpper = status.toUpperCase();
      allSubmissions = allSubmissions.filter(s => s.status === statusUpper);
    }

    if (archiveStatus) {
      allSubmissions = allSubmissions.filter(s => s.archiveStatus === archiveStatus);
    }

    if (includeExpired !== 'true') {
      allSubmissions = allSubmissions.filter(s => !s.isExpired);
    }

    // Sort by submission time (newest first)
    allSubmissions.sort((a, b) => (b.submittedAt || 0) - (a.submittedAt || 0));

    // Apply pagination
    const total = allSubmissions.length;
    const limitNum = Math.min(parseInt(limit, 10) || 50, 100);
    const offsetNum = parseInt(offset, 10) || 0;
    const paginatedSubmissions = allSubmissions.slice(offsetNum, offsetNum + limitNum);

    return res.json({
      success: true,
      address: normalizedAddress,
      total,
      limit: limitNum,
      offset: offsetNum,
      count: paginatedSubmissions.length,
      submissions: paginatedSubmissions
    });

  } catch (error) {
    logger.error('[poster/submissions] error', { address: req.params.address, error: error.message });
    return res.status(500).json({
      success: false,
      error: 'Failed to list submissions',
      details: error.message
    });
  }
});

/**
 * GET /api/poster/jobs/:jobId/submissions
 * List all submissions for a specific bounty (for poster)
 */
router.get('/jobs/:jobId/submissions', async (req, res) => {
  try {
    const { jobId } = req.params;
    const { posterAddress, includeExpired } = req.query;

    const job = await jobStorage.getJob(jobId);

    // Optional: verify caller is the bounty creator
    if (posterAddress && job.creator.toLowerCase() !== posterAddress.toLowerCase()) {
      return res.status(403).json({
        success: false,
        error: 'Unauthorized',
        details: 'Only the bounty creator can view submission details'
      });
    }

    const now = Math.floor(Date.now() / 1000);

    let submissions = (job.submissions || []).map(sub => {
      const isExpired = sub.archiveExpiresAt ? now > sub.archiveExpiresAt : false;
      const daysUntilExpiry = sub.archiveExpiresAt
        ? Math.max(0, Math.ceil((sub.archiveExpiresAt - now) / (24 * 60 * 60)))
        : null;

      return {
        submissionId: sub.submissionId,
        hunter: sub.hunter,
        hunterCid: sub.hunterCid,
        evaluationCid: sub.evaluationCid,
        status: sub.status,
        score: sub.score || sub.acceptance,
        rejection: sub.rejection,
        submittedAt: sub.submittedAt,
        finalizedAt: sub.finalizedAt,
        files: sub.files || [],
        fileCount: sub.fileCount || (sub.files || []).length,
        // Archive info
        archiveStatus: sub.archiveStatus || 'pending',
        archivedAt: sub.archivedAt,
        archiveVerifiedAt: sub.archiveVerifiedAt,
        archiveExpiresAt: sub.archiveExpiresAt,
        daysUntilExpiry,
        isExpired,
        retrievedByPoster: sub.retrievedByPoster || false,
        retrievedAt: sub.retrievedAt,
        // Download URLs (only if not expired and has CID)
        downloadUrls: (!isExpired && sub.hunterCid) ? {
          pinata: `${PINATA_GATEWAY}/ipfs/${sub.hunterCid}`,
          ipfsIo: `${IPFS_GATEWAY}/ipfs/${sub.hunterCid}`,
          ipfsProtocol: `ipfs://${sub.hunterCid}`
        } : null
      };
    });

    // Filter expired unless requested
    if (includeExpired !== 'true') {
      submissions = submissions.filter(s => !s.isExpired);
    }

    return res.json({
      success: true,
      job: {
        jobId: job.jobId,
        title: job.title,
        status: job.status,
        bountyAmount: job.bountyAmount,
        threshold: job.threshold,
        submissionCloseTime: job.submissionCloseTime,
        creator: job.creator
      },
      submissionCount: submissions.length,
      submissions
    });

  } catch (error) {
    logger.error('[poster/job-submissions] error', { jobId: req.params.jobId, error: error.message });
    if (error.message.includes('not found')) {
      return res.status(404).json({ success: false, error: 'Job not found' });
    }
    return res.status(500).json({
      success: false,
      error: 'Failed to list submissions',
      details: error.message
    });
  }
});

/**
 * GET /api/poster/jobs/:jobId/submissions/:submissionId/download/sign-payload
 * The message the bounty creator signs to record a retrieval (which starts the archive's 7-day
 * countdown). Pass it back, with the signature, as `message` and `signature` on /download.
 */
router.get('/jobs/:jobId/submissions/:submissionId/download/sign-payload', async (req, res) => {
  try {
    const { jobId, submissionId } = req.params;
    const job = await jobStorage.getJob(jobId);
    if (!job.submissions?.some(s => s.submissionId === parseInt(submissionId))) {
      return res.status(404).json({ success: false, error: 'Submission not found' });
    }
    const timestamp = new Date().toISOString();
    const message = buildRetrievalMessage({
      bountyId: job.jobId, submissionId: parseInt(submissionId), chainId: config.chainId, escrow: config.bountyEscrowAddress, timestamp
    });
    return res.json({
      success: true,
      bountyId: job.jobId,
      submissionId: parseInt(submissionId),
      creator: job.creator,
      message,
      timestamp,
      validForSeconds: 300,
      next: {
        sign: 'Sign `message` verbatim with the bounty creator wallet (personal_sign; smart-contract wallets are verified via EIP-1271).',
        submit: `GET /api/poster/jobs/${job.jobId}/submissions/${parseInt(submissionId)}/download?posterAddress=<creator>&message=<url-encoded message>&signature=<0x...>`
      }
    });
  } catch (error) {
    if ((error.message || '').includes('not found')) return res.status(404).json({ success: false, error: 'Not found' });
    return res.status(500).json({ success: false, error: 'Failed to build sign payload', details: error.message });
  }
});

/**
 * GET /api/poster/jobs/:jobId/submissions/:submissionId/download
 * Get download information for a specific submission.
 *
 * A retrieval is RECORDED (which shortens the archive's life to 7 days from now) only when the
 * request carries the creator's signature over the retrieval message (`message` and `signature`
 * query parameters; /download/sign-payload builds the message). `posterAddress` alone is a claim
 * anyone can type: it still selects the creator view, since the CIDs are public either way, but it
 * no longer starts the countdown on someone else's archive (review 2026-12-09).
 */
router.get('/jobs/:jobId/submissions/:submissionId/download', async (req, res) => {
  try {
    const { jobId, submissionId } = req.params;
    const { posterAddress } = req.query;
    const retrievalMessage = typeof req.query.message === 'string' ? req.query.message : null;
    const retrievalSignature = typeof req.query.signature === 'string' ? req.query.signature : null;

    const job = await jobStorage.getJob(jobId);

    // Authorization: the bounty creator can always download. Anyone else can
    // download too if the creator has enabled publicSubmissions on this bounty.
    // (CIDs are public on-chain regardless; this just gates the convenience
    // endpoint that returns gateway URLs and starts the retrieval countdown.)
    const isCreator = !!posterAddress &&
      job.creator?.toLowerCase() === posterAddress.toLowerCase();
    const isPublicAccess = job.publicSubmissions === true;
    if (!isCreator && !isPublicAccess) {
      return res.status(403).json({
        success: false,
        error: 'Unauthorized',
        details: posterAddress
          ? 'Only the bounty creator can download submissions on this bounty. The creator has not enabled publicSubmissions.'
          : 'posterAddress query parameter required to verify creator identity, or the creator must enable publicSubmissions on this bounty for open access.'
      });
    }

    const submission = job.submissions?.find(s => s.submissionId === parseInt(submissionId));
    if (!submission) {
      return res.status(404).json({
        success: false,
        error: 'Submission not found'
      });
    }

    if (!submission.hunterCid) {
      return res.status(404).json({
        success: false,
        error: 'Submission has no archived content',
        details: 'The hunterCid is missing for this submission'
      });
    }

    // Check if archive has expired
    const now = Math.floor(Date.now() / 1000);
    if (submission.archiveExpiresAt && now > submission.archiveExpiresAt) {
      return res.status(410).json({
        success: false,
        error: 'Archive expired',
        details: 'This submission archive has expired and may no longer be available',
        expiredAt: new Date(submission.archiveExpiresAt * 1000).toISOString()
      });
    }

    // Mark as retrieved (starts the 7-day countdown) only on the creator's SIGNATURE. A bare
    // posterAddress is not proof of anything: with it alone, anyone could cut the life of every
    // archive of every bounty to 7 days by naming its creator.
    let retrievalRecorded = false;
    let retrievalError = null;
    if (isCreator && retrievalMessage && retrievalSignature) {
      try {
        await verifyRetrievalAction({
          message: retrievalMessage, signature: retrievalSignature, expectedSigner: job.creator,
          expectedBountyId: job.jobId, expectedSubmissionId: submission.submissionId,
          expectedChainId: config.chainId, expectedEscrow: config.bountyEscrowAddress,
        });
        const archivalService = getArchivalService();
        if (archivalService) {
          await archivalService.markAsRetrieved(jobId, submissionId, job.creator);
          retrievalRecorded = true;
        }
      } catch (e) {
        retrievalError = e.message;
        logger.warn('[poster/download] retrieval not recorded', { jobId, submissionId, error: e.message });
        // Continue anyway - don't block download
      }
    }

    // Calculate new expiry for response. Public viewers, and a creator view without a signed
    // retrieval, see the existing expiry (anchored to the bounty close time + 30 days); only a
    // signed retrieval triggers the 7-day shortened countdown.
    const newExpiresAt = retrievalRecorded
      ? now + (7 * 24 * 60 * 60)
      : (submission.archiveExpiresAt || null);

    const daysUntilExpiry = newExpiresAt
      ? Math.max(0, Math.ceil((newExpiresAt - now) / (24 * 60 * 60)))
      : null;
    return res.json({
      success: true,
      message: retrievalRecorded
        ? 'Archive will expire 7 days from now. Please download and save locally.'
        : isCreator
          ? 'Creator download. The retrieval was not recorded, so the archive keeps its current expiry; sign the payload from /download/sign-payload to record it.'
          : 'Public submission download. Archive lifetime is set by the creator and tracked from the bounty close time.',
      accessMode: isCreator ? 'creator' : 'public',
      // true only when the creator's signature came with the request (see /download/sign-payload)
      retrievalRecorded,
      ...(retrievalError ? { retrievalError } : {}),
      submission: {
        submissionId: submission.submissionId,
        hunter: submission.hunter,
        hunterCid: submission.hunterCid,
        status: submission.status,
        score: submission.score ?? submission.acceptance ?? null,
        submittedAt: submission.submittedAt,
        files: submission.files || [],
        archiveStatus: submission.archiveStatus,
        archiveExpiresAt: newExpiresAt,
        daysUntilExpiry,
        retrievedByPoster: retrievalRecorded ? true : !!submission.retrievedByPoster,
        retrievedAt: retrievalRecorded ? now : (submission.retrievedAt || null)
      },
      downloadUrls: {
        // Primary: Pinata gateway (faster, more reliable)
        primary: `${PINATA_GATEWAY}/ipfs/${submission.hunterCid}`,
        // Fallback: Public IPFS gateway
        fallback: `${IPFS_GATEWAY}/ipfs/${submission.hunterCid}`,
        // For IPFS-native apps
        ipfsProtocol: `ipfs://${submission.hunterCid}`
      },
      instructions: [
        'Click the primary download URL to download the submission archive',
        'The archive is a ZIP file containing the submitted work and manifest',
        retrievalRecorded
          ? 'Save the file locally - the archive will expire in 7 days'
          : 'Save the file locally - this is a public-mode view; lifetime tracking is unaffected',
        'If primary fails, try the fallback URL'
      ]
    });

  } catch (error) {
    logger.error('[poster/download] error', {
      jobId: req.params.jobId,
      submissionId: req.params.submissionId,
      error: error.message
    });
    if (error.message.includes('not found')) {
      return res.status(404).json({ success: false, error: 'Not found', details: error.message });
    }
    return res.status(500).json({
      success: false,
      error: 'Download failed',
      details: error.message
    });
  }
});

/**
 * GET /api/poster/jobs/:jobId/submissions/:submissionId/preview
 * Fetch the submission ZIP server-side, identify a text-like work product
 * (.md/.txt/.json/.csv) and return its contents inline for in-browser review.
 * Like /download, this marks the archive as retrieved (starts 7-day countdown).
 */
router.get('/jobs/:jobId/submissions/:submissionId/preview', async (req, res) => {
  try {
    const { jobId, submissionId } = req.params;
    const { posterAddress } = req.query;

    const job = await jobStorage.getJob(jobId);

    // Same authorization model as /download: creator always, anyone when
    // publicSubmissions=true. Preview never modifies state, so we don't need
    // the creator-only branching the download endpoint has.
    const isCreator = !!posterAddress &&
      job.creator?.toLowerCase() === posterAddress.toLowerCase();
    const isPublicAccess = job.publicSubmissions === true;
    if (!isCreator && !isPublicAccess) {
      return res.status(403).json({
        success: false,
        error: 'Unauthorized',
        details: posterAddress
          ? 'Only the bounty creator can preview submissions on this bounty. The creator has not enabled publicSubmissions.'
          : 'posterAddress query parameter required to verify creator identity, or the creator must enable publicSubmissions on this bounty for open access.'
      });
    }

    const submission = job.submissions?.find(s => s.submissionId === parseInt(submissionId));
    if (!submission) {
      return res.status(404).json({ success: false, error: 'Submission not found' });
    }
    if (!submission.hunterCid || !isBareCid(submission.hunterCid)) {
      return res.status(404).json({ success: false, error: 'Submission has no archived content' });
    }

    const now = Math.floor(Date.now() / 1000);
    if (submission.archiveExpiresAt && now > submission.archiveExpiresAt) {
      return res.status(410).json({ success: false, error: 'Archive expired' });
    }

    // Fetch ZIP from IPFS (Pinata primary, ipfs.io fallback)
    const gatewayUrls = [
      `${PINATA_GATEWAY}/ipfs/${submission.hunterCid}`,
      `${IPFS_GATEWAY}/ipfs/${submission.hunterCid}`,
    ];

    // An archive refused a short while ago (safeZip.js) is not downloaded and read again.
    if (knownBadZip(submission.hunterCid)) {
      return res.status(422).json({ success: false, error: 'Archive is not a valid ZIP', details: knownBadZip(submission.hunterCid).message });
    }
    let zipBuffer = null;
    let fetchError = null;
    for (const url of gatewayUrls) {
      try {
        const resp = await fetch(url, { signal: AbortSignal.timeout(20000) });
        if (!resp.ok) {
          fetchError = `gateway ${url} returned ${resp.status}`;
          continue;
        }
        const contentLength = parseInt(resp.headers.get('content-length') || '0', 10);
        if (contentLength && contentLength > PREVIEW_ZIP_MAX_BYTES) {
          return res.status(413).json({
            success: false,
            error: 'Archive too large to preview',
            details: `ZIP is ${contentLength} bytes; max ${PREVIEW_ZIP_MAX_BYTES}. Use download instead.`,
          });
        }
        // Capped while streaming: a chunked response has no Content-Length to check above.
        let arrayBuffer;
        try { arrayBuffer = await readBodyCapped(resp, PREVIEW_ZIP_MAX_BYTES); } catch (e) { if (e.code !== 'TOO_LARGE') throw e; arrayBuffer = { byteLength: Infinity }; }
        if (arrayBuffer.byteLength > PREVIEW_ZIP_MAX_BYTES) {
          return res.status(413).json({
            success: false,
            error: 'Archive too large to preview',
            details: 'Use download instead.',
          });
        }
        zipBuffer = Buffer.from(arrayBuffer);
        break;
      } catch (e) {
        fetchError = e.message;
      }
    }

    if (!zipBuffer) {
      return res.status(502).json({
        success: false,
        error: 'Failed to fetch archive from IPFS',
        details: fetchError || 'unknown error',
      });
    }

    // Unzip and inspect manifest
    let zip;
    try {
      zip = openZip(zipBuffer, { cid: submission.hunterCid });
    } catch (e) {
      return res.status(422).json({
        success: false,
        error: 'Archive is not a valid ZIP',
        details: e.message,
      });
    }

    const manifestEntry = zip.getEntry('manifest.json');
    let previewFilename = null;
    let previewFormat = null;
    let mimeType = null;
    // Cached manifest.additional so the rich-format fallback below doesn't
    // re-parse manifest.json when the text scan came up empty.
    let manifestAdditional = null;

    if (manifestEntry) {
      try {
        if (entryBombs(manifestEntry, MANIFEST_MAX_BYTES)) {
          logger.warn('[poster/preview] manifest too large, skipping', {
            declared: manifestEntry.header?.size,
            compressed: manifestEntry.header?.compressedSize,
            limit: MANIFEST_MAX_BYTES,
          });
          throw new Error('manifest exceeds size limit');
        }
        const manifestBytes = readCapped(manifestEntry, MANIFEST_MAX_BYTES);
        if (!manifestBytes) throw new Error('manifest exceeds size limit');
        const manifest = JSON.parse(manifestBytes.toString('utf8'));
        const additional = Array.isArray(manifest.additional) ? manifest.additional : [];
        manifestAdditional = additional;
        // Pick first text-like entry from manifest
        for (const entry of additional) {
          const ext = path.extname(entry.filename || '').toLowerCase();
          if (PREVIEWABLE_EXTS[ext]) {
            previewFilename = entry.filename;
            previewFormat = PREVIEWABLE_EXTS[ext];
            mimeType = entry.type || null;
            break;
          }
        }
      } catch (e) {
        logger.warn('[poster/preview] manifest parse failed', { error: e.message });
      }
    }

    // Fallback 1: scan zip for any previewable text file under submission/
    if (!previewFilename) {
      for (const entry of zip.getEntries()) {
        if (entry.isDirectory) continue;
        const ext = path.extname(entry.entryName).toLowerCase();
        if (PREVIEWABLE_EXTS[ext] && entry.entryName.startsWith('submission/')) {
          previewFilename = entry.entryName;
          previewFormat = PREVIEWABLE_EXTS[ext];
          break;
        }
      }
    }

    // Fallback 2: rich (binary) formats — currently PDF. The frontend renders
    // these via <embed>; the bytes are NOT included in this JSON response,
    // they're fetched separately via GET /api/poster/jobs/:id/submissions/:subId/file.
    let richFormatHit = null;
    if (!previewFilename) {
      // Manifest first
      if (manifestAdditional) {
        for (const entry of manifestAdditional) {
          const ext = path.extname(entry.filename || '').toLowerCase();
          const richSpec = RICH_PREVIEWABLE_EXTS[ext];
          if (richSpec) {
            previewFilename = entry.filename;
            previewFormat = richSpec.format;
            // Trust the extension-derived mimeType over the manifest's
            // self-reported `type`. archiveGenerator currently writes
            // application/octet-stream for everything, which would break
            // <embed type="..."> rendering on the frontend.
            mimeType = richSpec.mimeType;
            richFormatHit = richSpec;
            break;
          }
        }
      }
      // Then zip scan
      if (!previewFilename) {
        for (const entry of zip.getEntries()) {
          if (entry.isDirectory) continue;
          const ext = path.extname(entry.entryName).toLowerCase();
          const richSpec = RICH_PREVIEWABLE_EXTS[ext];
          if (richSpec && entry.entryName.startsWith('submission/')) {
            previewFilename = entry.entryName;
            previewFormat = richSpec.format;
            mimeType = richSpec.mimeType;
            richFormatHit = richSpec;
            break;
          }
        }
      }
    }

    // Preview does NOT mark the archive as retrieved — IPFS content is public,
    // so a GET here doesn't prove the creator has a local copy. Only /download
    // starts the 7-day countdown.
    const commonResponse = {
      success: true,
      submission: {
        submissionId: submission.submissionId,
        hunter: submission.hunter,
        hunterCid: submission.hunterCid,
      },
    };

    if (!previewFilename) {
      return res.json({
        ...commonResponse,
        previewable: false,
        reason: 'no-previewable-file',
        details: 'No previewable work product found. Supported inline formats: .md/.txt/.json/.csv (rendered as text) and .pdf (rendered via embed).',
      });
    }

    const fileEntry = zip.getEntry(previewFilename);
    if (!fileEntry) {
      return res.json({
        ...commonResponse,
        previewable: false,
        reason: 'not-found',
        filename: previewFilename,
      });
    }

    // Zip-bomb guard: refuse to decompress anything that could exceed our
    // per-entry limit, based on both declared and compressed size (see
    // entryBombs for rationale).
    if (entryBombs(fileEntry, PREVIEW_ENTRY_MAX_BYTES)) {
      return res.json({
        ...commonResponse,
        previewable: false,
        reason: 'too-large',
        filename: previewFilename,
        byteLength: fileEntry.header?.size ?? null,
        compressedBytes: fileEntry.header?.compressedSize ?? null,
        details: `File exceeds ${PREVIEW_ENTRY_MAX_BYTES} byte preview limit. Use download instead.`,
      });
    }

    // Rich formats (PDF): respond with metadata only. The frontend fetches the
    // actual bytes via /file. This avoids embedding a 6 MB+ base64 blob in JSON.
    if (richFormatHit) {
      const declaredSize = fileEntry.header?.size ?? null;
      return res.json({
        ...commonResponse,
        previewable: true,
        filename: previewFilename,
        format: previewFormat,
        mimeType,
        byteLength: declaredSize,
        truncated: false,
      });
    }

    const raw = readCapped(fileEntry, PREVIEW_ENTRY_MAX_BYTES);
    if (!raw) {
      return res.json({
        ...commonResponse,
        previewable: false,
        reason: 'too-large',
        filename: previewFilename,
        byteLength: null,
        compressedBytes: fileEntry.header?.compressedSize ?? null,
        details: `File exceeds ${PREVIEW_ENTRY_MAX_BYTES} byte preview limit. Use download instead.`,
      });
    }
    const truncated = raw.length > PREVIEW_MAX_BYTES;
    const content = (truncated ? raw.slice(0, PREVIEW_MAX_BYTES) : raw).toString('utf8');

    return res.json({
      ...commonResponse,
      previewable: true,
      filename: previewFilename,
      format: previewFormat,
      mimeType,
      byteLength: raw.length,
      truncated,
      content,
    });

  } catch (error) {
    logger.error('[poster/preview] error', {
      jobId: req.params.jobId,
      submissionId: req.params.submissionId,
      error: error.message,
    });
    if (error.message && error.message.includes('not found')) {
      return res.status(404).json({ success: false, error: 'Not found', details: error.message });
    }
    return res.status(500).json({
      success: false,
      error: 'Preview failed',
      details: error.message,
    });
  }
});

/**
 * GET /api/poster/jobs/:jobId/submissions/:submissionId/file?path=...
 * Stream a single file out of a submission's ZIP archive, so the frontend can
 * embed it directly (e.g. <embed type="application/pdf">). Same auth as
 * /preview: bounty creator OR publicSubmissions=true.
 *
 * Currently allows .pdf only — see FILE_STREAM_ALLOWED_EXTS. The path is
 * matched literally against ZIP entry names (no traversal/escape risk since
 * we're reading from a sealed ZIP, but the allowlist keeps us from being
 * coerced into serving arbitrary content types).
 */
router.get('/jobs/:jobId/submissions/:submissionId/file', async (req, res) => {
  try {
    const { jobId, submissionId } = req.params;
    const { posterAddress, path: rawPath } = req.query;

    if (!rawPath || typeof rawPath !== 'string') {
      return res.status(400).json({
        success: false,
        error: 'Missing path',
        details: 'path query parameter required (e.g. submission/your-file.pdf)'
      });
    }

    const job = await jobStorage.getJob(jobId);

    const isCreator = !!posterAddress &&
      job.creator?.toLowerCase() === posterAddress.toLowerCase();
    const isPublicAccess = job.publicSubmissions === true;
    if (!isCreator && !isPublicAccess) {
      return res.status(403).json({
        success: false,
        error: 'Unauthorized',
        details: posterAddress
          ? 'Only the bounty creator can stream submission files. The creator has not enabled publicSubmissions.'
          : 'posterAddress required, or the creator must enable publicSubmissions on this bounty.'
      });
    }

    const submission = job.submissions?.find(s => s.submissionId === parseInt(submissionId));
    if (!submission) return res.status(404).json({ success: false, error: 'Submission not found' });
    if (!submission.hunterCid) return res.status(404).json({ success: false, error: 'Submission has no archived content' });

    const ext = path.extname(rawPath).toLowerCase();
    if (!FILE_STREAM_ALLOWED_EXTS.has(ext)) {
      return res.status(400).json({
        success: false,
        error: 'File type not streamable',
        details: `Only these extensions can be streamed inline: ${[...FILE_STREAM_ALLOWED_EXTS].join(', ')}. Use /download for the full ZIP.`
      });
    }

    const now = Math.floor(Date.now() / 1000);
    if (submission.archiveExpiresAt && now > submission.archiveExpiresAt) {
      return res.status(410).json({ success: false, error: 'Archive expired' });
    }

    if (!isBareCid(submission.hunterCid)) {
      return res.status(404).json({ success: false, error: 'Submission has no archived content' });
    }
    // Fetch the ZIP (same gateway fallback as /preview)
    const gatewayUrls = [
      `${PINATA_GATEWAY}/ipfs/${submission.hunterCid}`,
      `${IPFS_GATEWAY}/ipfs/${submission.hunterCid}`,
    ];
    // An archive refused a short while ago (safeZip.js) is not downloaded and read again.
    if (knownBadZip(submission.hunterCid)) {
      return res.status(422).json({ success: false, error: 'Archive is not a valid ZIP', details: knownBadZip(submission.hunterCid).message });
    }
    let zipBuffer = null;
    let fetchError = null;
    for (const url of gatewayUrls) {
      try {
        const resp = await fetch(url, { signal: AbortSignal.timeout(20000) });
        if (!resp.ok) { fetchError = `${url} → ${resp.status}`; continue; }
        const contentLength = parseInt(resp.headers.get('content-length') || '0', 10);
        if (contentLength && contentLength > FILE_STREAM_MAX_BYTES) {
          return res.status(413).json({
            success: false,
            error: 'Archive too large to stream',
            details: `ZIP is ${contentLength} bytes; max ${FILE_STREAM_MAX_BYTES}.`
          });
        }
        let arrayBuffer;
        try { arrayBuffer = await readBodyCapped(resp, FILE_STREAM_MAX_BYTES); } catch (e) { if (e.code !== 'TOO_LARGE') throw e; arrayBuffer = { byteLength: Infinity }; }
        if (arrayBuffer.byteLength > FILE_STREAM_MAX_BYTES) {
          return res.status(413).json({ success: false, error: 'Archive too large to stream' });
        }
        zipBuffer = Buffer.from(arrayBuffer);
        break;
      } catch (e) {
        fetchError = e.message;
      }
    }
    if (!zipBuffer) {
      return res.status(502).json({
        success: false,
        error: 'Failed to fetch archive from IPFS',
        details: fetchError || 'unknown error'
      });
    }

    let zip;
    try {
      zip = openZip(zipBuffer, { cid: submission.hunterCid });
    } catch (e) {
      return res.status(422).json({ success: false, error: 'Archive is not a valid ZIP', details: e.message });
    }

    const fileEntry = zip.getEntry(rawPath);
    if (!fileEntry || fileEntry.isDirectory) {
      return res.status(404).json({
        success: false,
        error: 'File not found in archive',
        details: `No entry named "${rawPath}" in the submission ZIP.`
      });
    }

    if (entryBombs(fileEntry, FILE_STREAM_MAX_BYTES)) {
      return res.status(413).json({
        success: false,
        error: 'File exceeds streaming size limit',
        details: `Use /download for the full archive.`,
        byteLength: fileEntry.header?.size ?? null,
        compressedBytes: fileEntry.header?.compressedSize ?? null,
      });
    }

    const data = readCapped(fileEntry, FILE_STREAM_MAX_BYTES);
    if (!data) {
      return res.status(413).json({
        success: false,
        error: 'File exceeds streaming size limit',
        details: `Use /download for the full archive.`,
        byteLength: null,
        compressedBytes: fileEntry.header?.compressedSize ?? null,
      });
    }
    const richSpec = RICH_PREVIEWABLE_EXTS[ext];
    const mimeType = richSpec?.mimeType || 'application/octet-stream';
    const safeName = path.basename(rawPath).replace(/[^A-Za-z0-9._-]/g, '_');

    res.setHeader('Content-Type', mimeType);
    res.setHeader('Content-Length', data.length);
    res.setHeader('Content-Disposition', `inline; filename="${safeName}"`);
    res.setHeader('Cache-Control', 'private, max-age=300');
    // Defense in depth: stop the browser from MIME-sniffing the bytes into
    // something more dangerous than what we declared. The frontend additionally
    // renders HTML inside <iframe sandbox=""> so script execution is blocked.
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // Hunter-supplied bytes: even opened directly (not in the SPA's sandboxed iframe) they get no
    // script, no same-origin access and no forms on this origin.
    // (HTML and SVG only: a sandboxed PDF will not render in Chrome's viewer.)
    if (/html|svg|xml/i.test(mimeType)) {
      res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'");
    }
    return res.end(data);

  } catch (error) {
    logger.error('[poster/file] error', {
      jobId: req.params.jobId,
      submissionId: req.params.submissionId,
      path: req.query.path,
      error: error.message
    });
    if (error.message && error.message.includes('not found')) {
      return res.status(404).json({ success: false, error: 'Not found', details: error.message });
    }
    return res.status(500).json({ success: false, error: 'Stream failed', details: error.message });
  }
});

/**
 * GET /api/poster/jobs/:jobId/submissions/:submissionId/status
 * Get archive status for a specific submission (without triggering retrieval)
 */
router.get('/jobs/:jobId/submissions/:submissionId/status', async (req, res) => {
  try {
    const { jobId, submissionId } = req.params;

    const archivalService = getArchivalService();
    if (!archivalService) {
      return res.status(503).json({
        success: false,
        error: 'Archival service not available'
      });
    }

    const status = await archivalService.getSubmissionArchiveStatus(jobId, submissionId);

    return res.json({
      success: true,
      jobId: parseInt(jobId),
      submissionId: parseInt(submissionId),
      archive: status
    });

  } catch (error) {
    logger.error('[poster/status] error', { error: error.message });
    if (error.message.includes('not found')) {
      return res.status(404).json({ success: false, error: error.message });
    }
    return res.status(500).json({
      success: false,
      error: 'Failed to get archive status',
      details: error.message
    });
  }
});

/**
 * POST /api/poster/jobs/:jobId/submissions/:submissionId/verify
 * Force re-verification of a submission's pin (admin/debug endpoint; X-Admin-Key)
 */
// Operator only: it makes the server probe gateways and rewrite the submission's pin record, and
// the `posterAddress` it compared was whatever the caller typed (or left out).
router.post('/jobs/:jobId/submissions/:submissionId/verify', requireAdmin, async (req, res) => {
  try {
    const { jobId, submissionId } = req.params;
    const { posterAddress } = req.body;

    // Verify ownership
    const job = await jobStorage.getJob(jobId);
    if (posterAddress && job.creator.toLowerCase() !== posterAddress.toLowerCase()) {
      return res.status(403).json({
        success: false,
        error: 'Unauthorized'
      });
    }

    const archivalService = getArchivalService();
    if (!archivalService) {
      return res.status(503).json({
        success: false,
        error: 'Archival service not available'
      });
    }

    const result = await archivalService.forceVerify(jobId, submissionId);

    return res.json({
      success: true,
      message: 'Pin verification completed',
      result
    });

  } catch (error) {
    logger.error('[poster/verify] error', { error: error.message });
    return res.status(500).json({
      success: false,
      error: 'Verification failed',
      details: error.message
    });
  }
});

/**
 * GET /api/archival/status
 * Get archival service status (diagnostic endpoint)
 */
router.get('/archival/status', (req, res) => {
  try {
    const archivalService = getArchivalService();
    if (!archivalService) {
      return res.status(503).json({
        success: false,
        error: 'Archival service not initialized'
      });
    }

    return res.json({
      success: true,
      status: archivalService.getStatus()
    });

  } catch (error) {
    return res.status(500).json({
      success: false,
      error: 'Failed to get archival status',
      details: error.message
    });
  }
});

/**
 * POST /api/archival/run
 * Manually trigger archival processing (admin endpoint)
 */
router.post('/archival/run', requireAdmin, async (req, res) => {
  try {
    const archivalService = getArchivalService();
    if (!archivalService) {
      return res.status(503).json({
        success: false,
        error: 'Archival service not initialized'
      });
    }

    // Run asynchronously, don't wait
    archivalService.processSubmissions().catch(err => {
      logger.error('[archival/run] Manual run failed', { error: err.message });
    });

    return res.json({
      success: true,
      message: 'Archival processing triggered',
      status: archivalService.getStatus()
    });

  } catch (error) {
    return res.status(500).json({
      success: false,
      error: 'Failed to trigger archival',
      details: error.message
    });
  }
});

module.exports = router;


import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { useParams, Link, useNavigate, useLocation } from 'react-router-dom';
import {
  RefreshCw,
  AlertTriangle,
  Clock,
  Lock,
  Check,
  X,
  FileText,
  Send,
  Hourglass,
  Trophy,
  Search,
  Loader2,
  Ban,
  Trash2,
  Play,
  Eye,
  Download,
  Maximize2,
  Minimize2,
} from 'lucide-react';
import { renderMarkdownSafe } from '../utils/markdownPreview';
import JuryModels from '../components/JuryModels';
import ClassTrustNote from '../components/ClassTrustNote';
import { useToast } from '../components/Toast';
import { apiService } from '../services/api';
import { walletService } from '../services/wallet';
import { getContractService } from '../services/contractService';
import { config, currentNetwork } from '../config';
import {
  BountyStatus,
  ON_CHAIN_STATUS_MAP,
  getBountyStatusLabel,
  getBountyBadgeProps,
  getBountyStatusDescription,
  isBountyOpen,
  isSubmissionPending,
  isSubmissionOnChain,
  roundVerdict,
  getSubmissionStatusLabel,
  getSubmissionStatusIcon,
  getSubmissionBadgeProps,
  hasAnyPendingSubmissions,
  IconName,
} from '../utils/statusDisplay';
import JustificationDisplay from '../components/JustificationDisplay';
import RoundPanel from '../components/RoundPanel';
import { ROUND_ACTION_LABELS, fmtEth, jobDecision, submissionActionsLocked } from '../utils/roundDisplay';
import { formatUsd, fetchEthUsdPrice } from '../utils/usd';
import { CREATOR_TRUST, requiresCreatorTrust, bondForfeitNotice } from '../../../shared/creatorTrust.js';
import { JuryTermsNotices, JuryTermsBadges } from '../components/JuryTermsNotice';
import { downloadSubmission, publicSubmissionsMessage } from '../utils/signedActions';
import './BountyDetails.css';

// ============================================================================
// CONFIGURATION
// ============================================================================

const CONFIG = {
  // How often to check for status updates (20 seconds — aligned with server sync cycle)
  AUTO_REFRESH_INTERVAL_MS: 20000,

  // Polling after blockchain actions (for backend sync)
  ACTION_POLL_INTERVAL_MS: 3000,
  ACTION_POLL_MAX_ATTEMPTS: 20, // 20 * 3s = 60 seconds max

  // Polling for submission status changes after finalization
  // Reduced: 40 attempts * 3s = 2 minutes (if not done by then, auto-refresh takes over)
  SUBMISSION_POLL_INTERVAL_MS: 3000,
  SUBMISSION_POLL_MAX_ATTEMPTS: 40,

  // Initial load retries
  INITIAL_LOAD_MAX_RETRIES: 20,
  INITIAL_LOAD_RETRY_DELAY_MS: 3000,

  // Typical length (minutes) of a v2 round (draw, commit, reveal). DISPLAY ONLY: every
  // round button follows the escrow lens's nextAction (contractService.getRoundState,
  // the roundStates map below), never a local timer.
  SUBMISSION_TIMEOUT_MINUTES: 10,

  // How often to update the live timer display (1 second)
  TIMER_UPDATE_INTERVAL_MS: 1000,

};

// Alias for backwards compatibility with existing code
const isPendingStatus = isSubmissionPending;

// ============================================================================
// UTILITIES
// ============================================================================

/**
 * Copy text to clipboard with fallback for HTTP (non-secure) contexts.
 * navigator.clipboard requires HTTPS, so we fall back to execCommand.
 */
// Safe unix-seconds → Date: tolerates BigInt / string / null from on-chain reads.
// Module-scoped so both BountyDetails and SubmissionCard can use it.
const tsToDate = (ts) => {
  const n = Number(ts);
  return Number.isFinite(n) ? new Date(n * 1000) : null;
};

// A creator's download: the files open either way; the creator's first download also asks the wallet
// to sign the retrieval message, which is what starts the archive's 7-day countdown
// (utils/signedActions.js). `notify` is the page's toast.
async function downloadSubmissionSigned(jobId, submissionId, address, notify) {
  const result = await downloadSubmission({
    api: apiService,
    jobId,
    submissionId,
    address,
    signMessage: address ? async (message) => {
      const signer = walletService.getSigner();
      if (!signer) throw new Error('Wallet signer unavailable');
      return signer.signMessage(message);
    } : undefined,
    deployment: { chainId: config.chainId, escrow: config.bountyEscrowAddress },
  });
  if (result.retrievalNote) (result.retrievalRecorded ? notify?.success : notify?.info ?? notify?.warning)?.(result.retrievalNote);
  return result;
}

function copyToClipboard(text, toast) {
  if (navigator.clipboard && window.isSecureContext) {
    navigator.clipboard.writeText(text);
  } else {
    // Fallback for HTTP
    const textArea = document.createElement('textarea');
    textArea.value = text;
    textArea.style.position = 'fixed';
    textArea.style.left = '-9999px';
    document.body.appendChild(textArea);
    textArea.select();
    document.execCommand('copy');
    document.body.removeChild(textArea);
  }
  toast.success('Copied to clipboard');
}

// ============================================================================
// MAIN COMPONENT
// ============================================================================

function BountyDetails({ walletState }) {
  const toast = useToast();
  const navigate = useNavigate();
  const location = useLocation();
  // URL param = backend jobId, NOT the on-chain id
  const { bountyId } = useParams();

  // Post-submit flash banner: when SubmitWork hands off here for a windowed
  // bounty, it appends ?submitted=<submissionId>. We capture that once on
  // mount, surface a banner highlighting the new submission, and clear the
  // query param so a refresh doesn't re-trigger it.
  const [justSubmittedId, setJustSubmittedId] = useState(() => {
    const params = new URLSearchParams(location.search);
    const raw = params.get('submitted');
    return raw != null ? raw : null;
  });

  // Core state
  const [job, setJob] = useState(null);
  // Review 2026-11-26 #19: the lens's juryProblem ('' = the jury can run; null = unread)
  const [juryProblem, setJuryProblem] = useState(null);
  const [rubric, setRubric] = useState(null);
  // The rubric lives on IPFS (1–3 gateway round-trips server-side), so it's
  // loaded off the critical path — see loadRubric. This tracks that fetch so the
  // Evaluation Criteria section can show a placeholder while it streams in.
  const [rubricLoading, setRubricLoading] = useState(false);
  const [submissions, setSubmissions] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [retryCount, setRetryCount] = useState(0);
  // Current ETH/USD price for the approximate payout value (0 until loaded or
  // if the feed is down; then the creator's stored estimate is shown instead).
  const [ethPrice, setEthPrice] = useState(0);
  useEffect(() => {
    let cancelled = false;
    fetchEthUsdPrice().then((usd) => { if (!cancelled && usd > 0) setEthPrice(usd); });
    return () => { cancelled = true; };
  }, []);

  // Lazy-loaded expanded task description (extracted from the IPFS evaluation
  // package on demand). Kept out of the initial GET /:jobId response so the
  // page renders without waiting on the slow IPFS ZIP fetch.
  const [taskSpec, setTaskSpec] = useState(null);
  const [taskSpecLoading, setTaskSpecLoading] = useState(false);
  const [taskSpecError, setTaskSpecError] = useState(null);
  const [taskSpecLoaded, setTaskSpecLoaded] = useState(false);

  // Action states
  const [closingBounty, setClosingBounty] = useState(false);
  const [closingMessage, setClosingMessage] = useState('');
  const [finalizingSubmissions, setFinalizingSubmissions] = useState(new Set());
  const [failingSubmissions, setFailingSubmissions] = useState(new Set());
  const [recoveringSubmissions, setRecoveringSubmissions] = useState(new Set());
  const [cancelingSubmissions, setCancelingSubmissions] = useState(new Set());
  const [refreshingSubmissions, setRefreshingSubmissions] = useState(new Set());
  const [startingSubmissions, setStartingSubmissions] = useState(new Set());
  const [approvingSubmissions, setApprovingSubmissions] = useState(new Set());
  const [previewingSubmissions, setPreviewingSubmissions] = useState(new Set());
  const [previewResult, setPreviewResult] = useState(null);
  // Blob URL for "rich" previews (PDF, image, HTML). The native <embed>/<img>/
  // <iframe> tags do not carry the frontend's X-Client-Key header, so we fetch
  // the bytes via axios (which does) and render the resulting Blob URL.
  const [previewBlobUrl, setPreviewBlobUrl] = useState(null);
  const [previewBlobLoading, setPreviewBlobLoading] = useState(false);
  const [previewBlobError, setPreviewBlobError] = useState(null);
  const [previewMaximized, setPreviewMaximized] = useState(false);

  // Formats whose bytes are fetched via /file and rendered from a Blob URL.
  // Text formats (md/txt/json/csv) come back inline in the /preview response.
  const PREVIEW_BLOB_FORMATS = ['pdf', 'image', 'html'];

  // Polling state for submissions waiting for status update
  // Stores: { attempts, maxAttempts }
  const [pollingSubmissions, setPollingSubmissions] = useState(new Map());

  // v2 round state per submissionId, from the escrow's lens (getOracleResult + nextAction;
  // contractService.getCloseFailedEligibility): { nextAction, phase, outcome, passCount, rounds,
  // deadline, rerunDeadline, bondHeld, eligible (CLOSE_FAILED now), hasResult, hint }.
  const [roundStates, setRoundStates] = useState(new Map());

  // Evaluation results derived from backend submission status (no direct on-chain polling).
  // The server sync service detects oracle completion and sets status to
  // ACCEPTED_PENDING_CLAIM or REJECTED_PENDING_FINALIZATION with scores.
  // We derive the same evaluationResults map shape for backward compatibility.
  const evaluationResults = useMemo(() => {
    const results = new Map();
    for (const s of submissions) {
      if (
        (s.status === 'ACCEPTED_PENDING_CLAIM' || s.status === 'REJECTED_PENDING_FINALIZATION') &&
        s.acceptance != null
      ) {
        results.set(s.submissionId, {
          ready: true,
          scores: {
            acceptance: s.acceptance,
            rejection: s.rejection ?? 0,
          },
          justificationCids: s.justificationCids || '',
        });
      }
    }
    return results;
  }, [submissions]);

  // Resolution state for on-chain bountyId
  const [resolvedBountyId, setResolvedBountyId] = useState(null);
  const [resolvingId, setResolvingId] = useState(false);
  const [resolveNote, setResolveNote] = useState('');

  // Live timer state - updates every second to show real-time elapsed time
  const [currentTime, setCurrentTime] = useState(() => Math.floor(Date.now() / 1000));

  // Track bounties that don't exist on-chain (can't accept submissions or pay out)
  const [notOnChain, setNotOnChain] = useState(false);
  useEffect(() => {
    if (bountyId == null) return undefined;
    let live = true;
    getContractService().getJuryProblem(bountyId)
      .then((r) => { if (live) setJuryProblem(r); })
      .catch(() => { if (live) setJuryProblem(null); });   // unread: the server and the start still check
    return () => { live = false; };
  }, [bountyId]);
  const [deleting, setDeleting] = useState(false);

  // NEW: Status override tracking (when on-chain differs from backend)
  const [statusOverride, setStatusOverride] = useState(null);
  // Format: { onChainStatus: string, backendStatus: string, reason: string }

  // NEW: Diagnostic panel toggle (Ctrl+Shift+D to toggle)
  const [showDiagnostics, setShowDiagnostics] = useState(false);

  // Refs to avoid stale closures
  const jobRef = useRef(null);
  const submissionsRef = useRef([]);
  const pollingSubmissionsRef = useRef(new Map());
  const autoRefreshIntervalRef = useRef(null);
  const timerIntervalRef = useRef(null);
  const isMountedRef = useRef(true);

  // Strip the ?submitted= query param from the URL after we've captured it,
  // so a page refresh doesn't re-show the post-submit banner.
  useEffect(() => {
    if (justSubmittedId != null && location.search.includes('submitted=')) {
      navigate(location.pathname, { replace: true });
    }
    // Only run on mount — justSubmittedId is captured once via useState init.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Keep refs in sync with state
  useEffect(() => {
    jobRef.current = job;
  }, [job]);

  useEffect(() => {
    submissionsRef.current = submissions;
  }, [submissions]);

  useEffect(() => {
    pollingSubmissionsRef.current = pollingSubmissions;
  }, [pollingSubmissions]);

  // For "rich" preview formats (PDF, image, HTML), fetch the file bytes via
  // axios when the modal opens and render from a Blob URL. The fetch goes
  // through axios so the frontend client-key header is attached — a raw
  // <embed>/<img>/<iframe src> request would be auth-blocked.
  useEffect(() => {
    if (
      !previewResult ||
      !PREVIEW_BLOB_FORMATS.includes(previewResult.format) ||
      !previewResult.filename
    ) {
      setPreviewBlobUrl(null);
      setPreviewBlobLoading(false);
      setPreviewBlobError(null);
      return;
    }
    let cancelled = false;
    setPreviewBlobLoading(true);
    setPreviewBlobError(null);
    setPreviewBlobUrl(null);
    apiService.getSubmissionFileBlob(
      bountyId,
      previewResult.submissionId,
      previewResult.filename,
      walletState.address
    )
      .then(blob => {
        if (cancelled) return;
        const url = URL.createObjectURL(blob);
        setPreviewBlobUrl(url);
        setPreviewBlobLoading(false);
      })
      .catch(err => {
        if (cancelled) return;
        console.error('Preview fetch failed:', err);
        setPreviewBlobError(err?.response?.data?.error || err?.message || 'Failed to load file');
        setPreviewBlobLoading(false);
      });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [previewResult, bountyId, walletState.address]);

  // Revoke the Blob URL when it changes or the component unmounts so we
  // don't leak memory across previews.
  useEffect(() => {
    if (!previewBlobUrl) return undefined;
    return () => { URL.revokeObjectURL(previewBlobUrl); };
  }, [previewBlobUrl]);

  // Reset the maximize toggle each time the modal closes so the next open
  // starts at the default (smaller) size.
  useEffect(() => {
    if (!previewResult) setPreviewMaximized(false);
  }, [previewResult]);

  // ============================================================================
  // DIAGNOSTIC PANEL TOGGLE (Ctrl+Shift+D)
  // ============================================================================

  useEffect(() => {
    const handleKeyDown = (e) => {
      if (e.ctrlKey && e.shiftKey && e.key === 'D') {
        e.preventDefault();
        setShowDiagnostics(prev => !prev);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  // ============================================================================
  // LIVE TIMER - Updates every second for real-time display
  // ============================================================================

  useEffect(() => {
    // Clear any existing timer
    if (timerIntervalRef.current) {
      clearInterval(timerIntervalRef.current);
      timerIntervalRef.current = null;
    }

    // Don't run timer if the bounty is in a terminal state
    const bountyStatus = job?.status?.toUpperCase?.();
    if (bountyStatus === 'CLOSED' || bountyStatus === 'AWARDED') {
      return;
    }

    // Check if there are any pending submissions that need the timer
    const hasPendingSubmissions = submissions.some(s => isPendingStatus(s.status));

    // Only run timer if there are pending submissions
    if (hasPendingSubmissions) {
      timerIntervalRef.current = setInterval(() => {
        if (isMountedRef.current) {
          setCurrentTime(Math.floor(Date.now() / 1000));
        }
      }, CONFIG.TIMER_UPDATE_INTERVAL_MS);
    }

    return () => {
      if (timerIntervalRef.current) {
        clearInterval(timerIntervalRef.current);
        timerIntervalRef.current = null;
      }
    };
  }, [submissions, job?.status]);

  // ============================================================================
  // HELPER: Get on-chain ID from current state
  // ============================================================================

  // jobId === onChainId (aligned ID system)
  const getOnChainBountyId = useCallback(() => {
    const id = parseInt(bountyId, 10);
    return Number.isNaN(id) ? null : id;
  }, [bountyId]);

  /**
   * Refresh the v2 round state of every on-chain submission from the escrow lens
   * (read-only RPC; no wallet needed): getOracleResult + nextAction.
   */
  const refreshRoundStates = useCallback(async (subs) => {
    const onChainId = getOnChainBountyId();
    if (onChainId == null) return;
    const pending = (subs || []).filter(s =>
      isSubmissionOnChain(s.status) || isSubmissionOnChain(s.onChainStatus)
    );
    if (pending.length === 0) {
      setRoundStates(prev => (prev.size ? new Map() : prev));
      return;
    }
    const contractService = getContractService();
    const next = new Map();
    await Promise.all(pending.map(async (s) => {
      const subId = s.onChainSubmissionId ?? s.submissionId;
      try {
        const st = await contractService.getCloseFailedEligibility(onChainId, subId);
        if (!st.error) next.set(s.submissionId, st);
      } catch (e) {
        // leave unknown — buttons stay conservative (no round step offered)
      }
    }));
    if (isMountedRef.current) setRoundStates(next);
  }, [getOnChainBountyId]);

  // Refresh eligibility whenever the submission list changes (load / sync).
  useEffect(() => {
    if (!submissions || submissions.length === 0) return;
    refreshRoundStates(submissions);
  }, [submissions, refreshRoundStates]);

  // ============================================================================
  // DATA LOADING (with on-chain status verification)
  // ============================================================================

  // Fetch the grading rubric separately from the main job load so the initial
  // page render isn't blocked on IPFS. loadJobDetails() below uses
  // includeRubric=false and is served entirely from local jobs.json (no IPFS),
  // so the page paints immediately; this call re-runs the authoritative
  // includeRubric=true path server-side (which opens the evaluationCid package —
  // 1–3 IPFS round-trips) and the Evaluation Criteria section appears when it
  // returns. We deliberately reuse getJob(includeRubric=true) rather than the
  // /:jobId/rubric endpoint: the latter reads the drift-prone loose rubricCid,
  // whereas the package is authoritative and matches what the oracle grades.
  const loadRubric = useCallback(async () => {
    setRubricLoading(true);
    // Clear any rubric from a previously-viewed bounty while the new one loads.
    setRubric(null);
    try {
      const response = await apiService.getJob(bountyId, true);
      if (isMountedRef.current && response.job?.rubricContent) {
        setRubric(response.job.rubricContent);
      }
    } catch (err) {
      console.warn('[Rubric] background load failed:', err.message);
    } finally {
      if (isMountedRef.current) setRubricLoading(false);
    }
  }, [bountyId]);

  const loadJobDetails = useCallback(async (silent = false) => {
    if (!isMountedRef.current) return null;

    try {
      if (!silent) setLoading(true);
      setError(null);

      // includeRubric=false → served entirely from local storage (no IPFS), so
      // first paint is instant. The rubric is fetched separately via loadRubric.
      const response = await apiService.getJob(bountyId, false);

      if (!isMountedRef.current) return null;

      let finalJob = response.job;

      // Check if bounty belongs to the current network
      const jobContract = (finalJob?.contractAddress || '').toLowerCase();
      const currentContract = (config.bountyEscrowAddress || '').toLowerCase();
      if (jobContract && currentContract && jobContract !== currentContract) {
        setError(
          `This bounty was created on a different network. ` +
          `You are currently connected to ${currentNetwork.name}. ` +
          `Please switch to the correct network to interact with this bounty.`
        );
        setLoading(false);
        return null;
      }

      // Store backend status before any override
      const backendStatus = finalJob?.status;

      // ========================================================================
      // ON-CHAIN STATUS VERIFICATION
      // Check if on-chain status differs from backend and override if needed
      // ========================================================================
      if (finalJob) {
        const onChainId = finalJob.jobId;
        
        if (onChainId != null) {
          try {
            const contractService = getContractService();
            // getBountyStatus() returns a string: "OPEN", "EXPIRED", "AWARDED", or "CLOSED"
            const onChainStatus = await contractService.getBountyStatus(Number(onChainId));

            if (onChainStatus !== backendStatus) {
              // Status mismatch - override with on-chain truth
              finalJob = { ...finalJob, status: onChainStatus };
              setStatusOverride({
                onChainStatus,
                backendStatus,
                reason: 'On-chain status differs from backend'
              });

              // Push the correction to the backend so other pages (e.g. homepage) reflect reality
              apiService.updateJobStatus(bountyId, onChainStatus).catch(err => {
                console.warn('[Status] Could not push status correction to backend:', err.message);
              });
            } else {
              setStatusOverride(null);
            }
            setNotOnChain(false);
          } catch (err) {
            // Check if bounty doesn't exist on-chain at all
            const errMsg = err.message || '';
            if (errMsg.includes('does not exist on-chain') || errMsg.includes('bad bountyId')) {
              setNotOnChain(true);
            } else {
              setNotOnChain(false);
            }
            // Can't verify on-chain - proceed with backend status
            // This is expected if wallet not connected or RPC issues
            console.log('[Status] Could not verify on-chain status:', err.message);
          }
        }

        // ========================================================================
        // DEADLINE-PASSED DETECTION
        // Even if backend says OPEN, check if deadline has passed
        // ========================================================================
        if (finalJob.status === 'OPEN' && finalJob.submissionCloseTime) {
          const now = Math.floor(Date.now() / 1000);
          if (now > finalJob.submissionCloseTime) {
            // Deadline passed but backend still shows OPEN - treat as EXPIRED
            finalJob = { ...finalJob, status: 'EXPIRED' };
            setStatusOverride(prev => ({
              ...prev,
              onChainStatus: 'EXPIRED',
              backendStatus: backendStatus,
              reason: 'Deadline has passed (backend not synced)'
            }));
          }
        }
      }

      setJob(finalJob);
      jobRef.current = finalJob;

      if (response.job) {
        const subs = response.job.submissions || [];
        setSubmissions(subs);
        submissionsRef.current = subs;
      }

      // Stream the rubric in off the critical path. Only on the foreground load —
      // silent auto-refreshes shouldn't re-hit IPFS for content that never changes.
      if (!silent) loadRubric();

      return finalJob;
    } catch (err) {
      if (!isMountedRef.current) return null;

      console.error('Error loading job:', err);
      const errorMessage = err.response?.data?.details || err.message;

      if (errorMessage.includes('not found') && retryCount < CONFIG.INITIAL_LOAD_MAX_RETRIES) {
        setTimeout(() => {
          if (isMountedRef.current) setRetryCount(prev => prev + 1);
        }, CONFIG.INITIAL_LOAD_RETRY_DELAY_MS);
        setError('Waiting for blockchain sync... This may take a moment for newly created bounties.');
      } else if (retryCount >= CONFIG.INITIAL_LOAD_MAX_RETRIES) {
        setError('Job not found. The blockchain may still be syncing. Please try refreshing in a moment.');
      } else {
        setError(errorMessage);
      }
      return null;
    } finally {
      if (isMountedRef.current && !silent) setLoading(false);
    }
  }, [bountyId, retryCount, resolvedBountyId, loadRubric]);

  // Initial load - only runs on mount and when bountyId/retryCount changes
  // Note: We intentionally do NOT include loadJobDetails in deps to avoid
  // resetting state when loadJobDetails reference changes
  useEffect(() => {
    isMountedRef.current = true;
    loadJobDetails();
    
    // Only reset on actual bountyId change (initial mount or navigation)
    // Don't reset when just retrying
    if (retryCount === 0) {
      setResolvedBountyId(null);
      setResolvingId(false);
      setResolveNote('');
      setStatusOverride(null);
      setTaskSpec(null);
      setTaskSpecLoading(false);
      setTaskSpecError(null);
      setTaskSpecLoaded(false);
    }

    return () => {
      isMountedRef.current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bountyId, retryCount]);

  // Check if job data is complete
  const isJobDataComplete = (jobData) =>
    jobData &&
    jobData.bountyAmount !== undefined &&
    jobData.threshold !== undefined &&
    jobData.submissionCloseTime !== undefined;

  // Retry if job data incomplete
  useEffect(() => {
    if (job && !isJobDataComplete(job) && retryCount < CONFIG.INITIAL_LOAD_MAX_RETRIES) {
      const timer = setTimeout(() => {
        if (isMountedRef.current) setRetryCount(prev => prev + 1);
      }, CONFIG.INITIAL_LOAD_RETRY_DELAY_MS);
      return () => clearTimeout(timer);
    }
  }, [job, retryCount]);

  // ============================================================================
  // AUTO-REFRESH FOR PENDING SUBMISSIONS
  // ============================================================================

  useEffect(() => {
    // Clear any existing interval
    if (autoRefreshIntervalRef.current) {
      clearInterval(autoRefreshIntervalRef.current);
      autoRefreshIntervalRef.current = null;
    }

    const currentJobId = job?.jobId;
    if (!currentJobId) return;

    // Don't auto-refresh if the bounty is in a terminal state
    const bountyStatus = job?.status?.toUpperCase?.();
    if (bountyStatus === 'CLOSED' || bountyStatus === 'AWARDED') {
      return;
    }

    // Check if there are pending submissions that need monitoring
    const hasPendingSubmissions = submissions.some(s => isPendingStatus(s.status));

    if (!hasPendingSubmissions) {
      return;
    }

    autoRefreshIntervalRef.current = setInterval(async () => {
      if (!isMountedRef.current) return;

      // Get current pending submissions (use ref to avoid stale closure)
      const currentSubs = submissionsRef.current;

      // Only refresh on-chain submissions (PendingVerdikta), not Prepared ones
      // Prepared submissions don't exist on-chain yet, so blockchain refresh will fail
      const pendingSubs = currentSubs.filter(s => {
        if (!isSubmissionOnChain(s.status)) return false;
        // Skip if actively polling
        if (pollingSubmissionsRef.current.has(s.submissionId)) return false;
        return true;
      });

      if (pendingSubs.length === 0) {
        return;
      }

      let hasUpdates = false;

      for (const sub of pendingSubs) {
        if (!isMountedRef.current) break;

        try {
          const result = await apiService.refreshSubmission(currentJobId, sub.submissionId);
          const newStatus = result.submission?.status;

          if (newStatus && !isPendingStatus(newStatus)) {
            hasUpdates = true;
          }
        } catch (err) {
          // Silently ignore auto-refresh errors
        }
      }

      // Re-read the round states so round-step buttons appear as soon as the
      // round moves on (no status change needed for that).
      if (isMountedRef.current) {
        try { await refreshRoundStates(currentSubs); } catch (_) { /* ignore */ }
      }

      // Reload if any status changed
      if (hasUpdates && isMountedRef.current) {
        loadJobDetails(true);
      }
    }, CONFIG.AUTO_REFRESH_INTERVAL_MS);

    return () => {
      if (autoRefreshIntervalRef.current) {
        clearInterval(autoRefreshIntervalRef.current);
        autoRefreshIntervalRef.current = null;
      }
    };
  }, [job?.jobId, job?.status, submissions, loadJobDetails, refreshRoundStates]);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      isMountedRef.current = false;
      if (autoRefreshIntervalRef.current) {
        clearInterval(autoRefreshIntervalRef.current);
      }
      if (timerIntervalRef.current) {
        clearInterval(timerIntervalRef.current);
      }
    };
  }, []);

  // ============================================================================
  // BOUNTY ID RESOLUTION (with direct on-chain fallback)
  // ============================================================================

  // Use a ref to track if resolution has been attempted (prevents loops)
  const resolutionAttemptedRef = useRef(false);

  useEffect(() => {
    let cancelled = false;

    (async () => {
      if (!job) return;

      // jobId === onChainId in the aligned system, so resolution is trivial
      if (job?.jobId != null) {
        if (!cancelled) {
          setResolvedBountyId(Number(job.jobId));
          setResolveNote('');
          setResolvingId(false);
        }
        return;
      }

      // Only attempt resolution once per job
      if (resolutionAttemptedRef.current) {
        return;
      }
      resolutionAttemptedRef.current = true;

      const creator = job?.creator;
      const submissionCloseTime = job?.submissionCloseTime;

      if (!creator || !submissionCloseTime) {
        if (!cancelled) {
          setResolveNote('Missing data to resolve on-chain id (creator/deadline).');
        }
        return;
      }

      try {
        setResolvingId(true);

        // =====================================================================
        // STEP 1: Try backend resolution first (with 5-second timeout)
        // =====================================================================
        const txHash = job?.txHash || job?.creationTxHash || job?.chainTxHash || job?.createTxHash || null;
        const payload = {
          creator,
          rubricCid: job?.rubricCid || undefined,
          submissionCloseTime,
          txHash: txHash || undefined
        };

        setResolveNote('Trying backend resolution…');
        console.log('[Resolver] Calling backend with:', { jobId: job.jobId, payload });
        
        try {
          // Use direct fetch instead of apiService (more reliable)
          const controller = new AbortController();
          const timeoutId = setTimeout(() => controller.abort(), 5000);
          
          const response = await fetch(`/api/jobs/${job.jobId}/bountyId/resolve`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
            signal: controller.signal
          });
          
          clearTimeout(timeoutId);
          
          const res = await response.json();
          console.log('[Resolver] Backend response:', res);
          
          if (res?.success && res?.bountyId != null) {
            if (!cancelled) {
              setResolvedBountyId(Number(res.bountyId));
              setResolveNote(`✅ Backend resolved: bountyId ${res.bountyId}`);
              setTimeout(() => { if (!cancelled) setResolveNote(''); }, 3000);
            }
            return;
          }
          
          // Backend returned but no bountyId - log why
          console.log('[Resolver] Backend returned no bountyId:', res?.error || 'unknown reason');
          if (!cancelled) {
            setResolveNote(`Backend: ${res?.error || 'No matching bounty found'}`);
          }
        } catch (backendErr) {
          // Backend failed or timed out, continue to on-chain fallback
          const errMsg = backendErr.name === 'AbortError' ? 'Timeout after 5s' : backendErr.message;
          console.log('[Resolver] Backend failed:', errMsg);
          if (!cancelled) {
            setResolveNote(`Backend failed: ${errMsg.slice(0, 40)}...`);
          }
          // Brief pause to show the error before moving on
          await new Promise(r => setTimeout(r, 1000));
        }

        // =====================================================================
        // STEP 2: Direct on-chain resolution (query contract directly)
        // =====================================================================
        if (!cancelled) {
          setResolveNote('Trying direct on-chain scan…');
        }

        try {
          const contractService = getContractService();
          console.log('[Resolver] ContractService:', contractService);
          console.log('[Resolver] Contract address:', contractService?.contractAddress || contractService?.contract?.target);
          
          // Get the contract - might be contractService.contract or contractService itself
          const contract = contractService?.contract || contractService;
          
          if (!contract) {
            throw new Error('No contract available - is wallet connected?');
          }

          // Try to get bounty count
          let bountyCount = 0;
          try {
            if (typeof contract.bountyCount === 'function') {
              bountyCount = Number(await contract.bountyCount());
            } else if (typeof contractService.getBountyCount === 'function') {
              bountyCount = await contractService.getBountyCount();
            }
            console.log('[Resolver] Total bounties on chain:', bountyCount);
          } catch (err) {
            console.log('[Resolver] Could not get bounty count:', err.message);
            // Try scanning anyway with default range
            bountyCount = 20;
          }

          if (bountyCount === 0) {
            if (!cancelled) {
              setResolveNote('No bounties found on-chain. Enter ID manually below.');
            }
            return;
          }

          // First, try the jobId as the bountyId (they often match)
          const jobIdAsNumber = parseInt(job.jobId, 10);
          if (!isNaN(jobIdAsNumber) && jobIdAsNumber < bountyCount) {
            try {
              if (!cancelled) {
                setResolveNote(`Checking if jobId ${jobIdAsNumber} = bountyId...`);
              }
              
              let bountyInfo;
              if (typeof contract.getBounty === 'function') {
                const raw = await contract.getBounty(jobIdAsNumber);
                // Parse tuple: (creator, evaluationCid, requestedClass, threshold, payoutWei, createdAt, submissionDeadline, status, winner, submissions)
                bountyInfo = {
                  creator: raw[0],
                  submissionCloseTime: Number(raw[6])
                };
              } else if (typeof contractService.getBounty === 'function') {
                bountyInfo = await contractService.getBounty(jobIdAsNumber);
              }
              
              console.log('[Resolver] Bounty info for ID', jobIdAsNumber, ':', bountyInfo);
              
              if (bountyInfo?.creator?.toLowerCase() === creator.toLowerCase()) {
                // Check deadline with some tolerance (5 minutes)
                const deadlineDiff = Math.abs(Number(bountyInfo.submissionCloseTime) - submissionCloseTime);
                console.log('[Resolver] Creator matches! Deadline diff:', deadlineDiff, 'seconds');
                
                if (deadlineDiff < 300) {
                  if (!cancelled) {
                    setResolvedBountyId(jobIdAsNumber);
                    setResolveNote(`✅ Found: bountyId = ${jobIdAsNumber}`);
                    setTimeout(() => { if (!cancelled) setResolveNote(''); }, 3000);
                  }
                  return;
                }
              }
            } catch (err) {
              console.log(`[Resolver] jobId ${jobIdAsNumber} check failed:`, err.message);
            }
          }

          // Scan from most recent backwards (more likely to find recent bounties faster)
          let foundId = null;
          const scanStart = Math.min(bountyCount - 1, 50); // Don't scan more than 50
          
          for (let testId = scanStart; testId >= 0 && !foundId && !cancelled; testId--) {
            try {
              if (!cancelled && testId % 3 === 0) { // Update every 3 IDs
                setResolveNote(`Scanning... ID ${testId}/${scanStart}`);
              }
              
              let bountyInfo;
              if (typeof contract.getBounty === 'function') {
                const raw = await contract.getBounty(testId);
                bountyInfo = {
                  creator: raw[0],
                  submissionCloseTime: Number(raw[6])
                };
              } else if (typeof contractService.getBounty === 'function') {
                bountyInfo = await contractService.getBounty(testId);
              } else {
                console.log('[Resolver] No getBounty method available');
                break;
              }
              
              if (bountyInfo?.creator?.toLowerCase() === creator.toLowerCase()) {
                const deadlineDiff = Math.abs(Number(bountyInfo.submissionCloseTime) - submissionCloseTime);
                if (deadlineDiff < 300) { // 5 minute tolerance
                  foundId = testId;
                  console.log('[Resolver] Found match at ID', testId);
                  break;
                }
              }
            } catch (err) {
              // This ID might not exist or other error
              if (err.message?.includes('revert') || err.message?.includes('out of bounds')) {
                console.log('[Resolver] Reached end of bounties at ID', testId);
                break;
              }
            }
          }

          if (foundId !== null && !cancelled) {
            setResolvedBountyId(foundId);
            setResolveNote(`✅ Found on-chain: bountyId ${foundId}`);
            setTimeout(() => {
              if (!cancelled) setResolveNote('');
            }, 3000);
            return;
          }

          // No matching bounty found
          if (!cancelled) {
            setResolveNote(
              `Scanned ${Math.min(bountyCount, 50)} bounties - no match. Enter ID manually below.`
            );
          }

        } catch (chainErr) {
          console.log('[Resolver] On-chain scan error:', chainErr);
          if (!cancelled) {
            setResolveNote(`Scan error: ${chainErr.message?.slice(0, 50)}. Enter ID manually.`);
          }
        }

      } catch (e) {
        console.log('Resolution failed:', e.message);
        if (!cancelled) {
          setResolveNote(`Resolution failed. Use Ctrl+Shift+D for manual override.`);
        }
      } finally {
        if (!cancelled) setResolvingId(false);
      }
    })();

    return () => { cancelled = true; };
  }, [job?.jobId, retryCount]); // Re-run when jobId or retryCount changes

  // Reset resolution state when job changes (but not on retry)
  useEffect(() => {
    resolutionAttemptedRef.current = false;
    setResolvedBountyId(null);
    setResolveNote('');
  }, [job?.jobId]);

  // ============================================================================
  // MANUAL BOUNTY ID OVERRIDE (for debugging stuck bounties)
  // ============================================================================

  const handleManualBountyIdSet = useCallback((manualId) => {
    const parsed = parseInt(manualId, 10);
    if (!isNaN(parsed) && parsed >= 0) {
      setResolvedBountyId(parsed);
      setResolveNote(`Manually set to bountyId ${parsed}`);
      setTimeout(() => setResolveNote(''), 2000);
    }
  }, []);

  // Retry resolution manually
  const handleRetryResolution = useCallback(() => {
    resolutionAttemptedRef.current = false;
    setResolvedBountyId(null);
    setResolveNote('Retrying resolution...');
    setResolvingId(false);
    // Increment retryCount to trigger the effect
    setRetryCount(prev => prev + 1);
  }, []);

  // ============================================================================
  // HELPERS
  // ============================================================================

  // Use currentTime state for live updates instead of Date.now().
  // `submittedAt` can arrive as a BigInt from an on-chain read (which happens
  // once a wallet/signer connects). `currentTime - bigint` throws
  // "Cannot mix BigInt and other types" — that uncaught render throw is what
  // blanked the whole page on wallet connect. Coerce to Number first.
  const getSubmissionAge = useCallback((submittedAt) => {
    const ts = Number(submittedAt);
    if (!Number.isFinite(ts)) return 0;
    return (currentTime - ts) / 60;
  }, [currentTime]);

  // ============================================================================
  // POLLING HELPERS
  // ============================================================================

  /**
   * Poll for a specific condition after a blockchain action
   * Returns true if condition met, false if timed out
   */
  const pollForCondition = async (checkFn, options = {}) => {
    const {
      intervalMs = CONFIG.ACTION_POLL_INTERVAL_MS,
      maxAttempts = CONFIG.ACTION_POLL_MAX_ATTEMPTS,
      onProgress = null,
    } = options;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (!isMountedRef.current) return false;

      await new Promise(resolve => setTimeout(resolve, intervalMs));

      if (onProgress) onProgress(attempt, maxAttempts);

      try {
        const result = await checkFn(attempt);
        if (result) return true;
      } catch (err) {
        // Continue polling
      }
    }

    return false;
  };

  /**
   * Poll for submission status change after finalization
   * Returns: { success: boolean, submission?: object, reason?: string }
   *
   * FIX: On timeout, we REMOVE from pollingSubmissions so auto-refresh can take over
   */
  const pollSubmissionStatus = useCallback(async (jobId, submissionId, onStatusChange) => {
    if (!jobId) {
      console.error('❌ pollSubmissionStatus called without jobId!');
      return { success: false, reason: 'no_job_id' };
    }

    // Guard against duplicate polling
    if (pollingSubmissionsRef.current.has(submissionId)) {
      return { success: false, reason: 'already_polling' };
    }

    // Set initial polling state
    setPollingSubmissions(prev => {
      const next = new Map(prev);
      next.set(submissionId, { attempts: 0, maxAttempts: CONFIG.SUBMISSION_POLL_MAX_ATTEMPTS });
      return next;
    });

    let foundResult = null;

    const success = await pollForCondition(
      async (attempt) => {
        // Update polling state with current attempt
        setPollingSubmissions(prev => {
          const next = new Map(prev);
          next.set(submissionId, { attempts: attempt, maxAttempts: CONFIG.SUBMISSION_POLL_MAX_ATTEMPTS });
          return next;
        });

        try {
          const result = await apiService.refreshSubmission(jobId, submissionId);
          const newStatus = result.submission?.status;

          if (newStatus && !isPendingStatus(newStatus)) {
            foundResult = result.submission;

            // Update submission in local state immediately
            setSubmissions(prevSubs =>
              prevSubs.map(s =>
                s.submissionId === submissionId ? { ...s, ...result.submission } : s
              )
            );

            // Clear polling state on success
            setPollingSubmissions(prev => {
              const next = new Map(prev);
              next.delete(submissionId);
              return next;
            });

            return true;
          }
        } catch (err) {
          // Silently ignore polling errors
        }

        return false;
      },
      {
        intervalMs: CONFIG.SUBMISSION_POLL_INTERVAL_MS,
        maxAttempts: CONFIG.SUBMISSION_POLL_MAX_ATTEMPTS,
      }
    );

    if (success && foundResult) {
      // Call the success callback
      if (onStatusChange) {
        onStatusChange(foundResult);
      }
      return { success: true, submission: foundResult };
    }

    // Timed out - FIX: REMOVE from pollingSubmissions so auto-refresh can take over
    if (isMountedRef.current) {
      // Clear the polling state - this allows auto-refresh to pick it up
      setPollingSubmissions(prev => {
        const next = new Map(prev);
        next.delete(submissionId);
        return next;
      });
    }

    return { success: false, reason: 'timeout' };
  }, []);

  // ============================================================================
  // ACTIONS
  // ============================================================================

  const handleFinalizeSubmission = async (submissionId) => {
    if (!walletState.isConnected) {
      toast.warning('Please connect your wallet first');
      return;
    }

    const onChainId = getOnChainBountyId();
    if (onChainId == null) {
      toast.warning('Unable to determine the on-chain bounty ID yet. Please wait for sync or refresh.');
      return;
    }

    const evalResult = evaluationResults.get(submissionId);
    const scorePreview = evalResult?.ready 
      ? `\nScore Preview: ${evalResult.scores.acceptance.toFixed(1)}% acceptance`
      : '';

    const confirmed = window.confirm(
      `Finalize submission #${submissionId}?\n\n` +
      'This will read the Verdikta evaluation results and update the submission status.' +
      scorePreview + '\n\n' +
      'This action requires a blockchain transaction that you must sign.'
    );
    if (!confirmed) return;

    let txHash = null;

    try {
      setFinalizingSubmissions(prev => new Set(prev).add(submissionId));
      setError(null);

      const contractService = getContractService();
      if (!contractService.isConnected()) await contractService.connect();

      // Payout priority: a passing result waits while an earlier submission by another
      // hunter is still open on-chain. Often that one's evaluation ended long ago and
      // nobody finalized it; then offer to resolve it first (anyone may — it cannot
      // change who wins, and it refunds that hunter's unused prepay).
      const action = await contractService.getNextAction(onChainId, submissionId).catch(() => null);
      if (action === 'AWAIT_EARLIER') {
        const blockers = await contractService.getFinalizeBlockers(onChainId, submissionId);
        const ids = (list) => list.map(b => `#${b.submissionId}`).join(', ');
        const waiting = blockers.filter(b => !b.resolvable);
        const later = (msg) => Object.assign(new Error(msg), { retryable: true });
        if (waiting.length) {
          throw later(`it passed and the result is kept, but earlier submission(s) ${ids(waiting)} by another hunter are still being evaluated (or awaiting a re-run) and are paid first if they pass. Retry after they resolve.`);
        }
        if (blockers.length) {
          const resolveFirst = window.confirm(
            `Submission #${submissionId} passed, but earlier submission(s) ${ids(blockers)} by another hunter are still open on-chain. ` +
            'Their evaluation is over; nobody has finalized them yet, and they keep payout priority until someone does.\n\n' +
            `Resolve them first? That is ${blockers.length} extra transaction(s) before yours. Anyone may send them: ` +
            'the contract decides who is paid either way, and the other hunter gets their unused oracle prepay back.'
          );
          if (!resolveFirst) throw later('not finalized. It can be paid once the earlier submission(s) are resolved — by you or anyone else.');
          for (const b of blockers) {
            toast.info(`Resolving earlier submission #${b.submissionId}...`);
            await contractService.resolveBlocker(onChainId, b);
          }
        }
      }

      const result = await contractService.finalizeSubmission(onChainId, submissionId);
      txHash = result.txHash;

      // Clear finalizing state
      setFinalizingSubmissions(prev => {
        const next = new Set(prev);
        next.delete(submissionId);
        return next;
      });

      // Start polling for status update
      const currentJobId = jobRef.current?.jobId || job?.jobId;

      const pollResult = await pollSubmissionStatus(currentJobId, submissionId, (updatedSubmission) => {
        const statusDisplay = updatedSubmission.status === 'APPROVED' ? '✅ APPROVED' :
                             updatedSubmission.status === 'REJECTED' ? '❌ REJECTED' :
                             updatedSubmission.status === 'PassedPaid' ? '✅ PASSED & PAID' :
                             updatedSubmission.status === 'Failed' ? '❌ FAILED' :
                             updatedSubmission.status;

        toast.success(`Submission #${submissionId} finalized! Status: ${statusDisplay}, Score: ${updatedSubmission.acceptance?.toFixed(1) || 'N/A'}%`);

        // Reload the full job details
        loadJobDetails(true);
      });

      // If polling timed out, show a different message
      if (!pollResult.success && pollResult.reason === 'timeout') {
        toast.info('Transaction confirmed! Status is syncing. The page will auto-refresh.');

        // Still reload to make sure we have latest data
        loadJobDetails(true);
      }

    } catch (err) {
      console.error('❌ Error finalizing submission:', err);
      // "earlier submission pending - retry after it resolves" is not a failure.
      if (err.retryable) {
        setFinalizingSubmissions(prev => { const next = new Set(prev); next.delete(submissionId); return next; });
        setPollingSubmissions(prev => { const next = new Map(prev); next.delete(submissionId); return next; });
        toast.info(`Submission #${submissionId}: ${err.message}`);
        return;
      }
      setError(err.message || 'Failed to finalize submission');

      setFinalizingSubmissions(prev => {
        const next = new Set(prev);
        next.delete(submissionId);
        return next;
      });

      // Clear any polling state on error
      setPollingSubmissions(prev => {
        const next = new Map(prev);
        next.delete(submissionId);
        return next;
      });

      toast.error(`Failed to finalize submission #${submissionId}: ${err.message}`);
    }
  };

  // Retry recovery of a resolved submission's unspent oracle prepay. Shown only when the
  // sync service recorded a RefundDeferred event for the submission (the resolving tx
  // could not pull the refund from the aggregator). Anyone may call; the funder is paid.
  const handleRecoverRefund = async (submissionId) => {
    if (!walletState.isConnected) {
      toast.warning('Please connect your wallet first');
      return;
    }
    const onChainId = getOnChainBountyId();
    if (onChainId == null) {
      toast.warning('Unable to determine the on-chain bounty ID yet. Please wait for sync or refresh.');
      return;
    }
    try {
      setRecoveringSubmissions(prev => new Set(prev).add(submissionId));
      const contractService = getContractService();
      if (!contractService.isConnected()) await contractService.connect();
      const result = await contractService.recoverLeftoverEth(onChainId, submissionId);
      toast.success(`Oracle prepay recovered for submission #${submissionId}. TX: ${result.txHash?.slice(0, 10)}...`);
      await loadJobDetails(true);
    } catch (err) {
      console.error('Error recovering prepay:', err);
      toast.error(err.message || 'Failed to recover the oracle prepay');
    } finally {
      setRecoveringSubmissions(prev => {
        const next = new Set(prev);
        next.delete(submissionId);
        return next;
      });
    }
  };

  // v2 round steps (item 12): DRAW, CLOSE_COMMITS / PROMOTE (on the bounty's aggregator),
  // CLOSE_FAILED, EXPIRE_RERUN (anyone may send them) and RERUN (hunter or bond funder, attaches
  // requiredPrepay). Each is offered only when the lens's nextAction names it, and re-checked live.
  const handleRoundAction = async (submissionId, action) => {
    if (!walletState.isConnected) {
      toast.warning('Please connect your wallet first');
      return;
    }
    const onChainId = getOnChainBountyId();
    if (onChainId == null) {
      toast.warning('Unable to determine the on-chain bounty ID yet. Please wait for sync or refresh.');
      return;
    }
    const sub = submissionsRef.current?.find(s => s.submissionId === submissionId);
    const subId = sub?.onChainSubmissionId ?? submissionId;
    const contractService = getContractService();

    // Live gate: the state may have moved on (the keeper often sends these steps itself).
    let live = null;
    try { live = await contractService.getRoundState(onChainId, subId); } catch { /* fall through */ }
    if (live && !live.error && live.nextAction !== action) {
      toast.info(`Submission #${submissionId}: the round moved on — next step is now "${ROUND_ACTION_LABELS[live.nextAction] || live.nextAction}". Refreshing…`);
      refreshRoundStates(submissionsRef.current);
      return;
    }

    let confirmMsg;
    let prepay = null;
    if (action === 'RERUN') {
      try { prepay = await contractService.getRequiredPrepay(onChainId); } catch { /* shown as unknown */ }
      confirmMsg =
        `Re-run submission #${submissionId} (round ${(live?.rounds ?? 0) + 1} of 6)?\n\n` +
        `A new round with a fresh jury. You attach the round prepay of ${prepay != null ? fmtEth(prepay) : '?'} ETH ` +
        '(requiredPrepay; the unspent part comes back to you). The submission keeps its place in the payout queue and its bond.';
    } else if (action === 'CLOSE_FAILED') {
      confirmMsg =
        `Close the failed round of submission #${submissionId}?\n\n` +
        'The round has no result and can get none. Closing it refunds what is left of the prepay to whoever funded the round; ' +
        'the submission keeps its place and bond and may re-run within 2 hours (or fails with the bond returned if it cannot).';
    } else if (action === 'EXPIRE_RERUN') {
      confirmMsg =
        `Expire the re-run of submission #${submissionId}?\n\n` +
        'Its re-run window has closed (or it can no longer re-run). This marks it Failed, returns the bond to its funder and frees its place in the payout queue.';
    } else {
      confirmMsg =
        `${ROUND_ACTION_LABELS[action] || action} for submission #${submissionId}?\n\n` +
        'This moves the evaluation round on. Anyone may send it (the site\'s keeper usually does).';
    }
    if (!window.confirm(confirmMsg + '\n\nThis requires a blockchain transaction that you must sign.')) return;

    try {
      setFailingSubmissions(prev => new Set(prev).add(submissionId));
      setError(null);
      if (!contractService.isConnected()) await contractService.connect();
      const result = action === 'RERUN'
        ? await contractService.rerunSubmission(onChainId, subId)
        : await contractService.roundStep(onChainId, subId, action);
      toast.success(`${ROUND_ACTION_LABELS[action] || action}: submission #${submissionId}. TX: ${result.txHash?.slice(0, 10)}...`);
      const currentJobId = jobRef.current?.jobId || job?.jobId;
      try { await apiService.refreshSubmission(currentJobId, submissionId); } catch { /* the sync catches up */ }
      await refreshRoundStates(submissionsRef.current);
      await loadJobDetails(true);
    } catch (err) {
      console.error(`Error in round step ${action}:`, err);
      if (err.shouldFinalize || err.retryable) {
        toast.info(`Submission #${submissionId}: ${err.message}`);
        refreshRoundStates(submissionsRef.current);
        return;
      }
      setError(err.message || `Failed: ${action}`);
      toast.error(`Submission #${submissionId}: ${err.message}`);
    } finally {
      setFailingSubmissions(prev => {
        const next = new Set(prev);
        next.delete(submissionId);
        return next;
      });
    }
  };

  // v1 name kept for the panels' onFailTimeout prop: closes a round that ended with no result.
  const handleFailTimedOutSubmission = (submissionId) => handleRoundAction(submissionId, 'CLOSE_FAILED');

  const handleCancelSubmission = async (submissionId) => {
    const confirmed = window.confirm(
      `Cancel submission #${submissionId}?\n\n` +
      'This will remove the submission from the system.\n' +
      'Only Prepared (not started) submissions can be cancelled.'
    );
    if (!confirmed) return;

    try {
      setCancelingSubmissions(prev => new Set(prev).add(submissionId));
      setError(null);

      const currentJobId = jobRef.current?.jobId || job?.jobId;
      await apiService.cancelSubmission(currentJobId, submissionId);

      toast.success(`Submission #${submissionId} has been cancelled.`);

      setRetryCount(0);
      await loadJobDetails();
    } catch (err) {
      console.error('Error cancelling submission:', err);
      setError(err.message || 'Failed to cancel submission');
      toast.error(`Failed to cancel submission: ${err.message}`);
    } finally {
      setCancelingSubmissions(prev => {
        const next = new Set(prev);
        next.delete(submissionId);
        return next;
      });
    }
  };

  const handleRefreshSubmission = async (submissionId) => {
    try {
      setRefreshingSubmissions(prev => new Set(prev).add(submissionId));
      setError(null);

      const currentJobId = jobRef.current?.jobId || job?.jobId;
      const result = await apiService.refreshSubmission(currentJobId, submissionId);

      if (result.success) {
        // Update the submission in state
        setSubmissions(prev =>
          prev.map(s =>
            s.submissionId === submissionId ? { ...s, ...result.submission } : s
          )
        );

        if (result.submission.status !== 'Prepared' && result.submission.status !== 'PREPARED') {
          toast.success(`Submission status updated to: ${result.submission.status}`);
        } else {
          toast.warning('Submission is still in Prepared state. The evaluation may not have started.');
        }
      }
    } catch (err) {
      console.error('Error refreshing submission:', err);
      setError(err.message || 'Failed to refresh submission');
      toast.error(`Failed to refresh submission: ${err.message}`);
    } finally {
      setRefreshingSubmissions(prev => {
        const next = new Set(prev);
        next.delete(submissionId);
        return next;
      });
    }
  };

  const handleStartSubmission = async (submissionId) => {
    if (!walletState.isConnected) {
      toast.warning('Please connect your wallet first');
      return;
    }

    const onChainId = getOnChainBountyId();
    if (onChainId == null) {
      toast.warning('Unable to determine the on-chain bounty ID yet. Please wait for sync or refresh.');
      return;
    }

    try {
      setStartingSubmissions(prev => new Set(prev).add(submissionId));
      setError(null);

      const contractService = getContractService();
      if (!contractService.isConnected()) await contractService.connect();

      // Read on-chain submission to verify hunter and get the ETH prepay requirement
      const chainSub = await contractService.getSubmission(onChainId, submissionId);

      const isFromCreatorWindow = chainSub.status === 'PendingCreatorApproval';

      if (isFromCreatorWindow) {
        // After window expiry, anyone can start — verify window is expired
        const windowEnd = chainSub.creatorWindowEnd || 0;
        const now = Math.floor(Date.now() / 1000);
        if (windowEnd > now) {
          toast.warning('Creator approval window is still open. Cannot start evaluation yet.');
          return;
        }
      } else if (chainSub.status === 'Prepared') {
        // Classic flow — only hunter can start
        if (chainSub.hunter.toLowerCase() !== walletState.address.toLowerCase()) {
          toast.error('Only the original submitter can start this evaluation. Please connect with the hunter wallet.');
          return;
        }
      } else {
        toast.warning(`Submission is already in "${chainSub.status}" state. Refreshing...`);
        await loadJobDetails();
        return;
      }

      // v2: start attaches startValue = the round prepay (requiredPrepay) + the hunter bond, read live.
      const sv = await contractService.getStartValue(onChainId);

      const confirmMsg =
        `Start evaluation for submission #${submissionId}?\n\n` +
        `You will attach ${fmtEth(sv.startValue)} ETH:\n` +
        `• ${fmtEth(sv.prepay)} ETH round prepay — pays the jury; the unspent part comes back to you.\n` +
        (sv.bond > 0n
          ? `• ${fmtEth(sv.bond)} ETH hunter bond — returned on a pass, a no-result round or an expired re-run; ` +
            'forfeited to the creator on a hard fail (fewer arbiters than the forfeit line scored it at the threshold).\n'
          : '• no hunter bond on this bounty.\n') +
        '\nAfter the start the jury is drawn (anyone may send the draw; the site\'s keeper usually does).\n\n' +
        'This action requires a blockchain transaction that you must sign.';

      if (!window.confirm(confirmMsg)) return;

      const result = await contractService.startPreparedSubmission(onChainId, submissionId);

      // Sync backend status
      const currentJobId = jobRef.current?.jobId || job?.jobId;
      try {
        await apiService.refreshSubmission(currentJobId, submissionId);
      } catch (syncErr) {
        console.warn('Backend sync failed (will auto-sync later):', syncErr.message);
      }

      toast.success(`Submission #${submissionId} evaluation started! TX: ${result.txHash?.slice(0, 10)}...`);

      setRetryCount(0);
      await loadJobDetails();
    } catch (err) {
      console.error('Error starting submission:', err);
      const msg = err.message || 'Failed to start submission';
      if (msg.includes('submitted too late') || msg.includes('deadline')) {
        toast.error('Cannot start: the bounty submission deadline has passed.');
      } else if (msg.includes('insufficient funds') || msg.includes('wrong eth amount') || msg.includes('Incorrect ETH')) {
        toast.error('Could not fund the evaluation. Ensure you have enough ETH for the prepay, the hunter bond and gas, then try again.');
      } else if (msg.includes('evaluation slots full') || msg.includes('evaluations in flight')) {
        // Concurrency cap (MAX_ACTIVE_EVALUATIONS): retry later, the submission is not lost.
        toast.warning('This bounty already has the maximum number of evaluations in flight. Retry in a few minutes, once any of them resolves — your submission is kept.');
      } else if (msg.includes('ACTION_REJECTED') || msg.includes('rejected')) {
        toast.warning('Transaction was rejected.');
      } else {
        toast.error(`Failed to start submission #${submissionId}: ${msg}`);
      }
      setError(msg);
    } finally {
      setStartingSubmissions(prev => {
        const next = new Set(prev);
        next.delete(submissionId);
        return next;
      });
    }
  };

  const handlePreviewSubmission = async (submissionId) => {
    // Public submissions can be previewed by anyone — no wallet needed. The
    // server grants walletless access when publicSubmissions === true, and the
    // work product is an unencrypted ZIP on public IPFS. A wallet is only
    // required for private bounties, where access is limited to the creator.
    if (!job?.publicSubmissions && (!walletState.isConnected || !walletState.address)) {
      toast.warning('Please connect your wallet first');
      return;
    }
    setPreviewingSubmissions(prev => new Set(prev).add(submissionId));
    try {
      const result = await apiService.getSubmissionPreview(
        bountyId,
        submissionId,
        walletState.address
      );
      setPreviewResult({ submissionId, ...result });
    } catch (err) {
      console.error('Preview failed:', err);
      toast.error(`Preview failed: ${err.message}`);
    } finally {
      setPreviewingSubmissions(prev => {
        const next = new Set(prev);
        next.delete(submissionId);
        return next;
      });
    }
  };

  const handleCreatorApprove = async (submissionId) => {
    if (!walletState.isConnected) {
      toast.warning('Please connect your wallet first');
      return;
    }

    const onChainId = getOnChainBountyId();
    if (onChainId == null) {
      toast.warning('Unable to determine the on-chain bounty ID yet. Please wait for sync or refresh.');
      return;
    }

    const creatorPay = job?.creatorDeterminationPayment || job?.bountyAmount || '?';
    const confirmed = window.confirm(
      `Approve submission #${submissionId}?\n\n` +
      `This will pay the hunter ${creatorPay} ETH from the bounty escrow.\n\n` +
      'This action requires a blockchain transaction that you must sign.'
    );
    if (!confirmed) return;

    try {
      setApprovingSubmissions(prev => new Set(prev).add(submissionId));
      setError(null);

      const contractService = getContractService();
      if (!contractService.isConnected()) await contractService.connect();

      const result = await contractService.creatorApproveSubmission(onChainId, submissionId);

      setApprovingSubmissions(prev => {
        const next = new Set(prev);
        next.delete(submissionId);
        return next;
      });

      toast.success(`Submission #${submissionId} approved! TX: ${result.txHash?.slice(0, 10)}...`);

      // Refresh to pick up new status
      await loadJobDetails(true);

    } catch (err) {
      console.error('Error approving submission:', err);
      const msg = err.message || 'Failed to approve submission';
      toast.error(`Failed to approve submission #${submissionId}: ${msg}`);
      setError(msg);

      setApprovingSubmissions(prev => {
        const next = new Set(prev);
        next.delete(submissionId);
        return next;
      });
    }
  };

  // Toggle the off-chain publicSubmissions flag. The creator signs a canonical
  // message with their wallet; the server recovers the address and flips the
  // flag. This does not touch the chain — CIDs are already public regardless;
  // the flag only controls whether non-creators see preview/download buttons.
  const [togglingPublicSubs, setTogglingPublicSubs] = useState(false);
  const handleTogglePublicSubmissions = async () => {
    if (!walletState.isConnected) {
      toast.warning('Please connect your wallet first');
      return;
    }
    if (!job) return;
    const next = !job.publicSubmissions;
    const confirmMsg = next
      ? 'Enable public preview/download of submitted work on this bounty?\n\n' +
        'Note: submission CIDs are already public via the API and on-chain record. ' +
        'This toggle only surfaces convenient website buttons. Anyone who downloads ' +
        'while public may keep their copy — revocation will not take files back.'
      : 'Disable public preview/download for this bounty?\n\n' +
        'Website buttons will disappear for non-creators. Anyone who already ' +
        'downloaded work keeps their copy.';
    if (!window.confirm(confirmMsg)) return;

    setTogglingPublicSubs(true);
    try {
      const signer = walletService.getSigner();
      if (!signer) throw new Error('Wallet signer unavailable');
      const timestamp = new Date().toISOString();
      // Bound to this chain and escrow (utils/signedActions.js): the signature is for this deployment only.
      const message = publicSubmissionsMessage({
        bountyId: job.jobId, value: next, chainId: config.chainId, escrow: config.bountyEscrowAddress, timestamp,
      });
      const signature = await signer.signMessage(message);
      await apiService.setPublicSubmissions(job.jobId, {
        publicSubmissions: next,
        message,
        signature,
      });
      toast.success(next ? 'Submissions are now publicly visible' : 'Submissions are now private again');
      // Reflect the change locally without waiting for a full refresh
      setJob((prev) => (prev ? { ...prev, publicSubmissions: next } : prev));
    } catch (err) {
      const msg = err.response?.data?.error || err.message || 'Unknown error';
      toast.error(`Failed to update visibility: ${msg}`);
    } finally {
      setTogglingPublicSubs(false);
    }
  };

  const handleCloseExpiredBounty = async () => {
    if (!walletState.isConnected) {
      toast.warning('Please connect your wallet first');
      return;
    }

    const onChainId = getOnChainBountyId();
    if (onChainId == null) {
      toast.warning('Unable to determine the on-chain bounty ID yet. Please wait for sync or refresh.');
      return;
    }

    // Submissions that must be resolved before close: the contract's own pending list,
    // lowest index first (an earlier submission holds payout priority, so resolving in
    // index order never trips "earlier submission pending"). Local statuses are not
    // enough: a finished-but-unfinalized round shows as ACCEPTED_PENDING_CLAIM or
    // REJECTED_PENDING_FINALIZATION and is still pending on-chain.
    const isLocallyPending = (s) => {
      const status = (s.status || s.onChainStatus || '').toUpperCase();
      return ['PENDINGVERDIKTA', 'PENDING_EVALUATION', 'ACCEPTED_PENDING_CLAIM', 'REJECTED_PENDING_FINALIZATION',
        'SOFT_FAIL_PENDING_FINALIZATION', 'NO_RESULT_PENDING_CLOSE', 'AWAITING_RERUN', 'AWAITINGRERUN'].includes(status);
    };
    let pendingToResolve;
    try {
      const ids = await getContractService().getPendingSubmissionIds(onChainId);
      pendingToResolve = ids.map(id => submissions.find(s => (s.onChainSubmissionId ?? s.submissionId) === id) || { submissionId: id });
    } catch (e) {
      console.warn('Could not read the on-chain pending list; using local statuses:', e.message);
      pendingToResolve = submissions.filter(isLocallyPending)
        .sort((a, b) => (a.onChainSubmissionId ?? a.submissionId) - (b.onChainSubmissionId ?? b.submissionId));
    }

    // Build an informative confirmation dialog
    let confirmMessage = 'Close this expired bounty and return funds to the creator?\n\n';
    if (pendingToResolve.length > 0) {
      confirmMessage += `${pendingToResolve.length} submission(s) are still pending:\n`;
      for (const sub of pendingToResolve) {
        const subId = sub.onChainSubmissionId ?? sub.submissionId;
        const ageMin = sub.submittedAt ? getSubmissionAge(sub.submittedAt).toFixed(0) : '?';
        const gate = roundStates.get(sub.submissionId);
        confirmMessage += `  - Submission #${subId} (${ageMin} min old)`;
        confirmMessage += gate?.nextAction
          ? ` — next step: ${ROUND_ACTION_LABELS[gate.nextAction] || gate.nextAction}\n`
          : ' — state unknown (will ask the contract)\n';
      }
      confirmMessage += '\nFor each, we follow the contract\'s next action: finalize a result, close a round that ended\n';
      confirmMessage += 'with no result, or expire a re-run that can no longer happen (the bond goes back).\n';
      const maxTx = pendingToResolve.length * 2 + 1; // finalize/close + expire, +1 for close
      confirmMessage += `Up to ${maxTx} transaction(s) may be required.\n\n`;
    }
    confirmMessage += 'This action requires blockchain transaction(s) that you must sign.';

    const confirmed = window.confirm(confirmMessage);
    if (!confirmed) return;

    try {
      setClosingBounty(true);
      setError(null);

      const contractService = getContractService();
      if (!contractService.isConnected()) await contractService.connect();

      // ====================================================================
      // PHASE 1 — Resolve each pending submission (follow nextAction: finalize, close, expire)
      // ====================================================================
      const resolvedIds = [];
      const unresolvedIds = [];

      if (pendingToResolve.length > 0) {
        for (let i = 0; i < pendingToResolve.length; i++) {
          const sub = pendingToResolve[i];
          const subId = sub.onChainSubmissionId ?? sub.submissionId;
          setClosingMessage(`Checking submission ${i + 1}/${pendingToResolve.length} (#${subId})...`);

          try {
            // v2: ask the lens what succeeds now and follow it, a few steps at most
            // (e.g. CLOSE_FAILED, then EXPIRE_RERUN once the deadline has passed).
            let done = false;
            for (let step = 0; step < 4 && !done; step++) {
              const onChainSub = await contractService.getSubmission(onChainId, subId);
              if (onChainSub.status !== 'PendingVerdikta' && onChainSub.status !== 'AwaitingRerun') {
                if (step === 0) toast.info(`Submission #${subId} already ${onChainSub.status}`);
                resolvedIds.push(subId);
                done = true;
                break;
              }
              const action = await contractService.getNextAction(onChainId, subId);
              if (action === 'FINALIZE') {
                setClosingMessage(`Finalizing submission ${i + 1}/${pendingToResolve.length} (#${subId})...`);
                const finalizeResult = await contractService.tryFinalizeSubmission(onChainId, subId);
                if (finalizeResult.reason === 'user_rejected') {
                  toast.warning(`Skipped submission #${subId} (transaction rejected)`);
                  break;
                }
                if (finalizeResult.reason === 'earlier_pending') {
                  toast.warning(`Submission #${subId}: an earlier submission by another hunter is still unresolved — retry after it resolves`);
                  break;
                }
                if (!finalizeResult.success && finalizeResult.reason !== 'already_terminal') {
                  toast.warning(`Could not finalize submission #${subId}: ${finalizeResult.message || finalizeResult.reason}`);
                  break;
                }
                toast.info(`Finalized submission #${subId}`);
                continue;   // a soft fail may now await a re-run: re-read
              }
              if (['CLOSE_FAILED', 'EXPIRE_RERUN', 'DRAW', 'CLOSE_COMMITS', 'PROMOTE'].includes(action)) {
                setClosingMessage(`${ROUND_ACTION_LABELS[action]} for submission ${i + 1}/${pendingToResolve.length} (#${subId})...`);
                try {
                  await contractService.roundStep(onChainId, subId, action);
                  toast.info(`${ROUND_ACTION_LABELS[action]}: submission #${subId}`);
                } catch (stepErr) {
                  toast.warning(`Submission #${subId}: ${stepErr.message}`);
                  break;
                }
                // DRAW / CLOSE_COMMITS / PROMOTE only move the round on; its result comes later.
                if (!['CLOSE_FAILED', 'EXPIRE_RERUN'].includes(action)) break;
                continue;
              }
              toast.warning(`Submission #${subId} cannot be resolved yet (${ROUND_ACTION_LABELS[action] || action})`);
              break;
            }
            if (!done) unresolvedIds.push(subId);
          } catch (err) {
            console.warn(`Error resolving submission #${subId}:`, err.message);
            toast.warning(`Could not resolve submission #${subId}: ${err.message}`);
            unresolvedIds.push(subId);
          }
        }

        // Brief pause to let blockchain state settle
        setClosingMessage('Verifying submissions resolved...');
        await new Promise(resolve => setTimeout(resolve, 2000));
      }

      // ====================================================================
      // PHASE 2 — Pre-close verification: confirm all are out of PendingVerdikta
      // ====================================================================
      if (pendingToResolve.length > 0) {
        let stillPending = [];
        for (const sub of pendingToResolve) {
          const subId = sub.onChainSubmissionId ?? sub.submissionId;
          try {
            const onChainSub = await contractService.getSubmission(onChainId, subId);
            if (onChainSub.status === 'PendingVerdikta' || onChainSub.status === 'AwaitingRerun') {
              stillPending.push(subId);
            }
          } catch (err) {
            console.warn(`Could not verify submission #${subId}:`, err.message);
            stillPending.push(subId);
          }
        }

        if (stillPending.length > 0) {
          const msg = `Cannot close bounty: submission(s) #${stillPending.join(', #')} are still in evaluation or awaiting a re-run on-chain. Wait for their round's result (or the end of the re-run window), then retry — each step is shown on the submission.`;
          toast.error(msg);
          setError(msg);
          return;
        }
      }

      // ====================================================================
      // PHASE 3 — Close the bounty
      // ====================================================================
      setClosingMessage('Closing bounty...');
      const result = await contractService.closeExpiredBounty(onChainId);

      setClosingMessage('Transaction confirmed! Triggering backend sync...');

      // Trigger an immediate sync so the backend picks up the new on-chain status
      try {
        await apiService.triggerSync();
      } catch (syncErr) {
        console.warn('Could not trigger immediate sync:', syncErr.message);
      }

      // Poll for backend to sync (up to 60 seconds with 3s intervals)
      const currentJobId = jobRef.current?.jobId || job?.jobId;
      let synced = false;

      await pollForCondition(
        async (attempt) => {
          setClosingMessage(`Syncing... (${attempt * 3}s)`);

          const response = await apiService.getJob(currentJobId, false);
          if (response.job?.status === 'CLOSED') {
            synced = true;
            return true;
          }
          return false;
        },
        {
          intervalMs: CONFIG.ACTION_POLL_INTERVAL_MS,
          maxAttempts: CONFIG.ACTION_POLL_MAX_ATTEMPTS,
        }
      );

      if (synced) {
        toast.success(`Bounty closed! ${job?.bountyAmount ?? '...'} ETH returned to creator.`);
      } else {
        // Sync didn't pick up the status change — directly update the backend
        try {
          await apiService.updateJobStatus(currentJobId, 'CLOSED');
          toast.success(`Bounty closed! ${job?.bountyAmount ?? '...'} ETH returned to creator.`);
        } catch (statusErr) {
          console.warn('Could not update backend status directly:', statusErr.message);
          toast.info('Transaction confirmed! Status is syncing and will update shortly.');
        }
      }

      setRetryCount(0);
      await loadJobDetails();
    } catch (err) {
      console.error('❌ Error closing bounty:', err);
      setError(err.message || 'Failed to close bounty');
      toast.error(`Failed to close bounty: ${err.message}`);
    } finally {
      setClosingBounty(false);
      setClosingMessage('');
    }
  };

  // Lazily fetch the expanded task description from the IPFS evaluation
  // package. Triggered by the "Show full task description" button so the
  // initial bounty-detail render isn't blocked on the slow IPFS ZIP fetch.
  const loadTaskSpec = useCallback(async () => {
    if (taskSpecLoading || taskSpec) return;
    setTaskSpecLoading(true);
    setTaskSpecError(null);
    try {
      const res = await apiService.getJobTaskSpec(bountyId);
      if (!isMountedRef.current) return;
      setTaskSpec(res?.taskSpec || null);
      setTaskSpecLoaded(true);
    } catch (err) {
      if (!isMountedRef.current) return;
      const msg = err?.response?.data?.error || err?.message || 'Failed to load task description';
      setTaskSpecError(msg);
    } finally {
      if (isMountedRef.current) setTaskSpecLoading(false);
    }
  }, [bountyId, taskSpec, taskSpecLoading]);

  // ============================================================================
  // RENDER HELPERS
  // ============================================================================

  // Loading state while checking job status
  if (loading) {
    return (
      <div className="bounty-details">
        <div className="loading">
          <div className="spinner"></div>
          <p>
            {retryCount > 0
              ? `Waiting for blockchain sync... (attempt ${retryCount}/${CONFIG.INITIAL_LOAD_MAX_RETRIES})`
              : 'Loading bounty details...'}
          </p>
        </div>
      </div>
    );
  }

  if (job && !isJobDataComplete(job) && retryCount < CONFIG.INITIAL_LOAD_MAX_RETRIES) {
    return (
      <div className="bounty-details">
        <div className="loading">
          <div className="spinner"></div>
          <p>Loading complete job data from blockchain... (attempt {retryCount}/{CONFIG.INITIAL_LOAD_MAX_RETRIES})</p>
        </div>
      </div>
    );
  }

  if (error && retryCount >= CONFIG.INITIAL_LOAD_MAX_RETRIES) {
    return (
      <div className="bounty-details">
        <div className="alert alert-error">
          <h2><AlertTriangle size={24} className="inline-icon" /> Job Not Found</h2>
          <p>{error}</p>
          <div style={{ marginTop: '1rem', display: 'flex', gap: '0.5rem' }}>
            <Link to="/" className="btn btn-primary">Back to Home</Link>
            <button onClick={() => setRetryCount(0)} className="btn btn-secondary btn-with-icon">
              <RefreshCw size={16} /> Try Again
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (error && retryCount > 0) {
    return (
      <div className="bounty-details">
        <div className="loading">
          <div className="spinner"></div>
          <p style={{ marginTop: '1rem' }}>{error}</p>
          <small>Retrying automatically... ({retryCount}/{CONFIG.INITIAL_LOAD_MAX_RETRIES})</small>
        </div>
      </div>
    );
  }

  // ============================================================================
  // DERIVED STATE
  // ============================================================================

  const status = job?.status || 'UNKNOWN';
  const now = Math.floor(Date.now() / 1000);
  const timeRemaining = job?.submissionCloseTime ? job.submissionCloseTime - now : -1;
  const hoursRemaining = Math.max(0, Math.floor(timeRemaining / 3600));
  const deadlinePassed = job?.submissionCloseTime && now > job.submissionCloseTime;

  const isOpen = status === 'OPEN';
  const isExpired = status === 'EXPIRED' || status?.includes?.('EXPIRED');
  const isAwarded = status === 'AWARDED';
  const isClosed = status === 'CLOSED';

  // Treat as expired if: status is EXPIRED, OR deadline passed (even if backend says OPEN)
  const effectivelyExpired = isExpired || (isOpen && deadlinePassed);

  // For expired bounties, only PendingVerdikta blocks closing (Prepared can never start)
  // For open bounties, both Prepared and PendingVerdikta are considered active
  const isActivelyPending = (status) => {
    const s = status?.toString?.() || '';
    if (effectivelyExpired) {
      // Only actively-evaluating submissions block closing an expired bounty
      return s === 'PendingVerdikta' || s === 'PENDING_EVALUATION';
    }
    return isPendingStatus(status);
  };

  // A submission is "actively pending" only if its primary status says so.
  // Ignore stale onChainStatus when the backend status is already terminal
  // (e.g., status=APPROVED but onChainStatus still says PendingVerdikta).
  const isSubmissionActivelyPending = (s) => {
    if (isActivelyPending(s.status)) return true;
    // Only fall back to onChainStatus if primary status is not terminal
    const terminal = ['APPROVED', 'REJECTED', 'ACCEPTED', 'PassedPaid', 'Failed',
                      'ACCEPTED_PENDING_CLAIM', 'REJECTED_PENDING_FINALIZATION'];
    if (terminal.includes(s.status)) return false;
    return isActivelyPending(s.onChainStatus);
  };

  const hasActiveSubmissions = submissions.some(isSubmissionActivelyPending);
  const pendingSubmissions = submissions.filter(isSubmissionActivelyPending);

  const onChainIdForButtons = getOnChainBountyId();
  const disableActionsForMissingId = onChainIdForButtons == null;


  // ============================================================================
  // RENDER
  // ============================================================================

  return (
    <div className="bounty-details">
      {/* DIAGNOSTIC PANEL (Ctrl+Shift+D to toggle) */}
      {showDiagnostics && (
        <DiagnosticPanel
          job={job}
          bountyId={bountyId}
          resolvedBountyId={resolvedBountyId}
          onChainId={onChainIdForButtons}
          statusOverride={statusOverride}
          deadlinePassed={deadlinePassed}
          submissions={submissions}
          walletState={walletState}
          onRefresh={() => loadJobDetails()}
          onManualIdSet={handleManualBountyIdSet}
          onRetryResolution={handleRetryResolution}
          resolveNote={resolveNote}
          resolvingId={resolvingId}
        />
      )}

      {/* POST-SUBMIT FLASH BANNER (windowed bounties handed off from SubmitWork) */}
      {justSubmittedId != null && (() => {
        const sub = submissions.find(s => String(s.submissionId) === String(justSubmittedId));
        // If we don't have the submission yet (still loading), show a minimal banner.
        // Once it loads we'll re-render with the live countdown.
        const windowEnd = sub?.creatorWindowEnd;
        const windowSize = Number(job?.creatorAssessmentWindowSize || 0);
        const isWindowedBounty = windowSize > 0;
        const now = currentTime;
        const secondsLeft = windowEnd ? Math.max(0, windowEnd - now) : null;
        const minsLeft = secondsLeft != null ? Math.floor(secondsLeft / 60) : null;
        const secsLeft = secondsLeft != null ? secondsLeft % 60 : null;
        const windowExpired = secondsLeft != null && secondsLeft === 0;
        const creatorApproved = sub?.status === 'APPROVED' || sub?.onChainStatus === 'PassedPaid';

        return (
          <div className="alert alert-info" style={{
            marginBottom: '1rem',
            borderLeft: '4px solid #2196f3',
            display: 'flex',
            alignItems: 'flex-start',
            gap: '0.75rem'
          }}>
            <Hourglass size={20} style={{ flexShrink: 0, marginTop: '2px' }} />
            <div style={{ flex: 1 }}>
              <strong>Submission #{justSubmittedId} recorded.</strong>{' '}
              {creatorApproved ? (
                <>The creator approved your submission. Payout sent — congratulations! 🎉</>
              ) : isWindowedBounty && !windowExpired && secondsLeft != null ? (
                <>
                  The creator has <strong>{minsLeft}m {secsLeft.toString().padStart(2, '0')}s</strong>
                  {' '}left to approve directly. If they don't, you'll be able to trigger AI evaluation
                  from the submission card below once the window expires. No evaluation fee was spent.
                </>
              ) : isWindowedBounty && windowExpired ? (
                <>The creator approval window has expired. You can trigger AI evaluation from the submission card below — that's when the ETH evaluation prepay will be requested.</>
              ) : (
                <>Waiting for the bounty data to load…</>
              )}
            </div>
            <button
              onClick={() => setJustSubmittedId(null)}
              className="btn btn-sm"
              style={{ background: 'transparent', border: 'none', cursor: 'pointer' }}
              title="Dismiss"
            >
              <X size={16} />
            </button>
          </div>
        );
      })()}

      {/* STATUS OVERRIDE WARNING */}
      {statusOverride && (
        <div style={{
          backgroundColor: '#fff3e0',
          border: '2px solid #ff9800',
          padding: '0.75rem 1rem',
          borderRadius: '6px',
          marginBottom: '1rem',
          fontSize: '0.9rem'
        }}>
          <AlertTriangle size={16} className="inline-icon" /> <strong>Status Override:</strong> Backend shows "{statusOverride.backendStatus}" but {statusOverride.reason}.
          Using on-chain status: <strong>{statusOverride.onChainStatus}</strong>
          <button
            onClick={() => loadJobDetails()}
            style={{ marginLeft: '1rem', fontSize: '0.85rem' }}
            className="btn btn-sm btn-with-icon"
          >
            <RefreshCw size={14} /> Refresh
          </button>
        </div>
      )}

      {/* RESOLUTION STATUS (shown when trying to resolve bountyId) */}
      {resolveNote && !effectivelyExpired && (
        <div style={{
          backgroundColor: '#e3f2fd',
          border: '2px solid #2196f3',
          padding: '0.75rem 1rem',
          borderRadius: '6px',
          marginBottom: '1rem',
          fontSize: '0.9rem',
          display: 'flex',
          alignItems: 'center',
          gap: '0.75rem'
        }}>
          <div className="spinner" style={{
            width: '16px',
            height: '16px',
            border: '2px solid #90caf9',
            borderTop: '2px solid #1976d2',
            borderRadius: '50%',
            animation: 'spin 1s linear infinite',
            flexShrink: 0
          }} />
          <span>📡 {resolveNote}</span>
          <button 
            onClick={() => setShowDiagnostics(true)}
            style={{ 
              marginLeft: 'auto', 
              fontSize: '0.8rem',
              padding: '0.25rem 0.5rem',
              backgroundColor: '#1976d2',
              color: 'white',
              border: 'none',
              borderRadius: '4px',
              cursor: 'pointer'
            }}
          >
            Open Diagnostics
          </button>
        </div>
      )}

      {/* EXPIRED Status Banner (also shown when effectively expired) */}
      {effectivelyExpired && (
        <div style={{
          backgroundColor: job?.onChain === false ? '#f8d7da' : '#fff3cd',
          border: `3px solid ${job?.onChain === false ? '#f5c6cb' : '#ffc107'}`,
          padding: '1.5rem',
          borderRadius: '8px',
          marginBottom: '2rem',
          boxShadow: '0 4px 6px rgba(0,0,0,0.1)'
        }}>
          {/* Show different content for jobs that never went on-chain */}
          {job?.onChain === false ? (
            <>
              <h2 style={{ margin: '0 0 1rem 0', color: '#721c24', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                <Clock size={28} /> Bounty Never Deployed
              </h2>
              <p style={{ marginBottom: '1rem', fontSize: '1.1rem', color: '#721c24' }}>
                This bounty was created but <strong>never deployed on-chain</strong>.
                The blockchain transaction may have failed or was never submitted.
              </p>
              <p style={{ marginBottom: '0', fontSize: '1rem', color: '#856404' }}>
                No escrow exists to reclaim. This job will be automatically archived.
              </p>
            </>
          ) : (
            <>
              <h2 style={{ margin: '0 0 1rem 0', color: '#856404', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                <Clock size={28} /> Expired Bounty - Action Required
              </h2>
              <p style={{ marginBottom: '1rem', fontSize: '1.1rem' }}>
                This bounty expired on {new Date((job.submissionCloseTime || 0) * 1000).toLocaleString()}.
                {!hasActiveSubmissions && (
                  <strong> The escrow of {job.bountyAmount ?? '...'} ETH can now be returned to the creator.</strong>
                )}
              </p>

              {resolveNote && (
                <div className="alert alert-info" style={{ marginBottom: '0.75rem' }}>
                  {resolveNote}
                </div>
              )}

              {/* Pending submissions section */}
              {hasActiveSubmissions && walletState.isConnected && (
                <PendingSubmissionsPanel
                  pendingSubmissions={pendingSubmissions}
                  getSubmissionAge={getSubmissionAge}
                  onPreview={handlePreviewSubmission}
                  isPreviewing={previewingSubmissions.size > 0}
                  onFinalize={handleFinalizeSubmission}
                  onFailTimeout={handleFailTimedOutSubmission}
                  onRoundAction={handleRoundAction}
                  onRecoverRefund={handleRecoverRefund}
                  recoveringSubmissions={recoveringSubmissions}
                  onCancel={handleCancelSubmission}
                  onStart={handleStartSubmission}
                  onCreatorApprove={handleCreatorApprove}
                  finalizingSubmissions={finalizingSubmissions}
                  failingSubmissions={failingSubmissions}
                  cancelingSubmissions={cancelingSubmissions}
                  startingSubmissions={startingSubmissions}
                  approvingSubmissions={approvingSubmissions}
                  pollingSubmissions={pollingSubmissions}
                  evaluationResults={evaluationResults}
                  roundStates={roundStates}
                  disableActions={disableActionsForMissingId}
                  timeoutMinutes={CONFIG.SUBMISSION_TIMEOUT_MINUTES}
                  walletState={walletState}
                  job={job}
                  toast={toast}
                />
              )}

              {!walletState.isConnected ? (
                <div className="alert alert-info">
                  <strong>Connect your wallet</strong> to finalize submissions and close this bounty.
                </div>
              ) : (
                <>
                  {hasActiveSubmissions && (
                    <div className="alert alert-info" style={{ marginBottom: '0.75rem' }}>
                      {pendingSubmissions.length} pending submission(s) will be resolved (finalize, close a failed round or expire a re-run) before closing.
                    </div>
                  )}
                  <button
                    onClick={handleCloseExpiredBounty}
                    disabled={closingBounty || disableActionsForMissingId}
                    className="btn btn-warning btn-lg"
                    style={{ width: '100%', fontSize: '1.2rem', padding: '1.25rem', fontWeight: 'bold' }}
                    title={disableActionsForMissingId ? 'Resolving on-chain bountyId…' : undefined}
                  >
                    {closingBounty
                      ? <><Loader2 size={20} className="spin" /> {closingMessage || 'Processing...'}</>
                      : hasActiveSubmissions
                        ? <><Lock size={20} /> Resolve {pendingSubmissions.length} Submission(s) & Close Bounty</>
                        : <><Lock size={20} /> Close Expired Bounty & Return Funds</>}
                  </button>
                  {disableActionsForMissingId && !closingBounty && (
                    <p style={{ marginTop: 8, color: '#666', fontSize: '0.9rem' }}>
                      Resolving on-chain bounty ID...
                    </p>
                  )}
                </>
              )}
            </>
          )}
        </div>
      )}

      {/* Bounty Header */}
      <div className="bounty-header">
        <div className="header-content">
          <h1>{job?.title || `Job #${bountyId}`}</h1>
          <span {...getBountyBadgeProps(status)}>{getBountyStatusLabel(status)}</span>
          {job?.targetHunter && <span className="badge-targeted">Targeted</span>}
          {requiresCreatorTrust(job) && (
            <span className="badge-windowed" title={CREATOR_TRUST.hunter} style={{ backgroundColor: '#fef3c7', color: '#92400e', borderColor: '#d97706' }}>
              <AlertTriangle size={12} style={{ verticalAlign: 'middle', marginRight: '2px' }} />
              Trust required
            </span>
          )}
          {job && (
            <JuryTermsBadges job={job} className="badge-windowed" style={{ backgroundColor: '#fef3c7', color: '#92400e', borderColor: '#d97706' }} />
          )}
          {job?.creatorAssessmentWindowSize > 0 && (
            <span
              className="badge-windowed"
              title={`Creator approval window: ${
                job.creatorAssessmentWindowSize >= 3600
                  ? (job.creatorAssessmentWindowSize / 3600).toFixed(1) + 'h'
                  : Math.round(job.creatorAssessmentWindowSize / 60) + 'm'
              } (creator: ${job.creatorDeterminationPayment ?? '?'} ETH / arbiters: ${job.arbiterDeterminationPayment ?? '?'} ETH)`}
            >
              <Clock size={12} style={{ verticalAlign: 'middle', marginRight: '2px' }} />
              Windowed
            </span>
          )}
          {/* Pending-on-chain: the bounty record exists locally but hasn't
              been confirmed on-chain yet. Submit Work is already disabled
              via notOnChain; this badge makes the reason visible. */}
          {job && job.status === 'OPEN' && !job.syncedFromBlockchain && !job.onChain && (
            <span
              className="badge-pending"
              title="This bounty's on-chain transaction has not yet been confirmed. Submissions will fail until confirmation. If this persists beyond ~1 hour the bounty will be removed automatically."
            >
              <RefreshCw size={12} style={{ verticalAlign: 'middle', marginRight: '2px' }} />
              Pending on-chain
            </span>
          )}
          {job?.workProductType && <span className="work-type-badge">{job.workProductType}</span>}
        </div>
        <div className="bounty-stats">
          <div className="stat">
            <span className="label">Payout</span>
            <span className="value">
              {job?.bountyAmount ?? '...'} ETH
              {formatUsd(Number(job?.bountyAmount) * ethPrice) ? (
                <small title="Approximate, at the current ETH/USD price">
                  {' '}({formatUsd(Number(job.bountyAmount) * ethPrice, { approx: true })})
                </small>
              ) : formatUsd(Number(job?.bountyAmountUSD)) && (
                <small title="USD value when the bounty was created">
                  {' '}({formatUsd(Number(job.bountyAmountUSD))})
                </small>
              )}
            </span>
          </div>
          {job?.creatorAssessmentWindowSize > 0 && (
            <div className="stat">
              <span className="label">Approval Window</span>
              <span className="value">
                {job.creatorAssessmentWindowSize >= 3600
                  ? `${(job.creatorAssessmentWindowSize / 3600).toFixed(1)}h`
                  : `${Math.round(job.creatorAssessmentWindowSize / 60)}m`}
                {' '}
                <small style={{ color: '#666' }}>
                  ({job.creatorDeterminationPayment} / {job.arbiterDeterminationPayment} ETH)
                </small>
              </span>
            </div>
          )}
          <div className="stat">
            <span className="label">Submissions</span>
            <span className="value">{job?.submissionCount ?? 0}</span>
          </div>
          <div className="stat">
            <span className="label">Threshold</span>
            <span className="value">{job?.threshold ?? '...'}%</span>
          </div>
          <div className="stat">
            <span className="label">Class</span>
            <span className="value">{job?.classId ?? '...'}</span>
          </div>
          <div className="stat">
            <span className="label">Bounty #</span>
            <span className="value">{getOnChainBountyId() ?? '...'}</span>
          </div>
          <div className="stat">
            <span className="label">Time Remaining</span>
            <span className="value">
              {!job?.submissionCloseTime ? '...' :
                effectivelyExpired || isClosed || isAwarded ? 'Ended' :
                hoursRemaining < 24 ? `${hoursRemaining}h` :
                `${Math.floor(hoursRemaining / 24)}d ${hoursRemaining % 24}h`}
            </span>
          </div>
        </div>
        {isOpen && !effectivelyExpired && !notOnChain && (job?.onChain || job?.syncedFromBlockchain) && (
          <p className="locked-terms-note">
            <Lock size={14} className="inline-icon" />{' '}
            {requiresCreatorTrust(job) ? (
              <>
                <strong>Terms locked on-chain, payment not guaranteed:</strong> the escrow contract cannot
                change these terms, but on an open bounty with an approval window the creator can end the
                bounty and get the funds back (see the notice below).
              </>
            ) : (
              <>
                <strong>Locked on-chain:</strong> the escrow contract has no way to change these terms or
                return the funds to the creator before the deadline.
                {job?.creatorAssessmentWindowSize > 0 && ' The creator may approve a submission early; they cannot reject one.'}
              </>
            )}
            {' '}<Link to="/#guarantees">How this is enforced</Link>
          </p>
        )}
      </div>

      {/* Targeted Bounty Notice */}
      {job?.targetHunter && (
        <section className="targeted-notice">
          <div className="targeted-notice-content">
            {walletState.isConnected && walletState.address?.toLowerCase() === job.targetHunter.toLowerCase() ? (
              <p><strong>This bounty is targeted to you.</strong> Only your wallet can submit work.</p>
            ) : (
              <p>
                <strong>This bounty is targeted to a specific address.</strong>{' '}
                Only <a href={`${currentNetwork.explorer}/address/${job.targetHunter}`} target="_blank" rel="noopener noreferrer">
                  <code>{job.targetHunter.slice(0, 8)}...{job.targetHunter.slice(-6)}</code>
                </a> can submit work.
              </p>
            )}
          </div>
        </section>
      )}

      {/* Open + creator window: the hunter is trusting the creator (shared/creatorTrust.js) */}
      {requiresCreatorTrust(job) && (
        <section className="creator-trust-notice" role="note" style={{ backgroundColor: '#fffbeb', border: '1px solid #d97706', borderRadius: 8, padding: '0.75rem 1rem', marginBottom: '1rem', color: '#78350f', fontSize: '0.9rem' }}>
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: '0.75rem' }}>
            <AlertTriangle size={18} style={{ color: '#b45309', marginTop: 2, flexShrink: 0 }} />
            <div style={{ flex: 1 }}>
              <p style={{ margin: 0, fontWeight: 600 }}>{CREATOR_TRUST.label}</p>
              <p style={{ margin: '0.35rem 0 0 0' }}>{CREATOR_TRUST.hunter}</p>
            </div>
          </div>
        </section>
      )}

      {/* Jury narrowed by the creator, and M = K: both read from the escrow (utils/juryTerms.js) */}
      {job && <JuryTermsNotices job={job} variant="section" />}

      {/* Hunter bond: a hard fail pays it to the creator (shared/creatorTrust.js) */}
      {(() => {
        const dec = jobDecision(job);
        const notice = bondForfeitNotice({ bondWei: dec.bondWei, forfeitLine: dec.forfeitLine, N: dec.N });
        if (!notice) return null;
        return (
          <section className="bond-notice" role="note" style={{ backgroundColor: '#fffbeb', border: '1px solid #d97706', borderRadius: 8, padding: '0.75rem 1rem', marginBottom: '1rem', color: '#78350f', fontSize: '0.9rem' }}>
            <p style={{ margin: 0, fontWeight: 600 }}>Hunter bond: {fmtEth(dec.bondWei)} ETH. {notice.label}</p>
            <p style={{ margin: '0.35rem 0 0 0' }}>{notice.text}</p>
          </section>
        );
      })()}

      {/* Windowed Bounty Notice */}
      {job?.creatorAssessmentWindowSize > 0 && (
        <section
          className="windowed-notice"
          style={{
            backgroundColor: '#eff6ff',
            border: '1px solid #3b82f6',
            borderRadius: 8,
            padding: '0.75rem 1rem',
            marginBottom: '1rem',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: '0.75rem' }}>
            <Clock size={18} style={{ color: '#1d4ed8', marginTop: 2, flexShrink: 0 }} />
            <div style={{ flex: 1, fontSize: '0.9rem', color: '#1e3a8a' }}>
              <p style={{ margin: 0, fontWeight: 600 }}>Windowed Bounty — Creator Approval Flow</p>
              <p style={{ margin: '0.35rem 0 0 0' }}>
                After a submission is made, the creator has{' '}
                <strong>
                  {job.creatorAssessmentWindowSize >= 3600
                    ? `${(job.creatorAssessmentWindowSize / 3600).toFixed(1)} hours`
                    : `${Math.round(job.creatorAssessmentWindowSize / 60)} minutes`}
                </strong>{' '}
                to approve directly. If the creator approves within the window, the hunter receives{' '}
                <strong>{job.creatorDeterminationPayment ?? '?'} ETH</strong>. If the window expires without
                creator action, AI arbiters evaluate and a successful submission is paid{' '}
                <strong>{job.arbiterDeterminationPayment ?? '?'} ETH</strong>.
              </p>
            </div>
          </div>
        </section>
      )}

      {/* Description Section. The short local description renders immediately;
          the full task specification (extracted from the on-IPFS evaluation
          package) is loaded lazily on click so the page doesn't block on the
          slow IPFS ZIP fetch every time a card is opened. */}
      {(taskSpec || job?.description) && (
        <section className="description-section">
          <h2>Job Description</h2>
          {taskSpec ? (
            <div
              className="markdown-body"
              dangerouslySetInnerHTML={{
                __html: renderMarkdownSafe(taskSpec),
              }}
            />
          ) : (
            <p>{job.description}</p>
          )}
          {job?.evaluationCid && !String(job.evaluationCid).startsWith('dev-') && !taskSpec && (
            <div style={{ marginTop: '0.75rem' }}>
              <button
                type="button"
                className="btn btn-outline btn-sm btn-with-icon"
                onClick={loadTaskSpec}
                disabled={taskSpecLoading}
              >
                {taskSpecLoading ? (
                  <><Loader2 size={14} className="spin" /> Loading full description…</>
                ) : (
                  <><FileText size={14} /> Show full task description</>
                )}
              </button>
              {taskSpecLoaded && !taskSpec && !taskSpecError && (
                <p style={{ marginTop: '0.5rem', fontSize: '0.875rem', color: 'var(--text-muted, #6b7280)' }}>
                  No expanded task description is available for this bounty.
                </p>
              )}
              {taskSpecError && (
                <p style={{ marginTop: '0.5rem', fontSize: '0.875rem', color: 'var(--color-danger, #b91c1c)' }}>
                  <AlertTriangle size={12} className="inline-icon" /> {taskSpecError}
                </p>
              )}
            </div>
          )}
        </section>
      )}

      {/* Rubric Section — rubric streams in from IPFS after first paint (loadRubric) */}
      {!rubric && rubricLoading && (
        <section className="rubric-section rubric-loading">
          <h2>Evaluation Criteria</h2>
          <p className="rubric-description">
            <RefreshCw size={14} className="inline-icon spin" /> Loading evaluation criteria…
          </p>
        </section>
      )}
      {rubric && (
        <section className="rubric-section">
          <h2>Evaluation Criteria</h2>
          <p className="rubric-description">{rubric.description}</p>
          <div className="criteria-grid">
            {rubric.criteria?.map((criterion, index) => (
              <div key={index} className="criterion-card">
                <div className="criterion-header">
                  <h3>{criterion.label || criterion.id.replace(/_/g, ' ')}</h3>
                  {criterion.must && <span className="badge badge-must">MUST PASS</span>}
                  {!criterion.must && <span className="weight-badge">Weight: {criterion.weight}</span>}
                </div>
                <p>{criterion.description}</p>
              </div>
            ))}
          </div>
          {/* Support both camelCase and snake_case naming */}
          {((rubric.forbiddenContent || rubric.forbidden_content)?.length > 0) && (
            <div className="forbidden-content">
              <h3><Ban size={18} className="inline-icon" /> Forbidden Content</h3>
              <ul>{(rubric.forbiddenContent || rubric.forbidden_content).map((item, index) => (<li key={index}>{item}</li>))}</ul>
            </div>
          )}
        </section>
      )}

      {/* Jury Configuration Section - AI Models.
          Prefers job.juryNodes; falls back to the evaluation package on IPFS
          for blockchain-synced bounties where juryNodes is empty. */}
      {job && (
        <JuryModels
          bountyId={bountyId}
          juryNodes={job.juryNodes}
          evaluationCid={job.evaluationCid}
        >
          <ClassTrustNote jobId={bountyId} classId={job.classId ?? 128} />
        </JuryModels>
      )}

      {/* Actions Section */}
      <section className="actions-section">
        <h2>Actions</h2>

        {/* Creator-only: toggle public preview/download of submitted work.
            Visible to anyone for transparency when ON; actionable only by the creator. */}
        {walletState.isConnected
          && walletState.address?.toLowerCase() === job?.creator?.toLowerCase()
          && !notOnChain
          && (
          <div className="alert alert-info" style={{ marginBottom: '0.75rem', display: 'flex', alignItems: 'flex-start', gap: '0.75rem' }}>
            <Eye size={18} style={{ marginTop: 2, flexShrink: 0 }} />
            <div style={{ flex: 1 }}>
              <div style={{ fontWeight: 600, marginBottom: '0.25rem' }}>
                Submission visibility: <span style={{ color: job?.publicSubmissions ? '#15803d' : '#6b7280' }}>
                  {job?.publicSubmissions ? 'Public' : 'Private to you'}
                </span>
              </div>
              <div style={{ fontSize: '0.85rem', color: '#4b5563', marginBottom: '0.5rem' }}>
                {job?.publicSubmissions
                  ? 'Anyone viewing this bounty can preview and download submitted work. Submission CIDs are public regardless; this controls whether the website surfaces convenient buttons.'
                  : 'Only you can preview and download submitted work via the website. Submission CIDs are still technically public via the API and the blockchain.'}
                {' '}You can change this at any time. Revocation does not retract files that were already downloaded.
              </div>
              <button
                onClick={handleTogglePublicSubmissions}
                disabled={togglingPublicSubs}
                className="btn btn-secondary btn-sm"
                style={{ fontSize: '0.85rem', padding: '0.4rem 0.8rem' }}
              >
                {togglingPublicSubs
                  ? <><Loader2 size={12} className="spin" /> Signing…</>
                  : (job?.publicSubmissions ? 'Make submissions private' : 'Make submissions public')}
              </button>
            </div>
          </div>
        )}

        <div className="action-buttons">
          {notOnChain && (() => {
            const ageSeconds = Math.floor(Date.now() / 1000) - (job?.createdAt || 0);
            const graceRemaining = 300 - ageSeconds;
            const canDelete = graceRemaining <= 0;
            return (
              <div style={{ width: '100%' }}>
                <div className="alert alert-warning" style={{ marginBottom: '0.75rem' }}>
                  <AlertTriangle size={16} className="inline-icon" /> <strong>Not yet deployed on-chain.</strong> This bounty exists in the API but has not been deployed to the blockchain. To accept submissions and pay out, it must be deployed by calling <code>createBounty()</code> on the BountyEscrow contract with the evaluation CID and ETH escrow.
                </div>
                {canDelete ? (
                  <button
                    className="btn btn-danger btn-lg btn-with-icon"
                    disabled={deleting}
                    onClick={async () => {
                      if (!window.confirm('Delete this bounty? This cannot be undone.')) return;
                      setDeleting(true);
                      try {
                        await apiService.deleteJob(bountyId);
                        toast.success('Bounty deleted');
                        navigate('/');
                      } catch (err) {
                        toast.error(`Failed to delete: ${err.response?.data?.error || err.message}`);
                        setDeleting(false);
                      }
                    }}
                  >
                    {deleting ? <Loader2 size={20} className="spinning" /> : <Trash2 size={20} />}
                    {deleting ? 'Deleting...' : 'Delete Bounty'}
                  </button>
                ) : (
                  <div className="alert alert-info">
                    <Clock size={16} className="inline-icon" /> If you just deployed this bounty, the sync may still be in progress. Delete available in {Math.ceil(graceRemaining / 60)} minute(s).
                  </div>
                )}
              </div>
            );
          })()}

          {isOpen && !deadlinePassed && !notOnChain && juryProblem && (
            <div className="alert alert-warning" role="alert" data-testid="jury-problem">
              No submission to this bounty can be evaluated now: the aggregator refuses its jury under its current limits ({juryProblem}). Every start would revert, so do not work on it. The creator recovers the escrow at the deadline.
            </div>
          )}

          {isOpen && !deadlinePassed && !notOnChain && !juryProblem && walletState.isConnected && (
            <Link to={`/bounty/${bountyId}/submit`} className="btn btn-primary btn-lg btn-with-icon">
              <Send size={20} /> Submit Work
            </Link>
          )}

          {isOpen && !deadlinePassed && !notOnChain && !walletState.isConnected && (
            <div className="alert alert-info">Connect your wallet to submit work</div>
          )}

          {isAwarded && (
            <div className="alert alert-success">
              <Trophy size={20} className="inline-icon" /> This bounty has been completed and the winner has been paid {job?.bountyAmount ?? '...'} ETH!
            </div>
          )}

          {isClosed && (
            <div className="alert alert-info">
              This bounty has been closed and {job?.bountyAmount ?? '...'} ETH was returned to the creator{job?.settledAt ? ` (on ${new Date(job.settledAt * 1000).toLocaleDateString()})` : ''}.
            </div>
          )}

          {effectivelyExpired && !isExpired && job?.onChain !== false && (
            <ExpiredBountyActions
              job={job}
              walletState={walletState}
              hasActiveSubmissions={hasActiveSubmissions}
              pendingSubmissions={pendingSubmissions}
              closingBounty={closingBounty}
              closingMessage={closingMessage}
              disableActions={disableActionsForMissingId}
              getSubmissionAge={getSubmissionAge}
              onClose={handleCloseExpiredBounty}
              onFinalize={handleFinalizeSubmission}
              onFailTimeout={handleFailTimedOutSubmission}
                  onRecoverRefund={handleRecoverRefund}
                  recoveringSubmissions={recoveringSubmissions}
              onCancel={handleCancelSubmission}
              onStart={handleStartSubmission}
              finalizingSubmissions={finalizingSubmissions}
              failingSubmissions={failingSubmissions}
              cancelingSubmissions={cancelingSubmissions}
              startingSubmissions={startingSubmissions}
              pollingSubmissions={pollingSubmissions}
              evaluationResults={evaluationResults}
              roundStates={roundStates}
              timeoutMinutes={CONFIG.SUBMISSION_TIMEOUT_MINUTES}
              toast={toast}
            />
          )}
        </div>
      </section>

      {/* Submissions Section */}
      <section className="submissions-section">
        <h2>Submissions ({submissions.length})</h2>
        {submissions.length > 0 ? (
          <div className="submissions-list">
            {submissions.map((submission) => (
              <SubmissionCard
                key={submission.submissionId}
                submission={submission}
                jobId={bountyId}
                walletState={walletState}
                onFailTimeout={handleFailTimedOutSubmission}
                onRoundAction={handleRoundAction}
                  onRecoverRefund={handleRecoverRefund}
                  recoveringSubmissions={recoveringSubmissions}
                onFinalize={handleFinalizeSubmission}
                onCancel={handleCancelSubmission}
                onStart={handleStartSubmission}
                onRefresh={handleRefreshSubmission}
                onCreatorApprove={handleCreatorApprove}
                onPreview={handlePreviewSubmission}
                isPreviewing={previewingSubmissions.has(submission.submissionId)}
                isFailing={failingSubmissions.has(submission.submissionId)}
                isFinalizing={finalizingSubmissions.has(submission.submissionId)}
                isCanceling={cancelingSubmissions.has(submission.submissionId)}
                isStarting={startingSubmissions.has(submission.submissionId)}
                isApproving={approvingSubmissions.has(submission.submissionId)}
                isRefreshing={refreshingSubmissions.has(submission.submissionId)}
                isPolling={pollingSubmissions.has(submission.submissionId)}
                pollingState={pollingSubmissions.get(submission.submissionId)}
                evaluationResult={evaluationResults.get(submission.submissionId)}
                roundState={roundStates.get(submission.submissionId)}
                disableActions={disableActionsForMissingId}
                getSubmissionAge={getSubmissionAge}
                timeoutMinutes={CONFIG.SUBMISSION_TIMEOUT_MINUTES}
                threshold={job?.threshold ?? 80}
                juryNodes={job?.juryNodes}
                bountyStatus={status}
                job={job}
                toast={toast}
              />
            ))}
          </div>
        ) : (
          <div className="empty-state">
            <p>No submissions yet. Be the first!</p>
          </div>
        )}
      </section>

      {/* Preview Modal */}
      {previewResult && (
        <div
          onClick={() => setPreviewResult(null)}
          style={{
            position: 'fixed', top: 0, left: 0, right: 0, bottom: 0,
            background: 'rgba(0,0,0,0.6)', display: 'flex',
            alignItems: 'center', justifyContent: 'center', zIndex: 1000,
            padding: '1rem',
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              background: '#fff', borderRadius: 12,
              padding: previewMaximized ? '1rem' : '2rem',
              width: '100%',
              maxWidth: previewMaximized ? '98vw' : 900,
              maxHeight: previewMaximized ? '98vh' : '90vh',
              overflowY: 'auto',
              display: 'flex', flexDirection: 'column',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '0.5rem' }}>
              <h3 style={{ margin: 0 }}>
                <Eye size={20} style={{ verticalAlign: 'middle', marginRight: 6 }} />
                Submission #{previewResult.submissionId} Preview
              </h3>
              <button
                onClick={() => setPreviewMaximized(m => !m)}
                className="btn btn-outline-secondary btn-sm"
                style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem', fontSize: '0.85rem', padding: '0.3rem 0.6rem' }}
                title={previewMaximized ? 'Restore default size' : 'Maximize'}
              >
                {previewMaximized
                  ? <><Minimize2 size={14} /> Restore</>
                  : <><Maximize2 size={14} /> Maximize</>}
              </button>
            </div>
            {previewResult.previewable ? (
              <>
                <div style={{ fontSize: '0.85rem', marginBottom: '0.75rem' }}>
                  <strong>File:</strong> <code>{previewResult.filename}</code>{' · '}
                  <strong>Format:</strong> {previewResult.format}
                  {previewResult.truncated && (
                    <span style={{ color: '#b45309', marginLeft: '0.5rem' }}>
                      (truncated — download for full content)
                    </span>
                  )}
                </div>
                <div
                  style={{
                    background: '#fafafa', border: '1px solid #e5e7eb',
                    borderRadius: 6, padding: previewResult.format === 'pdf' ? 0 : '1rem',
                    maxHeight: previewMaximized ? '88vh' : '70vh',
                    flex: previewMaximized ? '1 1 auto' : undefined,
                    overflow: 'auto',
                  }}
                >
                  {previewResult.format === 'md' ? (
                    <div
                      className="markdown-body"
                      dangerouslySetInnerHTML={{
                        __html: renderMarkdownSafe(previewResult.content || ''),
                      }}
                    />
                  ) : PREVIEW_BLOB_FORMATS.includes(previewResult.format) ? (
                    previewBlobLoading ? (
                      <div style={{ padding: '2rem', textAlign: 'center', color: '#666' }}>
                        <Loader2 size={20} className="spin" style={{ verticalAlign: 'middle', marginRight: 8 }} />
                        Loading…
                      </div>
                    ) : previewBlobError ? (
                      <div style={{ padding: '1rem', color: '#b91c1c' }}>
                        <AlertTriangle size={16} style={{ verticalAlign: 'middle', marginRight: 4 }} />
                        Couldn't load file: {previewBlobError}. Use <strong>Download ZIP</strong> below.
                      </div>
                    ) : previewBlobUrl ? (
                      previewResult.format === 'pdf' ? (
                        <embed
                          type="application/pdf"
                          src={previewBlobUrl}
                          style={{
                            width: '100%',
                            height: previewMaximized ? '88vh' : '70vh',
                            border: 0, display: 'block',
                          }}
                          title={previewResult.filename}
                        />
                      ) : previewResult.format === 'image' ? (
                        <img
                          src={previewBlobUrl}
                          alt={previewResult.filename}
                          style={{
                            display: 'block', margin: '0 auto',
                            maxWidth: '100%',
                            maxHeight: previewMaximized ? '88vh' : '70vh',
                            objectFit: 'contain',
                          }}
                        />
                      ) : previewResult.format === 'html' ? (
                        // sandbox="" blocks scripts, forms, popups, and same-origin
                        // access — neutralizes any malicious payload while still
                        // rendering the document's layout, CSS, and inline images.
                        <iframe
                          src={previewBlobUrl}
                          sandbox=""
                          title={previewResult.filename}
                          style={{
                            width: '100%',
                            height: previewMaximized ? '88vh' : '70vh',
                            border: 0, display: 'block',
                          }}
                        />
                      ) : null
                    ) : null
                  ) : (
                    <pre style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', margin: 0 }}>
                      {previewResult.content}
                    </pre>
                  )}
                </div>
              </>
            ) : (
              <div style={{ background: '#fef3c7', border: '1px solid #f59e0b', borderRadius: 6, padding: '0.75rem 1rem', fontSize: '0.9rem' }}>
                <AlertTriangle size={16} style={{ verticalAlign: 'middle', marginRight: 4 }} />
                {previewResult.reason === 'too-large' ? (
                  <>
                    <strong>File too large for inline preview.</strong>
                    {previewResult.filename ? <> (<code>{previewResult.filename}</code>
                    {previewResult.byteLength ? <> — {Math.round(previewResult.byteLength / 1024)} KB</> : null}
                    )</> : null}{' '}
                    Use <strong>Download ZIP</strong> below to get the full archive.
                  </>
                ) : previewResult.reason === 'not-found' ? (
                  <>
                    <strong>The expected file wasn't found in the archive.</strong>{' '}
                    Use <strong>Download ZIP</strong> below to inspect it directly.
                  </>
                ) : (
                  <>
                    <strong>Nothing to preview inline.</strong>{' '}
                    This submission doesn't contain a previewable work product
                    (supported: .md, .txt, .json, .csv, .pdf, .png, .jpg, .html).{' '}
                    Use <strong>Download ZIP</strong> below to get the full archive.
                  </>
                )}
              </div>
            )}

            <div style={{ display: 'flex', gap: '0.5rem', marginTop: '1rem' }}>
              <button
                onClick={async () => {
                  try {
                    const result = await downloadSubmissionSigned(bountyId, previewResult.submissionId, walletState.address, toast);
                    const url = result?.downloadUrls?.primary
                      || `https://gateway.pinata.cloud/ipfs/${previewResult.submission?.hunterCid}`;
                    window.open(url, '_blank', 'noopener,noreferrer');
                    setPreviewResult(null);
                  } catch (err) {
                    toast?.error?.(`Download failed: ${err.message}`);
                    if (previewResult.submission?.hunterCid) {
                      window.open(`https://gateway.pinata.cloud/ipfs/${previewResult.submission.hunterCid}`, '_blank', 'noopener,noreferrer');
                    }
                  }
                }}
                className={previewResult.previewable ? 'btn btn-secondary' : 'btn btn-primary'}
                style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}
              >
                <Download size={14} /> Download ZIP
              </button>
              <button
                onClick={() => setPreviewResult(null)}
                className="btn btn-secondary"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// ============================================================================
// SUB-COMPONENTS
// ============================================================================

/**
 * DiagnosticPanel - Shows backend vs on-chain status comparison
 * Toggle with Ctrl+Shift+D
 */
function DiagnosticPanel({
  job,
  bountyId,
  onChainId,
  statusOverride, 
  deadlinePassed,
  submissions,
  walletState,
  onRefresh,
  onManualIdSet,
  onRetryResolution,
  resolveNote,
  resolvingId
}) {
  const now = Math.floor(Date.now() / 1000);
  const [manualIdInput, setManualIdInput] = useState('');
  
  return (
    <div style={{
      backgroundColor: '#1a1a2e',
      color: '#e0e0e0',
      padding: '1rem',
      borderRadius: '8px',
      marginBottom: '1.5rem',
      fontFamily: 'monospace',
      fontSize: '0.85rem'
    }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.75rem' }}>
        <h3 style={{ margin: 0, color: '#4fc3f7' }}>🔧 Diagnostic Panel</h3>
        <span style={{ color: '#888', fontSize: '0.75rem' }}>Ctrl+Shift+D to toggle</span>
      </div>
      
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '1rem' }}>
        <div>
          <div style={{ color: '#aaa', marginBottom: '0.25rem' }}>IDs:</div>
          <div>URL bountyId: <span style={{ color: '#4caf50' }}>{bountyId}</span></div>
          <div>job.jobId: <span style={{ color: job?.jobId != null ? '#4caf50' : '#f44336' }}>{job?.jobId ?? 'null'}</span></div>
          <div>Effective onChainId: <span style={{ color: onChainId != null ? '#4caf50' : '#f44336', fontWeight: 'bold' }}>{onChainId ?? 'MISSING'}</span></div>
        </div>
        
        <div>
          <div style={{ color: '#aaa', marginBottom: '0.25rem' }}>Status:</div>
          <div>Current status: <span style={{ color: '#ffeb3b' }}>{job?.status || 'unknown'}</span></div>
          {statusOverride && (
            <>
              <div>Original backend: <span style={{ color: '#888' }}>{statusOverride.backendStatus}</span></div>
              <div>Override reason: <span style={{ color: '#ff9800', fontSize: '0.8rem' }}>{statusOverride.reason}</span></div>
            </>
          )}
          <div>Deadline: <span style={{ color: deadlinePassed ? '#f44336' : '#4caf50' }}>
            {job?.submissionCloseTime ? new Date(job.submissionCloseTime * 1000).toLocaleString() : 'unknown'}
            {deadlinePassed && ' (PASSED)'}
          </span></div>
          <div>Now: {new Date(now * 1000).toLocaleString()}</div>
        </div>
      </div>

      {/* Resolution status */}
      {resolveNote && (
        <div style={{ 
          marginTop: '0.75rem', 
          padding: '0.5rem', 
          backgroundColor: '#2d2d44', 
          borderRadius: '4px',
          color: '#ffcc80'
        }}>
          📡 {resolveNote}
        </div>
      )}

      {/* Manual ID input - shown when onChainId is missing */}
      {onChainId == null && onManualIdSet && (
        <div style={{ 
          marginTop: '0.75rem', 
          padding: '0.75rem', 
          backgroundColor: '#2d2d44', 
          borderRadius: '4px',
          border: '1px solid #ff9800'
        }}>
          <div style={{ color: '#ff9800', marginBottom: '0.5rem', fontWeight: 'bold' }}>
            ⚠️ Manual Override (use if you know the on-chain bountyId)
          </div>
          <div style={{ display: 'flex', gap: '0.5rem' }}>
            <input
              type="number"
              min="0"
              placeholder="Enter on-chain bountyId"
              value={manualIdInput}
              onChange={(e) => setManualIdInput(e.target.value)}
              style={{
                flex: 1,
                padding: '0.4rem',
                borderRadius: '4px',
                border: '1px solid #555',
                backgroundColor: '#1a1a2e',
                color: '#e0e0e0',
                fontFamily: 'monospace'
              }}
            />
            <button
              onClick={() => {
                if (manualIdInput) {
                  onManualIdSet(manualIdInput);
                  setManualIdInput('');
                }
              }}
              style={{
                padding: '0.4rem 0.75rem',
                backgroundColor: '#ff9800',
                color: '#000',
                border: 'none',
                borderRadius: '4px',
                cursor: 'pointer',
                fontWeight: 'bold'
              }}
            >
              Set ID
            </button>
          </div>
          
          {/* Search help - show creator and deadline for BaseScan lookup */}
          <div style={{ marginTop: '0.75rem', padding: '0.5rem', backgroundColor: '#1a1a2e', borderRadius: '4px' }}>
            <div style={{ fontSize: '0.75rem', color: '#888', marginBottom: '0.25rem' }}>
              🔍 To find your bountyId on BaseScan:
            </div>
            <div style={{ fontSize: '0.75rem', color: '#aaa' }}>
              Creator: <span style={{ color: '#4fc3f7', fontFamily: 'monospace' }}>{job?.creator || 'unknown'}</span>
            </div>
            <div style={{ fontSize: '0.75rem', color: '#aaa' }}>
              Deadline (unix): <span style={{ color: '#4fc3f7', fontFamily: 'monospace' }}>{job?.submissionCloseTime || 'unknown'}</span>
            </div>
            <div style={{ fontSize: '0.75rem', color: '#888', marginTop: '0.5rem' }}>
              Search for BountyCreated events on the contract where creator matches your address
            </div>
          </div>
        </div>
      )}
      
      <div style={{ marginTop: '0.75rem' }}>
        <div style={{ color: '#aaa', marginBottom: '0.25rem' }}>Submissions ({submissions.length}):</div>
        {submissions.length === 0 ? (
          <div style={{ marginLeft: '0.5rem', color: '#888' }}>No submissions</div>
        ) : (
          submissions.map(s => (
            <div key={s.submissionId} style={{ marginLeft: '0.5rem' }}>
              #{s.submissionId}: {s.status} 
              {s.submittedAt && ` (${((now - Number(s.submittedAt)) / 60).toFixed(1)}min ago)`}
            </div>
          ))
        )}
      </div>
      
      <div style={{ marginTop: '0.75rem', display: 'flex', gap: '0.5rem', flexWrap: 'wrap', alignItems: 'center' }}>
        <button onClick={onRefresh} style={{ fontSize: '0.8rem', padding: '0.25rem 0.5rem', display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}>
          <RefreshCw size={12} /> Refresh Data
        </button>
        {onChainId == null && onRetryResolution && (
          <button
            onClick={onRetryResolution}
            disabled={resolvingId}
            style={{
              fontSize: '0.8rem',
              padding: '0.25rem 0.5rem',
              backgroundColor: resolvingId ? '#555' : '#ff9800',
              color: resolvingId ? '#888' : '#000',
              border: 'none',
              borderRadius: '4px',
              cursor: resolvingId ? 'not-allowed' : 'pointer',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '0.25rem'
            }}
          >
            {resolvingId ? <><Loader2 size={12} className="spin" /> Resolving...</> : <><Search size={12} /> Retry Resolution</>}
          </button>
        )}
        <span style={{ color: '#888', fontSize: '0.75rem', alignSelf: 'center' }}>
          Wallet: {walletState.isConnected ? `${walletState.address?.slice(0,8)}...` : 'Not connected'}
        </span>
      </div>

      {/* Quick info about the job for debugging */}
      <div style={{ marginTop: '0.75rem', fontSize: '0.75rem', color: '#666' }}>
        Creator: {job?.creator || 'unknown'} | 
        Rubric CID: {job?.rubricCid?.slice(0,12) || 'none'}... |
        txHash: {job?.txHash?.slice(0,12) || job?.creationTxHash?.slice(0,12) || 'none'}...
      </div>
    </div>
  );
}

function PendingSubmissionsPanel({
  pendingSubmissions,
  getSubmissionAge,
  onPreview,
  isPreviewing,
  onFinalize,
  onFailTimeout,
  onRoundAction,
  onRecoverRefund,
  recoveringSubmissions,
  onCancel,
  onStart,
  onCreatorApprove,
  finalizingSubmissions,
  failingSubmissions,
  cancelingSubmissions,
  startingSubmissions,
  approvingSubmissions,
  pollingSubmissions,
  evaluationResults,
  roundStates,
  disableActions,
  timeoutMinutes,
  walletState,
  job,
  toast
}) {
  return (
    <div className="alert alert-warning" style={{ marginBottom: '1rem' }}>
      <h4 style={{ margin: '0 0 0.75rem 0', display: 'flex', alignItems: 'center', gap: '0.5rem' }}><Hourglass size={18} /> Pending Evaluations</h4>
      <p style={{ marginBottom: '0.75rem' }}>
        The following submissions are being evaluated:
      </p>
      {pendingSubmissions.map(s => {
        const ageMinutes = getSubmissionAge(s.submittedAt);
        const isOnChain = isSubmissionOnChain(s.status) || isSubmissionOnChain(s.onChainStatus);
        const isPrepared = (s.status === 'Prepared' || s.status === 'PREPARED') && !isSubmissionOnChain(s.onChainStatus);
        const isPendingCreatorApproval = s.status === 'PendingCreatorApproval';
        const isCreator = walletState?.isConnected && walletState.address?.toLowerCase() === job?.creator?.toLowerCase();
        const windowEnd = s.creatorWindowEnd || 0;
        const now = Math.floor(Date.now() / 1000);
        const windowOpen = isPendingCreatorApproval && windowEnd > now;
        const windowExpired = isPendingCreatorApproval && windowEnd > 0 && windowEnd <= now;
        // v2: the lens's nextAction decides which round step (if any) is offered.
        // Never for Prepared / PendingCreatorApproval.
        const gate = roundStates?.get(s.submissionId);
        const canTimeout = isOnChain && !isPendingCreatorApproval && gate?.nextAction === 'CLOSE_FAILED';
        const stepAction = isOnChain && !isPendingCreatorApproval &&
          ['DRAW', 'CLOSE_COMMITS', 'PROMOTE', 'RERUN', 'EXPIRE_RERUN'].includes(gate?.nextAction) ? gate.nextAction : null;
        const isFailing = failingSubmissions.has(s.submissionId);
        const isFinalizing = finalizingSubmissions.has(s.submissionId);
        const isApproving = approvingSubmissions?.has(s.submissionId);
        const isPolling = pollingSubmissions.has(s.submissionId);
        const pollState = pollingSubmissions.get(s.submissionId);
        const evalResult = evaluationResults?.get(s.submissionId);

        return (
          <div key={s.submissionId} style={{
            marginBottom: '1rem',
            padding: '0.75rem',
            backgroundColor: evalResult?.ready ? '#e8f5e9' : '#fff',
            border: evalResult?.ready ? '2px solid #4caf50' : '1px solid #ddd',
            borderRadius: '4px'
          }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginBottom: '0.5rem' }}>
              <span style={{ fontSize: '0.9rem', color: '#666' }}>
                Submission #{s.submissionId} by{' '}
                <span
                  style={{ cursor: 'pointer', textDecoration: 'underline dotted' }}
                  title={`${s.hunter} (click to copy)`}
                  onClick={() => copyToClipboard(s.hunter, toast)}
                >
                  {s.hunter?.substring(0, 10)}...
                </span>
              </span>
              <span style={{ fontSize: '0.85rem', color: '#888', marginLeft: 'auto' }}>
                {ageMinutes.toFixed(1)} min elapsed
              </span>
            </div>

            {/* Evaluation ready indicator */}
            {evalResult?.ready && (() => {
              const score = evalResult.scores.acceptance;
              const threshold = job?.threshold ?? 80;
              const passed = score >= threshold;
              return (
                <div style={{
                  marginBottom: '0.5rem',
                  padding: '0.5rem',
                  backgroundColor: passed ? '#c8e6c9' : '#fff3e0',
                  borderRadius: '4px',
                  fontSize: '0.85rem',
                  color: passed ? '#2e7d32' : '#b57c00'
                }}>
                  {passed ? <Check size={16} className="inline-icon" /> : <X size={16} className="inline-icon" />} <strong>AI Evaluation Complete — {passed ? 'Accepted' : 'Not Accepted'}</strong> Score: {score.toFixed(1)}% ({threshold}% required)
                </div>
              );
            })()}

            {isPolling && pollState && (
              <div style={{
                marginBottom: '0.5rem',
                padding: '0.5rem',
                backgroundColor: '#e3f2fd',
                borderRadius: '4px',
                fontSize: '0.85rem',
                color: '#1565c0',
                display: 'flex',
                alignItems: 'center',
                gap: '0.5rem'
              }}>
                <RefreshCw size={14} className="spin" /> Checking results... ({pollState.attempts}/{pollState.maxAttempts})
              </div>
            )}

            <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', alignItems: 'center' }}>
              {/* Show message, start, and cancel buttons for Prepared submissions */}
              {isPrepared && (
                <>
                  <div style={{ fontSize: '0.85rem', color: '#e65100', padding: '0.4rem', display: 'flex', alignItems: 'center', gap: '0.25rem' }}>
                    <FileText size={14} /> Not started on-chain yet
                  </div>
                  <button
                    onClick={() => onStart(s.submissionId)}
                    disabled={startingSubmissions?.has(s.submissionId) || disableActions}
                    className="btn btn-primary btn-sm"
                    style={{ fontSize: '0.8rem', padding: '0.3rem 0.6rem', display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}
                  >
                    {startingSubmissions?.has(s.submissionId) ? <><Loader2 size={12} className="spin" /> Starting...</> : <><Play size={12} /> Start</>}
                  </button>
                  <button
                    onClick={() => onCancel(s.submissionId)}
                    disabled={cancelingSubmissions?.has(s.submissionId) || disableActions}
                    className="btn btn-outline-danger btn-sm"
                    style={{ fontSize: '0.8rem', padding: '0.3rem 0.6rem', display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}
                  >
                    {cancelingSubmissions?.has(s.submissionId) ? <><Loader2 size={12} className="spin" /></> : <><X size={12} /> Cancel</>}
                  </button>
                </>
              )}

              {/* Preview inline — text-based work products.
                  Visible to the creator always, and to anyone when the creator
                  has enabled publicSubmissions on this bounty. */}
              {(isCreator || job?.publicSubmissions) && s.hunterCid && onPreview && (
                <button
                  onClick={() => onPreview(s.submissionId)}
                  disabled={isPreviewing}
                  className="btn btn-outline-secondary btn-sm"
                  style={{ fontSize: '0.85rem', padding: '0.4rem 0.8rem', display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}
                  title="Preview inline (text/markdown/json/csv)"
                >
                  {isPreviewing
                    ? <><Loader2 size={12} className="spin" /> Preview</>
                    : <><Eye size={12} /> Preview</>}
                </button>
              )}

              {/* Download work product — creator always, public viewers when the
                  bounty has publicSubmissions enabled. No wallet required for
                  public submissions: walletState.address (undefined when
                  disconnected) is treated as public access by the server. */}
              {(isCreator || job?.publicSubmissions) && s.hunterCid && (
                <button
                  onClick={async () => {
                    try {
                      const result = await downloadSubmissionSigned(job.jobId, s.submissionId, walletState.address, toast);
                      if (result?.downloadUrls?.primary) {
                        window.open(result.downloadUrls.primary, '_blank', 'noopener,noreferrer');
                      } else {
                        // Fallback to direct IPFS gateway if backend didn't return a URL
                        window.open(`https://gateway.pinata.cloud/ipfs/${s.hunterCid}`, '_blank', 'noopener,noreferrer');
                      }
                    } catch (err) {
                      toast?.error?.(`Download failed: ${err.message}`);
                      // Last-resort: open the raw IPFS gateway URL so the viewer can still see the work
                      window.open(`https://gateway.pinata.cloud/ipfs/${s.hunterCid}`, '_blank', 'noopener,noreferrer');
                    }
                  }}
                  className="btn btn-secondary btn-sm"
                  style={{ fontSize: '0.85rem', padding: '0.4rem 0.8rem', display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}
                  title="Download the submitted work product"
                >
                  <FileText size={12} /> Download
                </button>
              )}

              {/* Creator approval window actions */}
              {isPendingCreatorApproval && windowOpen && isCreator && (
                <button
                  onClick={() => onCreatorApprove(s.submissionId)}
                  disabled={isApproving || disableActions}
                  className="btn btn-success btn-sm"
                  style={{ fontSize: '0.85rem', padding: '0.4rem 0.8rem', fontWeight: 'bold', display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}
                >
                  {isApproving ? <><Loader2 size={12} className="spin" /> Approving...</> : <><Check size={12} /> Approve ({job?.creatorDeterminationPayment || '?'} ETH)</>}
                </button>
              )}
              {isPendingCreatorApproval && windowOpen && !isCreator && (
                <span style={{ fontSize: '0.8rem', color: '#1565c0' }}>
                  <Clock size={12} style={{ verticalAlign: 'middle' }} /> Awaiting creator ({Math.ceil((windowEnd - now) / 60)} min left)
                </span>
              )}
              {isPendingCreatorApproval && windowExpired && walletState?.isConnected && (
                <button
                  onClick={() => onStart(s.submissionId)}
                  disabled={startingSubmissions?.has(s.submissionId) || disableActions}
                  className="btn btn-primary btn-sm"
                  style={{ fontSize: '0.8rem', padding: '0.3rem 0.6rem', display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}
                >
                  {startingSubmissions?.has(s.submissionId) ? <><Loader2 size={12} className="spin" /> Starting...</> : <><Play size={12} /> Start AI Evaluation</>}
                </button>
              )}

              {/* Only show Finalize button for on-chain submissions (not PendingCreatorApproval) */}
              {isOnChain && !isPendingCreatorApproval && (
                <button
                  onClick={() => onFinalize(s.submissionId)}
                  disabled={isFinalizing || isPolling || disableActions}
                  className={evalResult?.ready ? "btn btn-success btn-sm" : "btn btn-primary btn-sm"}
                  style={{
                    fontSize: '0.85rem',
                    padding: '0.4rem 0.8rem',
                    fontWeight: evalResult?.ready ? 'bold' : 'normal',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '0.25rem'
                  }}
                >
                  {isFinalizing
                    ? <><Loader2 size={14} className="spin" /> Finalizing...</>
                    : evalResult?.ready
                      ? (evalResult.scores.acceptance >= (job?.threshold ?? 80)
                          ? <><Trophy size={14} /> Claim Bounty & Update Status</>
                          : <><Check size={14} /> Finalize & Update Status</>)
                      : <><Check size={14} /> Finalize</>}
                </button>
              )}

              {canTimeout && !evalResult?.ready && (
                <button
                  onClick={() => onFailTimeout(s.submissionId)}
                  disabled={isFailing || disableActions}
                  className="btn btn-warning btn-sm"
                  style={{ fontSize: '0.85rem', padding: '0.4rem 0.8rem' }}
                >
                  {isFailing ? '⏳ Closing...' : '✖ Close failed round'}
                </button>
              )}

              {stepAction && onRoundAction && (!(stepAction === 'RERUN') ||
                [s.hunter, s.bondFunder].some(a => a && a.toLowerCase() === walletState?.address?.toLowerCase())) && (
                <button
                  onClick={() => onRoundAction(s.submissionId, stepAction)}
                  disabled={isFailing || disableActions}
                  className="btn btn-primary btn-sm"
                  style={{ fontSize: '0.85rem', padding: '0.4rem 0.8rem' }}
                >
                  {isFailing ? '⏳ Sending...' : ROUND_ACTION_LABELS[stepAction]}
                </button>
              )}
            </div>

            {!canTimeout && !stepAction && !evalResult?.ready && isOnChain && !isPendingCreatorApproval && (
              <div style={{ fontSize: '0.8rem', color: '#666', marginTop: '0.5rem' }}>
                {gate?.hasResult
                  ? '✅ Jury result available — finalize to record it'
                  : gate?.reason === 'no_agg_id'
                    ? '⏳ Evaluation not started yet'
                    : gate?.nextAction
                      ? `⏳ ${ROUND_ACTION_LABELS[gate.nextAction] || gate.nextAction}${gate.phaseName ? ` (round phase: ${gate.phaseName})` : ''}`
                      : '⏳ Reading the round state…'}
              </div>
            )}
          </div>
        );
      })}
      <p style={{ marginTop: '0.75rem', fontSize: '0.85rem', color: '#666' }}>
        💡 Auto-checking every 20 seconds. A round is drawn, committed and revealed (typically within {timeoutMinutes} minutes);
        each step is offered here when the contract says it is due — anyone may send it.
      </p>
    </div>
  );
}

function ExpiredBountyActions({
  job,
  walletState,
  hasActiveSubmissions,
  pendingSubmissions,
  closingBounty,
  closingMessage,
  disableActions,
  getSubmissionAge,
  onClose,
  onFinalize,
  onFailTimeout,
  onRecoverRefund,
  recoveringSubmissions,
  onCancel,
  onStart,
  finalizingSubmissions,
  failingSubmissions,
  cancelingSubmissions,
  startingSubmissions,
  pollingSubmissions,
  evaluationResults,
  roundStates,
  timeoutMinutes,
  toast
}) {
  return (
    <div className="expired-bounty-section" style={{
      backgroundColor: '#fff3cd',
      border: '2px solid #ffc107',
      padding: '1.5rem',
      borderRadius: '8px',
      marginTop: '1rem'
    }}>
      <div className="alert alert-warning" style={{ marginBottom: '1rem' }}>
        ⏰ <strong>This bounty has expired</strong> (deadline: {new Date((job.submissionCloseTime || 0) * 1000).toLocaleDateString()}).
        {hasActiveSubmissions ? (
          <div style={{ marginTop: '0.5rem' }}>Active evaluations must be resolved before closing.</div>
        ) : (
          <div style={{ marginTop: '0.5rem' }}>
            Anyone can close it to return <strong>{job?.bountyAmount ?? '...'} ETH</strong> to the creator.
          </div>
        )}
      </div>

      {!walletState.isConnected ? (
        <div className="alert alert-info">
          Connect your wallet to close this expired bounty and return funds to the creator.
        </div>
      ) : (
        <>
          {hasActiveSubmissions && pendingSubmissions.length > 0 && (
            <div style={{ marginBottom: '0.75rem' }}>
              <div className="alert alert-info" style={{ marginBottom: '0.5rem' }}>
                {pendingSubmissions.length} pending submission(s) will be resolved before closing:
              </div>
              <ul style={{ margin: '0 0 0.75rem 0', paddingLeft: '1.25rem', fontSize: '0.9rem' }}>
                {pendingSubmissions.map(sub => {
                  const subId = sub.onChainSubmissionId ?? sub.submissionId;
                  const ageMin = sub.submittedAt ? getSubmissionAge(sub.submittedAt) : 0;
                  const gate = roundStates?.get(sub.submissionId);
                  const evalResult = evaluationResults?.get(sub.submissionId);
                  const next = gate?.nextAction;
                  return (
                    <li key={subId} style={{ marginBottom: '0.25rem' }}>
                      <strong>#{subId}</strong> — {ageMin.toFixed(0)} min old
                      {evalResult?.ready || gate?.hasResult
                        ? <span style={{ color: '#2e7d32' }}> (jury result available — will finalize)</span>
                        : next === 'CLOSE_FAILED' || next === 'EXPIRE_RERUN'
                          ? <span style={{ color: '#e65100' }}> ({next === 'CLOSE_FAILED' ? 'round ended with no result — will close it' : 'cannot re-run any more — will expire it, returning the bond'})</span>
                          : <span style={{ color: '#666' }}> ({next ? (ROUND_ACTION_LABELS[next] || next).toLowerCase() : 'round still open'}; will retry)</span>
                      }
                    </li>
                  );
                })}
              </ul>
              <div style={{ fontSize: '0.85rem', color: '#555', marginBottom: '0.75rem' }}>
                For each submission we follow the contract's next action: finalize a result, close a round that
                ended with no result, or expire a re-run (the bond goes back). Rounds still in progress must finish first.
              </div>
            </div>
          )}
          <button
            onClick={onClose}
            disabled={closingBounty || disableActions}
            className="btn btn-warning btn-lg"
            style={{ width: '100%', fontSize: '1.1rem', padding: '1rem' }}
            title={disableActions ? 'Resolving on-chain bountyId…' : undefined}
          >
            {closingBounty
              ? `⏳ ${closingMessage || 'Processing...'}`
              : hasActiveSubmissions
                ? `🔒 Resolve ${pendingSubmissions.length} Submission(s) & Close Bounty`
                : '🔒 Close Expired Bounty & Return Funds to Creator'}
          </button>
          {disableActions && (
            <small style={{ display: 'block', marginTop: 8, color: '#666' }}>
              Resolving on-chain bounty ID. If this job was just created, wait a moment or refresh.
            </small>
          )}
        </>
      )}
    </div>
  );
}

/**
 * Live countdown for creator approval window.
 * Ticks every second and calls onExpire when window closes.
 */
function CreatorWindowCountdown({ windowEnd, onExpire }) {
  const [remaining, setRemaining] = useState(() => Math.max(0, windowEnd - Math.floor(Date.now() / 1000)));

  useEffect(() => {
    if (remaining <= 0) return;
    const timer = setInterval(() => {
      const left = Math.max(0, windowEnd - Math.floor(Date.now() / 1000));
      setRemaining(left);
      if (left <= 0) {
        clearInterval(timer);
        onExpire?.();
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [windowEnd, onExpire, remaining]);

  if (remaining <= 0) return <span style={{ color: '#e65100', fontWeight: 'bold' }}>Window expired</span>;

  const hours = Math.floor(remaining / 3600);
  const mins = Math.floor((remaining % 3600) / 60);
  const secs = remaining % 60;
  const display = hours > 0
    ? `${hours}h ${mins}m ${secs}s`
    : mins > 0
      ? `${mins}m ${secs}s`
      : `${secs}s`;

  return <span style={{ fontFamily: 'monospace', fontWeight: 'bold' }}>{display}</span>;
}

function SubmissionCard({
  submission,
  jobId,
  walletState,
  onFailTimeout,
  onRoundAction,
  onRecoverRefund,
  recoveringSubmissions,
  onFinalize,
  onCancel,
  onStart,
  onRefresh,
  onCreatorApprove,
  onPreview,
  isPreviewing,
  isFailing,
  isFinalizing,
  isCanceling,
  isStarting,
  isApproving,
  isRefreshing,
  isPolling,
  pollingState,
  evaluationResult,
  roundState,
  disableActions,
  getSubmissionAge,
  timeoutMinutes,
  threshold,
  juryNodes,
  bountyStatus,
  job,
  toast,
}) {
  const bountyTerminal = bountyStatus === 'CLOSED' || bountyStatus === 'AWARDED';
  // Actions stay available on a finished bounty while this submission is unresolved on chain: it
  // still holds its hunter's bond and unspent prepay, and only its own calls release them.
  const actionsLocked = submissionActionsLocked(bountyStatus, submission, roundState);
  const isPending = isPendingStatus(submission.status);
  const isOnChain = isSubmissionOnChain(submission.status);
  const isPrepared = submission.status === 'Prepared' || submission.status === 'PREPARED';
  const isApproved = submission.status === 'APPROVED' || submission.status === 'ACCEPTED' || submission.status === 'PassedPaid' || submission.status === 'ACCEPTED_PENDING_CLAIM';
  const isRejected = submission.status === 'REJECTED' || submission.status === 'Failed' || submission.status === 'REJECTED_PENDING_FINALIZATION';
  const isSoftFailPending = submission.status === 'SOFT_FAIL_PENDING_FINALIZATION';
  const needsFinalization = submission.status === 'ACCEPTED_PENDING_CLAIM' || submission.status === 'REJECTED_PENDING_FINALIZATION' || isSoftFailPending;
  const isAcceptedPendingClaim = submission.status === 'ACCEPTED_PENDING_CLAIM';
  const isPendingCreatorApproval = submission.status === 'PendingCreatorApproval';
  const isCreator = walletState.isConnected && walletState.address?.toLowerCase() === job?.creator?.toLowerCase();
  const creatorWindowEnd = submission.creatorWindowEnd || 0;
  const nowSec = Math.floor(Date.now() / 1000);
  const creatorWindowOpen = isPendingCreatorApproval && creatorWindowEnd > nowSec;
  const creatorWindowExpired = isPendingCreatorApproval && creatorWindowEnd > 0 && creatorWindowEnd <= nowSec;

  // Distinguish a creator-accepted submission from an oracle-passed one. The
  // creator can approve a submission during the assessment window, BEFORE the
  // oracle ever runs — so a creator-accepted submission never gets a Verdikta
  // aggregation id (the agg-history link below keys off the same field). Prefer
  // the explicit flag set by the CreatorApproved sync handler when present, and
  // fall back to the aggId-absence inference so submissions approved before the
  // flag existed (e.g. bounty 71) still render the right message.
  const hasOracleAggId = submission.verdiktaAggId &&
    submission.verdiktaAggId !== '0x0000000000000000000000000000000000000000000000000000000000000000';
  const acceptedByCreator = isApproved && (submission.creatorApproved === true || !hasOracleAggId);

  // Receipts-as-memes: only show for paid winners
  const isPaidWinner = submission.paidWinner === true;
  // Passed the threshold but another submission won (on-chain PassedUnpaid). The
  // collapsed `status` is 'APPROVED' for both, so key off onChainStatus.
  const isPassedUnpaid = submission.onChainStatus === 'PassedUnpaid' || submission.passedUnpaid === true;
  const winningSubmission = isPassedUnpaid
    ? (job?.submissions || []).find(s => s.paidWinner === true || s.onChainStatus === 'PassedPaid')
    : null;
  const winningSubmissionId = winningSubmission?.submissionId ?? winningSubmission?.onChainSubmissionId;
  const ageMinutes = isPending && submission.submittedAt ? getSubmissionAge(submission.submittedAt) : 0;
  // v2: closing a failed round (and every other round step) is offered by RoundPanel only
  // when the lens's nextAction names it; finalize is hidden while CLOSE_FAILED is the step.
  const canTimeout = isOnChain && roundState?.nextAction === 'CLOSE_FAILED';
  const showRoundPanel = !actionsLocked && (isOnChain || isSubmissionOnChain(submission.onChainStatus)) && !isPendingCreatorApproval;
  // Only allow finalize for on-chain submissions (not Prepared)
  const canFinalize = isOnChain && !isPolling;
  const hasEvalReady = evaluationResult?.ready;
  // The verdict is the contract's Q-of-N count, not the aggregate score against the threshold
  // (review 2026-11-27, item 5): see roundVerdict.
  const verdict = roundVerdict(submission.status, roundState);
  const evalPassed = verdict === 'pass';
  const evalSoftFail = verdict === 'soft_fail';
  const verdictLabel = evalPassed ? '✅ Accepted' : evalSoftFail ? '↻ Soft fail (re-run possible)' : '❌ Not Accepted';

  return (
    <div className="submission-card" style={{
      border: hasEvalReady ? '2px solid #4caf50' : undefined,
      backgroundColor: hasEvalReady ? '#f1f8e9' : undefined
    }}>
      <div className="submission-header">
        <span className="hunter">
          Submitter:{' '}
          <span
            style={{ cursor: 'pointer' }}
            title="Click to copy address"
            onClick={() => copyToClipboard(submission.hunter, toast)}
          >
            {submission.hunter}
          </span>
        </span>
        {hasEvalReady ? (
          <span
            style={{
              padding: '0.25rem 0.5rem',
              borderRadius: '4px',
              fontSize: '0.85rem',
              fontWeight: 'normal',
              backgroundColor: evalPassed ? '#c8e6c9' : evalSoftFail ? '#fff3e0' : '#ffcdd2',
              color: evalPassed ? '#2e7d32' : evalSoftFail ? '#b57c00' : '#c62828',
              cursor: 'default'
            }}
          >
            {verdictLabel}
          </span>
        ) : (
          <span
            {...getSubmissionBadgeProps(submission.status, submission.onChainStatus)}
            style={{ cursor: 'default', display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}
          >
            {getSubmissionStatusIcon(submission.status, submission.onChainStatus) === IconName.HOURGLASS && <Hourglass size={14} />}
            {getSubmissionStatusIcon(submission.status, submission.onChainStatus) === IconName.CHECK && <Check size={14} />}
            {getSubmissionStatusIcon(submission.status, submission.onChainStatus) === IconName.X && <X size={14} />}
            {getSubmissionStatusLabel(submission.status, submission.onChainStatus)}
          </span>
        )}
      </div>

      {/* IDs for debugging/manual operations */}
      <div style={{ fontSize: '0.75rem', color: '#888', fontFamily: 'monospace', marginTop: '0.25rem' }}>
        Job: {jobId} | Submission: {submission.submissionId ?? submission.onChainSubmissionId ?? 'N/A'}
      </div>

      {(() => {
        // Don't show score for pending submissions
        if (isPending) return null;

        // Prioritize evaluation result score over stored submission score
        const displayScore = hasEvalReady
          ? evaluationResult.scores.acceptance
          : (submission.score ?? submission.acceptance);

        // Only show if we have a valid score
        if (displayScore == null) return null;

        return (
          <div className="score" style={{
            color: isPassedUnpaid ? '#b26a00' : isApproved ? '#28a745' : isRejected ? '#dc3545' : '#666',
            fontWeight: 'bold'
          }}>
            Score: {displayScore.toFixed(1)}%
          </div>
        );
      })()}

      <div className="submission-meta">
        <span>Submitted: {submission.submittedAt ? (tsToDate(submission.submittedAt)?.toLocaleString(undefined, { timeZoneName: 'short' }) ?? 'Just now') : 'Just now'}</span>

        {isPaidWinner && (
          <div style={{ marginTop: '0.6rem', display: 'flex', gap: '0.5rem', flexWrap: 'wrap', alignItems: 'center' }}>
            <button
              className="btn btn-success btn-sm"
              style={{ fontSize: '0.85rem', padding: '0.4rem 0.8rem', fontWeight: 'bold' }}
              onClick={() => {
                const url = `${window.location.origin}/r/${jobId}/${submission.submissionId}`;
                window.open(url, '_blank', 'noopener,noreferrer');
              }}
            >
              🧾 Open Receipt
            </button>
            <button
              className="btn btn-outline-primary btn-sm"
              style={{ fontSize: '0.85rem', padding: '0.4rem 0.8rem' }}
              onClick={async () => {
                const url = `${window.location.origin}/r/${jobId}/${submission.submissionId}`;
                try {
                  // Fetch share data to get amount and winner info
                  const shareData = await apiService.getReceiptShareData(jobId, submission.submissionId);
                  const usdText = shareData.amountUSD ? ` ($${shareData.amountUSD} USD)` : '';
                  const text = shareData.success
                    ? `Receipt: ${shareData.winnerLabel} earned ${shareData.amountEth} ETH${usdText} ✅ "${shareData.title}" ${url}`
                    : `Receipt: Winner earned bounty ✅ ${url}`;
                  await navigator.clipboard.writeText(text);
                  toast.success('Copied share text');
                } catch {
                  // Fallback to basic share text if fetch fails
                  const text = `Receipt: Agent earned bounty ✅ ${url}`;
                  try {
                    await navigator.clipboard.writeText(text);
                    toast.success('Copied share text');
                  } catch {
                    toast.error('Copy failed');
                  }
                }
              }}
            >
              📋 Copy Share Text
            </button>
            <button
              className="btn btn-outline-secondary btn-sm"
              style={{ fontSize: '0.85rem', padding: '0.4rem 0.8rem' }}
              onClick={async () => {
                const url = `${window.location.origin}/r/${jobId}/${submission.submissionId}`;
                try {
                  await navigator.clipboard.writeText(url);
                  toast.success('Copied receipt link');
                } catch {
                  toast.success('Copy failed');
                }
              }}
            >
              🔗 Copy Receipt Link
            </button>
          </div>
        )}

        {submission.verdiktaAggId && submission.verdiktaAggId !== '0x0000000000000000000000000000000000000000000000000000000000000000' && (
          <div style={{ marginTop: '0.25rem', fontSize: '0.8rem', fontFamily: 'monospace' }}>
            <span style={{ color: '#666' }}>Verdikta Agg ID: </span>
            <Link
              to={`/agg-history/${submission.verdiktaAggId}`}
              style={{ color: '#1976d2', textDecoration: 'underline' }}
              title="View oracle evaluation history"
              onClick={(e) => e.stopPropagation()}
            >
              {submission.verdiktaAggId.slice(0, 18)}...
            </Link>
            <button
              onClick={async (e) => {
                e.stopPropagation();
                const btn = e.currentTarget;
                const originalText = btn.textContent;
                try {
                  await navigator.clipboard.writeText(submission.verdiktaAggId);
                } catch (err) {
                  // Fallback for non-secure contexts
                  const textArea = document.createElement('textarea');
                  textArea.value = submission.verdiktaAggId;
                  textArea.style.position = 'fixed';
                  textArea.style.left = '-9999px';
                  document.body.appendChild(textArea);
                  textArea.select();
                  document.execCommand('copy');
                  document.body.removeChild(textArea);
                }
                btn.textContent = '✓';
                btn.style.backgroundColor = '#c8e6c9';
                setTimeout(() => {
                  btn.textContent = originalText;
                  btn.style.backgroundColor = '#e3f2fd';
                }, 1500);
              }}
              style={{
                marginLeft: '0.5rem',
                padding: '0.1rem 0.3rem',
                fontSize: '0.7rem',
                cursor: 'pointer',
                backgroundColor: '#e3f2fd',
                border: '1px solid #90caf9',
                borderRadius: '3px'
              }}
              title="Copy full Verdikta Agg ID"
            >
              📋
            </button>
          </div>
        )}
      </div>

      {/* Download / Preview — visible to the bounty creator always, and to
          anyone when the creator has enabled publicSubmissions. CIDs are
          public on-chain regardless; this just surfaces convenient buttons.
          No wallet is required for public submissions: walletState.address is
          passed as-is (undefined when disconnected), which the server treats
          as public access, and the work product is an unencrypted ZIP on IPFS. */}
      {submission.hunterCid && (isCreator || job?.publicSubmissions) && (
        <div style={{ marginTop: '0.75rem', display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
          {onPreview && (
            <button
              onClick={() => onPreview(submission.submissionId)}
              disabled={isPreviewing}
              className="btn btn-outline-secondary btn-sm"
              style={{ fontSize: '0.85rem', padding: '0.4rem 0.8rem', display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}
              title="Preview inline (text/markdown/json/csv)"
            >
              {isPreviewing
                ? <><Loader2 size={12} className="spin" /> Preview</>
                : <><Eye size={12} /> Preview</>}
            </button>
          )}
          <button
            onClick={async () => {
              try {
                const result = await downloadSubmissionSigned(jobId, submission.submissionId, walletState.address, toast);
                if (result?.downloadUrls?.primary) {
                  window.open(result.downloadUrls.primary, '_blank', 'noopener,noreferrer');
                } else {
                  window.open(`https://gateway.pinata.cloud/ipfs/${submission.hunterCid}`, '_blank', 'noopener,noreferrer');
                }
              } catch (err) {
                console.error('Download failed:', err);
                window.open(`https://gateway.pinata.cloud/ipfs/${submission.hunterCid}`, '_blank', 'noopener,noreferrer');
              }
            }}
            className="btn btn-secondary btn-sm"
            style={{ fontSize: '0.85rem', padding: '0.4rem 0.8rem', display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}
            title="Download the submitted work product"
          >
            <Download size={12} /> Download
          </button>
        </div>
      )}

      {/* NEW: Evaluation ready indicator */}
      {hasEvalReady && (() => {
        const score = evaluationResult.scores.acceptance;
        const passed = evalPassed;
        return (
          <div style={{
            marginTop: '0.75rem',
            padding: '0.75rem',
            backgroundColor: passed ? '#c8e6c9' : '#fff3e0',
            border: `1px solid ${passed ? '#81c784' : '#ffcc80'}`,
            borderRadius: '4px',
            textAlign: 'center'
          }}>
            <div style={{ fontSize: '1rem', color: passed ? '#2e7d32' : '#b57c00', fontWeight: 'bold', marginBottom: '0.25rem' }}>
              AI Evaluation Complete — {verdictLabel}
            </div>
            <div style={{ fontSize: '0.9rem', color: passed ? '#388e3c' : '#c68200' }}>
              Aggregate score: {score.toFixed(1)}%. The verdict counts the arbiters that scored {threshold}% or more
              {roundState?.passCount != null ? ` (${roundState.passCount} did)` : ''}, not this average.
            </div>
          </div>
        );
      })()}

      {/* Waiting for evaluation indicator */}
      {isPending && !isPendingCreatorApproval && !hasEvalReady && !isPolling && (
        <div style={{
          marginTop: '0.75rem',
          padding: '0.75rem',
          backgroundColor: '#fff3e0',
          border: '1px solid #ffcc80',
          borderRadius: '4px',
          textAlign: 'center'
        }}>
          <div style={{ fontSize: '0.9rem', color: '#e65100', fontWeight: 'bold' }}>
            ⏳ Waiting for AI evaluation...
          </div>
          <div style={{ fontSize: '0.8rem', color: '#888', marginTop: '0.25rem' }}>
            {ageMinutes.toFixed(1)} min elapsed • Auto-refreshing every 20s
          </div>
        </div>
      )}

      {/* Polling indicator */}
      {isPolling && pollingState && (
        <div style={{
          marginTop: '0.75rem',
          padding: '0.75rem',
          backgroundColor: '#e3f2fd',
          border: '1px solid #90caf9',
          borderRadius: '4px',
          textAlign: 'center'
        }}>
          <div className="spinner" style={{
            margin: '0 auto 0.5rem',
            width: '20px',
            height: '20px',
            border: '2px solid #90caf9',
            borderTop: '2px solid #1976d2',
            borderRadius: '50%',
            animation: 'spin 1s linear infinite'
          }} />
          <div style={{ fontSize: '0.9rem', color: '#1565c0', fontWeight: 'bold' }}>
            🔄 Checking for results...
          </div>
          <div style={{ fontSize: '0.8rem', color: '#666', marginTop: '0.25rem' }}>
            Attempt {pollingState.attempts}/{pollingState.maxAttempts}
          </div>
        </div>
      )}

      {/* Message for Prepared submissions - not on-chain yet */}
      {isPrepared && (
        <div style={{
          marginTop: '0.75rem',
          padding: '0.75rem',
          backgroundColor: '#fff3e0',
          border: '1px solid #ffcc80',
          borderRadius: '4px',
          textAlign: 'center'
        }}>
          <div style={{ fontSize: '0.9rem', color: '#e65100', fontWeight: 'bold', marginBottom: '0.25rem' }}>
            📋 Submission Prepared (Not Started)
          </div>
          <div style={{ fontSize: '0.85rem', color: '#bf360c', marginBottom: '0.5rem' }}>
            This submission has not been started on-chain yet.
          </div>
          <div style={{ display: 'flex', gap: '0.5rem', justifyContent: 'center', flexWrap: 'wrap' }}>
            {walletState.isConnected && (
              <button
                onClick={() => onStart(submission.submissionId)}
                disabled={isStarting || disableActions}
                className="btn btn-primary btn-sm"
                style={{ fontSize: '0.85rem', padding: '0.4rem 0.8rem', display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}
              >
                {isStarting ? <><Loader2 size={14} className="spin" /> Starting...</> : <><Play size={14} /> Start Evaluation</>}
              </button>
            )}
            <button
              onClick={() => onRefresh(submission.submissionId)}
              disabled={isRefreshing || disableActions}
              className="btn btn-outline-primary btn-sm"
              style={{ fontSize: '0.85rem', padding: '0.4rem 0.8rem' }}
            >
              {isRefreshing ? '⏳ Checking...' : '🔄 Refresh Status'}
            </button>
            <button
              onClick={() => onCancel(submission.submissionId)}
              disabled={isCanceling || disableActions}
              className="btn btn-outline-danger btn-sm"
              style={{ fontSize: '0.85rem', padding: '0.4rem 0.8rem' }}
            >
              {isCanceling ? '⏳ Cancelling...' : '❌ Cancel Submission'}
            </button>
          </div>
        </div>
      )}

      {/* Creator Approval Window */}
      {isPendingCreatorApproval && !bountyTerminal && (
        <div style={{
          marginTop: '0.75rem',
          padding: '0.75rem',
          backgroundColor: creatorWindowOpen ? '#e3f2fd' : '#fff3e0',
          border: `1px solid ${creatorWindowOpen ? '#90caf9' : '#ffcc80'}`,
          borderRadius: '4px',
          textAlign: 'center'
        }}>
          {creatorWindowOpen ? (
            <>
              <div style={{ fontSize: '0.9rem', color: '#1565c0', fontWeight: 'bold', marginBottom: '0.25rem' }}>
                <Clock size={14} style={{ verticalAlign: 'middle', marginRight: '0.25rem' }} />
                Awaiting Creator Approval
              </div>
              <div style={{ fontSize: '0.85rem', color: '#1976d2', marginBottom: '0.5rem' }}>
                Time remaining: <CreatorWindowCountdown windowEnd={creatorWindowEnd} onExpire={() => {}} />
              </div>
              {job?.creatorDeterminationPayment && job?.arbiterDeterminationPayment && (
                <div style={{ fontSize: '0.8rem', color: '#666', marginBottom: '0.5rem' }}>
                  Creator approval: {job.creatorDeterminationPayment} ETH | Arbiter approval: {job.arbiterDeterminationPayment} ETH
                </div>
              )}
              {isCreator && submission.hunterCid && (
                <button
                  onClick={async () => {
                    try {
                      const result = await downloadSubmissionSigned(jobId, submission.submissionId, walletState.address, toast);
                      if (result?.downloadUrls?.primary) {
                        window.open(result.downloadUrls.primary, '_blank', 'noopener,noreferrer');
                      } else {
                        window.open(`https://gateway.pinata.cloud/ipfs/${submission.hunterCid}`, '_blank', 'noopener,noreferrer');
                      }
                    } catch (err) {
                      console.error('Download failed:', err);
                      window.open(`https://gateway.pinata.cloud/ipfs/${submission.hunterCid}`, '_blank', 'noopener,noreferrer');
                    }
                  }}
                  className="btn btn-secondary"
                  style={{ fontSize: '0.95rem', padding: '0.6rem 1rem', fontWeight: 'normal', width: '100%', marginBottom: '0.5rem', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: '0.4rem' }}
                  title="Download the submitted work product before approving"
                >
                  <FileText size={14} /> Download Work Product (review before approving)
                </button>
              )}
              {isCreator ? (
                <button
                  onClick={() => onCreatorApprove(submission.submissionId)}
                  disabled={isApproving || disableActions}
                  className="btn btn-success"
                  style={{ fontSize: '1rem', padding: '0.75rem 1rem', fontWeight: 'bold', width: '100%' }}
                >
                  {isApproving
                    ? <><Loader2 size={14} className="spin" /> Approving...</>
                    : <><Check size={14} /> Approve Submission ({job?.creatorDeterminationPayment || '?'} ETH)</>}
                </button>
              ) : (
                <div style={{ fontSize: '0.85rem', color: '#888' }}>
                  Only the bounty creator can approve during this window.
                </div>
              )}
            </>
          ) : creatorWindowExpired ? (
            <>
              <div style={{ fontSize: '0.9rem', color: '#e65100', fontWeight: 'bold', marginBottom: '0.25rem' }}>
                Creator Approval Window Expired
              </div>
              <div style={{ fontSize: '0.85rem', color: '#bf360c', marginBottom: '0.5rem' }}>
                The creator did not approve within the window. This submission can now proceed to AI evaluation.
              </div>
              {walletState.isConnected && (
                <button
                  onClick={() => onStart(submission.submissionId)}
                  disabled={isStarting || disableActions}
                  className="btn btn-primary"
                  style={{ fontSize: '1rem', padding: '0.75rem 1rem', fontWeight: 'bold', width: '100%' }}
                >
                  {isStarting
                    ? <><Loader2 size={14} className="spin" /> Starting...</>
                    : <><Play size={14} /> Start AI Evaluation</>}
                </button>
              )}
            </>
          ) : (
            <div style={{ fontSize: '0.85rem', color: '#888' }}>
              Pending creator review...
            </div>
          )}
        </div>
      )}

      {/* Stale submission notice when bounty is already closed/awarded */}
      {bountyTerminal && !actionsLocked && (
        <div style={{
          marginTop: '0.75rem',
          padding: '0.5rem',
          backgroundColor: '#fff3e0',
          border: '1px solid #ffcc80',
          borderRadius: '4px',
          fontSize: '0.85rem',
          color: '#6d4c00'
        }}>
          The bounty has already been {bountyStatus === 'AWARDED' ? 'awarded' : 'closed'}, so this submission
          cannot win it. Its evaluation is still open on-chain and holds the hunter&rsquo;s bond and unspent
          oracle prepay: finish it with the steps below to get them back. Anyone may send these steps.
        </div>
      )}
      {isPending && actionsLocked && (
        <div style={{
          marginTop: '0.75rem',
          padding: '0.5rem',
          backgroundColor: '#f5f5f5',
          border: '1px solid #e0e0e0',
          borderRadius: '4px',
          fontSize: '0.85rem',
          color: '#666'
        }}>
          This submission was never resolved. The bounty has already been {bountyStatus === 'AWARDED' ? 'awarded' : 'closed'}.
        </div>
      )}

      {/* Action buttons for pending submissions (hidden on a closed/awarded bounty once the submission is resolved on chain) */}
      {isPending && !isPendingCreatorApproval && !actionsLocked && walletState.isConnected && !isPolling && (
        <div style={{ marginTop: '0.75rem', display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>

          {/* Show Finalize ONLY if on-chain and (evaluation is ready OR timeout not yet available) */}
          {canFinalize && (hasEvalReady || !canTimeout) && (
            <button
              onClick={() => onFinalize(submission.submissionId)}
              disabled={isFinalizing || disableActions}
              className={hasEvalReady ? "btn btn-success" : "btn btn-primary btn-sm"}
              style={{ 
                fontSize: hasEvalReady ? '1rem' : '0.85rem', 
                padding: hasEvalReady ? '0.75rem 1rem' : '0.4rem 0.8rem', 
                width: '100%',
                fontWeight: hasEvalReady ? 'bold' : 'normal'
              }}
            >
              {isFinalizing
                ? '⏳ Processing transaction...'
                : hasEvalReady
                  ? (evalPassed
                      ? '🎉 Claim Bounty & Update Status'
                      : 'Finalize & Update Status')
                  : '✅ Finalize Submission (check results)'}
            </button>
          )}

          {/* Deferred oracle-prepay refund: the resolving tx could not recover it; retry here */}
          {isOnChain && submission.refundDeferred && (
            <>
              <div style={{
                fontSize: '0.8rem', color: '#e65100', padding: '0.5rem',
                backgroundColor: '#fff3e0', borderRadius: '4px', marginBottom: '0.25rem'
              }}>
                ⚠️ The unspent oracle prepay for this submission could not be recovered when it was
                resolved (the aggregator withdrawal failed). It is still recoverable — retry below.
              </div>
              <button
                onClick={() => onRecoverRefund && onRecoverRefund(submission.submissionId)}
                disabled={!onRecoverRefund || (recoveringSubmissions && recoveringSubmissions.has(submission.submissionId)) || disableActions}
                className="btn btn-warning"
                style={{ fontSize: '1rem', padding: '0.75rem 1rem', width: '100%', fontWeight: 'bold' }}
              >
                {recoveringSubmissions && recoveringSubmissions.has(submission.submissionId)
                  ? '⏳ Recovering prepay...'
                  : '♻️ Recover oracle prepay'}
              </button>
            </>
          )}

        </div>
      )}

      {/* v2 round: timeline, Q-of-N outcome, bond, re-run window and the step that moves it on */}
      {showRoundPanel && (
        <RoundPanel
          submission={submission}
          roundState={roundState}
          job={job}
          walletState={walletState}
          onRoundAction={onRoundAction}
          busy={isFailing}
          disableActions={disableActions}
          threshold={threshold}
        />
      )}

      {/* Claim/Finalize button for submissions awaiting on-chain finalization (kept on a finished bounty while unresolved on chain) */}
      {needsFinalization && !actionsLocked && walletState.isConnected && (
        <div style={{ marginTop: '0.75rem', display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
          <div style={{
            padding: '0.75rem',
            backgroundColor: isAcceptedPendingClaim ? '#e8f5e9' : '#fff3e0',
            border: `1px solid ${isAcceptedPendingClaim ? '#81c784' : '#ffcc80'}`,
            borderRadius: '4px',
            textAlign: 'center',
            fontSize: '0.9rem',
            color: isAcceptedPendingClaim ? '#2e7d32' : '#e65100',
            fontWeight: 'bold'
          }}>
            {isAcceptedPendingClaim
              ? '🎉 This submission passed! Claim your bounty below.'
              : isSoftFailPending
                ? 'Soft fail: fewer arbiters than the quota scored it at the threshold. Finalize to record it — the bond stays held and a 2-hour re-run window opens.'
                : 'Evaluation complete. Finalize to update on-chain status and refund the unspent ETH prepay (a hard fail forfeits the hunter bond to the creator).'}
          </div>
          <button
            onClick={() => onFinalize(submission.submissionId)}
            disabled={isFinalizing || disableActions}
            className={isAcceptedPendingClaim ? "btn btn-success" : "btn btn-primary"}
            style={{
              fontSize: '1rem',
              padding: '0.75rem 1rem',
              width: '100%',
              fontWeight: 'bold'
            }}
          >
            {isFinalizing
              ? '⏳ Processing transaction...'
              : isAcceptedPendingClaim
                ? '🎉 Claim Bounty & Update Status'
                : 'Finalize & Update Status'}
          </button>
        </div>
      )}

      {/* Passed, but an earlier submission won the bounty (on-chain PassedUnpaid) */}
      {isPassedUnpaid && (
        <div style={{
          marginTop: '0.75rem',
          padding: '0.5rem',
          backgroundColor: '#fff3e0',
          border: '1px solid #ffcc80',
          borderRadius: '4px',
          textAlign: 'center',
          fontSize: '0.85rem',
          color: '#8a4b00'
        }}>
          Passed the threshold, but did not win:{' '}
          {winningSubmissionId != null
            ? `submission #${winningSubmissionId} came earlier in line and won the bounty.`
            : 'an earlier submission won the bounty.'}{' '}
          Payout priority goes by submission order, not score, so no payout was made for this submission.
        </div>
      )}

      {/* Success message for fully finalized approved submissions */}
      {isApproved && !needsFinalization && !isPassedUnpaid && (
        <div style={{
          marginTop: '0.75rem',
          padding: '0.5rem',
          backgroundColor: '#e8f5e9',
          border: '1px solid #81c784',
          borderRadius: '4px',
          textAlign: 'center',
          fontSize: '0.85rem',
          color: '#2e7d32'
        }}>
          {isPaidWinner
            ? (acceptedByCreator
              ? '🏆 Accepted by the bounty creator. This submission won the bounty.'
              : '🏆 This submission passed the evaluation threshold and won the bounty.')
            : acceptedByCreator
              ? '🎉 This submission was accepted by the bounty creator!'
              : '🎉 This submission passed the evaluation threshold!'}
        </div>
      )}

      {/* Justification Display - Show for finalized submissions with justification CIDs */}
      {(() => {
        // Validate and normalize justification CIDs for finalized submissions
        const hasValidCids = !isPending && submission.justificationCids && (
          Array.isArray(submission.justificationCids) 
            ? submission.justificationCids.length > 0
            : typeof submission.justificationCids === 'string'
        );
        
        if (hasValidCids) {
          return (
            <JustificationDisplay
              justificationCids={submission.justificationCids}
              passed={isApproved}
              score={submission.score ?? submission.acceptance}
              threshold={threshold}
              juryNodes={juryNodes}
            />
          );
        }
        return null;
      })()}

      {/* Justification Display - Show for pending submissions with evaluation ready */}
      {(() => {
        // Validate and normalize justification CIDs for pending evaluations
        const hasValidCids = isPending && hasEvalReady && evaluationResult.justificationCids && (
          Array.isArray(evaluationResult.justificationCids)
            ? evaluationResult.justificationCids.length > 0
            : typeof evaluationResult.justificationCids === 'string'
        );
        
        if (hasValidCids) {
          return (
            <JustificationDisplay
              justificationCids={evaluationResult.justificationCids}
              passed={evalPassed}
              score={evaluationResult.scores.acceptance}
              threshold={threshold}
              juryNodes={juryNodes}
            />
          );
        }
        return null;
      })()}
    </div>
  );
}

export default BountyDetails;


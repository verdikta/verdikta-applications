/**
 * What an AWAITING_RERUN submission needs, in plain words, for the API responses that report
 * the status.
 *
 * AWAITING_RERUN reads like "a re-run is in progress". It is not: nothing re-runs by itself.
 * The hunter or the bond funder must start the next round (rerunSubmission) before
 * rerunDeadline, or the submission fails as RERUN_EXPIRED once anyone expires it. A client
 * that only polls the status sees the name and the deadline, so the response says what to do
 * (testnet bounty 23, 2026-12-15: a soft fail was left to expire by a client waiting for it).
 */

/**
 * @param {object} p
 * @param {number|string} p.jobId          the API job id, for the endpoint paths
 * @param {number|string} p.submissionId
 * @param {number|null}   p.rerunDeadline  unix seconds: the last second a re-run may start
 * @param {number}       [p.nowSeconds]
 * @returns {{ automatic: false, rerunDeadline: number|null, rerunDeadlineISO: string|null,
 *             secondsRemaining: number|null, windowOpen: boolean, nextStep: string }}
 */
function rerunNotice({ jobId, submissionId, rerunDeadline, nowSeconds = Math.floor(Date.now() / 1000) }) {
  const deadline = Number(rerunDeadline);
  const known = Number.isFinite(deadline) && deadline > 0;
  const base = `/api/jobs/${jobId}/submissions/${submissionId}`;
  const windowOpen = !known || nowSeconds <= deadline;
  const iso = known ? new Date(deadline * 1000).toISOString() : null;
  const nextStep = windowOpen
    ? 'No re-run is in progress and none starts by itself. The hunter or the bond funder must start it: ' +
      `POST ${base}/rerun and send the returned transaction with one round's prepay (requiredPrepay, live in ` +
      `GET /api/jobs/${jobId}/onchain-status)${known ? ` by ${iso}` : ' before rerunDeadline'}. ` +
      'If nobody does, the submission fails with failureReason RERUN_EXPIRED (the bond is returned).'
    : `The re-run window closed at ${iso} and no re-run was started. Anyone may POST ${base}/expire-rerun: ` +
      'the submission then fails with failureReason RERUN_EXPIRED (the bond is returned).';
  return {
    automatic: false,
    rerunDeadline: known ? deadline : null,
    rerunDeadlineISO: iso,
    secondsRemaining: known ? Math.max(0, deadline - nowSeconds) : null,
    windowOpen,
    nextStep
  };
}

module.exports = { rerunNotice };

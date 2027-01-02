/**
 * The text a hunter signs to cancel a prepared submission. It must match, line for line,
 * buildCancelSubmissionMessage in server/utils/messageAuth.js (tests/unit/cancelSubmissionMessage.test.js).
 */
export function cancelSubmissionMessage({ bountyId, submissionId, chainId, escrow, timestamp }) {
  return [
    'Verdikta Bounty: cancel prepared submission',
    `Bounty ID: ${bountyId}`,
    `Submission ID: ${submissionId}`,
    `Chain ID: ${chainId}`,
    `Escrow: ${escrow}`,
    `Timestamp: ${timestamp}`,
  ].join('\n');
}

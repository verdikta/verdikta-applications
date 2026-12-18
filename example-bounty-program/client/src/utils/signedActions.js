/**
 * The two messages a bounty creator signs for the bounty API (server/utils/messageAuth.js), and the
 * check this client makes before it asks a wallet to sign text the SERVER wrote.
 *
 * Both are bound to one deployment by a `Chain ID:` and an `Escrow:` line (review 2026-12-09): a
 * signature for bounty N here is not one for bounty N of another network or escrow.
 *
 * Pure functions (no React, no ethers): the unit tests import this file in Node.
 */

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/** The binding lines, or none when this build does not know its escrow (the server still takes the unbound form). */
export function bindingLines({ chainId, escrow } = {}) {
  const id = Number(chainId);
  return Number.isInteger(id) && id > 0 && typeof escrow === 'string' && ADDRESS.test(escrow)
    ? [`Chain ID: ${id}`, `Escrow: ${escrow}`]
    : [];
}

/** "Verdikta Bounty: set public submissions", in the server's line order. */
export function publicSubmissionsMessage({ bountyId, value, chainId, escrow, timestamp }) {
  return [
    'Verdikta Bounty: set public submissions',
    `Bounty ID: ${bountyId}`,
    `Public: ${value ? 'true' : 'false'}`,
    ...bindingLines({ chainId, escrow }),
    `Timestamp: ${timestamp}`,
  ].join('\n');
}

export const RETRIEVAL_HEADER = 'Verdikta Bounty: mark submission retrieved';

/**
 * Whether `message` (from GET …/download/sign-payload) is exactly a retrieval message for this
 * submission on this deployment, and nothing else. The wallet is asked to sign only then: a server
 * (or anything answering in its place) cannot have this page sign other text.
 * @returns {string|null} null when it is; otherwise why not
 */
export function retrievalMessageProblem(message, { bountyId, submissionId, chainId, escrow, now = Date.now() } = {}) {
  if (typeof message !== 'string' || message.length > 600) return 'not a message';
  const lines = message.split('\n');
  if (lines.length !== 6) return 'unexpected lines';
  const m = /^Timestamp: (\S+)$/.exec(lines[5]);
  const ts = m ? Date.parse(m[1]) : NaN;
  if (!Number.isFinite(ts) || Math.abs(now - ts) > 10 * 60 * 1000) return 'stale or missing timestamp';
  const expected = [
    RETRIEVAL_HEADER,
    `Bounty ID: ${Number(bountyId)}`,
    `Submission ID: ${Number(submissionId)}`,
    `Chain ID: ${Number(chainId)}`,
  ];
  for (let i = 0; i < expected.length; i += 1) if (lines[i] !== expected[i]) return `line ${i + 1} is not this submission's`;
  const e = /^Escrow: (0x[0-9a-fA-F]{40})$/.exec(lines[4]);
  if (!e) return 'no escrow line';
  if (typeof escrow === 'string' && ADDRESS.test(escrow) && e[1].toLowerCase() !== escrow.toLowerCase()) return 'another escrow';
  return null;
}

/**
 * A creator's download. The files open either way (the CIDs are public); what the signature adds is
 * the RECORD of the retrieval, which starts the archive's 7-day countdown. `posterAddress` alone no
 * longer starts it, since anyone can type an address.
 *
 * One unsigned call first: it returns the URLs and says whether a retrieval is already on record.
 * Only the creator's first download asks the wallet for a signature. A declined or failed signature
 * is not an error: the unsigned answer is returned with `retrievalRecorded: false`.
 *
 * @param {object} o
 * @param {object} o.api            `{ getSubmissionDownload, getRetrievalSignPayload }`
 * @param {(message: string) => Promise<string>} [o.signMessage]  absent: never signs
 * @param {{chainId: number, escrow: string|null}} o.deployment
 * @returns {Promise<object>} the /download response, plus `retrievalNote` (a sentence, or null)
 */
export async function downloadSubmission({ api, jobId, submissionId, address, signMessage, deployment = {} }) {
  const first = await api.getSubmissionDownload(jobId, submissionId, address);
  const alreadyRecorded = first?.submission?.retrievedByPoster === true || first?.retrievalRecorded === true;
  if (first?.accessMode !== 'creator' || alreadyRecorded || !address || typeof signMessage !== 'function') {
    return { ...first, retrievalNote: null };
  }
  const unrecorded = (why) => ({
    ...first,
    retrievalRecorded: false,
    retrievalNote: `The download opened, but the retrieval was not recorded (${why}), so the archive keeps its current expiry.`,
  });
  let payload;
  try {
    payload = await api.getRetrievalSignPayload(jobId, submissionId);
  } catch {
    return unrecorded('the server gave no message to sign');
  }
  if (String(payload?.creator || '').toLowerCase() !== String(address).toLowerCase()) return unrecorded('this wallet is not the creator on record');
  const problem = retrievalMessageProblem(payload?.message, { bountyId: jobId, submissionId, chainId: deployment.chainId, escrow: deployment.escrow });
  if (problem) return unrecorded(`the message to sign was not the expected one: ${problem}`);
  let signature;
  try {
    signature = await signMessage(payload.message);
  } catch {
    return unrecorded('the signature was declined');
  }
  try {
    const signed = await api.getSubmissionDownload(jobId, submissionId, address, { message: payload.message, signature });
    if (signed?.retrievalRecorded) return { ...signed, retrievalNote: 'Retrieval recorded: the archive expires 7 days from now.' };
    return { ...signed, retrievalNote: `The retrieval was not recorded${signed?.retrievalError ? ` (${String(signed.retrievalError).slice(0, 200)})` : ''}; the archive keeps its current expiry.` };
  } catch {
    return unrecorded('the server did not accept the signature');
  }
}

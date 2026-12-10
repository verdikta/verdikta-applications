/**
 * Signed-message auth for creator-only off-chain mutations.
 *
 * The canonical message is a plain-text block the wallet signs via
 * personal_sign (ethers `signer.signMessage`). Format:
 *
 *   Verdikta Bounty: set public submissions
 *   Bounty ID: <numeric-jobId>
 *   Public: true|false
 *   Chain ID: <chain id>          (with Escrow: binds the signature to one deployment; see bindingLines)
 *   Escrow: <escrow address>
 *   Timestamp: <ISO-8601 UTC>
 *
 * The server checks the fields match the intended action, enforces a short
 * validity window to prevent replay of ancient signatures, then verifies the
 * signature against the bounty creator:
 *
 *   1. EOA creators: ethers.verifyMessage (ecrecover) must recover to the
 *      creator address. No RPC call is made.
 *   2. Smart-wallet creators (EIP-1271): a contract wallet has no private key,
 *      so no signature can ever recover to its address. When ecrecover does
 *      not match and the creator address has code, the server calls
 *      `creator.isValidSignature(hashMessage(message), signature)` through the
 *      configured RPC provider and accepts only the magic value 0x1626ba7e.
 *      A revert, a non-magic return, or an RPC failure is a rejection — never
 *      an acceptance and never a 500.
 *
 * ERC-6492 (undeployed counterfactual wallets) is intentionally not supported:
 * every bounty creator has already sent createBounty, so its wallet is deployed.
 */
const { ethers } = require('ethers');

const DEFAULT_MAX_AGE_MS = 5 * 60 * 1000;

// bytes4(keccak256("isValidSignature(bytes32,bytes)"))
const EIP1271_MAGIC_VALUE = '0x1626ba7e';
const EIP1271_ABI = ['function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)'];

let cachedProvider = null;
function getDefaultProvider() {
  if (cachedProvider) return cachedProvider;
  const { config } = require('../config');
  if (!config.rpcUrl) throw new Error('RPC provider not configured');
  cachedProvider = new ethers.JsonRpcProvider(config.rpcUrl);
  return cachedProvider;
}

/**
 * EIP-1271 check. Returns true only when the contract at `signer` returns the
 * magic value. Every failure mode (no code, revert, RPC error, malformed
 * return) yields false so the caller rejects — never throws.
 */
async function isValidContractSignature({ provider, signer, message, signature }) {
  try {
    const code = await provider.getCode(signer);
    if (!code || code === '0x') return false;
    const hash = ethers.hashMessage(message);
    const wallet = new ethers.Contract(signer, EIP1271_ABI, provider);
    const result = await wallet.isValidSignature(hash, signature);
    return typeof result === 'string' && result.toLowerCase() === EIP1271_MAGIC_VALUE;
  } catch (err) {
    return false;
  }
}

/**
 * Chain binding (review 2026-12-09): a signed action names the chain and the escrow it is for,
 *
 *   Chain ID: <decimal chain id>
 *   Escrow: <0x escrow address>
 *
 * after its own fields and before the Timestamp, so a signature made for bounty N of one
 * deployment (testnet, or an earlier escrow) is not valid for bounty N of another. The server
 * builds its sign payloads this way. The website still builds the older, unbound message itself,
 * so that form is accepted too until the client sends the bound one; set
 * REQUIRE_BOUND_SIGNATURES=true to refuse it.
 */
function bindingLines({ chainId, escrow } = {}) {
  return chainId != null && escrow ? [`Chain ID: ${Number(chainId)}`, `Escrow: ${String(escrow)}`] : [];
}

function parseFields(message, header) {
  const lines = String(message || '').split('\n').map(l => l.trim());
  if (lines[0] !== header) {
    throw new Error('Unrecognized message header');
  }
  const fields = {};
  for (const line of lines.slice(1)) {
    const idx = line.indexOf(':');
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim();
    // A field given twice is ambiguous about what was signed: refuse it.
    if (key in fields) throw new Error(`Message repeats the field "${key}"`);
    fields[key] = line.slice(idx + 1).trim();
  }
  return fields;
}

function parseBinding(fields) {
  const chainRaw = fields['Chain ID'];
  const escrowRaw = fields['Escrow'];
  if (chainRaw == null && escrowRaw == null) return { chainId: null, escrow: null };
  if (chainRaw == null || escrowRaw == null) throw new Error('Message must carry both Chain ID and Escrow, or neither');
  if (!/^\d{1,20}$/.test(chainRaw)) throw new Error('Invalid Chain ID');
  if (!ethers.isAddress(escrowRaw)) throw new Error('Invalid Escrow address');
  return { chainId: Number(chainRaw), escrow: escrowRaw.toLowerCase() };
}

function requireBoundSignatures() {
  return String(process.env.REQUIRE_BOUND_SIGNATURES || '').toLowerCase() === 'true';
}

/** The chain id and escrow this server signs for (config), or nulls when not configured. */
function serverBinding() {
  try {
    const { config } = require('../config');
    return { chainId: config.chainId ?? null, escrow: config.bountyEscrowAddress || null };
  } catch {
    return { chainId: null, escrow: null };
  }
}

/** Throws unless the message's binding (when it has one) is this deployment's. */
function checkBinding(parsed, { expectedChainId, expectedEscrow, requireBinding = requireBoundSignatures() } = {}) {
  if (parsed.chainId == null) {
    if (requireBinding) throw new Error('Message must name the Chain ID and Escrow it is for; request a fresh sign payload');
    return;
  }
  if (expectedChainId != null && Number(parsed.chainId) !== Number(expectedChainId)) {
    throw new Error('Message Chain ID is not this network\'s');
  }
  if (expectedEscrow && parsed.escrow !== String(expectedEscrow).toLowerCase()) {
    throw new Error('Message Escrow is not this deployment\'s');
  }
}

function checkAge(timestampMs, maxAgeMs) {
  const age = Date.now() - timestampMs;
  if (age < -60_000 || age > maxAgeMs) {
    throw new Error('Signature expired or from the future; request a fresh one');
  }
}

/**
 * Was `message` signed by `expectedSigner`? ecrecover first (EOA, no RPC), then EIP-1271 on the
 * signer's contract. Throws when it was not.
 */
async function assertSignedBy({ message, signature, expectedSigner, provider }) {
  const expected = String(expectedSigner || '').toLowerCase();
  if (!ethers.isAddress(expected)) {
    throw new Error('Expected signer is not a valid address');
  }

  // 1. EOA path: ecrecover. A smart-wallet signature is not a 65-byte ECDSA
  //    signature (or recovers to some unrelated address), so a recovery error
  //    here is not fatal — it just means we fall through to EIP-1271.
  let recovered = null;
  let recoverError = null;
  try {
    recovered = ethers.verifyMessage(message, signature);
  } catch (err) {
    recoverError = err;
  }
  if (recovered && recovered.toLowerCase() === expected) {
    return;
  }

  // 2. Smart-wallet path: EIP-1271 isValidSignature on the creator contract.
  let rpc = provider;
  if (!rpc) {
    try {
      rpc = getDefaultProvider();
    } catch (err) {
      throw new Error('Signature does not match expected signer (smart-wallet check unavailable: RPC provider not configured)');
    }
  }
  const contractOk = await isValidContractSignature({
    provider: rpc,
    signer: expected,
    message,
    signature,
  });
  if (contractOk) {
    return;
  }

  if (recoverError && !recovered) {
    throw new Error(`Signature verification failed: ${recoverError.message}`);
  }
  throw new Error('Signature does not match expected signer');
}

const PUBLIC_SUBMISSIONS_HEADER = 'Verdikta Bounty: set public submissions';

/** `chainId` and `escrow` (both, or neither for the older unbound form) bind the message to a deployment. */
function buildPublicSubmissionsMessage({ bountyId, publicSubmissions, timestamp, chainId, escrow }) {
  const ts = timestamp || new Date().toISOString();
  return [
    PUBLIC_SUBMISSIONS_HEADER,
    `Bounty ID: ${bountyId}`,
    `Public: ${publicSubmissions ? 'true' : 'false'}`,
    ...bindingLines({ chainId, escrow }),
    `Timestamp: ${ts}`,
  ].join('\n');
}

function parsePublicSubmissionsMessage(message) {
  const fields = parseFields(message, PUBLIC_SUBMISSIONS_HEADER);
  const bountyIdRaw = fields['Bounty ID'];
  const publicRaw   = fields['Public'];
  const tsRaw       = fields['Timestamp'];
  if (bountyIdRaw == null || publicRaw == null || tsRaw == null) {
    throw new Error('Message missing required fields');
  }
  const bountyId = Number(bountyIdRaw);
  if (!Number.isInteger(bountyId) || bountyId < 0) {
    throw new Error('Invalid Bounty ID');
  }
  if (publicRaw !== 'true' && publicRaw !== 'false') {
    throw new Error('Invalid Public value');
  }
  const timestampMs = Date.parse(tsRaw);
  if (!Number.isFinite(timestampMs)) {
    throw new Error('Invalid Timestamp');
  }
  return {
    bountyId,
    publicSubmissions: publicRaw === 'true',
    timestampMs,
    ...parseBinding(fields),
  };
}

/**
 * Verify a creator-signed publicSubmissions action. Async because smart-wallet
 * (EIP-1271) creators require an RPC call; every caller must await it.
 *
 * `provider` is injectable for tests; defaults to the server's configured RPC.
 * `expectedChainId` / `expectedEscrow`: what a bound message must name (see bindingLines).
 */
async function verifyPublicSubmissionsAction({
  message,
  signature,
  expectedSigner,
  expectedBountyId,
  expectedChainId,
  expectedEscrow,
  requireBinding,
  maxAgeMs = DEFAULT_MAX_AGE_MS,
  provider,
}) {
  const parsed = parsePublicSubmissionsMessage(message);

  if (Number(parsed.bountyId) !== Number(expectedBountyId)) {
    throw new Error('Message Bounty ID does not match path');
  }
  checkBinding(parsed, { expectedChainId, expectedEscrow, ...(requireBinding !== undefined ? { requireBinding } : {}) });
  checkAge(parsed.timestampMs, maxAgeMs);
  await assertSignedBy({ message, signature, expectedSigner, provider });
  return parsed;
}

/**
 * "I, the creator, have retrieved this submission": the signed action that starts the archive's
 * shortened (7-day) countdown. It used to start on an unsigned `posterAddress` query parameter,
 * which anyone can type (review 2026-12-09). Always bound to the chain and the escrow.
 *
 *   Verdikta Bounty: mark submission retrieved
 *   Bounty ID: <jobId>
 *   Submission ID: <submissionId>
 *   Chain ID: <chain id>
 *   Escrow: <escrow address>
 *   Timestamp: <ISO-8601 UTC>
 */
const RETRIEVAL_HEADER = 'Verdikta Bounty: mark submission retrieved';

function buildSubmissionMessage(header, { bountyId, submissionId, chainId, escrow, timestamp }) {
  return [
    header,
    `Bounty ID: ${bountyId}`,
    `Submission ID: ${submissionId}`,
    ...bindingLines({ chainId, escrow }),
    `Timestamp: ${timestamp || new Date().toISOString()}`,
  ].join('\n');
}

function buildRetrievalMessage(o) { return buildSubmissionMessage(RETRIEVAL_HEADER, o); }

async function verifySubmissionAction(header, {
  message, signature, expectedSigner, expectedBountyId, expectedSubmissionId, expectedChainId, expectedEscrow,
  maxAgeMs = DEFAULT_MAX_AGE_MS, provider,
}) {
  const fields = parseFields(message, header);
  const bountyId = Number(fields['Bounty ID']);
  const submissionId = Number(fields['Submission ID']);
  const timestampMs = Date.parse(fields['Timestamp']);
  if (!Number.isInteger(bountyId) || bountyId < 0 || !Number.isInteger(submissionId) || submissionId < 0 || !Number.isFinite(timestampMs)) {
    throw new Error('Message missing required fields');
  }
  if (bountyId !== Number(expectedBountyId) || submissionId !== Number(expectedSubmissionId)) {
    throw new Error('Message does not name this submission');
  }
  const parsed = { bountyId, submissionId, timestampMs, ...parseBinding(fields) };
  checkBinding(parsed, { expectedChainId, expectedEscrow, requireBinding: true });
  checkAge(timestampMs, maxAgeMs);
  await assertSignedBy({ message, signature, expectedSigner, provider });
  return parsed;
}

function verifyRetrievalAction(o) { return verifySubmissionAction(RETRIEVAL_HEADER, o); }

/**
 * "I, the hunter, cancel my prepared submission": removes the server's record of a submission
 * that was never started (DELETE /api/jobs/:jobId/submissions/:submissionId). The route took no
 * proof of who asked (review 2026-12-09, second pass). Same fields as the retrieval message,
 * always bound to the chain and the escrow, signed by the record's hunter.
 *
 *   Verdikta Bounty: cancel prepared submission
 *   Bounty ID: <jobId>
 *   Submission ID: <submissionId>
 *   Chain ID: <chain id>
 *   Escrow: <escrow address>
 *   Timestamp: <ISO-8601 UTC>
 */
const CANCEL_SUBMISSION_HEADER = 'Verdikta Bounty: cancel prepared submission';
function buildCancelSubmissionMessage(o) { return buildSubmissionMessage(CANCEL_SUBMISSION_HEADER, o); }
function verifyCancelSubmissionAction(o) { return verifySubmissionAction(CANCEL_SUBMISSION_HEADER, o); }

module.exports = {
  buildCancelSubmissionMessage,
  verifyCancelSubmissionAction,
  buildPublicSubmissionsMessage,
  parsePublicSubmissionsMessage,
  verifyPublicSubmissionsAction,
  buildRetrievalMessage,
  verifyRetrievalAction,
  serverBinding,
  isValidContractSignature,
  EIP1271_MAGIC_VALUE,
};

// The arguments of StakeAttestation.list(params, listingCid, disputeCid, knownIssueIds) for a
// listing, from its code_review.json (design §13.1-§13.2; decision D8 for the bounds), in the JSON
// the maker's wallet passes to ethers as it is: uint256 and uint64 values as decimal strings,
// bytes32 and addresses as 0x hex, enums and windows (uint8, uint32) as numbers.
//
// The contract trusts only what it stores, so everything here comes from the archive's own files:
// the disclosure key is the 32 bytes common's parseDisclosureKey decodes from the spec's age
// recipient, the known-issue ids are known_issues.json's, the awards are common's awardsToWei.
// The bounds below are the contract's (onchain/contracts/StakeAttestation.sol); the chain tests
// compare them with the deployed constants.
import { AbiCoder, getAddress, keccak256 } from 'ethers';

import { LISTING_CLASSES, listingOracleOf } from '@verdikta/stake-attestation-shared/class-presets';

import { codeReview } from '../common.js';

export const LIST_LIMITS = Object.freeze({
  MAX_FIX_WINDOW: 90 * 86400,
  MIN_DISPUTE_WINDOW: 24 * 3600,
  MIN_REVEAL_WINDOW: 72 * 3600,
  MAX_WINDOW: 90 * 86400,
  MAX_KNOWN_ISSUES: 256,
  MAX_ALLOWLIST: 64,
  MAX_REPO_LENGTH: 512,
});

export const UINT256_MAX = (1n << 256n) - 1n;
// StakeAttestation._isValidRepo: "https://", then printable non-space ASCII, at most MAX_REPO_LENGTH bytes.
const CONTRACT_REPO = /^https:\/\/[\x21-\x7e]+$/;

/** StakeAttestation.ArtifactKind and Outcome, in declaration order. */
const ARTIFACT_KIND = Object.freeze({ repo: 0, contract: 1 });
const OUTCOME_OF_CLASS = Object.freeze(Object.fromEntries(codeReview.SEVERITY_CLASSES.map((c, i) => [c, codeReview.FIRST_SEVERITY_OUTCOME_INDEX + i])));
const coder = AbiCoder.defaultAbiCoder();

/** The bytes32 the contract stores for an age recipient: the X25519 key it encodes. */
export function disclosureKeyBytes32(recipient) {
  const bytes = Buffer.from(codeReview.parseDisclosureKey(recipient));
  if (bytes.length !== 32 || bytes.every((b) => b === 0)) throw new TypeError('the disclosure key does not decode to a usable 32-byte key');
  return `0x${bytes.toString('hex')}`;
}

/** A known_issues.json id ("sha256:<hex>") as the bytes32 list() takes. */
export function knownIssueIdBytes32(id) {
  return `0x${id.slice('sha256:'.length)}`;
}

/** The list() windows, in seconds, from the spec with common's defaults applied. */
export function listWindows(spec) {
  const eff = codeReview.effectiveStake(spec);
  return {
    fixWindow: eff.fixWindowDays * 86400,
    disputeWindow: eff.disputeWindowHours * 3600,
    disclosureGrace: eff.disclosureGraceHours * 3600,
    revealWindow: eff.revealWindowDays * 86400,
  };
}

/** StakeAttestation.Artifact for the spec. */
export function artifactOf(spec) {
  const a = spec.artifact ?? { kind: 'repo' };
  if (a.kind === 'contract') {
    return { kind: ARTIFACT_KIND.contract, repo: spec.repo, baseCommit: spec.baseCommit, chainId: String(a.chainId), addr: getAddress(a.address.toLowerCase()) };
  }
  return { kind: ARTIFACT_KIND.repo, repo: spec.repo, baseCommit: spec.baseCommit, chainId: '0', addr: '0x0000000000000000000000000000000000000000' };
}

/** StakeAttestation.artifactHashOf: the record key. */
export function artifactHashOf(artifact) {
  if (artifact.kind === ARTIFACT_KIND.repo) {
    return keccak256(coder.encode(['uint8', 'string', 'string'], [artifact.kind, artifact.repo, artifact.baseCommit]));
  }
  return keccak256(coder.encode(['uint8', 'string', 'string', 'uint64', 'address'], [artifact.kind, artifact.repo, artifact.baseCommit, artifact.chainId, artifact.addr]));
}

/**
 * What list() would refuse, or could not even encode, in a spec common accepts: decision D8's
 * windows, a repository URL the contract's _isValidRepo refuses (printable ASCII only, at most
 * 512 bytes), an amount beyond uint256, a declared value that is not whole dollars, a chain id
 * that is not a positive integer. The awards rules and the commit shape are common's schema and
 * validator already; the number of known issues and the allowlist are checked with the request
 * (request.js).
 * @returns {{ code: 'LIST_BOUNDS', path: string, detail: string }[]} paths in the spec
 */
export function listIssues(spec) {
  const issues = [];
  const issue = (path, detail) => issues.push({ code: 'LIST_BOUNDS', path, detail });
  const w = listWindows(spec);
  const days = (s) => `${s / 86400} days`;
  if (w.fixWindow > LIST_LIMITS.MAX_FIX_WINDOW) issue('/stake/fixWindowDays', `the fix window is at most ${days(LIST_LIMITS.MAX_FIX_WINDOW)}`);
  if (w.disclosureGrace > w.fixWindow) issue('/stake/disclosureGraceHours', 'the disclosure grace cannot be longer than the fix window');
  if (w.disputeWindow < LIST_LIMITS.MIN_DISPUTE_WINDOW || w.disputeWindow > LIST_LIMITS.MAX_WINDOW) issue('/stake/disputeWindowHours', `the dispute window is 24 hours to ${days(LIST_LIMITS.MAX_WINDOW)}`);
  if (w.revealWindow < LIST_LIMITS.MIN_REVEAL_WINDOW || w.revealWindow > LIST_LIMITS.MAX_WINDOW) issue('/stake/revealWindowDays', `the reveal window is 72 hours to ${days(LIST_LIMITS.MAX_WINDOW)}`);
  if (!CONTRACT_REPO.test(spec.repo) || Buffer.byteLength(spec.repo, 'utf8') > LIST_LIMITS.MAX_REPO_LENGTH) {
    issue('/repo', `the contract stores "https://" and printable ASCII with no spaces, at most ${LIST_LIMITS.MAX_REPO_LENGTH} bytes`);
  }
  const awards = codeReview.awardsToWei(spec.stake.awards);
  for (const c of codeReview.SEVERITY_CLASSES) if (awards[c] > UINT256_MAX) issue(`/stake/awards/${c}`, 'the award does not fit in a uint256');
  if (BigInt(spec.stake.bondWei) > UINT256_MAX) issue('/stake/bondWei', 'the bond does not fit in a uint256');
  const v = spec.stake.valueAtRiskUsd;
  if (v !== undefined && !Number.isSafeInteger(v)) issue('/stake/valueAtRiskUsd', 'the declared value at risk is recorded in whole dollars');
  if (spec.artifact?.kind === 'contract' && !(Number.isSafeInteger(spec.artifact.chainId) && spec.artifact.chainId > 0)) issue('/artifact/chainId', 'the chain id must be a positive integer');
  return issues;
}

/**
 * The oracle settings list() stores for a listing of class `juryClass` (owner decision, 2026-11-24: listings use
 * the bounty program's class presets, shared/src/classPresets.js): the site's fees and fee floor, the class's
 * jury, and its beacon flag (Jumbo's is on) or the site's when that is on. With SA_ORACLE_JURY set
 * (config.oracleJuryFixed) every listing has that jury, and the class sets only the beacon flag.
 * @param {{ oracle: object, oracleJuryFixed?: boolean }} config
 * @param {string} juryClass - a listing class (LISTING_CLASSES)
 */
export function listingOracle(config, juryClass) {
  const preset = listingOracleOf(juryClass);
  return {
    ...config.oracle,
    withBeacons: Boolean(config.oracle.withBeacons || preset.withBeacons),
    jury: { ...(config.oracleJuryFixed ? config.oracle.jury : preset.jury) },
  };
}

/**
 * @param {object} o
 * @param {object} o.spec - the listing archive's code_review.json
 * @param {object[]|null} o.knownIssues - its known_issues.json, parsed
 * @param {string[]} o.allowlist - checksummed hunter addresses (empty: open)
 * @param {object} o.oracle - the listing's oracle settings (listingOracle), the jury with them
 * @param {string} o.listingCid
 * @param {string} o.disputeCid
 */
export function listArguments({ spec, knownIssues, allowlist, oracle, listingCid, disputeCid }) {
  const awards = codeReview.awardsToWei(spec.stake.awards);
  const artifact = artifactOf(spec);
  return {
    params: {
      artifact,
      disclosureKey: disclosureKeyBytes32(spec.stake.disclosureKey),
      awards: codeReview.SEVERITY_CLASSES.map((c) => awards[c].toString()),
      lowestClassCounted: OUTCOME_OF_CLASS[spec.stake.lowestClassCounted],
      bondWei: BigInt(spec.stake.bondWei).toString(),
      ...listWindows(spec),
      allowlist: [...allowlist],
      valueAtRiskUsd: String(spec.stake.valueAtRiskUsd ?? 0),
      oracle: { ...oracle, ...(oracle.jury ? { jury: { ...oracle.jury } } : {}) },
    },
    listingCid,
    disputeCid,
    knownIssueIds: (knownIssues ?? []).map((k) => knownIssueIdBytes32(k.id)).sort(),
    artifactHash: artifactHashOf(artifact),
  };
}

/**
 * What list() stores of a listing that its archive also says, as the contract's getListing answers it:
 * everything but the allowlist and the oracle, which the archive does not hold. A listing whose
 * on-chain terms are others is not the listing the builder signed.
 */
export function signedTerms(spec, knownIssues) {
  const { params, knownIssueIds } = listArguments({ spec, knownIssues, allowlist: [], oracle: {}, listingCid: '', disputeCid: '' });
  return {
    disclosureKey: params.disclosureKey.toLowerCase(),
    awards: params.awards,
    lowestClassCounted: spec.stake.lowestClassCounted,
    bondWei: params.bondWei,
    fixWindow: params.fixWindow,
    disputeWindow: params.disputeWindow,
    disclosureGrace: params.disclosureGrace,
    revealWindow: params.revealWindow,
    valueAtRiskUsd: params.valueAtRiskUsd,
    knownIssueIds: knownIssueIds.map((x) => x.toLowerCase()),
  };
}

/** Whether a getListing answer (chain/codec.js's JSON) differs from an archive's signedTerms. */
export function termsDiffer(terms, onchain) {
  if (!terms) return true;
  const list = (a) => (Array.isArray(a) ? a.map((x) => String(x).toLowerCase()) : []);
  const sameList = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
  return String(onchain.disclosureKey).toLowerCase() !== terms.disclosureKey
    || !sameList(list(onchain.awards), list(terms.awards))
    || onchain.lowestClassCounted !== terms.lowestClassCounted
    || String(onchain.bondWei) !== String(terms.bondWei)
    || Number(onchain.fixWindow) !== terms.fixWindow
    || Number(onchain.disputeWindow) !== terms.disputeWindow
    || Number(onchain.disclosureGrace) !== terms.disclosureGrace
    || Number(onchain.revealWindow) !== terms.revealWindow
    || String(onchain.valueAtRiskUsd) !== String(terms.valueAtRiskUsd)
    || !sameList([...list(onchain.knownIssueIds)].sort(), [...terms.knownIssueIds].sort());
}

const ORACLE_FIELDS = ['requestedClass', 'maxOracleFee', 'disputeMaxOracleFee', 'minOracleFee', 'alpha'];
const JURY_FIELDS = ['K', 'M', 'N', 'P', 'timeout'];

/**
 * Whether a getListing answer's oracle settings are other than the ones this site's listing flow writes
 * (listingOracle, for one of the listing classes). The archive does not hold them, so termsDiffer cannot
 * compare them, and they decide who judges every claim: a maker who lists the signed archive with its own
 * class, a fee ceiling only its own arbiters post under, or a price boost they alone get, picks the jury of
 * its own claims and takes its hunters' bonds. Only what can favour nobody is accepted besides: a smaller
 * price boost (with none, scaling 1, the base cost does nothing).
 * The fee floor must be the site's own. A higher one was accepted until 2026-12-08, as paying every juror
 * more and favouring nobody; but a claim's hunter prepays max(floor, ceiling) for every seat, the contract
 * bounds the floor only at 2^96, and a maker who listed with a floor no hunter can pay kept a listing that
 * counted and a badge that said no finding was upheld, on code nobody could afford to claim against.
 * Excluded classes (StakeAttestation.excludeClasses, set by the maker before the opening fund) are
 * the same power by another door: a maker that leaves out every class but its own arbiters' picks
 * its juries, and one that leaves out all of them gets no jury at all. This site's flow never
 * writes any, so any exclusion differs; so does an answer that does not say (it is read from the
 * lens beside getListing, and a listing is not counted on half an answer).
 * @param {{ oracle: object, oracleJuryFixed?: boolean }} config - loadConfig()
 * @param {object} onchain - getListing (chain/codec.js's JSON)
 */
export function oracleDiffers(config, onchain) {
  const o = onchain?.oracle;
  const site = config.oracle;
  if (!o || !o.jury) return true;
  if (!/^[0-9]+$/.test(String(onchain.excludedClasses ?? '')) || BigInt(onchain.excludedClasses) !== 0n) return true;
  if (ORACLE_FIELDS.some((f) => String(o[f]) !== String(site[f]))) return true;
  const scaling = BigInt(o.maxFeeBasedScaling);
  if (scaling > BigInt(site.maxFeeBasedScaling)) return true;
  if (scaling !== 1n && String(o.estimatedBaseCost) !== String(site.estimatedBaseCost)) return true;
  return !LISTING_CLASSES.some((cls) => {
    const want = listingOracle(config, cls);
    return Boolean(o.withBeacons) === want.withBeacons && JURY_FIELDS.every((f) => String(o.jury[f]) === String(want.jury[f]));
  });
}

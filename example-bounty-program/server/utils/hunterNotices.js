/**
 * What a hunter (or an arbiter) should know about a bounty's terms before working on it, from the
 * job record: one place, so the job detail, the list summaries, the agent feeds and the oracle
 * check all say the same thing. Wording and codes are shared/creatorTrust.js's.
 *
 * The terms of a LINKED record are the chain's: the sync and every link path overwrite them from
 * getBounty and the escrow's excludedClasses (syncService applyChainBountyFields; `_chainTerms`).
 * Until that read has happened the record holds what its creator told POST /jobs/create, which is
 * said (`termsSource: 'unverified'`, and TERMS_NOT_READ_FROM_CHAIN on a linked bounty).
 */
const {
  requiresCreatorTrust, creatorTrustNotice, bondForfeitNotice,
  juryNarrowedNotice, juryNoSlackNotice, matchingPresets, unusualJuryNotice, TERMS_UNVERIFIED, LINKED_WITHOUT_PACKAGE_CID,
} = require('../../shared/creatorTrust');
const { CLASS_PRESETS, presetByKey } = require('../../shared/classPresets');

// syncService.CHAIN_TERMS_VERSION (not required from there: syncService pulls in the chain stack)
const CHAIN_TERMS_VERSION = 2;

function decisionOf(job) {
  const d = job && job.decisionSettings;
  if (d && d.quota != null) {
    const j = d.jury && Number(d.jury.K) > 0 ? d.jury : (presetByKey(d.bountyClass) || presetByKey('small')).jury;
    return {
      jury: { K: Number(j.K), M: Number(j.M), N: Number(j.N), P: Number(j.P), timeout: Number(j.timeout) },
      quota: Number(d.quota), forfeitLine: Number(d.forfeitLine ?? 0), bond: String(d.bond ?? '0'),
      outcomes: Number(d.outcomes) === 1 ? 1 : 2,
    };
  }
  return null;   // a v1-era record: no jury of its own to describe
}

/** The job's excluded classes: an array (possibly empty) once read from the chain, else null. */
function excludedClassesOf(job) {
  return Array.isArray(job && job.excludedClasses) ? job.excludedClasses : null;
}

function isLinked(job) {
  return !!job && (job.onChain === true || job.syncedFromBlockchain === true);
}

/**
 * Every notice of a job, in the order a hunter should read them. `pool` is the live narrowed pool
 * for the JURY_NARROWED_BY_CREATOR text, when the caller has it (see juryNarrowedNotice).
 * @returns {Array<{ code: string, label: string, text: string }>}
 */
function jobNotices(job, { pool = null } = {}) {
  const out = [];
  const d = decisionOf(job);
  const fromChain = job && job._chainTerms === CHAIN_TERMS_VERSION;
  // only where it matters: a bounty one can still submit to
  if (isLinked(job) && !fromChain && (job.status == null || job.status === 'OPEN')) out.push({ ...TERMS_UNVERIFIED });
  if (job && job.linkedWithoutCid === true) out.push({ ...LINKED_WITHOUT_PACKAGE_CID });
  const trust = creatorTrustNotice(job);
  if (trust) out.push(trust);
  const bond = d ? bondForfeitNotice({ bondWei: d.bond, forfeitLine: d.forfeitLine, N: d.jury.N }) : null;
  if (bond) out.push(bond);
  const narrowed = juryNarrowedNotice({ excludedClasses: excludedClassesOf(job) || [], classId: job && job.classId, pool });
  if (narrowed) out.push(narrowed);
  const noSlack = d ? juryNoSlackNotice(d.jury) : null;
  if (noSlack) out.push(noSlack);
  const unusual = d ? unusualJuryNotice(d, CLASS_PRESETS) : null;
  if (unusual) out.push(unusual);
  return out;
}

/**
 * The terms fields of a job for API responses. `full: true` (job detail, oracle check) carries the
 * notices with their text; without it (list summaries, feeds) the codes and the flags only.
 *
 *   creatorTrustRequired  boolean   open bounty with a creator approval window
 *   bondWei               string    the hunter bond, wei ("0" without one)
 *   bondForfeitToCreator  boolean   a bond is set (a hard fail pays it to the creator)
 *   excludedClasses       number[] | null   classes the bounty's juries leave out; null = not read yet
 *   juryNarrowed          boolean | null    excludedClasses is non-empty; null = not read yet
 *   juryNeedsEveryCommit  boolean   M == K
 *   juryPresets           string[]  size-class keys with exactly this jury and decision rule ([] = none)
 *   termsSource           'chain' | 'unverified'   (unverified: not read from the chain yet; may be what the creator told the API)
 *   noticeCodes           string[]  codes of the notices that apply, in reading order
 *   notices               [{ code, label, text }]   (full only)
 *   trustNotice / bondNotice / juryNarrowedNotice / juryNotice / juryPresetNotice / termsNotice
 *                         { code, label, text } | null   (full only; one per code)
 */
function jobTermsFields(job, { full = false, pool = null } = {}) {
  const d = decisionOf(job);
  const excluded = excludedClassesOf(job);
  const notices = jobNotices(job, { pool });
  const byCode = (code) => notices.find((n) => n.code === code) || null;
  const fields = {
    creatorTrustRequired: requiresCreatorTrust(job),
    bondWei: d ? d.bond : '0',
    bondForfeitToCreator: !!byCode('BOND_FORFEIT_TO_CREATOR'),
    excludedClasses: excluded,
    juryNarrowed: excluded ? excluded.length > 0 : null,
    juryNeedsEveryCommit: !!byCode('JURY_NEEDS_EVERY_COMMIT'),
    juryPresets: d ? matchingPresets(d, CLASS_PRESETS) : [],
    termsSource: job && job._chainTerms === CHAIN_TERMS_VERSION ? 'chain' : 'unverified',
    noticeCodes: notices.map((n) => n.code),
  };
  if (!full) return fields;
  return {
    ...fields,
    notices,
    trustNotice: byCode('CREATOR_TRUST_REQUIRED'),
    bondNotice: byCode('BOND_FORFEIT_TO_CREATOR'),
    juryNarrowedNotice: byCode('JURY_NARROWED_BY_CREATOR'),
    juryNotice: byCode('JURY_NEEDS_EVERY_COMMIT'),
    juryPresetNotice: byCode('JURY_NOT_A_SIZE_CLASS'),
    termsNotice: byCode('TERMS_NOT_READ_FROM_CHAIN'),
  };
}

/** One line for a text feed: "[Requires trust in the creator] [A hard fail pays ...]", or ''. */
function noticeLabels(job) {
  return jobNotices(job).map((n) => `[${n.label}]`).join(' ');
}

module.exports = { jobNotices, jobTermsFields, noticeLabels, excludedClassesOf, CHAIN_TERMS_VERSION };

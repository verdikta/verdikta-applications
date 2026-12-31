/**
 * Two jury terms a creator sets that a hunter must be able to see before submitting
 * (security review 2026-12-09, H5 and H6; owner decision: no contract change, because the terms are
 * public on chain, so every client shows them):
 *
 *  - NARROWED JURY. `createBountyExcluding` fixes up to three arbiter classes at creation
 *    (`excludedClasses(bountyId)` on the escrow: 64 bits per class ID, 0 = none). No arbiter that is
 *    also registered in an excluded class can be drawn. A creator can use this to leave only its own
 *    arbiters eligible; seats are then filled by repetition, every submission hard-fails and the
 *    bond goes to the creator.
 *  - M = K. The jury promotes M of the K drawn seats. With M equal to K there is no spare seat: one
 *    arbiter that misses its commit ends the round without a result.
 *
 * Sources. The chain is the authority (`contractService.getJuryTerms`). The bounty API carries the
 * same facts on the job record (`excludedClasses`, `juryNarrowed`, `juryNeedsEveryCommit`,
 * `noticeCodes`, and on the detail the notices themselves with the pool that is left);
 * `apiJuryFacts` is the ONE place that names its fields. The API's notice is shown when it has one
 * (its text knows the remaining pool); the direct read is the fallback when a field is null, and the
 * check on it: where the two disagree the stricter reading is shown and the disagreement is said.
 *
 * The codes, labels and fallback texts are the server's own (shared/creatorTrust.js), so the site
 * and the API say the same thing.
 *
 * Pure functions only (no React, no ethers): the unit tests import this file in Node.
 */
import { juryNarrowedNotice, juryNoSlackNotice } from '../../../shared/creatorTrust.js';

export const JURY_NARROWED = Object.freeze({
  code: 'JURY_NARROWED_BY_CREATOR',
  label: 'The creator narrowed the jury pool',
  badge: 'Jury narrowed',
  /** The server's sentence (shared/creatorTrust.js), with the remaining pool when it is known. */
  hunter: (classes, { classId, pool } = {}) => juryNarrowedNotice({ excludedClasses: classes, classId, pool })?.text ?? '',
  creator:
    'Excluding classes narrows who can judge this bounty, so hunters are shown "The creator narrowed the jury pool" ' +
    'with the excluded class IDs and the arbiters that are left, and are advised to check that pool before they submit.',
});

export const JURY_ALL_SEATS = Object.freeze({
  code: 'JURY_NEEDS_EVERY_COMMIT',
  label: 'Every drawn arbiter must commit',
  badge: 'M = K',
  /** The server's sentence (shared/creatorTrust.js). */
  hunter: ({ K }) => juryNoSlackNotice({ K, M: K })?.text ?? '',
  creator:
    'With M equal to K every drawn arbiter must commit, or the round ends without a result and each arbiter that ' +
    'missed is penalised far more than on a jury with spare seats. One slow node fails the round for your hunters. ' +
    'Hunters are shown "Every drawn arbiter must commit" (M = K). Leave a spare seat (M below K) unless you need this.',
});

const MASK64 = (1n << 64n) - 1n;

/** The class IDs packed in `excludedClasses(bountyId)` (64 bits each, at most three), as decimal strings. */
export function unpackExcludedClasses(packed) {
  let v;
  try { v = BigInt(packed ?? 0); } catch { return []; }
  if (v < 0n) return [];
  const out = [];
  for (let i = 0; i < 4 && v > 0n; i += 1) {
    const id = v & MASK64;
    if (id !== 0n) out.unshift(id.toString());
    v >>= 64n;
  }
  return out;
}

/** A list of class IDs from whatever shape a source gives: an array, a packed number, or a decimal string. */
function classList(value) {
  if (value == null) return null;
  if (Array.isArray(value)) {
    const ids = [];
    for (const item of value) {
      try { const id = BigInt(typeof item === 'object' && item !== null ? item.classId ?? item.id : item); if (id > 0n) ids.push(id.toString()); } catch { /* not an ID */ }
    }
    return ids;
  }
  if (typeof value === 'bigint' || typeof value === 'number' || (typeof value === 'string' && /^(0x[0-9a-fA-F]+|\d+)$/.test(value))) {
    return unpackExcludedClasses(value);
  }
  return null;
}

const seat = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };

/**
 * What the bounty API says, or null per field when the record does not carry it.
 *
 * THE API FIELD NAMES LIVE HERE AND NOWHERE ELSE (GET /api/jobs, GET /api/jobs/:id,
 * /oracle-check and /onchain-status all use them):
 *  - `excludedClasses`: number[]; null = the server has not read it from the chain yet;
 *  - `juryNarrowed`: bool; null = not read yet;
 *  - `juryNeedsEveryCommit`: bool (M = K);
 *  - `noticeCodes`: string[], every notice that applies, in reading order;
 *  - detail only: `juryNarrowedNotice`, `juryNotice` (M = K), `juryPresetNotice`, `termsNotice`,
 *    each `{ code, label, text }` or null, and `juryPool` when narrowed;
 *  - `termsSource`: 'chain' | 'unverified' (the creator's claim, not yet read from the contract).
 */
export const API_FIELDS = Object.freeze({
  excluded: 'excludedClasses',
  narrowed: 'juryNarrowed',
  allSeats: 'juryNeedsEveryCommit',
  noticeCodes: 'noticeCodes',
  narrowedNotice: 'juryNarrowedNotice',
  allSeatsNotice: 'juryNotice',
  presetNotice: 'juryPresetNotice',
  termsNotice: 'termsNotice',
  pool: 'juryPool',
  termsSource: 'termsSource',
});

export const NOTICE_CODES = Object.freeze({
  narrowed: JURY_NARROWED.code,
  allSeats: JURY_ALL_SEATS.code,
  preset: 'JURY_NOT_A_SIZE_CLASS',
  terms: 'TERMS_NOT_READ_FROM_CHAIN',
});

/** A `{ code, label, text }` from the API with the expected code, as plain strings; else null. */
function notice(value, code) {
  if (!value || typeof value !== 'object' || value.code !== code) return null;
  if (typeof value.text !== 'string' || typeof value.label !== 'string') return null;
  return { code, label: value.label.slice(0, 200), text: value.text.slice(0, 2000) };
}

export function apiJuryFacts(job) {
  const d = job?.decisionSettings || {};
  const jury = d.jury ?? job?.jury;
  const codes = Array.isArray(job?.[API_FIELDS.noticeCodes]) ? job[API_FIELDS.noticeCodes].map(String) : null;
  const has = (code) => (codes ? codes.includes(code) : false);
  const narrowedNotice = notice(job?.[API_FIELDS.narrowedNotice], NOTICE_CODES.narrowed);
  const allSeatsNotice = notice(job?.[API_FIELDS.allSeatsNotice], NOTICE_CODES.allSeats);
  const narrowedFlag = job?.[API_FIELDS.narrowed];
  const pool = job?.[API_FIELDS.pool];
  return {
    excluded: classList(job?.[API_FIELDS.excluded]),            // string[] | null (null: not read yet, or not said)
    // true when any of the API's three ways of saying it does; false only when it says so outright
    narrowed: narrowedFlag === true || has(NOTICE_CODES.narrowed) || Boolean(narrowedNotice) ? true : (narrowedFlag === false ? false : null),
    allSeats: job?.[API_FIELDS.allSeats] === true || has(NOTICE_CODES.allSeats) || Boolean(allSeatsNotice),
    narrowedNotice,
    allSeatsNotice,
    presetNotice: notice(job?.[API_FIELDS.presetNotice], NOTICE_CODES.preset),
    termsNotice: notice(job?.[API_FIELDS.termsNotice], NOTICE_CODES.terms),
    presetFlag: has(NOTICE_CODES.preset),
    termsUnverified: job?.[API_FIELDS.termsSource] === 'unverified' || has(NOTICE_CODES.terms),
    pool: pool && typeof pool === 'object' ? pool : null,
    K: seat(jury?.K ?? job?.juryK),
    M: seat(jury?.M ?? job?.juryM),
  };
}

const sameSet = (a, b) => a.length === b.length && [...a].sort().join() === [...b].sort().join();

/**
 * The jury terms for one bounty.
 *
 * `chain`: `{ excludedPacked | excluded, K, M }` from `contractService.getJuryTerms`, or null/undefined
 * when it has not been read (or the read failed). Returns
 * `{ narrowed, allSeats, preset, termsUnverified, source, checked, mismatch }`:
 *  - `narrowed`: null, or `{ code, label, badge, text, classes, pool }`;
 *  - `allSeats`: null, or `{ code, label, badge, text, K, M }`;
 *  - `preset`: null, or the API's JURY_NOT_A_SIZE_CLASS notice `{ code, label, text }`;
 *  - `termsUnverified`: null, or the API's TERMS_NOT_READ_FROM_CHAIN notice;
 *  - `source`: 'chain' | 'api' | 'chain+api' | 'none';
 *  - `checked`: `{ excluded, seats }`: whether each fact was established by any source. A page must
 *    not read "no notice" as "not narrowed" while `checked.excluded` is false;
 *  - `mismatch`: a sentence when the API and the chain disagree (the stricter reading is used).
 */
export function juryTerms({ job, chain } = {}) {
  const api = apiJuryFacts(job);
  const chainExcluded = chain ? classList(chain.excluded ?? chain.excludedPacked) : null;
  const chainK = chain ? seat(chain.K) : null;
  const chainM = chain ? seat(chain.M) : null;

  const mismatches = [];
  // excluded classes: the union of what either source reports
  let classes = null;
  if (chainExcluded != null && api.excluded != null) {
    classes = [...new Set([...chainExcluded, ...api.excluded])];
    if (!sameSet(chainExcluded, api.excluded)) mismatches.push('the excluded classes');
  } else classes = chainExcluded ?? api.excluded;
  const isNarrowed = (classes != null && classes.length > 0) || api.narrowed === true;

  // seats: the chain's when read; the API's otherwise
  const K = chainK ?? api.K;
  const M = chainM ?? api.M;
  if (chainK != null && api.K != null && (chainK !== api.K || (chainM != null && api.M != null && chainM !== api.M))) mismatches.push('the jury (K, M)');
  const apiAllSeats = (api.K != null && api.M != null && api.M >= api.K) || api.allSeats;
  const chainAllSeats = chainK != null && chainM != null && chainM >= chainK;
  const isAllSeats = chainAllSeats || apiAllSeats;

  // The API's notice is used as written when it describes the same classes (its text has the pool
  // that is left); otherwise the same sentence is built here from what was read.
  const apiTextFits = api.narrowedNotice && (api.excluded == null || classes == null || sameSet(api.excluded, classes));
  const classId = job?.classId ?? null;
  const narrowedText = apiTextFits
    ? api.narrowedNotice.text
    : (classes && classes.length ? JURY_NARROWED.hunter(classes, { classId, pool: chainExcluded && api.excluded && !sameSet(chainExcluded, api.excluded) ? null : api.pool }) : JURY_NARROWED.label);
  const allSeatsText = api.allSeatsNotice && (chainK == null || chainK === api.K || api.K == null)
    ? api.allSeatsNotice.text
    : (K != null ? JURY_ALL_SEATS.hunter({ K }) : JURY_ALL_SEATS.label);

  const usedChain = chainExcluded != null || chainK != null;
  const usedApi = api.excluded != null || api.K != null || api.narrowed != null || api.allSeats;
  return {
    narrowed: isNarrowed ? {
      code: JURY_NARROWED.code,
      label: JURY_NARROWED.label,
      badge: JURY_NARROWED.badge,
      classes: classes || [],
      pool: api.pool,
      text: narrowedText,
    } : null,
    allSeats: isAllSeats ? {
      code: JURY_ALL_SEATS.code,
      label: JURY_ALL_SEATS.label,
      badge: JURY_ALL_SEATS.badge,
      K, M,
      text: allSeatsText,
    } : null,
    preset: api.presetNotice ?? (api.presetFlag ? { code: NOTICE_CODES.preset, label: 'Jury chosen by the creator, not a size class', text: 'This bounty\'s jury and decision rule are none of the size classes: the creator set these values, and nobody assessed this combination. Read them before you submit.' } : null),
    termsUnverified: api.termsNotice ?? (api.termsUnverified ? { code: NOTICE_CODES.terms, label: 'Terms not yet read from the chain', text: 'The jury, pass quota, forfeit line, bond, target and fee settings shown for this bounty are what its creator told this server; they have not been read from the contract yet. The contract\'s values are the ones that apply.' } : null),
    source: usedChain && usedApi ? 'chain+api' : usedChain ? 'chain' : usedApi ? 'api' : 'none',
    checked: { excluded: classes != null || api.narrowed != null, seats: K != null && M != null },
    mismatch: mismatches.length
      ? `The site's record and the contract disagree on ${mismatches.join(' and ')}; the stricter reading is shown. The contract is the authority.`
      : null,
  };
}

/** True when the bounty has an on-chain record the terms can be read from. */
export function isLinkedOnChain(job) {
  return Boolean(job && job.jobId != null && (job.onChain === true || job.syncedFromBlockchain === true));
}

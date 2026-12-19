// Where the arguments of list() the site answers differ from what the maker sent (design §13.2; node P50). The
// listing page sends list() only when this names nothing, so a listing goes on-chain with the maker's own disclosure
// key and terms whatever a server answered, and the tool's `maker request` says what it names. One implementation
// for both: it lived in the client (src/lib/draft.js), which now takes it from here. Nothing of node and no dependency in this file: the client
// bundles it.
//
// The oracle settings are the site's, not the maker's: the arbiter class, the fee ceilings and the fee floor are not
// compared, nor are the two archive CIDs, which the maker never sent. But the jury (v2) is the one of the class the
// request names, and a caller that gives the jury it asked for has `jury` and `withBeacons` compared too: the tool's
// `maker request` does, for an agent that has no person to show the jury to. The listing page gives none: it shows the
// jury list() will store before it is sent, since a site may give every listing one jury of its own (SA_ORACLE_JURY).

/** The arguments the rule covers, in the order it names them. */
export const LIST_MISMATCH_FIELDS = Object.freeze(['artifact', 'disclosureKey', 'awards', 'lowestClassCounted', 'bondWei', 'fixWindow', 'disputeWindow', 'disclosureGrace', 'revealWindow', 'allowlist', 'valueAtRiskUsd', 'knownIssueIds']);
/** And the two of the oracle settings it covers when it is given the jury asked for, in the order it names them. */
export const JURY_MISMATCH_FIELDS = Object.freeze(['jury', 'withBeacons']);
const JURY_FIELDS = Object.freeze(['K', 'M', 'N', 'P', 'timeout']);

const SEVERITY_CLASSES = Object.freeze(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']);
const OUTCOME_OF_CLASS = Object.freeze({ LOW: 2, MEDIUM: 3, HIGH: 4, CRITICAL: 5 }); // StakeAttestation.Outcome
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const WEI = /^(?:0|[1-9][0-9]*)$/;
const ETH = /^(0|[1-9][0-9]*)(?:\.([0-9]{1,18}))? ETH$/;
/**
 * An argument as text, if it is a scalar that is exactly what was written; null for anything else. An array's text
 * can read as a scalar's or as a longer array's (['1'] as '1', ['1,2'] as '1,2'), and a number past the integers a
 * double holds was rounded when it was read: list() would not encode either as the argument it stands for.
 */
const text = (v) => (typeof v === 'string' || typeof v === 'bigint' || Number.isSafeInteger(v) ? String(v) : null);
/** A count as a number: a number, or a string of decimal digits ('' and '1e3' are neither); NaN for anything else. */
const num = (v) => (typeof v === 'string' && !WEI.test(v) ? NaN : Number(text(v) ?? NaN));
const lower = (v) => (typeof v === 'string' ? v.toLowerCase() : null);
/** Whether `got` is an array of exactly `want`'s items, each read with `as`: a null is no item. */
const sameItems = (got, want, as) => Array.isArray(got) && got.length === want.length && got.every((v, i) => as(v) !== null && as(v) === want[i]);

/**
 * An award as a draft writes it, in wei as a decimal string: wei already, or ether with its unit, up to 18 decimals
 * (@verdikta/common's amounts: "0", "400000000000000000", "0.4 ETH"). Null for anything else.
 */
function awardWei(amount) {
  if (typeof amount !== 'string') return null;
  if (WEI.test(amount)) return BigInt(amount).toString();
  const m = ETH.exec(amount);
  return m ? (BigInt(m[1]) * 10n ** 18n + BigInt((m[2] ?? '').padEnd(18, '0'))).toString() : null;
}

/**
 * @param {{ spec: object, knownIssues?: object[], allowlist: string[] }} sent - the request the maker sent
 * @param {{ params: object, knownIssueIds: string[] }} list - the ready view's `list`
 * @param {(recipient: string) => string} keyBytes32 - the disclosure key as list() stores it; it may throw
 * @param {{ jury: { K: number, M: number, N: number, P: number, timeout: number }, withBeacons: boolean }|null} [asked]
 *   the jury the request's class has (class-presets' listingOracleOf): given, `params.oracle` must hold that jury, each
 *   of its five numbers as written, and the class's beacon flag or true (a site may ask for beacons on every listing,
 *   which draws no jury the maker did not choose)
 * @returns {string[]} the names of the arguments that differ, of LIST_MISMATCH_FIELDS then JURY_MISMATCH_FIELDS
 */
export function listMismatches(sent, list, keyBytes32, asked = null) {
  const { spec } = sent;
  const p = list.params;
  const out = [];
  const contract = spec.artifact?.kind === 'contract';
  const a = p.artifact ?? {};
  if (num(a.kind) !== (contract ? 1 : 0) || a.repo !== spec.repo || a.baseCommit !== spec.baseCommit
    || text(a.chainId) !== (contract ? String(spec.artifact.chainId) : '0')
    || lower(a.addr) !== (contract ? lower(spec.artifact.address) : ZERO_ADDRESS)) out.push('artifact');
  let key = null;
  try {
    key = keyBytes32(spec.stake.disclosureKey);
  } catch {
    // unreadable: it cannot match
  }
  if (key === null || lower(p.disclosureKey) !== lower(key)) out.push('disclosureKey');
  const awards = SEVERITY_CLASSES.map((c) => awardWei(spec.stake.awards?.[c]));
  if (awards.includes(null) || !sameItems(p.awards, awards, text)) out.push('awards');
  if (num(p.lowestClassCounted) !== OUTCOME_OF_CLASS[spec.stake.lowestClassCounted]) out.push('lowestClassCounted');
  if (text(p.bondWei) !== spec.stake.bondWei) out.push('bondWei');
  if (num(p.fixWindow) !== spec.stake.fixWindowDays * 86400) out.push('fixWindow');
  if (num(p.disputeWindow) !== spec.stake.disputeWindowHours * 3600) out.push('disputeWindow');
  if (num(p.disclosureGrace) !== spec.stake.disclosureGraceHours * 3600) out.push('disclosureGrace');
  if (num(p.revealWindow) !== spec.stake.revealWindowDays * 86400) out.push('revealWindow');
  if (!sameItems(p.allowlist, sent.allowlist.map(lower), lower)) out.push('allowlist');
  if (text(p.valueAtRiskUsd) !== String(spec.stake.valueAtRiskUsd ?? 0)) out.push('valueAtRiskUsd');
  // a known issue with no id to compare cannot match
  const issues = sent.knownIssues ?? [];
  const ids = issues.every((k) => typeof k?.id === 'string') ? issues.map((k) => `0x${k.id.slice('sha256:'.length)}`).sort() : null;
  // in the order answered: list() takes them ascending only, which is the order the request's ids are put in here
  if (ids === null || !sameItems(list.knownIssueIds, ids, lower)) out.push('knownIssueIds');
  if (asked) {
    const oracle = p.oracle !== null && typeof p.oracle === 'object' ? p.oracle : {};
    const jury = oracle.jury !== null && typeof oracle.jury === 'object' ? oracle.jury : {};
    if (!JURY_FIELDS.every((f) => text(jury[f]) !== null && text(jury[f]) === String(asked.jury[f]))) out.push('jury');
    if (oracle.withBeacons !== true && oracle.withBeacons !== asked.withBeacons) out.push('withBeacons');
  }
  return out;
}

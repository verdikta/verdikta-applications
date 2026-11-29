// Where the arguments of list() the site answers differ from what the maker sent (design §13.2; node P50). The
// listing page sends list() only when this names nothing, so a listing goes on-chain with the maker's own disclosure
// key and terms whatever a server answered, and the tool's `maker request` says what it names. One implementation
// for both: it lived in the client (src/lib/draft.js), which now takes it from here. Nothing of node and no dependency in this file: the client
// bundles it.
//
// The oracle settings are the site's, not the maker's, and are not compared; nor are the two archive CIDs, which the
// maker never sent.

/** The arguments the rule covers, in the order it names them. */
export const LIST_MISMATCH_FIELDS = Object.freeze(['artifact', 'disclosureKey', 'awards', 'lowestClassCounted', 'bondWei', 'fixWindow', 'disputeWindow', 'disclosureGrace', 'revealWindow', 'allowlist', 'valueAtRiskUsd', 'knownIssueIds']);

const SEVERITY_CLASSES = Object.freeze(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']);
const OUTCOME_OF_CLASS = Object.freeze({ LOW: 2, MEDIUM: 3, HIGH: 4, CRITICAL: 5 }); // StakeAttestation.Outcome
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const WEI = /^(?:0|[1-9][0-9]*)$/;
const ETH = /^(0|[1-9][0-9]*)(?:\.([0-9]{1,18}))? ETH$/;
const lower = (v) => String(v).toLowerCase();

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
 * @returns {string[]} the names of the arguments that differ, of LIST_MISMATCH_FIELDS
 */
export function listMismatches(sent, list, keyBytes32) {
  const { spec } = sent;
  const p = list.params;
  const out = [];
  const contract = spec.artifact?.kind === 'contract';
  const a = p.artifact ?? {};
  if (Number(a.kind) !== (contract ? 1 : 0) || a.repo !== spec.repo || a.baseCommit !== spec.baseCommit
    || String(a.chainId) !== (contract ? String(spec.artifact.chainId) : '0')
    || lower(a.addr) !== (contract ? lower(spec.artifact.address) : ZERO_ADDRESS)) out.push('artifact');
  let key = null;
  try {
    key = keyBytes32(spec.stake.disclosureKey);
  } catch {
    // unreadable: it cannot match
  }
  if (key === null || lower(p.disclosureKey) !== lower(key)) out.push('disclosureKey');
  const awards = SEVERITY_CLASSES.map((c) => awardWei(spec.stake.awards?.[c]));
  if (!Array.isArray(p.awards) || awards.includes(null) || p.awards.map(String).join() !== awards.join()) out.push('awards');
  if (Number(p.lowestClassCounted) !== OUTCOME_OF_CLASS[spec.stake.lowestClassCounted]) out.push('lowestClassCounted');
  if (String(p.bondWei) !== spec.stake.bondWei) out.push('bondWei');
  if (Number(p.fixWindow) !== spec.stake.fixWindowDays * 86400) out.push('fixWindow');
  if (Number(p.disputeWindow) !== spec.stake.disputeWindowHours * 3600) out.push('disputeWindow');
  if (Number(p.disclosureGrace) !== spec.stake.disclosureGraceHours * 3600) out.push('disclosureGrace');
  if (Number(p.revealWindow) !== spec.stake.revealWindowDays * 86400) out.push('revealWindow');
  if (!Array.isArray(p.allowlist) || p.allowlist.map(lower).join() !== sent.allowlist.map(lower).join()) out.push('allowlist');
  if (String(p.valueAtRiskUsd) !== String(spec.stake.valueAtRiskUsd ?? 0)) out.push('valueAtRiskUsd');
  const ids = (sent.knownIssues ?? []).map((k) => `0x${k.id.slice('sha256:'.length)}`).sort();
  if (!Array.isArray(list.knownIssueIds) || [...list.knownIssueIds].map(lower).sort().join() !== ids.join()) out.push('knownIssueIds');
  return out;
}

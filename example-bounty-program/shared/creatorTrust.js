'use strict';

/**
 * Bounties a hunter can only take on trust in the creator.
 *
 * A bounty that is OPEN (no target hunter) and has a CREATOR APPROVAL WINDOW can be ended by its
 * creator at any time, with the whole amount back: anyone may submit to an open bounty, the creator
 * included (from any address), and approving one's own submission during its window pays the creator
 * payment to oneself and refunds the rest. The escrow cannot tell a creator's address from a
 * hunter's, so no ordering rule closes this (review 2026-11-28; owner decision 2026-11-30: keep the
 * configuration, and say plainly that it needs trust). It also works after a hunter's work is
 * submitted and public: while that submission sits in its own window the hunter cannot start
 * arbitration, and the creator can approve an earlier submission of its own.
 *
 * A targeted bounty has no such path (only the target can submit), and a bounty without a window has
 * no creator approval at all. The website, the API and the agent documentation all take the rule and
 * the wording from here.
 */

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

const CREATOR_TRUST = {
  code: 'CREATOR_TRUST_REQUIRED',
  label: 'Requires trust in the creator',
  // for a hunter looking at the bounty
  hunter:
    'This bounty is open to everyone and has a creator approval window. On such a bounty the escrow ' +
    'does not protect the hunter: the creator can end the bounty at any time and get the whole amount ' +
    'back, including after your work is submitted and visible, by approving a submission from an ' +
    'address it controls. The contract cannot prevent this. Submit only if you trust this creator to ' +
    'pay for work it accepts.',
  // for a creator setting one up
  creator:
    'An open bounty with an approval window asks hunters to trust you: the contract would let you end ' +
    'it and take the funds back after work is submitted, so the bounty is shown to hunters as ' +
    '"Requires trust in the creator". Name a target hunter, or turn the approval window off, if you ' +
    'want the escrow alone to guarantee payment.',
};

function hasTarget(job) {
  const t = job && job.targetHunter;
  return typeof t === 'string' && /^0x[0-9a-fA-F]{40}$/.test(t) && t.toLowerCase() !== ZERO_ADDRESS;
}

/** True for an open bounty with a creator approval window: the hunter must trust the creator. */
function requiresCreatorTrust(job) {
  return Number((job && job.creatorAssessmentWindowSize) || 0) > 0 && !hasTarget(job);
}

/** `{ code, label, text }` for a hunter, or null when the escrow alone protects the hunter. */
function creatorTrustNotice(job) {
  return requiresCreatorTrust(job)
    ? { code: CREATOR_TRUST.code, label: CREATOR_TRUST.label, text: CREATOR_TRUST.hunter }
    : null;
}

/**
 * Where a forfeited hunter bond goes: to the bounty's CREATOR (owner decision 2026-11-30, review
 * 2026-11-28: not to the arbiters, which would give those who judge the work a reason, or the look of
 * one, to fail it; and not burned). The creator therefore gains when a hunter hard-fails, and the
 * protection is that everything the creator set is public before a hunter commits: the rubric, the
 * threshold, the jury, the forfeit line and the bond. So it is said wherever a hunter decides.
 * `forfeitLine` (R) and `N` come from the bounty's decision settings; either may be null.
 */
function bondForfeitText({ forfeitLine, N } = {}) {
  const line = forfeitLine != null && Number(forfeitLine) > 0
    ? `fewer than ${Number(forfeitLine)}${N != null ? ` of the ${Number(N)}` : ''} arbiters score your work at the threshold`
    : 'the jury hard-fails your work';
  return `If ${line} (a hard fail), your bond goes to this bounty's creator. Every other outcome returns it. ` +
    'The creator chose the rubric, the threshold, the jury, this line and the bond, and all of them are shown ' +
    'here: read them before you submit, because a bounty written to fail honest work pays its creator.';
}

/** `{ code, label, text }` for a bounty with a hunter bond, or null without one. `bondWei` as a string or number. */
function bondForfeitNotice({ bondWei, forfeitLine, N } = {}) {
  let bonded = false;
  try { bonded = BigInt(bondWei || 0) > 0n; } catch { bonded = false; }
  return bonded
    ? { code: 'BOND_FORFEIT_TO_CREATOR', label: 'A hard fail pays your bond to the creator', text: bondForfeitText({ forfeitLine, N }) }
    : null;
}

/**
 * A bounty whose creator NARROWED its jury (createBountyExcluding; review 2026-12-09, H5). An arbiter
 * registered in any excluded class is never drawn for the bounty, so the jury comes from what is left
 * of the bounty's class. A creator can use that to leave out arbiters it does not trust, and also to
 * leave only arbiters it runs: its keys then fill every seat, fail every submission, and each hard
 * fail pays the hunter's bond to the creator. The contract allows it (owner decision 2026-12-09: the
 * term is public before a hunter submits), so it is said wherever a hunter decides, with the pool
 * that is left when it is known.
 *
 * `pool` (optional, from the live registry): { eligibleCount, beforeExclusion, distinctOwners,
 * creatorOperatedCount, K }. Returns `{ code, label, text }`, or null without excluded classes.
 */
function juryNarrowedNotice({ excludedClasses, classId, pool } = {}) {
  const list = (Array.isArray(excludedClasses) ? excludedClasses : []).map(String).filter((c) => c && c !== '0');
  if (list.length === 0) return null;
  const cls = classId != null ? `class ${classId}` : "the bounty's class";
  let text = `The creator of this bounty excluded class${list.length === 1 ? '' : 'es'} ${list.join(', ')} from its juries: ` +
    `an arbiter that is also registered in ${list.length === 1 ? 'that class' : 'any of them'} is never drawn, so every jury ` +
    `comes from a smaller pool than ${cls}. `;
  if (pool && Number.isFinite(Number(pool.eligibleCount))) {
    const n = Number(pool.eligibleCount);
    text += `Right now ${n} arbiter${n === 1 ? '' : 's'} can be drawn` +
      (Number.isFinite(Number(pool.beforeExclusion)) ? ` (${Number(pool.beforeExclusion)} are registered in ${cls} before the exclusion)` : '') +
      (Number.isFinite(Number(pool.distinctOwners)) ? `, run by ${Number(pool.distinctOwners)} operator${Number(pool.distinctOwners) === 1 ? '' : 's'}` : '') +
      (Number(pool.creatorOperatedCount) > 0 ? `; ${Number(pool.creatorOperatedCount)} of them ${Number(pool.creatorOperatedCount) === 1 ? 'is' : 'are'} operated by this bounty's creator` : '') +
      (Number(pool.K) > 0 && n < Number(pool.K) ? `; the jury draws ${Number(pool.K)}, so arbiters are repeated to fill its seats` : '') +
      '. ';
  }
  text += 'An exclusion can leave only arbiters the creator runs, which would then decide every submission, and a hard fail ' +
    "pays your bond to the creator. Look at who is left in the pool (the bounty's oracle check) before you submit, and skip " +
    'the bounty if the pool is small or mostly one operator\'s.';
  return { code: 'JURY_NARROWED_BY_CREATOR', label: 'The creator narrowed the jury pool', text };
}

/**
 * A jury that promotes every arbiter it draws (M = K; review 2026-12-09, H6). The round finishes only
 * if all K seats commit: one arbiter that misses its commit (an outage, a timeout, a dropped job)
 * fails the round. The contract allows it and no size class uses it. For a hunter a failed round is a
 * paid re-run; for an arbiter a missed commit in a FAILED round carries the aggregator's failed-round
 * penalty, which is higher than for a missed commit in a round that finishes. Information, not a
 * refusal. Returns `{ code, label, text }`, or null when M < K (or the jury is unknown).
 */
function juryNoSlackNotice(jury) {
  const K = Number(jury && jury.K);
  const M = Number(jury && jury.M);
  if (!(K > 0) || M !== K) return null;
  return {
    code: 'JURY_NEEDS_EVERY_COMMIT',
    label: 'Every drawn arbiter must commit',
    text: `This bounty's jury promotes all ${K} of the ${K} arbiters it draws (M = K): every seat must commit for a round to ` +
      'finish, and one missing commit (an arbiter outage, a timeout) fails the round. For a hunter a failed round has no ' +
      'result: the submission waits for a re-run, which costs another round fee and must be started within the re-run ' +
      'window. For an arbiter, missing a commit in a round that fails carries the aggregator\'s failed-round penalty, which ' +
      'can be several times the penalty for a missed commit in a round that finishes. The size classes all leave slack ' +
      '(M below K); this bounty\'s creator chose not to.',
  };
}

/**
 * Which of `presets` (shared/classPresets.js CLASS_PRESETS) have exactly this jury and decision rule
 * (K, M, N, P, timeout, Q, R, outcomes): their keys, possibly none. The bond and fees are amounts, not
 * part of the comparison. This file has no require calls (the client imports it), so the caller
 * passes the presets.
 */
function matchingPresets({ jury, quota, forfeitLine, outcomes } = {}, presets = []) {
  if (!jury) return [];
  return (presets || []).filter((c) =>
    ['K', 'M', 'N', 'P', 'timeout'].every((k) => Number(c.jury[k]) === Number(jury[k])) &&
    Number(c.quota) === Number(quota) && Number(c.forfeitLine) === Number(forfeitLine) &&
    Number(c.outcomes) === (Number(outcomes) === 1 ? 1 : 2)).map((c) => c.key);
}

/**
 * A jury or decision rule that is none of the size classes: `{ code, label, text }`, or null when it
 * is one of them (or the jury is unknown). The classes come from a model of collusion and cost; any
 * other combination is the creator's own and was not assessed. Information, not a refusal.
 */
function unusualJuryNotice(decision = {}, presets = []) {
  const jury = decision && decision.jury;
  if (!jury || !(Number(jury.K) > 0) || matchingPresets(decision, presets).length > 0) return null;
  const names = (presets || []).map((c) => c.name).filter(Boolean);
  return {
    code: 'JURY_NOT_A_SIZE_CLASS',
    label: 'Jury chosen by the creator, not a size class',
    text: `This bounty draws ${Number(jury.K)} arbiter${Number(jury.K) === 1 ? '' : 's'}, promotes ${Number(jury.M)}, counts ${Number(jury.N)} ` +
      `(clustering ${Number(jury.P)}), with a round timeout of ${Number(jury.timeout)} seconds; it passes at ` +
      `${Number(decision.quota)} of ${Number(jury.N)} scores at the threshold and hard-fails below ${Number(decision.forfeitLine)}. ` +
      `That is not one of the size classes${names.length ? ` (${names.join(', ')})` : ''}, whose juries were modelled for ` +
      'collusion and cost: the creator set these values, and nobody assessed this combination. Read them before you submit.',
  };
}

/**
 * A linked bounty whose terms on this server have not been read from the chain yet (the link was
 * made a moment ago, or the chain could not be read): what is shown is what the creator told the
 * API. `{ code, label, text }`.
 */
const TERMS_UNVERIFIED = {
  code: 'TERMS_NOT_READ_FROM_CHAIN',
  label: 'Terms not yet read from the chain',
  text: 'The jury, pass quota, forfeit line, bond, target and fee settings shown for this bounty are what its creator told ' +
    'this server; they have not been read from the contract yet. The contract\'s values are the ones that apply: read ' +
    'them (the on-chain status of the bounty, or getBounty) before you submit.',
};

/**
 * The record was an API job with no evaluation package on record, joined to its on-chain bounty by
 * creator and deadline alone. Its task text is then taken from the chain's package, not from what
 * the API was told. `{ code, label, text }`.
 */
const LINKED_WITHOUT_PACKAGE_CID = {
  code: 'LINKED_WITHOUT_PACKAGE_CID',
  label: 'Matched to its on-chain bounty by creator and deadline',
  text: 'This record was created through the API without an evaluation package on record and was matched to its on-chain ' +
    'bounty by creator and deadline, not by package. The title, description and work product type shown are read from ' +
    'the package the bounty names on chain (its evaluationCid), which is what the arbiters evaluate against; until that ' +
    'package has been read they are placeholders. Read the package itself before you work on it.',
};

module.exports = {
  LINKED_WITHOUT_PACKAGE_CID,
  CREATOR_TRUST, requiresCreatorTrust, creatorTrustNotice, bondForfeitText, bondForfeitNotice,
  juryNarrowedNotice, juryNoSlackNotice, matchingPresets, unusualJuryNotice, TERMS_UNVERIFIED,
};

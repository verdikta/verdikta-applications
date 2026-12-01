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

module.exports = { CREATOR_TRUST, requiresCreatorTrust, creatorTrustNotice, bondForfeitText, bondForfeitNotice };

// A first verdict is not the last word (owner, 2026-12-28): what the tool says of it before a commit is paid for, and
// when it prints a verdict. The dispute panel may judge a claim a second time (a confirmation of an award above the
// listing's size, the maker's dispute of a valid verdict, the hunter's appeal of an INVALID), and its outcome replaces
// the first, in either direction: ClaimLogic.finalize writes it over the claim round's. No chain here: the words, and
// which snapshot gets them. tool/test/appeal.test.js reads them off a real claim.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { wordingProblems } from '@verdikta/stake-attestation-shared';

import { commitNotice, firstVerdictNotice } from '../src/index.js';
import { lateClaimNotice } from '../src/notices.js';
import { firstVerdictOf } from '../src/status.js';

const NOW = 1_800_000_000n;
const DAY = 86_400n;
const TERMS = { listingId: 7n, bondWei: 1n, priceWei: 2n, feeWei: 1n, awards: [0n, 1n, 2n, 3n], lowestClass: 'MEDIUM', invited: false, fixWindow: 0n, revealWindow: 1n, disputeWindow: 1n, repo: 'https://example.invalid/r', baseCommit: 'a'.repeat(40) };
const times = { settleableAt: 0n, disputeDeadline: 0n, retriggerDeadline: 0n, appealDeadline: 0n, confirmOpensAt: 0n, confirmDeadline: 0n };
const snap = (over = {}, t = {}) => ({ state: 'Judged', outcome: 'MEDIUM', dispute: 'None', disputeKind: 'None', late: false, chainTime: NOW, ...over, times: { ...times, ...t } });

test('before a commit: two lines say that a first verdict can change, both ways, with the listing\'s own confirmation size', () => {
  const [what, when] = firstVerdictNotice({ confirmAboveWei: 0n });
  assert.match(what, /^A first verdict can change: when the dispute panel judges the claim a second time, its outcome replaces the first, up or down\./);
  assert.match(what, /the same class, a higher or a lower one, DUPLICATE \(bond back, no award\) or INVALID \(the bond goes to the maker unless that INVALID is narrow, and you cannot appeal it\)\.$/);
  assert.match(when, /for every counted award on this listing \(its confirmation size is 0\)/);
  assert.match(when, /for any valid verdict the maker disputes inside the dispute window/);
  assert.match(when, /for a first INVALID you appeal inside the same window\.$/);
  // a size above 0 is said in ETH; with none read, the listing's size is named and no figure given
  assert.match(firstVerdictNotice({ confirmAboveWei: 2n * 10n ** 17n })[1], /for an award above 0\.2 ETH, this listing's confirmation size,/);
  assert.match(firstVerdictNotice()[1], /for an award above the listing's confirmation size,/);
  assert.equal(firstVerdictNotice({ confirmAboveWei: 5n }).length, 2, 'two lines');
});

test('the terms commit prints carry both lines, after the windows; a late claim\'s carry its own, with no confirmation', () => {
  const text = commitNotice({ ...TERMS, confirmAboveWei: 0n });
  const lines = text.split('\n');
  const at = lines.findIndex((l) => l.startsWith('The fix window is '));
  assert.deepEqual(lines.slice(at + 1, at + 3), firstVerdictNotice({ confirmAboveWei: 0n }));
  // the terms an older caller builds, with no size: the lines are there, and name no figure
  assert.ok(commitNotice(TERMS).includes(firstVerdictNotice().join('\n')));
  // whatever else the caller's object carries, a commit's notice is a commit's
  assert.equal(commitNotice({ ...TERMS, late: true }), commitNotice(TERMS));
  const late = firstVerdictNotice({ late: true });
  assert.match(late[0], /its outcome replaces the first, up or down, and is final\. An INVALID from the panel sends the bond to the maker unless that INVALID is narrow, and you cannot appeal it\.$/);
  assert.match(late[1], /^On a late claim that second judgement comes for any valid verdict the maker disputes inside the dispute window, and for a first INVALID you appeal inside the same window\. No confirmation round follows: a late claim has no award\.$/);
  const lateText = lateClaimNotice({ ...TERMS, state: 'Rolled', successor: 9n, pendingClaims: 0n, headClaim: 0n, lateOpenClaims: 0n });
  assert.ok(lateText.includes(late.join('\n')), 'a late claim\'s terms');
  assert.doesNotMatch(lateText, /every counted award/);
  for (const t of [text, lateText, ...firstVerdictNotice({ confirmAboveWei: 3n })]) assert.deepEqual(wordingProblems(t), [], t);
});

test('which judged claim is told its verdict is not final: only one the dispute panel may still replace', () => {
  // a valid verdict above the size: until the confirmation deadline
  const waits = { disputeDeadline: NOW + 3n * DAY, confirmOpensAt: NOW + 3n * DAY, confirmDeadline: NOW + 6n * DAY };
  assert.equal(firstVerdictOf(snap({}, waits)), 'confirmation');
  assert.equal(firstVerdictOf(snap({ chainTime: NOW + 4n * DAY }, { ...waits, disputeDeadline: 0n })), 'confirmation');
  assert.equal(firstVerdictOf(snap({ dispute: 'NoVerdict', disputeKind: 'Maker' }, { ...waits, disputeDeadline: 0n })), 'confirmation', 'a maker\'s dispute with no verdict is not the confirmation');
  assert.equal(firstVerdictOf(snap({ chainTime: NOW + 6n * DAY }, { ...waits, disputeDeadline: 0n })), null, 'from the deadline the first verdict pays');
  // a valid verdict at or below it: while the maker may dispute
  assert.equal(firstVerdictOf(snap({}, { disputeDeadline: NOW + DAY })), 'dispute');
  assert.equal(firstVerdictOf(snap({ chainTime: NOW + DAY }, { disputeDeadline: NOW + DAY })), null);
  // an INVALID: while its hunter may appeal, or send the appeal's round once more
  assert.equal(firstVerdictOf(snap({ outcome: 'INVALID' }, { appealDeadline: NOW + DAY })), 'appeal');
  assert.equal(firstVerdictOf(snap({ outcome: 'INVALID' }, { appealDeadline: NOW })), null);
  assert.equal(firstVerdictOf(snap({ outcome: 'INVALID', dispute: 'NoVerdict', disputeKind: 'Appeal' }, { retriggerDeadline: NOW + DAY })), 'appealRetrigger');
  // an open round of the panel
  for (const disputeKind of ['Maker', 'Confirmation', 'Appeal']) assert.equal(firstVerdictOf(snap({ state: 'Disputed', dispute: 'Pending', disputeKind })), 'round', disputeKind);
  // final: a verdict of the panel, a DUPLICATE, a claim settled or not judged
  for (const dispute of ['Held', 'Overturned']) assert.equal(firstVerdictOf(snap({ dispute, disputeKind: 'Confirmation' }, waits)), null, dispute);
  assert.equal(firstVerdictOf(snap({ outcome: 'DUPLICATE' }, { disputeDeadline: NOW + DAY, appealDeadline: NOW + DAY })), null);
  assert.equal(firstVerdictOf(snap({ state: 'Settled' }, waits)), null);
  assert.equal(firstVerdictOf(snap({ state: 'Revealed', outcome: null })), null);
});

test('the rules those words rest on are the contract\'s', () => {
  const logic = fs.readFileSync(new URL('../../onchain/contracts/libraries/ClaimLogic.sol', import.meta.url), 'utf8');
  const fn = (name) => new RegExp(`\\n {4}function ${name}\\([\\s\\S]*?\\n {4}\\}`).exec(logic)[0];
  // a verdict of either kind of round is written over the claim's vector and outcome
  const finalize = fn('finalize');
  assert.ok(finalize.indexOf('c.outcome = StakeAttestation.Outcome(outcome);') < finalize.indexOf('if (!disputed) {'));
  // the hunter appeals only an INVALID no round of the panel has judged: "you cannot appeal it"
  assert.match(fn('appeal'), /require\(c\.dispute == StakeAttestation\.DisputeResult\.None, "already disputed"\);\s*require\(c\.outcome == StakeAttestation\.Outcome\.INVALID, "not INVALID"\);/);
  // the maker disputes any valid verdict inside the dispute window
  assert.match(fn('dispute'), /require\(uint8\(c\.outcome\) >= ClaimRules\.LOW, "not a valid outcome"\);\s*require\(block\.timestamp < uint256\(c\.judgedAt\) \+ l\.disputeWindow, "dispute window over"\);/);
  // an INVALID's bond goes to the maker unless it is narrow
  assert.match(fn('settle'), /if \(ClaimRules\.isNarrowInvalid\(outcome, mass, l\.narrowInvalidFloor\)\) \{[\s\S]*?\} else \{\s*payee = l\.maker;\s*\}/);
  // the size the terms state is the listing's own, as getListing has it
  assert.match(fs.readFileSync(new URL('../src/listing.js', import.meta.url), 'utf8'), /confirmAboveWei: l\.confirmAboveWei,/);
});

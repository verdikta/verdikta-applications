// A first verdict is not the last word (owner, 2026-12-28): what the listing's page and the claim's page say of it.
// The dispute panel may judge a claim a second time (a confirmation of an award above the listing's size, the maker's
// dispute of a valid verdict, the hunter's appeal of an INVALID), and its outcome replaces the first, in either
// direction. A hunter reads that before committing, on the listing's page, and again when the first verdict arrives,
// on the claim's page, for as long as a second judgement may still come. Each statement is held here to the
// contract's source, and the page's choice of words to the reads it is made from.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { firstVerdictView } from '../src/lib/claimActions.js';
import { STRINGS, fill } from '../src/strings.js';
import { wordingProblems } from '../e2e/support/wording.js';

const C = STRINGS.claim;
const N = C.notFinal;
const read = (...parts) => fs.readFileSync(new URL(`../../${parts.join('/')}`, import.meta.url), 'utf8');
const LOGIC = read('onchain', 'contracts', 'libraries', 'ClaimLogic.sol');
const RULES = read('onchain', 'contracts', 'libraries', 'ClaimRules.sol');
/** One external or internal function of ClaimLogic, its signature to its closing brace. */
const fn = (name) => {
  const m = new RegExp(`\\n {4}function ${name}\\([\\s\\S]*?\\n {4}\\}`).exec(LOGIC);
  assert.ok(m, `ClaimLogic.${name}`);
  return m[0];
};

const NOW = 1_800_000_000n;
const DAY = 86_400n;
const base = {
  state: 'Judged', outcome: 'MEDIUM', dispute: 'None', disputeKind: 'None', late: false, now: NOW,
  disputeDeadline: 0n, appealDeadline: 0n, retriggerDeadline: 0n, confirmOpensAt: 0n, confirmDeadline: 0n,
};
const v = (over) => firstVerdictView({ ...base, ...over });
// a valid verdict just judged: the dispute window runs for 3 days, and the confirmation's for 3 more
const awaiting = { disputeDeadline: NOW + 3n * DAY, confirmOpensAt: NOW + 3n * DAY, confirmDeadline: NOW + 6n * DAY };

test('the contract: a verdict of the dispute panel replaces the first, in either direction, and is the one settle applies', () => {
  const finalize = fn('finalize');
  // the panel's vector and outcome are written over the claim round's before the two kinds of round part ways
  const write = finalize.indexOf('c.outcome = StakeAttestation.Outcome(outcome);');
  assert.ok(write > 0 && write < finalize.indexOf('if (!disputed) {'), 'a verdict of either kind of round is stored as the claim\'s outcome');
  assert.match(finalize, /bool held = outcome == uint8\(c\.disputedOutcome\);\s*c\.dispute = held \? StakeAttestation\.DisputeResult\.Held : StakeAttestation\.DisputeResult\.Overturned;/);
  // a round with no verdict leaves the first verdict: only the result is recorded
  assert.match(finalize, /\} else \{\s*c\.dispute = StakeAttestation\.DisputeResult\.NoVerdict;/);
  // settle: an INVALID's bond goes to the maker unless the vector settle applies is narrow; any other outcome returns it
  const settle = fn('settle');
  assert.match(settle, /payee = hunter;\s*if \(outcome == ClaimRules\.INVALID\) \{[\s\S]*?if \(ClaimRules\.isNarrowInvalid\(outcome, mass, l\.narrowInvalidFloor\)\) \{[\s\S]*?\} else \{\s*payee = l\.maker;\s*\}/);
  assert.match(settle, /uint256 award = late \? 0 : ClaimRules\.awardFor\(l\.awards, uint8\(l\.lowestClassCounted\), outcome\);/);
  // a class below the listing's lowest counted class pays nothing
  assert.match(RULES, /if \(outcome < LOW \|\| outcome < lowestCounted\) return 0;\s*return awards\[outcome - LOW\];/);
});

test('the contract: the three ways to the dispute panel, each with its window, and no appeal of an INVALID the panel gave', () => {
  // the maker, of any valid verdict, inside the dispute window
  const dispute = fn('dispute');
  assert.match(dispute, /require\(c\.dispute == StakeAttestation\.DisputeResult\.None, "already disputed"\);\s*require\(uint8\(c\.outcome\) >= ClaimRules\.LOW, "not a valid outcome"\);\s*require\(block\.timestamp < uint256\(c\.judgedAt\) \+ l\.disputeWindow, "dispute window over"\);/);
  // a confirmation, from the end of the dispute window until the reveal window after it, for an award above the size
  const confirm = fn('confirm');
  assert.match(confirm, /require\(awaitsConfirmation\(c, l\), "no confirmation due"\);\s*uint256 opensAt = uint256\(c\.judgedAt\) \+ l\.disputeWindow;\s*require\(block\.timestamp >= opensAt, "dispute window open"\);\s*require\(block\.timestamp < opensAt \+ l\.revealWindow, "confirmation deadline over"\);/);
  assert.match(RULES, /return !late && !panelVerdict && award > confirmAboveWei;/);
  // the hunter, of an INVALID no round of the panel has judged, inside the same window
  const appeal = fn('appeal');
  assert.match(appeal, /require\(msg\.sender == c\.hunter, "not hunter"\);/);
  assert.match(appeal, /require\(c\.dispute == StakeAttestation\.DisputeResult\.None, "already disputed"\);\s*require\(c\.outcome == StakeAttestation\.Outcome\.INVALID, "not INVALID"\);\s*require\(block\.timestamp < uint256\(c\.judgedAt\) \+ l\.disputeWindow, "appeal window over"\);/);
  // with no verdict of the panel, a claim that awaits its confirmation pays its first verdict from the deadline
  assert.match(fn('settle'), /if \(awaitsConfirmation\(c, l\)\) \{[\s\S]*?block\.timestamp >= ClaimRules\.confirmDeadline\(c\.judgedAt, l\.disputeWindow, l\.revealWindow\),\s*"awaiting confirmation"/);
});

test('a valid verdict above the confirmation size: not final from the verdict until the panel judges it or the deadline passes', () => {
  // inside the dispute window: the maker's dispute, or else the confirmation
  assert.deepEqual(v(awaiting), {
    why: { key: 'disputeThenConfirmation', opensAt: NOW + 3n * DAY, deadline: NOW + 6n * DAY },
    replaces: 'replacesValid',
    otherwise: { key: 'elseConfirmation', deadline: NOW + 6n * DAY },
  });
  // the dispute window over: the confirmation alone
  assert.equal(v({ ...awaiting, disputeDeadline: 0n, now: NOW + 3n * DAY }).why.key, 'confirmation');
  // a maker's dispute that returned no verdict is not the confirmation: one may still start
  assert.equal(v({ ...awaiting, dispute: 'NoVerdict', disputeKind: 'Maker', disputeDeadline: 0n }).why.key, 'confirmation');
  // a confirmation round with no verdict: another may start until the deadline
  assert.equal(v({ ...awaiting, dispute: 'NoVerdict', disputeKind: 'Confirmation', disputeDeadline: 0n, now: NOW + 4n * DAY }).why.key, 'confirmation');
  // from the deadline, with no round open, the first verdict pays: nothing can replace it
  assert.equal(v({ ...awaiting, disputeDeadline: 0n, now: NOW + 6n * DAY }), null);
});

test('a valid verdict at or below the size: not final while the maker may dispute it, and final from the end of the window', () => {
  assert.deepEqual(v({ disputeDeadline: NOW + 3n * DAY }), { why: { key: 'dispute', until: NOW + 3n * DAY }, replaces: 'replacesValid', otherwise: { key: 'elseDispute' } });
  assert.equal(v({ disputeDeadline: NOW + 3n * DAY, now: NOW + 3n * DAY }), null, 'the window is half-open');
  assert.equal(v({}), null, 'no window open, no confirmation due');
  // a late claim pays no award, so it has no confirmation; its valid verdict may still be disputed
  assert.equal(v({ late: true, disputeDeadline: NOW + DAY }).replaces, 'replacesValidLate');
});

test('an INVALID: not final while the hunter may appeal it, or send an appeal\'s round with no verdict once more', () => {
  const invalid = { outcome: 'INVALID' };
  assert.deepEqual(v({ ...invalid, appealDeadline: NOW + DAY }), { why: { key: 'appeal', until: NOW + DAY }, replaces: 'replacesInvalid', otherwise: { key: 'elseAppeal' } });
  assert.equal(v({ ...invalid, appealDeadline: NOW }), null, 'the appeal window over');
  assert.deepEqual(v({ ...invalid, dispute: 'NoVerdict', disputeKind: 'Appeal', retriggerDeadline: NOW + DAY }), {
    why: { key: 'appealRetrigger', until: NOW + DAY }, replaces: 'replacesInvalid', otherwise: { key: 'elseAppealRetrigger' },
  });
  assert.equal(v({ ...invalid, dispute: 'NoVerdict', disputeKind: 'Appeal', retriggerDeadline: 0n }), null, 'the one re-trigger used, or its window over');
  assert.equal(v({ ...invalid, late: true, appealDeadline: NOW + DAY }).replaces, 'replacesInvalidLate');
});

test('a round of the dispute panel that is open: the first verdict is not final, whoever asked for the round', () => {
  const open = { state: 'Disputed', dispute: 'Pending' };
  assert.deepEqual(v({ ...open, disputeKind: 'Confirmation', confirmOpensAt: NOW - DAY, confirmDeadline: NOW + 2n * DAY }), {
    why: { key: 'confirmationRound' }, replaces: 'replacesValid', otherwise: { key: 'elseConfirmation', deadline: NOW + 2n * DAY },
  });
  // the maker's dispute: with no verdict the first stands, and a confirmation may still follow when one is due
  assert.deepEqual(v({ ...open, disputeKind: 'Maker' }).otherwise, { key: 'elseMakerRound' });
  assert.deepEqual(v({ ...open, disputeKind: 'Maker', confirmOpensAt: NOW + DAY, confirmDeadline: NOW + 4n * DAY }).otherwise, { key: 'elseMakerRoundConfirmation', deadline: NOW + 4n * DAY });
  assert.equal(v({ ...open, disputeKind: 'Maker' }).why.key, 'makerRound');
  assert.deepEqual(v({ ...open, outcome: 'INVALID', disputeKind: 'Appeal' }), { why: { key: 'appealRound' }, replaces: 'replacesInvalid', otherwise: { key: 'elseAppealRound' } });
});

test('nothing is said once no second judgement can follow: a verdict of the panel, a DUPLICATE, a claim settled or not judged', () => {
  for (const dispute of ['Held', 'Overturned']) {
    for (const disputeKind of ['Maker', 'Confirmation', 'Appeal']) {
      for (const outcome of ['INVALID', 'DUPLICATE', 'LOW', 'CRITICAL']) assert.equal(v({ outcome, dispute, disputeKind, ...awaiting }), null, `${disputeKind} ${dispute} ${outcome}`);
    }
  }
  assert.equal(v({ outcome: 'DUPLICATE', disputeDeadline: NOW + DAY, appealDeadline: NOW + DAY }), null, 'a DUPLICATE settles at once: no dispute, no appeal, no confirmation');
  assert.equal(v({ state: 'Settled', ...awaiting }), null);
  assert.equal(v({ state: 'Expired', ...awaiting }), null);
  assert.equal(v({ state: 'Revealed', outcome: null }), null);
  assert.equal(v({ state: 'RoundFailed', outcome: null }), null);
});

test('every line the page may show is a string of its own, with the times its case gives and no other', () => {
  const cases = [
    v(awaiting), v({ ...awaiting, disputeDeadline: 0n }), v({ disputeDeadline: NOW + DAY }), v({ late: true, disputeDeadline: NOW + DAY }),
    v({ outcome: 'INVALID', appealDeadline: NOW + DAY }), v({ outcome: 'INVALID', late: true, appealDeadline: NOW + DAY }),
    v({ outcome: 'INVALID', dispute: 'NoVerdict', disputeKind: 'Appeal', retriggerDeadline: NOW + DAY }),
    v({ state: 'Disputed', dispute: 'Pending', disputeKind: 'Maker' }), v({ state: 'Disputed', dispute: 'Pending', disputeKind: 'Maker', ...awaiting }),
    v({ state: 'Disputed', dispute: 'Pending', disputeKind: 'Confirmation', ...awaiting }), v({ state: 'Disputed', dispute: 'Pending', outcome: 'INVALID', disputeKind: 'Appeal' }),
  ];
  const used = new Set();
  for (const c of cases) {
    assert.ok(c, 'a case of this list is not final');
    for (const part of [c.why, c.otherwise]) {
      const { key, ...times } = part;
      used.add(key);
      assert.equal(typeof N[key], 'string', key);
      const asked = [...N[key].matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
      assert.deepEqual([...new Set(asked)], Object.keys(times).sort(), `${key}: the placeholders are the times the view gives`);
      assert.doesNotMatch(fill(N[key], Object.fromEntries(Object.keys(times).map((k) => [k, 'T']))), /[{}]/, key);
    }
    used.add(c.replaces);
    assert.equal(typeof N[c.replaces], 'string', c.replaces);
    assert.doesNotMatch(N[c.replaces], /[{}]/, `${c.replaces} takes no value`);
  }
  assert.deepEqual([...used].sort(), Object.keys(N).sort(), 'every string of the box is shown in some case, and every case has its strings');
});

test('the words: a first verdict is called one, both directions are said, and the bond\'s loss is not softened', () => {
  assert.equal(C.firstVerdict, 'First verdict (not final)');
  assert.notEqual(C.firstVerdict, C.outcome);
  for (const key of ['dispute', 'disputeThenConfirmation', 'confirmation', 'makerRound', 'confirmationRound', 'appeal', 'appealRound', 'appealRetrigger']) {
    assert.match(N[key], /^This first verdict is not final\./, key);
  }
  // what the panel's outcome can be, on a valid first verdict: the same, higher, lower, DUPLICATE, INVALID
  for (const key of ['replacesValid', 'replacesValidLate']) {
    assert.match(N[key], /up or down/, key);
    assert.match(N[key], /the same class, a higher or a lower one/, key);
    assert.match(N[key], /DUPLICATE/, key);
    assert.match(N[key], /INVALID/, key);
    assert.match(N[key], /cannot appeal/, key);
    assert.match(N[key], /is final/, key);
  }
  assert.match(N.replacesValid, /INVALID \(bond to the maker unless that INVALID is narrow, and the hunter cannot appeal it\)/);
  assert.match(N.replacesValid, /DUPLICATE \(bond back, no award\)/);
  assert.match(N.replacesValid, /none below the listing's lowest counted class/);
  assert.match(N.replacesValidLate, /A late claim pays no award in any class/);
  assert.match(N.replacesInvalid, /INVALID again \(bond to the maker unless the panel's INVALID is narrow\)/);
  // with no second verdict, the first one stands or pays
  for (const key of ['elseDispute', 'elseMakerRound', 'elseMakerRoundConfirmation']) assert.match(N[key], /this (first )?verdict stands/, key);
  assert.match(N.elseConfirmation, /this first verdict pays, from \{deadline\}/);
  for (const key of ['elseAppeal', 'elseAppealRound', 'elseAppealRetrigger']) assert.match(N[key], /the INVALID stands/, key);
  // "confirms it" read like a formality: the confirmation is a second judgement wherever a hunter reads of it
  const said = [STRINGS.chain.size, STRINGS.chain.sizeAll, STRINGS.chain.firstVerdict, ...Object.values(C.confirmationStates), ...Object.values(N)];
  for (const s of said) {
    assert.doesNotMatch(s, /confirms? it before it pays|to confirm it|confirmed the outcome/, s);
    assert.deepEqual(wordingProblems(s), [], s);
  }
  for (const s of [STRINGS.chain.size, STRINGS.chain.sizeAll, C.confirmationStates.awaiting]) assert.match(s, /waits for a second judgement/, s);
  for (const k of ['held', 'overturned']) assert.match(C.confirmationStates[k], /judged the claim a second time/, k);
});

test('the listing\'s page says it before a hunter commits: the outcome can go up or down, the bond can be lost, and how a claim gets to the panel', () => {
  const s = STRINGS.chain.firstVerdict;
  assert.match(s, /^A first verdict can change\./);
  assert.match(s, /its outcome replaces the first, up or down/);
  assert.match(s, /the same class, a higher or a lower one, DUPLICATE \(bond back, no award\) or INVALID \(bond to the maker unless that INVALID is narrow, with no appeal\)/);
  assert.match(s, /for an award above the confirmation size/);
  assert.match(s, /for any valid verdict the maker disputes inside the dispute window/);
  assert.match(s, /for a first INVALID the hunter appeals inside the same window/);
  assert.doesNotMatch(s, /[{}]/, 'one line of page text, with no value of its own');
  // drawn beside the confirmation size, and the claim's page draws its label and its box from the view
  const fund = read('client', 'src', 'components', 'FundPage.jsx');
  assert.ok(fund.indexOf('data-testid="listing-size"') < fund.indexOf('data-testid="listing-first-verdict"'), 'under the confirmation size');
  assert.match(fund, /<li data-testid="listing-first-verdict">\{STRINGS\.chain\.firstVerdict\}<\/li>/);
  const claim = read('client', 'src', 'components', 'ClaimPage.jsx');
  assert.match(claim, /label: first \? C\.firstVerdict : C\.outcome, value: OUTCOMES\[Number\(c\.outcome\)\]/);
  for (const part of ['why', 'replaces', 'otherwise']) assert.match(claim, new RegExp(`data-testid="claim-not-final-${part}"`), part);
});

test('the documents say the same: agents.txt in a claim\'s life, the README beside the hunter tool, each under "A first verdict can change"', () => {
  const agents = read('client', 'public', 'agents.txt');
  const flat = (text) => text.replace(/\s+/g, ' ');
  const start = agents.indexOf('\nA first verdict can change. ');
  assert.ok(start > agents.indexOf('\n## 3. ') && start < agents.indexOf('\n## 4. '), 'in section 3, a claim\'s life');
  const para = flat(agents.slice(start, agents.indexOf('\nLate claims. ', start)));
  assert.match(para, /its outcome then replaces the first, up or down, and is final/);
  assert.match(para, /INVALID: your bond goes to the maker, unless that INVALID is narrow \(section 1\)\. You cannot appeal an INVALID the dispute panel gave\./);
  assert.match(para, /A valid verdict whose award is above the listing's `confirmAboveWei` waits for a second judgement before anything is paid/);
  assert.match(para, /The maker's dispute, of any valid verdict, counted or not, until `disputeDeadline\(claimId\)`\./);
  assert.match(para, /Your own appeal of a first INVALID, until `appealDeadline\(claimId\)`/);
  assert.match(para, /A first DUPLICATE goes to no panel and settles at once\./);
  assert.match(para, /If no round of the panel returns a verdict, the first verdict stands/);
  // the words it quotes are the tool's and the page's own
  assert.match(para, /prints "a first verdict, not final" beside the outcome/);
  assert.match(read('tool', 'src', 'cli.js'), /return ', a first verdict, not final';/);
  assert.ok(para.includes(`labels the outcome "${C.firstVerdict}"`), 'the page\'s label, as agents.txt quotes it');
  const readme = read('README.md');
  const hunter = readme.slice(readme.indexOf('\n## The hunter tool\n'), readme.indexOf('\n## The client\n'));
  assert.match(hunter, /\n### A first verdict can change\n/);
  assert.match(flat(hunter), /its outcome then replaces the first, up or down, and is final/);
  assert.match(flat(hunter), /The bond to the maker, unless the panel's vector is a narrow INVALID; the hunter cannot appeal it/);
});

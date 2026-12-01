import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { CREATOR_TRUST, requiresCreatorTrust } = require('../../../shared/creatorTrust.js');

const read = (page) => fs.readFileSync(new URL(`../../src/pages/${page}`, import.meta.url), 'utf8');

test('an open bounty with a creator window requires trust; a targeted or window-less one does not', () => {
  assert.equal(requiresCreatorTrust({ creatorAssessmentWindowSize: 900 }), true);
  assert.equal(requiresCreatorTrust({ creatorAssessmentWindowSize: 900, targetHunter: `0x${'a'.repeat(40)}` }), false);
  assert.equal(requiresCreatorTrust({ creatorAssessmentWindowSize: 0 }), false);
});

test('the list, the bounty page, the submit page and the create form all show the notice', () => {
  for (const page of ['Home.jsx', 'BountyDetails.jsx', 'SubmitWork.jsx']) {
    const text = read(page);
    assert.ok(text.includes("shared/creatorTrust.js"), `${page} does not import the rule`);
    assert.ok(text.includes('requiresCreatorTrust(job)'), `${page} does not apply the rule`);
    assert.ok(text.includes('CREATOR_TRUST.hunter'), `${page} does not show the hunter's notice`);
  }
  assert.ok(read('CreateBounty.jsx').includes('CREATOR_TRUST.creator'), 'the create form does not warn the creator');
  // the bounty page no longer promises what the escrow cannot hold on such a bounty
  assert.ok(read('BountyDetails.jsx').includes('payment not guaranteed'));
  assert.ok(CREATOR_TRUST.label.length > 0);
});

test('the bounty page and the submit page say that a hard fail pays the bond to the creator', () => {
  const { bondForfeitNotice } = require('../../../shared/creatorTrust.js');
  assert.match(bondForfeitNotice({ bondWei: '1', forfeitLine: 2, N: 4 }).text, /fewer than 2 of the 4 arbiters.*creator/);
  assert.equal(bondForfeitNotice({ bondWei: '0' }), null);
  for (const page of ['BountyDetails.jsx', 'SubmitWork.jsx']) {
    assert.ok(read(page).includes('bondForfeitNotice('), `${page} does not show the bond notice`);
  }
});

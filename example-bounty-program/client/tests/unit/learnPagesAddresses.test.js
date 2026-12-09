// Cut-over guard (review 2026-12-09). The static learn pages name the escrow by address, and on this branch that
// address is still the v1 escrow: no v2 address is recorded for any network yet, and one is not to be invented.
// This test passes while v2 is not deployed, and FAILS as soon as the skill's deployments.json records a v2 escrow
// for Base while a learn page still sends readers to the v1 contract.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const V1_ESCROW_BASE = '0xA741eFf41Bcf14793E61CEbB4179E05C9124D3f6';
const read = (rel) => fs.readFileSync(new URL(rel, import.meta.url), 'utf8');
const PAGES = ['../../public/learn/index.html', '../../public/learn/faq/index.html'];
const deployments = JSON.parse(read('../../../../skills/verdikta-bounties-onboarding/scripts/deployments.json'));

test('the learn pages name the v1 escrow only while no v2 escrow is recorded for Base', () => {
  const v2 = deployments.base?.address ?? null;
  for (const rel of PAGES) {
    const html = read(rel);
    const namesV1 = html.toLowerCase().includes(V1_ESCROW_BASE.toLowerCase());
    if (v2 === null) {
      // nothing to point at yet: the pages are left as they are, and carry the marker that says so
      if (namesV1) assert.match(html, /CUT-OVER \(v2\)/, `${rel} marks its v1 address for the cut-over`);
      continue;
    }
    assert.ok(!namesV1, `${rel} still names the v1 escrow ${V1_ESCROW_BASE}; deployments.json records the v2 escrow ${v2}`);
    assert.ok(html.toLowerCase().includes(String(v2).toLowerCase()), `${rel} names the v2 escrow ${v2}`);
  }
});

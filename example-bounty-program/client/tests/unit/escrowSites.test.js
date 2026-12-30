// More than one BountyEscrow on a network: the footer's contract menu is built from
// GET /api/escrows, and a retired escrow's site sends creators to the current one.
import test from 'node:test';
import assert from 'node:assert/strict';
import { escrowMenu, createSite, escrowMismatch, safeSiteUrl, shortAddress } from '../../src/utils/escrowSites.js';

const OWN = '0x' + '11'.repeat(20);
const A = '0x' + 'aa'.repeat(20);
const B = '0x' + 'bb'.repeat(20);

test('no directory, or one without others: only this site, so no menu is shown', () => {
  assert.equal(escrowMenu(null, OWN).length, 1);
  assert.equal(escrowMenu({ escrow: { address: OWN }, others: [] }, OWN).length, 1);
  assert.deepEqual(escrowMenu(null, ''), []);
});

test('this site comes first, then the others with their role and label', () => {
  const menu = escrowMenu({
    escrow: { address: OWN, retired: false },
    others: [{ address: A, siteUrl: 'https://old.example', label: 'aggregator of 2026-12-11', current: false }]
  }, OWN);
  assert.deepEqual(menu, [
    { address: OWN, siteUrl: null, here: true, text: '0x1111…1111 · this site (current)' },
    { address: A, siteUrl: 'https://old.example', here: false, text: '0xaaaa…aaaa · earlier · aggregator of 2026-12-11' }
  ]);
});

test('on a retired escrow the entry for this site says so and the current one is marked', () => {
  const menu = escrowMenu({ escrow: { address: OWN, retired: true }, others: [{ address: B, siteUrl: 'https://new.example/', current: true }] }, OWN);
  assert.equal(menu[0].text, '0x1111…1111 · this site (earlier contract)');
  assert.equal(menu[1].text, '0xbbbb…bbbb · current');
  assert.equal(menu[1].siteUrl, 'https://new.example');
});

test('entries the page could not safely open are left out', () => {
  const menu = escrowMenu({
    escrow: { address: OWN },
    others: [
      { address: A, siteUrl: 'javascript:alert(1)' },
      { address: 'nope', siteUrl: 'https://x.example' },
      { address: OWN, siteUrl: 'https://self.example' },
      { address: B, siteUrl: 'https://user:pw@x.example' },
      { address: B, siteUrl: 'https://ok.example' },
      { address: B.toUpperCase().replace('0X', '0x'), siteUrl: 'https://twice.example' },
      null
    ]
  }, OWN);
  assert.deepEqual(menu.map((e) => e.siteUrl), [null, 'https://ok.example']);
});

test('a label is cut at 80 characters', () => {
  const menu = escrowMenu({ escrow: { address: OWN }, others: [{ address: A, siteUrl: 'https://a.example', label: 'x'.repeat(200) }] }, OWN);
  assert.ok(menu[1].text.length <= '0xaaaa…aaaa · earlier · '.length + 80);
});

test('createSite: only a retired escrow with a usable current site', () => {
  assert.equal(createSite(null), null);
  assert.equal(createSite({ escrow: { retired: false }, createAt: { address: A, siteUrl: 'https://new.example' } }), null);
  assert.equal(createSite({ escrow: { retired: true }, createAt: null }), null);
  assert.equal(createSite({ escrow: { retired: true }, createAt: { address: A, siteUrl: 'data:text/html,x' } }), null);
  assert.deepEqual(createSite({ escrow: { retired: true }, createAt: { address: A, siteUrl: 'https://new.example/' } }), { address: A, siteUrl: 'https://new.example' });
});

test('escrowMismatch: the server serves another escrow than the build signs for', () => {
  assert.equal(escrowMismatch({ escrow: { address: A } }, OWN), true);
  assert.equal(escrowMismatch({ escrow: { address: OWN.toUpperCase().replace('0X', '0x') } }, OWN), false);
  assert.equal(escrowMismatch(null, OWN), false);
  assert.equal(escrowMismatch({ escrow: { address: A } }, ''), false);
});

test('safeSiteUrl and shortAddress', () => {
  assert.equal(safeSiteUrl('http://localhost:5173/'), 'http://localhost:5173');
  assert.equal(safeSiteUrl('ftp://x'), null);
  assert.equal(shortAddress(OWN), '0x1111…1111');
  assert.equal(shortAddress('abc'), 'abc');
});

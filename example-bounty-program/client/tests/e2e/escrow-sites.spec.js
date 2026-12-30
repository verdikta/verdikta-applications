import { expect, test } from './fixtures.js';

// More than one BountyEscrow on a network: one site serves one escrow, GET /api/escrows names
// the others, and the footer's contract menu goes from one site to another.
const OWN = '0x1111111111111111111111111111111111111111';
const OTHER = '0x' + 'aa'.repeat(20);

function serve(page, body) {
  return page.route('**/api/escrows', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }));
}

test('a site with no other escrow shows no contract menu and keeps Create Bounty', async ({ page }) => {
  await serve(page, { success: true, escrow: { address: OWN, retired: false, current: true }, others: [], createAt: null });
  await page.goto('/');
  await expect(page.locator('#primary-nav').getByRole('link', { name: 'Create Bounty' })).toBeVisible();
  await expect(page.locator('.escrow-switcher')).toHaveCount(0);
  await expect(page.locator('.escrow-notice')).toHaveCount(0);
});

test('an older server without the route changes nothing', async ({ page }) => {
  await page.route('**/api/escrows', (route) => route.fulfill({ status: 404, contentType: 'application/json', body: '{"success":false}' }));
  await page.goto('/');
  await expect(page.locator('#primary-nav').getByRole('link', { name: 'Create Bounty' })).toBeVisible();
  await expect(page.locator('.escrow-switcher')).toHaveCount(0);
});

test('the contract menu lists the other escrows and opens the chosen one\'s site', async ({ page }) => {
  await serve(page, {
    success: true,
    escrow: { address: OWN, retired: false, current: true },
    others: [{ address: OTHER, siteUrl: 'http://localhost:1/earlier', label: 'aggregator of 2026-12-11', current: false }],
    createAt: null
  });
  await page.goto('/');
  const select = page.getByLabel('BountyEscrow contract');
  await expect(select).toBeVisible();
  await expect(select.locator('option')).toHaveText([
    '0x1111…1111 · this site (current)',
    '0xaaaa…aaaa · earlier · aggregator of 2026-12-11'
  ]);
  const left = page.waitForRequest((r) => r.url().startsWith('http://localhost:1/earlier'));
  await select.selectOption(OTHER);
  await left;
});

test('a retired escrow\'s site says so, hides Create Bounty and sends creators to the current site', async ({ page }) => {
  await serve(page, {
    success: true,
    escrow: { address: OWN, retired: true, current: false },
    others: [{ address: OTHER, siteUrl: 'http://localhost:1/current', label: '', current: true }],
    createAt: { address: OTHER, siteUrl: 'http://localhost:1/current' }
  });
  await page.goto('/');
  await expect(page.locator('.escrow-notice')).toContainText('earlier bounty contract');
  await expect(page.locator('.escrow-notice a')).toHaveAttribute('href', 'http://localhost:1/current');
  await expect(page.locator('#primary-nav').getByRole('link', { name: 'Create Bounty' })).toHaveCount(0);
  await page.goto('/create');
  await expect(page.getByRole('heading', { name: 'This contract takes no new bounties here' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Create a bounty on the current site' })).toHaveAttribute('href', 'http://localhost:1/current/create');
});

test('a server that serves another escrow than the page was built for is called out', async ({ page }) => {
  await serve(page, { success: true, escrow: { address: OTHER, retired: false, current: true }, others: [], createAt: null });
  await page.goto('/');
  await expect(page.locator('.escrow-notice-error')).toContainText('Do not send transactions from this page');
});

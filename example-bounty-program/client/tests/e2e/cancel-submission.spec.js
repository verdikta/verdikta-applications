import { test, expect } from '@playwright/test';
import { createRequire } from 'node:module';
import { ethers } from 'ethers';

// Cancelling a prepared submission: the hunter's wallet signs a message and the page sends it
// with the DELETE. The API is simulated here, with the server's own signature check behind it
// (server/utils/messageAuth.js). The wallet is a throwaway key made in the test.
const { verifyCancelSubmissionAction } = createRequire(import.meta.url)('../../../server/utils/messageAuth.js');

const ESCROW = '0x1111111111111111111111111111111111111111';
const BOUNTY = 42;
const CHAIN_ID = 84532;

async function openBounty(page, { hunter, wallet, declines = false }) {
  const state = { submissions: [{ submissionId: 0, hunter: hunter.address, hunterCid: 'QmHunterCid' + 'x'.repeat(35), status: 'Prepared',
    onChainStatus: 'Prepared', submittedAt: Math.floor(Date.now() / 1000) - 600 }], deletes: [], signed: 0 };
  const job = () => ({
    jobId: BOUNTY, title: 'Bounty 42', description: 'Check a claim', creator: '0xc0ffee0000000000000000000000000000000003', bountyAmount: 0.01,
    bountyAmountWei: '10000000000000000', threshold: 80, classId: 128, evaluationCid: 'QmEval' + 'e'.repeat(40), status: 'OPEN',
    submissionCloseTime: Math.floor(Date.now() / 1000) + 86400, createdAt: Math.floor(Date.now() / 1000) - 86400, onChain: true,
    syncedFromBlockchain: true, contractAddress: ESCROW, submissionCount: state.submissions.length, submissions: state.submissions,
  });
  const rpc = async ({ method, params }) => {
    switch (method) {
      case 'eth_chainId': return { result: '0x14a34' };
      case 'net_version': return { result: String(CHAIN_ID) };
      case 'eth_accounts': case 'eth_requestAccounts': return { result: [wallet.address.toLowerCase()] };
      case 'eth_blockNumber': return { result: '0x64' };
      case 'personal_sign':
        if (declines) return { error: { code: 4001, message: 'User rejected the request.' } };
        state.signed += 1;
        return { result: await wallet.signMessage(ethers.getBytes(params[0])) };
      default: return { error: { code: -32601, message: `not simulated: ${method}` } };
    }
  };
  await page.addInitScript(() => {
    for (const net of ['base-sepolia', 'base']) localStorage.setItem(`wallet_was_connected_${net}`, 'true');
    window.ethereum = {
      on() {}, removeListener() {},
      request: async ({ method, params }) => {
        const r = await (await fetch('/__wallet', { method: 'POST', body: JSON.stringify({ method, params }) })).json();
        if (r.error) throw Object.assign(new Error(r.error.message), r.error);
        return r.result;
      },
    };
  });
  await page.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.hostname === 'sepolia.base.org') {
      const body = req.postDataJSON();
      const one = async (b) => ({ jsonrpc: '2.0', id: b.id, ...(await rpc(b)) });
      return route.fulfill({ json: Array.isArray(body) ? await Promise.all(body.map(one)) : await one(body) });
    }
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return route.abort();
    if (url.pathname === '/__wallet') return route.fulfill({ json: await rpc(req.postDataJSON()) });
    if (url.pathname === `/api/jobs/${BOUNTY}`) return route.fulfill({ json: { success: true, job: job() } });
    if (req.method() === 'DELETE' && url.pathname === `/api/jobs/${BOUNTY}/submissions/0`) {
      const body = req.postDataJSON();
      state.deletes.push(body);
      try {
        await verifyCancelSubmissionAction({ ...body, expectedSigner: hunter.address, expectedBountyId: BOUNTY, expectedSubmissionId: 0,
          expectedChainId: CHAIN_ID, expectedEscrow: ESCROW });
      } catch (err) {
        return route.fulfill({ status: 401, json: { success: false, error: err.message } });
      }
      state.submissions = [];
      return route.fulfill({ json: { success: true, message: 'Submission cancelled', job: job() } });
    }
    if (url.pathname.startsWith('/api/')) return route.fulfill({ json: {} });
    return route.continue();
  });
  page.on('dialog', (d) => d.accept());
  await page.goto(`/bounty/${BOUNTY}`);
  return state;
}

const cancelButton = (page) => page.getByRole('button', { name: /Cancel Submission/ });

test('the hunter cancels a prepared submission with one signature', async ({ page }) => {
  const hunter = ethers.Wallet.createRandom();
  const state = await openBounty(page, { hunter, wallet: hunter });
  await cancelButton(page).click();
  await expect(page.getByText('Submission #0 has been cancelled.')).toBeVisible();
  await expect(cancelButton(page)).toHaveCount(0);
  expect(state.signed).toBe(1);
  expect(state.deletes).toHaveLength(1);
  expect(state.submissions).toEqual([]);
});

test('another wallet is told to connect the hunter wallet, and nothing is signed or sent', async ({ page }) => {
  const state = await openBounty(page, { hunter: ethers.Wallet.createRandom(), wallet: ethers.Wallet.createRandom() });
  await cancelButton(page).click();
  await expect(page.getByText(/Only the original submitter can cancel this submission/)).toBeVisible();
  expect([state.signed, state.deletes.length, state.submissions.length]).toEqual([0, 0, 1]);
});

test('declining the signature cancels nothing', async ({ page }) => {
  const hunter = ethers.Wallet.createRandom();
  const state = await openBounty(page, { hunter, wallet: hunter, declines: true });
  await cancelButton(page).click();
  await expect(page.getByText(/Signature declined/)).toBeVisible();
  expect([state.deletes.length, state.submissions.length]).toEqual([0, 1]);
  await expect(cancelButton(page)).toBeEnabled();
});

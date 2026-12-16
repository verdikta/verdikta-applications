// LOCAL, NEVER COMMITTED: the tutorial video's captures of the maker's flow, on the Playwright stack (a local Hardhat
// chain, the real server with its builder stand-in, the test wallet). Every state is reached through the site's own
// pages or the stack's helpers (e2e/support/fixtures.js); nothing here writes HTML. Each capture saves the PNG, the
// boxes of what it shows (<name>.boxes.json) and a line of flow-manifest.json, under test-results/tutorial-flow.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { STRINGS, fill } from '../src/strings.js';
import { archiveBytes, boxesOf, expect, installWallet, metaOf, test } from '../e2e/support/fixtures.js';
import { field, fillListing, repoTerms } from '../e2e/support/listingForm.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(here, '..', 'test-results', 'tutorial-flow');
const MANIFEST = path.join(OUT, 'flow-manifest.json');
const L = STRINGS.listing;
const F = L.fields;
const K = STRINGS.key;
const CH = STRINGS.chain;
const C = STRINGS.claim;
const CK = STRINGS.check;
const E = STRINGS.enums;
const at = (seconds) => new Date(Number(seconds) * 1000).toISOString().replace('.000Z', 'Z');

// the known issue and the documents the listing spec types (e2e/listing.spec.js)
const KNOWN_ISSUE = {
  title: 'Owner can pause deposits',
  class: 'MEDIUM',
  paths: ['src/Vault.sol', 'src/Pausable.sol'],
  description: 'The owner may pause deposits at any time; withdrawals stay open. Documented and accepted.',
};
const DOCUMENTS = 'README.md\ndocs/**';
const STATEMENT = 'The proof of concept reads a storage slot that the listed known issue "Owner can pause deposits" covers: the root cause is the same.';

// what the two tests share: the listing made through the page, and its disclosure key
const made = {};

const entries = [];
/** One capture: the boxes and the PNG at the same moment, then its manifest line. */
async function snap(page, name, state, { target = null, mask = false, note = null } = {}) {
  fs.mkdirSync(OUT, { recursive: true });
  await page.evaluate(() => document.fonts.ready);
  // nothing hovered, nothing focused: the page as it rests
  await page.mouse.move(2, 2);
  await page.evaluate(() => { if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur(); });
  await page.waitForTimeout(250);
  const o = { path: path.join(OUT, `${name}.png`), animations: 'disabled', caret: 'hide' };
  if (mask) Object.assign(o, { mask: [page.locator('[data-private]')], maskColor: '#334155' });
  const boxes = await boxesOf(page, target);
  const meta = await metaOf(page, target);
  fs.writeFileSync(path.join(OUT, `${name}.boxes.json`), `${JSON.stringify(boxes, null, 1)}\n`);
  await (target ? target.screenshot(o) : page.screenshot({ ...o, fullPage: true }));
  entries.push({ file: `${name}.png`, kind: target ? 'element' : 'page', route: meta.route, walletRole: meta.walletRole, wallet: meta.wallet, state, ...(note ? { note } : {}) });
  const all = fs.existsSync(MANIFEST) ? JSON.parse(fs.readFileSync(MANIFEST, 'utf8')).filter((e) => !entries.some((x) => x.file === e.file)) : [];
  fs.writeFileSync(MANIFEST, `${JSON.stringify([...all, ...entries], null, 1)}\n`);
}

/** The wallet bar holds the account: connected through the page's own button, once. */
async function connect(page, stack, account = stack.accounts.maker) {
  const bar = page.getByTestId('wallet');
  if (!(await bar.count())) await page.getByRole('button', { name: STRINGS.wallet.connect }).click();
  await expect(bar).toHaveText(fill(STRINGS.wallet.connected, { account }));
}

async function open(page, stack, hash) {
  await page.goto(`/${hash}`);
  await connect(page, stack);
}

test.describe.configure({ mode: 'serial' });

test('the maker lists a version: the form, the key, the validation, list() and fund(), the listing page', async ({ page, stack, chain }) => {
  test.setTimeout(170_000);
  fs.rmSync(OUT, { recursive: true, force: true });
  await installWallet(page, stack);
  await page.goto('/#/list');
  await expect(page.getByRole('heading', { level: 2, name: L.title })).toBeVisible();
  await connect(page, stack);
  await snap(page, 'flow-01-form-empty', `The "${L.title}" page (#/list) before anything is typed, the maker's wallet connected (header "Wallet ${stack.accounts.maker}"): every section of the form at its defaults (scope src/**, windows 14 days / 72 h / 48 h / 7 days), no disclosure key yet, the hint "${L.needKey}" and "${L.submit}" disabled.`);

  // the form, with the values e2e/listing.spec.js types
  const terms = await repoTerms(stack);
  await fillListing(page, { ...terms, knownIssues: [KNOWN_ISSUE], valueAtRisk: 1250000 });
  await field(page, F.documents).fill(DOCUMENTS);
  await snap(page, 'flow-02-form-filled', `The "${L.title}" form filled for a Foundry repository, before "${L.submit}": repository ${terms.repo} at commit ${terms.baseCommit}, scope src/** (out: test/**, script/**), documents README.md and docs/**, awards LOW 0 / MEDIUM 0.1 / HIGH 0.4 / CRITICAL 2 ETH, lowest class counted MEDIUM, hunter bond 0.02 ETH, default windows, one known issue ("${KNOWN_ISSUE.title}"), declared value at risk 1250000 USD; the disclosure key is not generated yet, so the hint "${L.needKey}" shows and "${L.submit}" is disabled; maker's wallet connected.`);

  // the Foundry commands, which the form keeps folded
  const commands = page.locator('details').filter({ hasText: L.sections.environment });
  await commands.locator('summary').click();
  await expect(field(page, F.build)).toBeVisible();
  await snap(page, 'flow-02b-form-foundry-commands', `The form's "${L.sections.environment}" section opened (it is folded by default): the default commands forge install, forge build, forge test, forge test --match-path $FILES, forge test --match-test $TEST_IDS, test paths test/** and the protected paths foundry.toml, lib/**, .github/**.`, { target: commands });
  await commands.locator('summary').click();

  // the disclosure key, made in the page
  await page.getByRole('button', { name: K.generate }).click();
  const recipient = await field(page, K.recipient).inputValue();
  const identity = await field(page, K.identity).inputValue();
  expect(recipient).toMatch(/^age1/);
  expect(identity).toMatch(/^AGE-SECRET-KEY-1/);
  const keyPanel = page.getByRole('group', { name: L.sections.disclosure });
  const keyState = `The form's "${L.sections.disclosure}" section right after "${K.generate}": "${K.recipient}" with the age1… public key, the line "${K.forms}" with both forms, the "${K.identity}" field, the warning that begins "Shown once. It is never sent to the server or anywhere else", and the buttons "${K.download}" and "${K.saved}".`;
  await snap(page, 'flow-03-key-generated', `${keyState} The private key field shows its value as the page does (a throwaway key of the local test run).`, { target: keyPanel });
  await snap(page, 'flow-03-key-generated-masked', `${keyState} The private key field is covered by a grey mask.`, { target: keyPanel, mask: true });
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: K.download }).click()]);
  made.keyFile = download.suggestedFilename();
  await page.getByRole('button', { name: K.saved }).click();
  await expect(page.getByText(K.gone)).toBeVisible();
  await expect(page.getByRole('button', { name: L.submit })).toBeEnabled();
  await snap(page, 'flow-03b-key-saved', `The filled "${L.title}" form after "${K.saved}": the disclosure key section shows only the public key and "${K.gone}", and "${L.submit}" is enabled; maker's wallet connected.`);

  // the validation, held on the server's own "building" view until it is captured
  const hold = { on: true, body: null, seen: [] };
  let decide;
  const decided = new Promise((r) => { decide = r; });
  const isView = (url) => /^\/api\/listings\/[^/]+$/.test(url.pathname);
  await page.route(isView, async (route) => {
    if (route.request().method() !== 'GET' || !hold.on) return route.continue();
    if (!hold.body) {
      // the page's first poll waits here for the server to say "building", asked every 20 ms
      const { pathname } = new URL(route.request().url());
      const end = Date.now() + 20_000;
      for (;;) {
        const res = await fetch(`${stack.apiUrl}${pathname}`);
        const body = await res.text();
        const status = JSON.parse(body).status;
        if (hold.seen.at(-1) !== status) hold.seen.push(status);
        if (status === 'building') { hold.body = body; break; }
        if (['ready', 'refused', 'error'].includes(status) || Date.now() > end) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      decide();
    }
    if (hold.body) return route.fulfill({ status: 200, contentType: 'application/json', body: hold.body });
    return route.continue();
  });
  await page.getByRole('button', { name: L.submit }).click();
  const status = page.getByTestId('listing-status');
  await expect(status).toBeVisible({ timeout: 30_000 });
  await decided;
  made.statusesSeen = hold.seen;
  if (hold.body) {
    await expect(status).toHaveText(fill(L.status, { status: L.statuses.building }));
    await snap(page, 'flow-04-validating', `The "${L.title}" page while the server validates the listing: the status line "${fill(L.status, { status: L.statuses.building })}", the "${STRINGS.report.title}" card saying "${STRINGS.report.none}" and the "${STRINGS.scan.title}" card with "${fill(STRINGS.scan.status, { status: STRINGS.scan.statuses.pending })}"; maker's wallet connected.`, { note: 'The server\'s own answer while its builder ran (status "building"), held in the browser with page.route until the capture; the local builder stand-in finishes in under a second.' });
  }
  hold.on = false;
  await page.unroute(isView);
  await expect(status).toHaveText(fill(L.status, { status: L.statuses.ready }), { timeout: 30_000 });
  const ready = page.getByRole('region', { name: CH.readyTitle });
  await expect(ready).toBeVisible();
  await expect(page.getByRole('region', { name: STRINGS.report.title })).toContainText(fill(STRINGS.report.status, { status: 'accepted' }));
  await expect(page.getByTestId('scan-status')).toHaveText(fill(STRINGS.scan.status, { status: STRINGS.scan.statuses.done }), { timeout: 30_000 });
  await snap(page, 'flow-05-ready-to-list', `The "${L.title}" page once validated: "${fill(L.status, { status: L.statuses.ready })}", the "${STRINGS.report.title}" card (Builder status: accepted, every step ok, the documents the jurors would read, the attestation signed with a development key), the "${STRINGS.scan.title}" card (finished) and the "${CH.readyTitle}" card with the listing and dispute archive CIDs, the record key, the terms list() stores (open to every hunter, known issues: 1, declared value at risk 1250000 USD) and the button "${CH.list}"; maker's wallet connected.`);

  // list(). The stack's deploy helper (server/test/helpers/chain.js) sets the program's confirmation size to
  // 2^256-1 for its own tests, which a listing page then prints as a 78-digit number. This listing is made under
  // the contract's own default, 0, set by the owner account as e2e/safeguards.spec.js does, and the stack's
  // value is put back at once: list() copies the size onto the listing.
  const owner = await chain.as(stack.accounts.owner);
  await (await owner.setConfirmAboveWei(0n)).wait();
  const listed = page.getByTestId('listed');
  try {
    await page.getByRole('button', { name: CH.list }).click();
    await expect(listed).toBeVisible({ timeout: 30_000 });
  } finally {
    await (await owner.setConfirmAboveWei(2n ** 256n - 1n)).wait();
  }
  const listingId = BigInt(await listed.getAttribute('data-listing-id'));
  await expect(page.getByText(/^Listing fee for the first 30 days: /)).toBeVisible();
  await expect(page.getByRole('button', { name: CH.fund })).toBeEnabled();
  const fee = (await page.getByText(/^Listing fee for the first 30 days: /).innerText()).trim();
  await snap(page, 'flow-06-listed-fund', `The same page after list() is sent from the maker's wallet: under "${CH.readyTitle}", "Listing ${listingId} created (transaction 0x…).", the link to the listing's own page, "${fee}", the field "${CH.escrow}" holding 2, and the button "${CH.fund}".`);

  // fund()
  await page.getByRole('button', { name: CH.fund }).click();
  const opened = page.getByTestId('opened');
  await expect(opened).toHaveText(new RegExp(`^Listing ${listingId} is open until `), { timeout: 30_000 });
  const openedText = (await opened.innerText()).trim();
  await snap(page, 'flow-07-open', `The same page after fund() is sent from the maker's wallet: the fee, escrow field and "${CH.fund}" button are replaced by "${openedText.replace(/\(transaction 0x[0-9a-f]{64}\)/, '(transaction 0x…)')}".`);

  const l = await chain.sa.getListing(listingId);
  expect(Number(l.state)).toBe(1); // Open
  Object.assign(made, { listingId, recipient, identity, artifactHash: l.artifactHash, repo: terms.repo, baseCommit: terms.baseCommit });
  await chain.counted(l.artifactHash, listingId);

  // the listing's own page, as its maker
  await open(page, stack, `#/fund/${listingId}`);
  await expect(page.getByTestId('listing-summary')).toContainText(STRINGS.fund.states.Open);
  await expect(page.getByTestId('commit-offer')).toContainText(STRINGS.offer.yes);
  await expect(page.getByTestId('listing-claims')).toContainText(STRINGS.claims.none);
  await expect(page.getByTestId('roll-forward')).toContainText(STRINGS.roll.none);
  await expect(page.getByTestId('top-up-escrow')).toBeVisible();
  await expect(page.getByTestId('renew-fee')).toBeVisible();
  await expect(page.getByTestId('close-escrow')).toBeVisible();
  await expect(page.getByTestId('listing-size')).toHaveText(CH.sizeAll);
  await snap(page, 'flow-08-listing-page-maker', `Listing ${listingId}'s own page (#/fund/${listingId}) as its maker, wallet connected, state "open": the warning "Before you send a proof", the summary (maker, listing archive, disclosure key in both forms, awards, bond, windows, open to every hunter, known issues: 1, the empty narrow INVALID band, "Confirmation size: 0, so every counted award waits for the dispute panel…"), "${fill(STRINGS.fund.alreadyOpen, { id: listingId, until: at(l.fundedUntil) })}", the "${STRINGS.offer.title}" and "${STRINGS.claims.title}" cards (no claim yet), "${STRINGS.sameRepository.title}", "${STRINGS.roll.title}" (no successor to roll to yet), then the "${STRINGS.topUp.title}", "${STRINGS.renew.title}" and "${STRINGS.close.title}" panels with their buttons.`);
});

test('a claim on that listing: disclosed, checked, rolled forward to, released, revealed, judged, settled', async ({ page, stack, chain }) => {
  test.setTimeout(200_000);
  expect(made.listingId, 'the first test listed and funded a version').toBeTruthy();
  const { listingId, recipient, identity, artifactHash } = made;
  await installWallet(page, stack);

  // the hunter's side, from the test: commit, pin the ciphertext, disclose
  const archive = archiveBytes('tutorial');
  const claim = await chain.claim({ listingId, archive, recipient });
  const { claimId } = claim;
  const { revealableAt } = await chain.sa.claimTimes(claimId);
  await chain.until(async () => {
    const r = await fetch(`${stack.apiUrl}/api/records/${artifactHash}`);
    return r.ok && (await r.json()).history.events.some((e) => e.name === 'Committed' && e.claimId === String(claimId));
  }, { what: 'the claim in the record mirror' });

  // the claim page inside the fix window, as the maker
  await open(page, stack, `#/claim/${claimId}`);
  await expect(page.getByTestId('claim-facts')).toBeVisible();
  await expect(page.getByTestId('claim-state')).toHaveText(E.claimStates.Committed);
  await expect(page.getByTestId('claim-fix-window-end')).toHaveText(at(revealableAt));
  await expect(page.getByTestId('release-panel')).toBeVisible();
  await snap(page, 'flow-09-claim-disclosed', `Claim ${claimId}'s page (#/claim/${claimId}) as the listing's maker, wallet connected: "Claim ${claimId} on listing ${listingId}", state "${E.claimStates.Committed}" with its Committed and Disclosed times, "${C.fixWindowEnd}" ${at(revealableAt)}, not released, not revealed or judged, the links "Listing ${listingId}" and "${C.checkPage}", and the "${STRINGS.release.title}" panel with "${fill(STRINGS.release.until, { time: at(revealableAt) })}" and the button "${STRINGS.release.button}".`);

  // decrypt-and-check with the private key the form showed once
  await open(page, stack, `#/check/${claimId}`);
  await expect(page.getByTestId('claim-summary')).toBeVisible();
  await field(page, CK.identity).fill(identity);
  await page.getByRole('button', { name: CK.run }).click();
  await expect(page.getByTestId('check-verdict')).toHaveText(CK.verdicts.match);
  for (const id of ['key', 'fetch', 'ciphertext', 'decrypt', 'plaintext']) {
    await expect(page.getByTestId(`check-step-${id}`)).toHaveText(fill(CK.stepLine, { name: CK.steps[id], result: CK.stepPassed }));
  }
  const checkState = `The "${CK.title}" page (#/check/${claimId}) as the maker, wallet connected, after "${CK.run}": the claim's summary (hunter, times, encrypted archive CID, both committed hashes, not flagged), the private key field, all five steps "yes" (key, fetch, ciphertext hash, decrypt, archive hash), the verdict "${CK.verdicts.match}" and the button "${CK.save}".`;
  await snap(page, 'flow-10-check-disclosure', `${checkState} The private key field shows its value as the page does (a throwaway key of the local test run).`);
  await snap(page, 'flow-10-check-disclosure-masked', `${checkState} The private key field is covered by a grey mask.`, { mask: true });

  // the fixed version, listed and funded by the same maker (from the test, as e2e/maker-actions.spec.js does)
  const successor = await chain.openListing({ recipient });
  await chain.until(async () => {
    const r = await fetch(`${stack.apiUrl}/api/feed`);
    const ids = r.ok ? (await r.json()).listings.map((x) => x.listingId) : [];
    return [listingId, successor.listingId].every((id) => ids.includes(String(id)));
  }, { what: 'the feed' });
  made.successorId = successor.listingId;
  await open(page, stack, `#/fund/${listingId}`);
  const pick = field(page, STRINGS.roll.pick);
  await expect(pick).toBeVisible();
  await pick.selectOption(String(successor.listingId));
  await expect(page.getByTestId('listing-claims').getByRole('link', { name: fill(STRINGS.claims.line, { id: claimId }) })).toBeVisible();
  await expect(page.getByTestId('close-blocked')).toBeVisible();
  const option = (await pick.locator('option:checked').innerText()).trim();
  const rollState = `"${STRINGS.roll.title}" on listing ${listingId}'s page (#/fund/${listingId}) as its maker, wallet connected: the intro, the "${STRINGS.roll.pick}" select holding "${option}" (the maker's open listing of the same repository at another commit), and the button "${fill(STRINGS.roll.button, { id: successor.listingId })}". rollForward() was not sent.`;
  await snap(page, 'flow-14-roll-forward', rollState, { target: page.getByTestId('roll-forward') });
  await snap(page, 'flow-14b-roll-forward-listing-page', `The whole of listing ${listingId}'s page (#/fund/${listingId}) as its maker with a claim pending and a successor listed: state "open", "${STRINGS.claims.title}" linking "Claim ${claimId}", "${STRINGS.sameRepository.title}" naming listing ${successor.listingId}, the "${STRINGS.roll.title}" panel with listing ${successor.listingId} picked, top up, renew, and "${STRINGS.close.title}" saying "${fill(STRINGS.close.pending, { count: 1 })}".`);

  // release, through the page
  await open(page, stack, `#/claim/${claimId}`);
  await page.getByRole('button', { name: STRINGS.release.button }).click();
  await expect(page.getByTestId('released')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('claim-state')).toHaveText(E.claimStates.Revealable);
  await snap(page, 'flow-09b-claim-released', `Claim ${claimId}'s page as the maker right after "${STRINGS.release.button}" is sent: state "${E.claimStates.Revealable}", "${C.released}" yes, the line "Released (transaction 0x…). The claim is revealable now.", and no Release panel.`);

  // the hunter reveals; the verdict is awaited
  await chain.reveal(claim);
  const revealed = await chain.sa.getClaim(claimId);
  await page.reload();
  await connect(page, stack);
  await expect(page.getByTestId('claim-state')).toHaveText(E.claimStates.Revealed);
  const pendingText = fill(STRINGS.pending.claim, { time: at(revealed.revealedAt), seconds: 5, minutes: 15 });
  await expect(page.getByTestId('pending')).toContainText(pendingText);
  await snap(page, 'flow-11-claim-revealed-pending', `Claim ${claimId}'s page as the maker while the verdict is awaited: state "${E.claimStates.Revealed}", Revealed ${at(revealed.revealedAt)}, Judged "not yet", and the pending card "${pendingText}" with "${STRINGS.pending.typical}".`);

  // the jury's verdict arrives (the mock aggregator), the keeper finalizes, and the page it left open follows
  await chain.verdict(claimId, 'HIGH');
  await chain.judged(claimId);
  const deadline = await chain.sa.disputeDeadline(claimId);
  const disputeFee = await chain.sa.disputeFee(listingId);
  await expect(page.getByTestId('claim-outcome')).toHaveText('HIGH', { timeout: 40_000 });
  await expect(page.getByTestId('claim-state')).toHaveText(E.claimStates.Judged);
  const panel = page.getByTestId('dispute-panel');
  await expect(panel).toContainText(fill(STRINGS.dispute.intro, { deadline: at(deadline) }));
  await expect(page.getByTestId('dispute-prepay')).toContainText('Escalation prepay: ');
  await expect(page.getByTestId('dispute-prepay')).not.toHaveText(STRINGS.dispute.prepayLoading);
  await expect(page.getByTestId('pending')).toHaveCount(0);
  const [opensAt, confirmDeadline] = await chain.sa.confirmWindow(claimId);
  const awaiting = fill(C.confirmationStates.awaiting, { opensAt: at(opensAt), deadline: at(confirmDeadline) });
  await expect(page.getByTestId('claim-confirmation')).toHaveText(awaiting);
  const prepay = (await page.getByTestId('dispute-prepay').innerText()).trim();
  const button = (await panel.getByRole('button').innerText()).trim();
  await snap(page, 'flow-12-claim-judged-dispute', `Claim ${claimId}'s page as the maker, wallet connected, judged valid and inside the dispute window: state "${E.claimStates.Judged}", Outcome HIGH, the row "${C.confirmation}: ${awaiting}" (this listing's confirmation size is 0, the contract's default), not settled, and the "${STRINGS.dispute.title}" panel: "You may dispute a valid verdict once, until ${at(deadline)}…", "${prepay.split(',')[0]}, …", the empty statement box "${fill(STRINGS.dispute.statement, { max: 4096 })}" with "0 of 4096 bytes", and the button "${button}" (disabled until a statement is written).`);
  await field(page, fill(STRINGS.dispute.statement, { max: 4096 })).fill(STATEMENT);
  await expect(panel).toContainText(fill(STRINGS.dispute.bytes, { bytes: Buffer.byteLength(STATEMENT), max: 4096 }));
  await expect(panel.getByRole('button')).toBeEnabled();
  await snap(page, 'flow-12b-claim-dispute-statement', `The same claim page with a statement typed into the "${STRINGS.dispute.title}" panel ("${fill(STRINGS.dispute.bytes, { bytes: Buffer.byteLength(STATEMENT), max: 4096 })}") and the button "${button}" enabled. The dispute was not sent.`);
  expect(disputeFee > 0n).toBe(true);

  // the maker does not dispute: past the dispute window the keeper starts the confirmation round, paid from the escrow
  await chain.increaseTime(Number(opensAt - BigInt(await chain.now())) + 1);
  await chain.until(async () => Number((await chain.sa.getClaim(claimId)).disputeKind) === 2, { what: 'the keeper\'s confirm' });
  const confirming = await chain.sa.getClaim(claimId);
  await page.reload();
  await connect(page, stack);
  await expect(page.getByTestId('claim-round-kind')).toContainText(E.disputeKinds.Confirmation);
  const confirmText = fill(STRINGS.pending.confirmation, { time: at(confirming.disputedAt), seconds: 5, minutes: 15 });
  await expect(page.getByTestId('pending')).toContainText(confirmText);
  await expect(page.getByTestId('dispute-panel')).toHaveCount(0);
  await snap(page, 'flow-12c-claim-confirmation-pending', `Claim ${claimId}'s page as the maker after the dispute window ended with no dispute: state "${E.claimStates.Disputed}", Outcome HIGH, "${C.roundKind}: ${fill(C.roundKindLine, { kind: E.disputeKinds.Confirmation, result: E.panelResults.Pending })}", the Confirmation row, and the pending card "${confirmText}"; no Dispute panel any more.`);

  // the dispute panel gives the same outcome (the mock aggregator); the keeper finalizes and settles: the award is paid
  await chain.verdict(claimId, 'HIGH', { dispute: true });
  await chain.until(async () => (await chain.sa.getClaim(claimId)).settledAt !== 0n, { what: 'the confirmed HIGH settled' });
  const settled = await chain.sa.getClaim(claimId);
  await page.reload();
  await connect(page, stack);
  await expect(page.getByTestId('claim-state')).toHaveText(E.claimStates.Settled);
  await expect(page.getByTestId('claim-confirmation')).toHaveText(C.confirmationStates.held);
  await expect(page.getByTestId('claim-paid')).toHaveText(fill(STRINGS.record.eth, { eth: '0.4' }));
  await expect(page.getByTestId('claim-bond')).toHaveText(C.bonds.returned);
  await expect(page.getByTestId('dispute-panel')).toHaveCount(0);
  await expect(page.getByTestId('pending')).toHaveCount(0);
  await snap(page, 'flow-13-claim-settled', `Claim ${claimId}'s page as the maker, wallet connected, once settled: state "${E.claimStates.Settled}", Outcome HIGH, "${C.roundKind}: ${fill(C.roundKindLine, { kind: E.disputeKinds.Confirmation, result: E.panelResults.Held })}", "${C.confirmation}: ${C.confirmationStates.held}", Settled ${at(settled.settledAt)}, Paid 0.4 ETH, Bond "${C.bonds.returned}", the links to listing ${listingId} and "${C.checkPage}", and no Release, Dispute or pending panel.`);

  // the listing after the award: its escrow is below its top award
  const after = await chain.sa.getListing(listingId);
  await open(page, stack, `#/fund/${listingId}`);
  await expect(page.getByTestId('listing-summary')).toContainText(STRINGS.fund.states[['Listed', 'Open', 'Depleted', 'Rolled', 'Closed'][Number(after.state)]]);
  await expect(page.getByTestId('top-up-escrow')).toBeVisible();
  await expect(page.getByTestId('renew-fee')).toBeVisible();
  await expect(page.getByTestId('roll-forward')).toBeVisible();
  const escrowLine = (await page.getByTestId('top-up-escrow').innerText()).trim();
  const stateText = STRINGS.fund.states[['Listed', 'Open', 'Depleted', 'Rolled', 'Closed'][Number(after.state)]];
  await snap(page, 'flow-13b-listing-after-award', `Listing ${listingId}'s page (#/fund/${listingId}) as its maker after claim ${claimId}'s confirmation round and its 0.4 ETH award were paid from the escrow: state "${stateText}", "${STRINGS.claims.title}" linking "Claim ${claimId}", and the "${STRINGS.topUp.title}" panel with "${escrowLine}" and what reopens the listing, then renew and close.`);
  // The same two states on a listing whose awards are below its confirmation size (one made under the stack's own
  // program value, from the test, as e2e/maker-actions.spec.js does): no confirmation row, and the keeper settles
  // once the dispute window is over.
  const plain = await chain.openListing({ recipient });
  const v = await chain.revealedClaim({ listingId: plain.listingId, recipient, label: 'tutorial, no confirmation' });
  await chain.verdict(v.claimId, 'HIGH');
  await chain.judged(v.claimId);
  const vDeadline = await chain.sa.disputeDeadline(v.claimId);
  await open(page, stack, `#/claim/${v.claimId}`);
  await expect(page.getByTestId('claim-outcome')).toHaveText('HIGH');
  await expect(page.getByTestId('claim-confirmation')).toHaveCount(0);
  await expect(page.getByTestId('dispute-panel')).toContainText(fill(STRINGS.dispute.intro, { deadline: at(vDeadline) }));
  await expect(page.getByTestId('dispute-prepay')).toContainText('Escalation prepay: ');
  await snap(page, 'flow-12-claim-judged-dispute-no-confirmation', `Variant of flow-12 on a listing whose awards are below its confirmation size: claim ${v.claimId} on listing ${plain.listingId} as the maker, wallet connected, state "${E.claimStates.Judged}", Outcome HIGH, no Confirmation row, and the "${STRINGS.dispute.title}" panel (until ${at(vDeadline)}) with its empty statement box and disabled button.`);
  await chain.settledAfter(v.claimId);
  const vSettled = await chain.sa.getClaim(v.claimId);
  await page.reload();
  await connect(page, stack);
  await expect(page.getByTestId('claim-state')).toHaveText(E.claimStates.Settled);
  await expect(page.getByTestId('claim-paid')).toHaveText(fill(STRINGS.record.eth, { eth: '0.4' }));
  await expect(page.getByTestId('claim-bond')).toHaveText(C.bonds.returned);
  await snap(page, 'flow-13-claim-settled-no-confirmation', `Variant of flow-13 on a listing whose awards are below its confirmation size: claim ${v.claimId} on listing ${plain.listingId} as the maker, settled by the keeper once the dispute window ended with no dispute: state "${E.claimStates.Settled}", Outcome HIGH, Settled ${at(vSettled.settledAt)}, Paid 0.4 ETH, Bond "${C.bonds.returned}", no Confirmation or dispute-panel row.`);
  fs.writeFileSync(path.join(OUT, 'flow-run.json'), `${JSON.stringify({ listingId: String(listingId), claimId: String(claimId), successorId: String(successor.listingId), statusesSeen: made.statusesSeen, keyFile: made.keyFile, repo: made.repo, baseCommit: made.baseCommit, accounts: stack.accounts }, null, 1)}\n`);
});

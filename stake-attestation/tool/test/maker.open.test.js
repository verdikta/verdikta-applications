// Node P50, issue #255: `maker open`. The listing page sends list() and the opening fund() through the wallet, after
// checks a caller of the contract would have to make itself: the arguments the site answered are the maker's own (the
// disclosure key above all), the wallet does not already list the version, the listing is read again before the
// payment, and the fee is named as the expected fee. This is those two transactions from a folder, on the in-process
// chain, with the same checks, sent only with --yes and never twice.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { ethers } from 'ethers';
import { disclosureBytes32Of } from '@verdikta/stake-attestation-shared/disclosure-key';

import { MAKER_STEPS } from '../src/index.js';
import { LISTING_FEE_WEI } from './helpers/chain.js';
import { closeRpc, runCli } from './helpers/cli.js';
import { startListingApi } from './helpers/listingApi.js';
import { KNOWN_ISSUES, identityIn, makeListingDir, makerEnv, makerOf, makerWallet, otherFiles, readDraft, readState, recordingSigner, stateFile, stopAt, writeDraft } from './helpers/maker.js';
import { codeReview, makeWorld } from './helpers/world.js';

let w;
let api;
let maker;
before(async () => {
  w = await makeWorld();
  api = await startListingApi(w);
  maker = makerWallet(w).address;
});
after(async () => {
  await api.close();
  await closeRpc(w);
  await w.close();
});

const TOP = 2n * 10n ** 18n; // the draft's CRITICAL award
const INVITED = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';

/** A folder whose request is ready: what `maker request` leaves. */
async function readyDir(over) {
  api.reset();
  const dir = await makeListingDir(w, over);
  assert.equal((await makerOf(w, api).request({ listingDir: dir, acknowledge: true, wait: true })).status, 'ready');
  return dir;
}
/** What a run could have changed on the chain: listings, the wallet's nonce, what the contract holds. */
const chain = async () => ({ listings: await w.sa.listingCount(), nonce: await w.provider.getTransactionCount(maker), held: await w.provider.getBalance(w.address) });
const patchList = (dir, fn) => {
  const list = readState(dir, 'list.json');
  fn(list);
  fs.writeFileSync(stateFile(dir, 'list.json'), JSON.stringify(list));
};

test('open refuses unless the saved arguments of list() are the draft\'s, in every argument the page\'s rule covers: nothing is sent', async () => {
  const dir = await readyDir({ knownIssues: KNOWN_ISSUES, allowlist: [INVITED], draft: { stake: { valueAtRiskUsd: 1250000 } } });
  const good = fs.readFileSync(stateFile(dir, 'list.json'));
  const other = disclosureBytes32Of(codeReview.generateDisclosureKeyPair().recipient);
  const before_ = await chain();
  const changes = {
    artifact: (l) => { l.params.artifact.baseCommit = 'f'.repeat(40); },
    disclosureKey: (l) => { l.params.disclosureKey = other; },
    awards: (l) => { l.params.awards[3] = '1'; },
    lowestClassCounted: (l) => { l.params.lowestClassCounted = 5; },
    bondWei: (l) => { l.params.bondWei = '1'; },
    fixWindow: (l) => { l.params.fixWindow = 86400; },
    disputeWindow: (l) => { l.params.disputeWindow = 86400; },
    disclosureGrace: (l) => { l.params.disclosureGrace = 1; },
    revealWindow: (l) => { l.params.revealWindow = 3 * 86400; },
    allowlist: (l) => { l.params.allowlist = []; },
    valueAtRiskUsd: (l) => { l.params.valueAtRiskUsd = '0'; },
    knownIssueIds: (l) => { l.knownIssueIds = []; },
  };
  for (const [field, change] of Object.entries(changes)) {
    patchList(dir, change);
    const signer = recordingSigner(w);
    await assert.rejects(makerOf(w, api, { signer }).open({ listingDir: dir, acknowledge: true }), (e) => e.code === 'LIST_MISMATCH' && e.message.includes(field), field);
    assert.deepEqual(signer.signed.transactions, [], field);
    fs.writeFileSync(stateFile(dir, 'list.json'), good);
  }
  // the other way round: a draft changed since the request is no longer what the site built
  const draft = readDraft(dir);
  writeDraft(dir, { ...draft, stake: { ...draft.stake, bondWei: '1' } });
  await assert.rejects(makerOf(w, api).open({ listingDir: dir, acknowledge: true }), (e) => e.code === 'LIST_MISMATCH' && e.message.includes('bondWei'));
  // and a change list() does not store, the scope the two archives were built with, is refused too
  writeDraft(dir, { ...draft, stake: { ...draft.stake, scope: { include: ['src/**', 'script/**'] } } });
  await assert.rejects(makerOf(w, api).open({ listingDir: dir, acknowledge: true }), (e) => e.code === 'DRAFT_CHANGED');
  writeDraft(dir, draft);
  assert.deepEqual(await chain(), before_, 'no listing, no transaction, no payment');
  // and a folder with no ready request has nothing to open
  const empty = await makeListingDir(w);
  await assert.rejects(makerOf(w, api).open({ listingDir: empty, acknowledge: true }), (e) => e.code === 'LISTING_NOT_READY');
});

test('without --yes open prints the terms the chain will store, the fee read live, the escrow and the total, exits 3 and sends nothing', async () => {
  const dir = await readyDir({ allowlist: [INVITED] });
  const before_ = await chain();
  const signer = recordingSigner(w);
  const notices = [];
  await assert.rejects(makerOf(w, api, { signer, onNotice: (t) => notices.push(t) }).open({ listingDir: dir }), (e) => e.code === 'NEEDS_ACKNOWLEDGEMENT' && e.exitCode === 3);
  assert.deepEqual(signer.signed, { messages: [], transactions: [] });
  assert.deepEqual(await chain(), before_);
  const said = notices.join('\n');
  const draft = readDraft(dir);
  for (const part of [draft.repo, draft.baseCommit, draft.stake.disclosureKey, disclosureBytes32Of(draft.stake.disclosureKey), readState(dir, 'list.json').listingCid, readState(dir, 'list.json').disputeCid, maker]) assert.ok(said.includes(part), part);
  assert.match(said, /Awards: LOW 0\.0 ETH, MEDIUM 0\.1 ETH, HIGH 0\.4 ETH, CRITICAL 2\.0 ETH/);
  assert.match(said, /Bond 0\.02 ETH/);
  assert.match(said, /invited hunters: 1/i);
  assert.match(said, /class 133, oracle fee at most 0\.00012 ETH, 0\.0002 ETH for a dispute panel, estimated base cost 0\.000001 ETH, alpha 500, fee-based scaling at most 1\n/);
  assert.match(said, /Listing fee, read from the contract now: 0\.01 ETH/);
  assert.match(said, /Escrow: 2\.0 ETH/);
  assert.match(said, /Total this sends: 2\.01 ETH/);
  // the fee is the contract's at that moment, not a number the tool holds
  await (await w.sa.setListingFee(3n * LISTING_FEE_WEI)).wait();
  const cli = await runCli(w, ['maker', 'open', dir, '--escrow', '2.5'], { extra: makerEnv(w, api) });
  await (await w.sa.setListingFee(LISTING_FEE_WEI)).wait();
  assert.equal(cli.code, 3, cli.stderr);
  assert.match(cli.stdout, /Listing fee, read from the contract now: 0\.03 ETH/);
  assert.match(cli.stdout, /Escrow: 2\.5 ETH/);
  assert.match(cli.stdout, /Total this sends: 2\.53 ETH/);
  assert.equal((await chain()).listings, before_.listings);
  // At a listing fee of 0 the contract could not tell an opening from a top-up: nothing is sent, --yes or not.
  await (await w.sa.setListingFee(0n)).wait();
  for (const acknowledge of [false, true]) await assert.rejects(makerOf(w, api, { signer }).open({ listingDir: dir, acknowledge }), (e) => e.code === 'ZERO_FEE_OPENING');
  await (await w.sa.setListingFee(LISTING_FEE_WEI)).wait();
  assert.deepEqual([signer.signed.transactions, (await chain()).listings], [[], before_.listings]);
  // an escrow under the top award cannot open the listing: refused before anything is read from the chain
  const low = await runCli(w, ['maker', 'open', dir, '--yes', '--escrow', '1.5'], { extra: makerEnv(w, api) });
  assert.equal(low.code, 1, low.stderr);
  assert.match(low.stderr, /ESCROW_BELOW_TOP_AWARD/);
  assert.equal((await chain()).listings, before_.listings);
});

test('with --yes open sends list() and the opening fund(), the fee named as the expected fee; a run again sends nothing', async () => {
  const dir = await readyDir({ knownIssues: KNOWN_ISSUES, allowlist: [INVITED] });
  const before_ = await chain();
  const signer = recordingSigner(w);
  const r = await makerOf(w, api, { signer }).open({ listingDir: dir, acknowledge: true });
  const after_ = await chain();
  assert.deepEqual([after_.listings, after_.nonce, after_.held], [before_.listings + 1n, before_.nonce + 2, before_.held + LISTING_FEE_WEI + TOP]);
  assert.deepEqual([r.listingId, r.state, r.feeWei, r.escrowWei], [after_.listings, 'Open', LISTING_FEE_WEI, TOP]);
  // the listing on the chain is the draft's: this wallet's, its key, its terms, the site's two archives
  const l = await w.sa.getListing(r.listingId);
  const draft = readDraft(dir);
  const list = readState(dir, 'list.json');
  assert.deepEqual([l.maker, l.state, l.disclosureKey, l.escrowWei, l.listingCid, l.disputeCid], [maker, 1n, disclosureBytes32Of(draft.stake.disclosureKey), TOP, list.listingCid, list.disputeCid]);
  assert.deepEqual([...l.allowlist], [INVITED]);
  assert.deepEqual([...l.knownIssueIds], [`0x${'5a'.repeat(32)}`]);
  assert.equal(r.fundedUntil, l.fundedUntil);
  // fund(listingId, expectedFeeWei) with the fee read at the block the listing was read at, and the fee and escrow as its value
  const fund = await w.provider.getTransaction(r.fundTx);
  assert.deepEqual([...w.sa.interface.decodeFunctionData('fund', fund.data)], [r.listingId, LISTING_FEE_WEI]);
  assert.equal(fund.value, LISTING_FEE_WEI + TOP);
  // both transactions and the id are in the folder
  const state = readState(dir).open;
  assert.deepEqual([state.stage, state.listingId, state.listTx.hash, state.fundTx.hash], ['opened', String(r.listingId), r.listTx, r.fundTx]);
  assert.equal(signer.signed.transactions.length, 2);
  // run again, --yes or not: the listing is open, and nothing is signed or sent
  for (const acknowledge of [true, false]) {
    const again = await makerOf(w, api, { signer }).open({ listingDir: dir, acknowledge });
    assert.deepEqual([again.listingId, again.state], [r.listingId, 'Open']);
  }
  assert.equal(signer.signed.transactions.length, 2);
  assert.deepEqual(await chain(), after_);
});

test('a wallet that already lists this version gets that listing named, and no second one', async () => {
  const dir = await readyDir();
  const list = readState(dir, 'list.json');
  // the same version, listed from elsewhere: the page, say
  await (await w.sa.connect(w.maker).list(list.params, list.listingCid, list.disputeCid, list.knownIssueIds)).wait();
  const there = await chain();
  const signer = recordingSigner(w);
  await assert.rejects(makerOf(w, api, { signer }).open({ listingDir: dir, acknowledge: true }), (e) => e.code === 'ALREADY_LISTED' && e.message.includes(`Listing ${there.listings}`) && e.message.includes('Listed'));
  assert.deepEqual(signer.signed.transactions, []);
  assert.deepEqual(await chain(), there);
});

test('a run that stops at any point goes on from what the folder holds: one listing and one payment, whatever it was doing', async () => {
  assert.deepEqual(MAKER_STEPS.open, ['open:list-signed', 'open:list-sent', 'open:listed', 'open:fund-signed', 'open:fund-sent', 'open:opened']);
  for (const step of MAKER_STEPS.open) {
    const dir = await readyDir();
    const before_ = await chain();
    await assert.rejects(makerOf(w, api, { onStep: stopAt(step) }).open({ listingDir: dir, acknowledge: true }), /stop/, step);
    // without --yes the run again signs and sends nothing, whatever is saved
    const held = await chain();
    const signer = recordingSigner(w);
    const dry = makerOf(w, api, { signer }).open({ listingDir: dir });
    // a payment the chain already has is read, which needs no --yes; anything short of it needs one
    if (step === 'open:fund-sent' || step === 'open:opened') assert.equal((await dry).state, 'Open', step);
    else await assert.rejects(dry, (e) => e.code === 'NEEDS_ACKNOWLEDGEMENT', step);
    assert.deepEqual(signer.signed.transactions, [], step);
    assert.deepEqual(await chain(), held, step);
    const resumed = recordingSigner(w);
    const r = await makerOf(w, api, { signer: resumed }).open({ listingDir: dir, acknowledge: true });
    // a transaction signed before the stop is never signed again: its saved bytes are what goes out
    assert.equal(resumed.signed.transactions.length, step.startsWith('open:list') ? 1 : 0, `${step}: signed once`);
    const after_ = await chain();
    assert.deepEqual([after_.listings, after_.nonce, after_.held], [before_.listings + 1n, before_.nonce + 2, before_.held + LISTING_FEE_WEI + TOP], `${step}: one list(), one fund()`);
    const l = await w.sa.getListing(r.listingId);
    assert.deepEqual([r.listingId, l.state, l.escrowWei], [after_.listings, 1n, TOP], step);
    assert.equal(readState(dir).open.stage, 'opened', step);
  }
});

test('a transaction that is not mined yet ends the run with the tool\'s still-pending code, and a run again waits for that one and signs no second', async () => {
  const dir = await readyDir();
  const before_ = await chain();
  const signer = recordingSigner(w);
  const run = () => makerOf(w, api, { signer, waitMs: 30 }).open({ listingDir: dir, acknowledge: true });
  await w.rpc('evm_setAutomine', [false]);
  try {
    // list() is sent and stays in the pool: twice the same answer, and one signature
    for (let i = 0; i < 2; i += 1) await assert.rejects(run(), (e) => e.code === 'TX_PENDING' && e.exitCode === 4);
    assert.equal(signer.signed.transactions.length, 1);
    await w.mine();
    // then fund(), the same way
    for (let i = 0; i < 2; i += 1) await assert.rejects(run(), (e) => e.code === 'TX_PENDING');
    assert.equal(signer.signed.transactions.length, 2);
    await w.mine();
    assert.equal((await run()).state, 'Open');
  } finally {
    await w.rpc('evm_setAutomine', [true]);
  }
  assert.equal(signer.signed.transactions.length, 2, 'one list() and one fund() in five runs');
  const after_ = await chain();
  assert.deepEqual([after_.listings, after_.nonce, after_.held], [before_.listings + 1n, before_.nonce + 2, before_.held + LISTING_FEE_WEI + TOP]);
});

test('a fund() signed before a stop is said by its own bytes, and what a replaced block took back is read from the chain and made again', async () => {
  const THREE = 3n * 10n ** 18n;
  const dir = await readyDir({ allowlist: [INVITED] });
  const before_ = await chain();
  const origin = await w.rpc('evm_snapshot');
  await assert.rejects(makerOf(w, api, { onStep: stopAt('open:fund-signed') }).open({ listingDir: dir, acknowledge: true, escrowWei: THREE }), /stop/);
  // the terms of a run again are the saved payment's, whatever --escrow that run has or lacks
  const notices = [];
  await assert.rejects(makerOf(w, api, { onNotice: (t) => notices.push(t) }).open({ listingDir: dir }), (e) => e.code === 'NEEDS_ACKNOWLEDGEMENT');
  assert.match(notices.join('\n'), /Escrow: 3\.0 ETH[^]*Total this sends: 3\.01 ETH[^]*was signed here before/);
  await assert.rejects(makerOf(w, api).open({ listingDir: dir, acknowledge: true, escrowWei: 5n * 10n ** 17n + TOP }), (e) => e.code === 'ESCROW_SIGNED' && e.message.includes('3.0 ETH'));
  const listed = await w.rpc('evm_snapshot');
  const r = await makerOf(w, api).open({ listingDir: dir, acknowledge: true });
  assert.deepEqual([(await w.sa.getListing(r.listingId)).escrowWei, r.fundTx], [THREE, readState(dir).open.fundTx.hash]);
  // The block that held the payment is replaced, and in its place the wallet opened the listing from elsewhere: the
  // folder says opened, but its own fund() is not on the chain, and is not named as the payment.
  await w.rpc('evm_revert', [listed]);
  const again = await w.rpc('evm_snapshot');
  await (await w.sa.connect(w.maker).fund(r.listingId, LISTING_FEE_WEI, { value: LISTING_FEE_WEI + TOP })).wait();
  const orphaned = await makerOf(w, api).open({ listingDir: dir, acknowledge: true });
  assert.deepEqual([orphaned.state, orphaned.fundTx, orphaned.feeWei, orphaned.escrowWei], ['Open', null, 0n, TOP]);
  // replaced again, with nothing in its place: the listing is Listed, and the same bytes go out again
  await w.rpc('evm_revert', [again]);
  assert.equal((await w.sa.getListing(r.listingId)).state, 0n);
  const signer = recordingSigner(w);
  const resent = await makerOf(w, api, { signer }).open({ listingDir: dir, acknowledge: true });
  assert.deepEqual([resent.state, resent.fundTx, signer.signed.transactions.length, (await chain()).held], ['Open', r.fundTx, 0, before_.held + LISTING_FEE_WEI + THREE]);
  // the listing itself is taken back, and the wallet lists the same arguments from elsewhere in its place: the
  // listing is the folder's by its terms, its saved fund() is still its payment, and the folder's list() made nothing
  await w.rpc('evm_revert', [origin]);
  const empty = await w.rpc('evm_snapshot');
  const list = readState(dir, 'list.json');
  await (await w.sa.connect(w.maker).list(list.params, list.listingCid, list.disputeCid, list.knownIssueIds)).wait();
  const adopted = await makerOf(w, api, { signer }).open({ listingDir: dir, acknowledge: true });
  assert.deepEqual([adopted.state, adopted.listTx, adopted.fundTx, adopted.escrowWei, signer.signed.transactions.length], ['Open', null, r.fundTx, THREE, 0]);
  // taken back once more, with nothing in its place: list() goes out again, and the saved fund(), which is still the
  // payment of the listing that makes, with it: the escrow it was signed for, and no new signature
  await w.rpc('evm_revert', [empty]);
  const said = [];
  const anew = await makerOf(w, api, { signer, onNotice: (t) => said.push(t) }).open({ listingDir: dir, acknowledge: true });
  assert.match(said.join('\n'), /Escrow: 3\.0 ETH/);
  assert.deepEqual([anew.state, anew.escrowWei, anew.listTx, anew.fundTx, signer.signed.transactions.length, (await chain()).listings], ['Open', THREE, r.listTx, r.fundTx, 0, before_.listings + 1n]);
});

/** Sets the contract's listing fee in its storage, with no transaction: the pool and the wallet's nonce are as they were. */
async function feeSetter() {
  const at = (n) => w.rpc('eth_getStorageAt', [w.address, ethers.toQuantity(n), 'latest']);
  const slots = [];
  for (let n = 0; n < 40; n += 1) if (BigInt(await at(n)) === LISTING_FEE_WEI) slots.push(n);
  assert.equal(slots.length, 1, 'the listing fee, found in the contract\'s storage');
  return (wei) => w.rpc('hardhat_setStorageAt', [w.address, ethers.toQuantity(slots[0]), ethers.toBeHex(wei, 32)]);
}
/** The world's chain through a provider whose requests `on` sees first; it may answer one itself. */
const hooked = (on) => new ethers.BrowserProvider({ request: async (call) => (await on(call)) ?? w.hre.network.provider.request(call) }, 31337, { cacheTimeout: -1, staticNetwork: true });

test('a listing closed before it was ever opened is not taken for an opening, a saved fund() goes out only at the wallet\'s next nonce, and the contract refuses a second one', async () => {
  const dir = await readyDir();
  await assert.rejects(makerOf(w, api, { onStep: stopAt('open:listed') }).open({ listingDir: dir, acknowledge: true }), /stop/);
  await (await w.sa.connect(w.maker).close(await w.sa.listingCount())).wait();
  await assert.rejects(makerOf(w, api).open({ listingDir: dir, acknowledge: true }), (e) => e.code === 'LISTING_CHANGED' && e.message.includes('Closed'));

  // A transaction of the wallet's that came before the saved fund() is taken back by a replaced block, so the fund()
  // is signed one nonce ahead of the wallet's next: it is not sent, and no other is signed in its place.
  const dir2 = await readyDir();
  await assert.rejects(makerOf(w, api, { onStep: stopAt('open:listed') }).open({ listingDir: dir2, acknowledge: true }), /stop/);
  const id = await w.sa.listingCount();
  const before_ = await w.rpc('evm_snapshot');
  await (await w.maker.sendTransaction({ to: w.maker.address, value: 0n })).wait();
  await assert.rejects(makerOf(w, api, { onStep: stopAt('open:fund-signed') }).open({ listingDir: dir2, acknowledge: true }), /stop/);
  await w.rpc('evm_revert', [before_]);
  const signer = recordingSigner(w);
  await assert.rejects(makerOf(w, api, { signer }).open({ listingDir: dir2, acknowledge: true }), (e) => e.code === 'WALLET_BUSY' && e.message.includes('nonce'));
  assert.deepEqual(signer.signed.transactions, []);
  // The wallet's own opening, from elsewhere, is mined at the freed nonce just after this run has read the listing
  // and the wallet's nonce at one block, and before it reads the nonce again: the saved fund() is the wallet's next
  // by the later read alone, and it is not sent.
  const sent = [];
  let armed = true;
  const provider = hooked(async (call) => {
    if (call.method === 'eth_sendRawTransaction') sent.push(call.params[0]);
    if (armed && call.method === 'eth_getTransactionCount' && /^0x/.test(call.params[1])) {
      armed = false;
      await (await w.sa.connect(w.maker).fund(id, LISTING_FEE_WEI, { value: LISTING_FEE_WEI + TOP })).wait();
    }
    return null;
  });
  await assert.rejects(makerOf(w, api, { provider }).open({ listingDir: dir2, acknowledge: true }), (e) => e.code === 'WALLET_BUSY');
  assert.deepEqual([sent, (await w.sa.getListing(id)).escrowWei], [[], TOP], 'nothing was sent, and the listing was paid once');
  // Had those bytes been sent all the same (here the test sends them, as a pool the tool never asked could), the
  // contract refuses them: they name the listing fee as the fee due, and an open listing has none. That is what keeps
  // a second payment of the tool's out, whatever a replaced block does: it is mined, and it pays nothing.
  await w.rpc('eth_sendRawTransaction', [readState(dir2).open.fundTx.raw]).catch(() => {});
  const notices = [];
  const refused = await makerOf(w, api, { onNotice: (t) => notices.push(t) }).open({ listingDir: dir2, acknowledge: true });
  assert.deepEqual([refused.state, refused.fundTx, refused.escrowWei, (await w.provider.getTransactionReceipt(readState(dir2).open.fundTx.hash)).status], ['Open', null, TOP, 0]);
  assert.match(notices.join('\n'), /reverted: it paid nothing/);
});

test('the folder signs one fund(), and while that one is outstanding it signs no other: one that is no longer the payment due is not sent, stays saved, and is settled by its nonce', async () => {
  const THREE = 3n * 10n ** 18n;
  const setFee = await feeSetter();
  const dir = await readyDir();
  await assert.rejects(makerOf(w, api, { onStep: stopAt('open:listed') }).open({ listingDir: dir, acknowledge: true }), /stop/);
  await w.rpc('evm_setAutomine', [false]);
  try {
    // a 3 ETH fund() in the pool, and the fee changes: it is not the payment due, and may still be mined
    await assert.rejects(makerOf(w, api, { waitMs: 30 }).open({ listingDir: dir, acknowledge: true, escrowWei: THREE }), (e) => e.code === 'TX_PENDING');
    const first = readState(dir).open.fundTx;
    await setFee(2n * LISTING_FEE_WEI);
    const signer = recordingSigner(w);
    // without --yes the terms are said as ever: its escrow, the fee as it is now, and why --yes would send nothing
    const why = [];
    await assert.rejects(makerOf(w, api, { signer, onNotice: (t) => why.push(t) }).open({ listingDir: dir }), (e) => e.code === 'NEEDS_ACKNOWLEDGEMENT' && e.exitCode === 3);
    assert.match(why.join('\n'), new RegExp(`Escrow: 3\\.0 ETH[^]*Total this sends: 3\\.02 ETH[^]*sends nothing yet[^]*${first.hash}[^]*nonce ${first.nonce}`));
    await assert.rejects(makerOf(w, api, { signer }).open({ listingDir: dir, acknowledge: true }), (e) => e.code === 'WALLET_BUSY' && e.exitCode === 4 && e.message.includes(first.hash) && e.message.includes(`nonce ${first.nonce}`));
    await assert.rejects(makerOf(w, api, { signer }).open({ listingDir: dir, acknowledge: true, escrowWei: TOP }), (e) => e.code === 'ESCROW_SIGNED');
    assert.deepEqual([readState(dir).open.fundTx.hash, signer.signed.transactions], [first.hash, []], 'it stays saved, and nothing is signed in its place');
    // the fee back as it was, it is the payment due again: the terms are its own, and it opens the listing
    await setFee(LISTING_FEE_WEI);
    const notices = [];
    await assert.rejects(makerOf(w, api, { onNotice: (t) => notices.push(t) }).open({ listingDir: dir }), (e) => e.code === 'NEEDS_ACKNOWLEDGEMENT');
    assert.match(notices.join('\n'), /Escrow: 3\.0 ETH[^]*was signed here before/);
    await w.mine();
    await w.rpc('evm_setAutomine', [true]);
    const done = await makerOf(w, api, { signer }).open({ listingDir: dir, acknowledge: true });
    assert.deepEqual([done.state, done.fundTx, done.feeWei, done.escrowWei, signer.signed.transactions.length], ['Open', first.hash, LISTING_FEE_WEI, THREE, 0]);

    // One that was never sent is in no pool: the run lets it go and signs the payment due in its place, at the same
    // nonce and the escrow the first was signed for. No other transaction of the wallet's is needed for that.
    const dir2 = await readyDir();
    await assert.rejects(makerOf(w, api, { onStep: stopAt('open:fund-signed') }).open({ listingDir: dir2, acknowledge: true, escrowWei: THREE }), /stop/);
    const unsent = readState(dir2).open.fundTx;
    await setFee(2n * LISTING_FEE_WEI);
    const said = [];
    const paid = await makerOf(w, api, { signer, onNotice: (t) => said.push(t) }).open({ listingDir: dir2, acknowledge: true });
    assert.match(said.join('\n'), /was never sent: it is let go[^]*Escrow: 3\.0 ETH[^]*Total this sends: 3\.02 ETH/);
    assert.deepEqual([paid.state, paid.feeWei, paid.escrowWei, signer.signed.transactions.length, readState(dir2).open.fundTx.nonce], ['Open', 2n * LISTING_FEE_WEI, THREE, 1, unsent.nonce]);
    await setFee(LISTING_FEE_WEI);

    // A fund() that was mined and reverted is settled: the run again says so and goes on, with another escrow if
    // --escrow names one, on the first retry.
    const dir3 = await readyDir();
    await assert.rejects(makerOf(w, api, { onStep: stopAt('open:listed') }).open({ listingDir: dir3, acknowledge: true }), /stop/);
    await w.rpc('evm_setAutomine', [false]);
    await assert.rejects(makerOf(w, api, { waitMs: 30 }).open({ listingDir: dir3, acknowledge: true, escrowWei: THREE }), (e) => e.code === 'TX_PENDING');
    await setFee(2n * LISTING_FEE_WEI);
    await w.mine();
    await setFee(LISTING_FEE_WEI);
    await w.rpc('evm_setAutomine', [true]);
    const again = [];
    const smaller = await makerOf(w, api, { onNotice: (t) => again.push(t) }).open({ listingDir: dir3, acknowledge: true, escrowWei: TOP });
    assert.deepEqual([smaller.state, smaller.escrowWei], ['Open', TOP]);
    assert.match(again.join('\n'), /reverted: it paid nothing/);
  } finally {
    await w.rpc('evm_setAutomine', [true]);
    await setFee(LISTING_FEE_WEI);
  }
});

test('a fund() the folder signed outlasts the loss of its listing, and the reads before a payment are of one block', async () => {
  // list(), an unrelated transaction of the wallet's, then the fund(), signed and not sent; a replaced block takes all
  // three back, and the list()'s nonce goes to another transaction
  const dir = await readyDir();
  const origin = await w.rpc('evm_snapshot');
  await assert.rejects(makerOf(w, api, { onStep: stopAt('open:listed') }).open({ listingDir: dir, acknowledge: true }), /stop/);
  await (await w.maker.sendTransaction({ to: w.maker.address, value: 0n })).wait();
  await (await w.maker.sendTransaction({ to: w.maker.address, value: 0n })).wait();
  await assert.rejects(makerOf(w, api, { onStep: stopAt('open:fund-signed') }).open({ listingDir: dir, acknowledge: true }), /stop/);
  const fund = readState(dir).open.fundTx;
  await w.rpc('evm_revert', [origin]);
  await (await w.maker.sendTransaction({ to: w.maker.address, value: 0n })).wait();
  await assert.rejects(makerOf(w, api, { receiptGraceMs: 1 }).open({ listingDir: dir, acknowledge: true }), (e) => e.code === 'LIST_REVERTED');
  assert.equal(readState(dir).open.fundTx.hash, fund.hash, 'the fund() is still the folder\'s');
  // listed again, the listing has the id the fund() names, but the fund() is two nonces ahead: no other is signed
  const signer = recordingSigner(w);
  await assert.rejects(makerOf(w, api, { signer }).open({ listingDir: dir, acknowledge: true }), (e) => e.code === 'WALLET_BUSY' && e.message.includes(`nonce ${fund.nonce}`));
  assert.deepEqual([signer.signed.transactions.length, readState(dir).open.fundTx.hash, (await w.sa.getListing(await w.sa.listingCount())).state], [1, fund.hash, 0n], 'a list() and no fund(): the listing waits for the one it has');
  // once the wallet's nonce is the fund()'s, those bytes open the listing
  await (await w.maker.sendTransaction({ to: w.maker.address, value: 0n })).wait();
  const r = await makerOf(w, api, { signer }).open({ listingDir: dir, acknowledge: true });
  assert.deepEqual([r.state, r.fundTx, signer.signed.transactions.length], ['Open', fund.hash, 1]);

  // The block the listing is read at is replaced, at the same height, by one in which the wallet has opened the
  // listing from elsewhere: the reads are of two blocks, and nothing is signed or sent on them.
  const dir2 = await readyDir();
  await assert.rejects(makerOf(w, api, { onStep: stopAt('open:listed') }).open({ listingDir: dir2, acknowledge: true }), /stop/);
  const id = await w.sa.listingCount();
  const below = await w.rpc('evm_snapshot');
  await w.mine();
  let armed = true;
  const sent = [];
  const provider = hooked(async (call) => {
    if (call.method === 'eth_sendRawTransaction') sent.push(call.params[0]);
    if (!armed || call.method !== 'eth_call' || !/^0x/.test(String(call.params[1]))) return null;
    armed = false;
    const answer = await w.hre.network.provider.request(call);
    await w.rpc('evm_revert', [below]);
    await (await w.sa.connect(w.maker).fund(id, LISTING_FEE_WEI, { value: LISTING_FEE_WEI + TOP })).wait();
    return answer;
  });
  const signer2 = recordingSigner(w);
  await assert.rejects(makerOf(w, api, { provider, signer: signer2 }).open({ listingDir: dir2, acknowledge: true }), (e) => e.code === 'RPC_UNAVAILABLE' && e.message.includes('replaced'));
  assert.deepEqual([sent, signer2.signed.transactions, (await w.sa.getListing(id)).escrowWei], [[], [], TOP]);
});

test('the listing is read at the block that holds the payment: a node that still answers the block before it does not turn an opening into a failure', async () => {
  const dir = await readyDir();
  await assert.rejects(makerOf(w, api, { onStep: stopAt('open:listed') }).open({ listingDir: dir, acknowledge: true }), /stop/);
  // once the fund() is sent, this node's "latest" is one block behind for every call
  let lag = false;
  const provider = hooked(async (call) => {
    if (call.method === 'eth_sendRawTransaction') lag = true;
    else if (lag && call.method === 'eth_call' && call.params[1] === 'latest') return w.hre.network.provider.request({ method: 'eth_call', params: [call.params[0], ethers.toQuantity((await w.provider.getBlockNumber()) - 1)] });
    return null;
  });
  const r = await makerOf(w, api, { provider }).open({ listingDir: dir, acknowledge: true });
  assert.deepEqual([r.state, r.fundTx, r.escrowWei], ['Open', readState(dir).open.fundTx.hash, TOP]);
});

test('a listing of this version that does not store this folder\'s arguments is never taken for the folder\'s own, and nothing is signed while the wallet has a transaction pending', async () => {
  // list() is signed and not sent; the wallet lists the same archives and key from elsewhere, with another allowlist
  const dir = await readyDir({ allowlist: [INVITED] });
  await assert.rejects(makerOf(w, api, { onStep: stopAt('open:list-signed') }).open({ listingDir: dir, acknowledge: true }), /stop/);
  const list = readState(dir, 'list.json');
  await (await w.sa.connect(w.maker).list({ ...list.params, allowlist: [] }, list.listingCid, list.disputeCid, list.knownIssueIds)).wait();
  const there = await chain();
  await assert.rejects(makerOf(w, api, { receiptGraceMs: 1 }).open({ listingDir: dir, acknowledge: true }), (e) => e.code === 'ALREADY_LISTED' && e.message.includes(`Listing ${there.listings}`));
  assert.deepEqual(await chain(), there, 'not funded');
  // the wallet's own opening fund() of the listing, sent from elsewhere, is waiting in the pool: nothing is signed
  const dir2 = await readyDir();
  await assert.rejects(makerOf(w, api, { onStep: stopAt('open:listed') }).open({ listingDir: dir2, acknowledge: true }), /stop/);
  const id = await w.sa.listingCount();
  await w.rpc('evm_setAutomine', [false]);
  try {
    await w.sa.connect(w.maker).fund(id, LISTING_FEE_WEI, { value: LISTING_FEE_WEI + TOP });
    const signer = recordingSigner(w);
    await assert.rejects(makerOf(w, api, { signer }).open({ listingDir: dir2, acknowledge: true }), (e) => e.code === 'WALLET_BUSY' && e.exitCode === 4);
    assert.deepEqual(signer.signed.transactions, []);
    await w.mine();
    assert.equal((await makerOf(w, api, { signer }).open({ listingDir: dir2, acknowledge: true })).state, 'Open');
    assert.deepEqual([signer.signed.transactions.length, (await w.sa.getListing(id)).escrowWei], [0, TOP], 'paid once');
  } finally {
    await w.rpc('evm_setAutomine', [true]);
  }
});

test('a transaction of the wallet that takes the nonce the payment is signed at: the payment cannot go out, an opening from elsewhere is read as one, and nothing is paid twice', async () => {
  const dir = await readyDir();
  await assert.rejects(makerOf(w, api, { onStep: stopAt('open:listed') }).open({ listingDir: dir, acknowledge: true }), /stop/);
  const id = await w.sa.listingCount();
  // mined as this run estimates its fund(): after it has read the listing and the nonce, before it signs
  let armed = true;
  const provider = hooked(async (call) => {
    if (armed && call.method === 'eth_estimateGas') {
      armed = false;
      await (await w.maker.sendTransaction({ to: w.maker.address, value: 0n })).wait();
    }
    return null;
  });
  const signer = recordingSigner(w);
  await assert.rejects(makerOf(w, api, { provider, signer }).open({ listingDir: dir, acknowledge: true }), (e) => e.code === 'FUND_REVERTED');
  assert.deepEqual([signer.signed.transactions.length, (await w.sa.getListing(id)).state], [1, 0n], 'signed at the nonce it read, which the other transaction took');
  // The next is signed and not yet sent when the wallet opens the listing from elsewhere, at that nonce: the run
  // reads the listing again, and says it is open and not by a payment of the folder's.
  const elsewhere = async (s) => {
    if (s === 'open:fund-signed') await (await w.sa.connect(w.maker).fund(id, LISTING_FEE_WEI, { value: LISTING_FEE_WEI + TOP })).wait();
  };
  const r = await makerOf(w, api, { signer, onStep: elsewhere }).open({ listingDir: dir, acknowledge: true });
  assert.deepEqual([r.state, r.fundTx, r.feeWei, signer.signed.transactions.length, (await w.sa.getListing(id)).escrowWei], ['Open', null, 0n, 2, TOP]);
});

test('the listing is read again before the payment: one opened from elsewhere is not paid a second time, and a fee that changed after the terms stops the run', async () => {
  // opened by another run of the same wallet between this run's list() and its fund()
  const dir = await readyDir();
  const elsewhere = async (s) => {
    if (s !== 'open:listed') return;
    const id = await w.sa.listingCount();
    await (await w.sa.connect(w.maker).fund(id, LISTING_FEE_WEI, { value: LISTING_FEE_WEI + TOP })).wait();
  };
  const signer = recordingSigner(w);
  const r = await makerOf(w, api, { signer, onStep: elsewhere }).open({ listingDir: dir, acknowledge: true });
  assert.deepEqual([r.state, r.fundTx], ['Open', null]);
  assert.equal(signer.signed.transactions.length, 1, 'list() only: no fund() was signed');
  assert.equal((await w.sa.getListing(r.listingId)).escrowWei, TOP, 'the escrow was paid once');
  // the fee the terms named is the fee the payment is signed at, or nothing is signed
  const dir2 = await readyDir();
  const raise = async (s) => {
    if (s === 'open:listed') await (await w.sa.setListingFee(2n * LISTING_FEE_WEI)).wait();
  };
  const signer2 = recordingSigner(w);
  await assert.rejects(makerOf(w, api, { signer: signer2, onStep: raise }).open({ listingDir: dir2, acknowledge: true }), (e) => e.code === 'FEE_CHANGED' && e.message.includes('0.02 ETH'));
  assert.equal(signer2.signed.transactions.length, 1);
  const listed = await w.sa.getListing(await w.sa.listingCount());
  assert.deepEqual([listed.state, listed.escrowWei], [0n, 0n], 'Listed, and nothing paid');
  await (await w.sa.setListingFee(LISTING_FEE_WEI)).wait();
  // a run again names the fee as it is now and opens that same listing
  const done = await makerOf(w, api).open({ listingDir: dir2, acknowledge: true });
  assert.deepEqual([done.listingId, done.state], [await w.sa.listingCount(), 'Open']);
  // A fund() signed before a stop is not paid once the wallet opened the listing from elsewhere (that took its
  // nonce), and a run without --yes reads that the listing is open and asks for nothing.
  for (const [step, acknowledge] of [['open:fund-signed', true], ['open:listed', false]]) {
    const dir3 = await readyDir();
    await assert.rejects(makerOf(w, api, { onStep: stopAt(step) }).open({ listingDir: dir3, acknowledge: true }), /stop/);
    const id = await w.sa.listingCount();
    await (await w.sa.connect(w.maker).fund(id, LISTING_FEE_WEI, { value: LISTING_FEE_WEI + TOP })).wait();
    const again = await makerOf(w, api).open({ listingDir: dir3, acknowledge });
    assert.deepEqual([again.state, again.fundTx, (await w.sa.getListing(id)).escrowWei], ['Open', null, TOP], step);
  }
});

test('a fund() of the folder\'s that a replaced block turned into a payment into another listing of the wallet\'s is said as that, on that run and every later one, and nothing more is signed', async () => {
  const dir = await readyDir();
  const origin = await w.rpc('evm_snapshot');
  const list = readState(dir, 'list.json');
  // As the fund() goes out, the blocks under it are replaced: in the place of the folder's list() the wallet has
  // listed another version, which has the id, and the fund() opens that one.
  let sends = 0;
  const provider = hooked(async (call) => {
    if (call.method !== 'eth_sendRawTransaction' || (sends += 1) !== 2) return null;
    await w.rpc('evm_revert', [origin]);
    await (await w.sa.connect(w.maker).list({ ...list.params, artifact: { ...list.params.artifact, baseCommit: 'e'.repeat(40) } }, list.listingCid, list.disputeCid, list.knownIssueIds)).wait();
    return null;
  });
  const elsewhere = (e) => e.code === 'FUND_ELSEWHERE' && e.message.includes(`${readState(dir).open.fundTx.hash}, into listing ${there.listings}.`);
  let there = { listings: (await chain()).listings + 1n };
  await assert.rejects(makerOf(w, api, { provider }).open({ listingDir: dir, acknowledge: true }), elsewhere);
  there = await chain();
  assert.equal((await w.sa.getListing(there.listings)).escrowWei, TOP, 'the other listing has the folder\'s escrow');
  const signer = recordingSigner(w);
  for (const acknowledge of [true, false, true]) await assert.rejects(makerOf(w, api, { signer }).open({ listingDir: dir, acknowledge }), elsewhere);
  assert.deepEqual([signer.signed.transactions, await chain()], [[], there], 'no second listing and no second payment');
});

test('open keeps the private half of the disclosure key out of what it prints and saves, and its JSON is the result alone', async () => {
  const dir = await readyDir();
  const identity = identityIn(dir);
  const dry = await runCli(w, ['maker', 'open', dir], { extra: makerEnv(w, api) });
  const done = await runCli(w, ['maker', 'open', dir, '--yes', '--json'], { extra: makerEnv(w, api) });
  assert.deepEqual([dry.code, done.code], [3, 0], done.stderr);
  const out = JSON.parse(done.stdout);
  assert.deepEqual([out.state, out.listingId, out.feeWei, out.escrowWei], ['Open', String(await w.sa.listingCount()), String(LISTING_FEE_WEI), String(TOP)]);
  assert.ok(ethers.isHexString(out.listTx, 32) && ethers.isHexString(out.fundTx, 32));
  for (const text of [dry.stdout, dry.stderr, done.stdout, done.stderr, otherFiles(dir)]) {
    assert.ok(!text.includes(identity));
    assert.ok(!text.toLowerCase().includes(w.keyOf(1).slice(2).toLowerCase()));
  }
  const text = await runCli(w, ['maker', 'open', dir], { extra: makerEnv(w, api) });
  assert.equal(text.code, 0, text.stderr);
  assert.match(text.stdout, new RegExp(`Listing ${out.listingId} is open`));
});

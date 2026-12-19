// Node P51: a maker's upkeep with the tool, on a listing folder whose listing is open: status, renew, top-up, hold,
// roll-forward, close and withdraw. The two payments, renew() and a top-up, go through the send-once rule of node P57:
// the same command pays once, whatever stops it, however often it is run again and whatever block is replaced. The
// calls that move none of the maker's funds read the chain for their resume and send nothing while a transaction of
// the wallet is not mined. Every verb is done only once what it did is in the finalized block.
//
// The in-process chain's blocks are final as soon as they are mined; finality() puts the finalized block where a test
// wants it, and evm_snapshot/evm_revert replace blocks.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { ethers } from 'ethers';

import { MAKER_STEPS } from '../src/index.js';
import { LEDGER_FILE } from '../src/sendOnce.js';
import { LISTING_FEE_WEI } from './helpers/chain.js';
import { closeRpc, runCli } from './helpers/cli.js';
import { startListingApi } from './helpers/listingApi.js';
import { finality, makeListingDir, makerEnv, makerOf, makerWallet, recordingSigner, stateFile } from './helpers/maker.js';
import { JUSTIFICATION_CID, makeClaimDir, makeWorld, REPORT, vectorOf } from './helpers/world.js';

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

const PERIOD = 30n * 86400n;
const m = (options = {}) => makerOf(w, api, { pollMs: 1, ...options });
const asMaker = () => w.sa.connect(w.maker);
const ledgerOf = (dir) => (fs.existsSync(stateFile(dir, LEDGER_FILE)) ? JSON.parse(fs.readFileSync(stateFile(dir, LEDGER_FILE), 'utf8')).records : []);
const files = (dir) => Object.fromEntries(fs.readdirSync(stateFile(dir, '')).sort().map((f) => [f, fs.readFileSync(stateFile(dir, f), 'utf8')]));
/** The contract's events of one name whose listingId is `id`. */
const eventsOf = async (name, id) => (await w.provider.getLogs({ address: w.address, fromBlock: 0, toBlock: 'latest' }))
  .map((l) => w.sa.interface.parseLog(l)).filter((e) => e?.name === name && (id === undefined || e.args.listingId === BigInt(id)));
const notices = () => {
  const said = [];
  return { said, onNotice: (t) => said.push(t), text: () => said.join('\n') };
};

/** A folder whose request is ready: what `maker request` leaves. */
async function readyDir(over) {
  api.reset();
  const dir = await makeListingDir(w, over);
  assert.equal((await m().request({ listingDir: dir, acknowledge: true, wait: true })).status, 'ready');
  api.reset();
  return dir;
}
/** A folder whose listing is open: what `maker open --yes` leaves. */
async function openDir(over) {
  const dir = await readyDir(over);
  const r = await m().open({ listingDir: dir, acknowledge: true });
  assert.equal(r.status, 'opened');
  return { dir, id: r.listingId };
}

/** A hunter's claim on the listing, judged CRITICAL and settled: its award comes out of the escrow. */
async function critical(id, n) {
  const dir = makeClaimDir({ report: `${REPORT}\nFinding ${n} of listing ${id}.\n` });
  const { claimId } = await w.hunter().commit({ claimDir: dir, listingId: id, acknowledge: true });
  await w.hunter().reveal({ claimDir: dir, acknowledge: true });
  await (await w.scriptResult((await w.sa.getClaim(claimId)).requestId, vectorOf('CRITICAL'), JUSTIFICATION_CID)).wait();
  await (await w.sa.finalize(claimId)).wait();
  const wait = (await w.sa.settleableAt(claimId)) - (await w.chainNow());
  if (wait > 0n) await w.increase(wait);
  await (await w.sa.settle(claimId)).wait();
  return claimId;
}

test('status reads the folder\'s listing, needs no wallet key, and names the command of each step it takes now', async () => {
  const { dir, id } = await openDir();
  const r = await m({ signer: undefined }).status({ listingDir: dir });
  const l = await w.sa.getListing(id);
  assert.equal(r.listingId, id);
  assert.equal(r.maker, maker);
  assert.equal(r.listing.state, 'Open');
  assert.equal(r.listing.escrowWei, l.escrowWei);
  assert.equal(r.listing.fundedUntil, l.fundedUntil);
  assert.equal(r.listing.acceptsCommits, true);
  assert.deepEqual(r.notFinal, []);
  assert.deepEqual(r.payments.map((p) => [p.key, p.fate]), [['open:list', 'mined'], [`open:fund:${id}`, 'mined']]);
  assert.deepEqual(r.next.renew, { feeWei: LISTING_FEE_WEI, expectPaidUntil: l.fundedUntil });
  assert.deepEqual(r.next.topUp, { nth: 1, outstanding: null, toReopenWei: null });
  assert.equal(r.next.hold, true);
  assert.deepEqual(r.next.close, { can: true, why: null });
  // a folder that is ready and not listed: none yet, and open is the next step; the upkeep verbs refuse it
  const ready = await readyDir();
  const none = await m({ signer: undefined }).status({ listingDir: ready });
  assert.equal(none.listingId, null);
  assert.deepEqual(none.next, { open: true });
  await assert.rejects(m().renew({ listingDir: ready, acknowledge: true, expectPaidUntil: 1n }), (e) => e.code === 'NOT_LISTED');
  // the CLI: no key in its environment, and the commands on its output
  const cli = await runCli(w, ['maker', 'status', dir], { extra: { VERDIKTA_WALLET_KEY: '' } });
  assert.equal(cli.code, 0, cli.stderr);
  assert.match(cli.stdout, new RegExp(`^Renew: maker renew \\S+ --expect-paid-until ${l.fundedUntil} --yes`, 'm'));
  assert.match(cli.stdout, /^Top up: maker top-up \S+ --amount-wei <wei> --nth 1 --yes\.$/m);
  const json = JSON.parse((await runCli(w, ['maker', 'status', dir, '--json'], { extra: { VERDIKTA_WALLET_KEY: '' } })).stdout);
  assert.equal(json.listingId, String(id));
});

test('renew: without --expect-paid-until or --yes it says the terms, signs nothing and changes nothing in the folder; with both it renews once, and the same command again pays nothing more', async () => {
  const { dir, id } = await openDir();
  const before_ = files(dir);
  const l = await w.sa.getListing(id);
  const signer = recordingSigner(w);
  const n = notices();
  await assert.rejects(m({ signer, onNotice: n.onNotice }).renew({ listingDir: dir, acknowledge: true }), (e) => e.code === 'NEEDS_ACKNOWLEDGEMENT' && e.exitCode === 3 && /--expect-paid-until/.test(e.message));
  for (const part of [`paid until`, `(${l.fundedUntil})`, `renew(${id}) sends the listing fee, read from the contract: ${ethers.formatEther(LISTING_FEE_WEI)} ETH`, `With --expect-paid-until ${l.fundedUntil} and --yes`]) assert.ok(n.text().includes(part), part);
  await assert.rejects(m({ signer }).renew({ listingDir: dir, expectPaidUntil: l.fundedUntil }), (e) => e.code === 'NEEDS_ACKNOWLEDGEMENT');
  assert.deepEqual(signer.signed.transactions, []);
  assert.deepEqual(files(dir), before_, 'nothing written');

  const r = await m().renew({ listingDir: dir, acknowledge: true, expectPaidUntil: l.fundedUntil });
  assert.equal(r.status, 'renewed');
  assert.equal(r.fundedUntil, l.fundedUntil + PERIOD);
  assert.equal(r.feeWei, LISTING_FEE_WEI);
  assert.deepEqual(ledgerOf(dir).filter((x) => x.key.startsWith('renew:')).map((x) => [x.key, x.fate.kind]), [[`renew:${id}:${l.fundedUntil}`, 'mined']]);
  const again = await m({ signer }).renew({ listingDir: dir, acknowledge: true, expectPaidUntil: l.fundedUntil });
  assert.equal(again.status, 'renewed');
  assert.equal(again.tx, r.tx);
  assert.deepEqual(signer.signed.transactions, []);
  assert.equal((await eventsOf('Renewed', id)).length, 1);
  // the next renewal names the end of the period the first bought
  const next = await m().renew({ listingDir: dir, acknowledge: true, expectPaidUntil: r.fundedUntil });
  assert.equal(next.fundedUntil, l.fundedUntil + 2n * PERIOD);
  assert.equal((await eventsOf('Renewed', id)).length, 2);
});

test('renew: a renewal sent from elsewhere meanwhile is never paid for twice: the command\'s value is refused, nothing signed', async () => {
  const { dir, id } = await openDir();
  const l = await w.sa.getListing(id);
  await (await asMaker().renew(id, { value: LISTING_FEE_WEI })).wait();
  const signer = recordingSigner(w);
  await assert.rejects(m({ signer }).renew({ listingDir: dir, acknowledge: true, expectPaidUntil: l.fundedUntil }), (e) => e.code === 'TERMS_CHANGED' && e.message.includes(String(l.fundedUntil + PERIOD)));
  assert.deepEqual(signer.signed.transactions, []);
  assert.equal((await eventsOf('Renewed', id)).length, 1);
});

test('renew: a stop at each point and a run again: one renewal', async () => {
  for (const step of MAKER_STEPS.renew.filter((s) => s !== 'renew:resent')) {
    const { dir, id } = await openDir();
    const { fundedUntil } = await w.sa.getListing(id);
    await assert.rejects(m({ onStep: (s) => { if (s === step) throw new Error('stop'); } }).renew({ listingDir: dir, acknowledge: true, expectPaidUntil: fundedUntil }), /stop/, step);
    const steps = [];
    const r = await m({ onStep: (s) => steps.push(s) }).renew({ listingDir: dir, acknowledge: true, expectPaidUntil: fundedUntil });
    assert.equal(r.status, 'renewed', step);
    assert.equal(steps.includes('renew:signed'), false, `${step}: nothing signed again`);
    assert.equal((await eventsOf('Renewed', id)).length, 1, step);
    assert.equal(ledgerOf(dir).filter((x) => x.key.startsWith('renew:')).length, 1, step);
  }
});

test('renew: it is done only once its block is final, and a replaced block sends the same bytes again', async () => {
  const { dir, id } = await openDir();
  const { fundedUntil } = await w.sa.getListing(id);
  const { provider, ctl } = finality(w);
  await ctl.freeze();
  let snap = null;
  const first = await m({ provider, onStep: async (s) => { if (s === 'renew:signed') snap = await w.rpc('evm_snapshot', []); } }).renew({ listingDir: dir, acknowledge: true, expectPaidUntil: fundedUntil });
  assert.equal(first.pending, true);
  assert.match(first.waitingFor, /renewal/);
  const rec = ledgerOf(dir).find((x) => x.key.startsWith('renew:'));
  // a run again while it is not final signs nothing new
  const signer = recordingSigner(w);
  assert.equal((await m({ provider, signer }).renew({ listingDir: dir, acknowledge: true, expectPaidUntil: fundedUntil })).pending, true);
  assert.deepEqual(signer.signed.transactions, []);
  // the block that held it is replaced: its own bytes go out again
  await w.rpc('evm_revert', [snap]);
  assert.equal(await w.provider.getTransactionReceipt(rec.hash), null);
  const steps = [];
  assert.equal((await m({ provider, onStep: (s) => steps.push(s) }).renew({ listingDir: dir, acknowledge: true, expectPaidUntil: fundedUntil })).pending, true);
  assert.ok(steps.includes('renew:resent'));
  ctl.number = null;
  const done = await m({ provider }).renew({ listingDir: dir, acknowledge: true, expectPaidUntil: fundedUntil });
  assert.equal(done.status, 'renewed');
  assert.equal(done.tx, rec.hash, 'the same transaction');
  assert.equal((await eventsOf('Renewed', id)).length, 1);
});

test('renew: a fee that changes after the renewal was signed: that one reverts and pays nothing, and one more is signed for the new fee the run said', async () => {
  const { dir, id } = await openDir();
  const { fundedUntil } = await w.sa.getListing(id);
  try {
    await assert.rejects(m({ onStep: (s) => { if (s === 'renew:signed') throw new Error('stop'); } }).renew({ listingDir: dir, acknowledge: true, expectPaidUntil: fundedUntil }), /stop/);
    await (await w.sa.setListingFee(LISTING_FEE_WEI * 2n)).wait();
    const n = notices();
    const r = await m({ onNotice: n.onNotice }).renew({ listingDir: dir, acknowledge: true, expectPaidUntil: fundedUntil });
    assert.ok(n.text().includes(`a renewal at the listing fee read now, ${ethers.formatEther(LISTING_FEE_WEI * 2n)} ETH, is signed in its place`));
    assert.equal(r.feeWei, LISTING_FEE_WEI * 2n);
    assert.deepEqual(ledgerOf(dir).filter((x) => x.key.startsWith('renew:')).map((x) => x.fate?.kind), ['reverted', 'mined']);
    assert.equal((await eventsOf('Renewed', id)).length, 1);
  } finally {
    await (await w.sa.setListingFee(LISTING_FEE_WEI)).wait();
  }
});

test('top-up: the folder counts its top-ups; the same --nth pays once, the next one needs its own --nth, and one past it is refused', async () => {
  const { dir, id } = await openDir();
  const amount = ethers.parseEther('0.25');
  const before_ = files(dir);
  const n = notices();
  const signer = recordingSigner(w);
  await assert.rejects(m({ signer, onNotice: n.onNotice }).topUp({ listingDir: dir, amountWei: amount, acknowledge: true }), (e) => e.code === 'NEEDS_ACKNOWLEDGEMENT' && /--nth/.test(e.message));
  assert.ok(n.text().includes('This would be this folder\'s top-up 1 of the listing'));
  assert.ok(n.text().includes('With --nth 1 and --yes'));
  await assert.rejects(m({ signer }).topUp({ listingDir: dir, amountWei: amount, nth: 1 }), (e) => e.code === 'NEEDS_ACKNOWLEDGEMENT');
  assert.deepEqual(signer.signed.transactions, []);
  assert.deepEqual(files(dir), before_);

  const escrow0 = (await w.sa.getListing(id)).escrowWei;
  const one = await m().topUp({ listingDir: dir, amountWei: amount, nth: 1, acknowledge: true });
  assert.equal(one.status, 'topped-up');
  assert.equal(one.escrowWei, escrow0 + amount);
  const again = await m({ signer }).topUp({ listingDir: dir, amountWei: amount, nth: 1, acknowledge: true });
  assert.equal(again.tx, one.tx);
  assert.deepEqual(signer.signed.transactions, []);
  await assert.rejects(m({ signer }).topUp({ listingDir: dir, amountWei: amount, nth: 3, acknowledge: true }), (e) => e.code === 'TERMS_CHANGED' && /the next is 2/.test(e.message));
  const two = await m().topUp({ listingDir: dir, amountWei: amount, nth: 2, acknowledge: true });
  assert.equal(two.escrowWei, escrow0 + 2n * amount);
  assert.equal((await eventsOf('Funded', id)).length, 3, 'the opening and two top-ups');
  assert.deepEqual(ledgerOf(dir).filter((x) => x.key.startsWith('top-up:')).map((x) => x.key), [`top-up:${id}:1`, `top-up:${id}:2`]);
});

test('top-up: an escrow emptied by an award twice comes back to the same values, and --nth still tells the second top-up from the first', async () => {
  const { dir, id } = await openDir();
  const top = (await w.sa.getListing(id)).awards[3];
  await critical(id, 1);
  let l = await w.sa.getListing(id);
  assert.deepEqual([Number(l.state), l.escrowWei, l.owedWei], [2, 0n, 0n], 'Depleted, nothing left, nothing owed');
  const n = notices();
  await assert.rejects(m({ onNotice: n.onNotice }).topUp({ listingDir: dir, amountWei: top }), (e) => e.code === 'NEEDS_ACKNOWLEDGEMENT');
  assert.ok(n.text().includes('That reopens the listing.'));
  assert.equal((await m().topUp({ listingDir: dir, amountWei: top, nth: 1, acknowledge: true })).state, 'Open');
  await critical(id, 2);
  l = await w.sa.getListing(id);
  assert.deepEqual([Number(l.state), l.escrowWei, l.owedWei], [2, 0n, 0n], 'the same values again');
  // the first command, run again, pays nothing; the second top-up is its own
  const signer = recordingSigner(w);
  assert.equal((await m({ signer }).topUp({ listingDir: dir, amountWei: top, nth: 1, acknowledge: true })).status, 'topped-up');
  assert.deepEqual(signer.signed.transactions, []);
  assert.equal((await w.sa.getListing(id)).escrowWei, 0n);
  assert.equal((await m().topUp({ listingDir: dir, amountWei: top, nth: 2, acknowledge: true })).state, 'Open');
  assert.equal((await eventsOf('Funded', id)).length, 3);
});

test('top-up: a listing that is Listed and not open is refused at a listing fee of 0, where fund(id, 0) would open it; and a Closed one', async () => {
  const dir = await readyDir();
  try {
    await (await w.sa.setListingFee(0n)).wait();
    await assert.rejects(m({ onStep: (s) => { if (s === 'open:list-sent') throw new Error('stop'); } }).open({ listingDir: dir, acknowledge: true }), /stop/);
    const signer = recordingSigner(w);
    await assert.rejects(m({ signer }).topUp({ listingDir: dir, amountWei: 1n, nth: 1, acknowledge: true }), (e) => e.code === 'LISTING_STATE' && /Listed/.test(e.message));
    assert.deepEqual(signer.signed.transactions, []);
  } finally {
    await (await w.sa.setListingFee(LISTING_FEE_WEI)).wait();
  }
  const { dir: closedDir, id } = await openDir();
  await (await asMaker().close(id)).wait();
  await assert.rejects(m().topUp({ listingDir: closedDir, amountWei: 1n, nth: 1, acknowledge: true }), (e) => e.code === 'LISTING_STATE');
  await assert.rejects(m().renew({ listingDir: closedDir, acknowledge: true, expectPaidUntil: 1n }), (e) => e.code === 'LISTING_STATE');
});

test('top-up: a stop at each point, a run again, and a block that is not final: one top-up', async () => {
  for (const step of MAKER_STEPS['top-up'].filter((s) => s !== 'top-up:resent')) {
    const { dir, id } = await openDir();
    await assert.rejects(m({ onStep: (s) => { if (s === step) throw new Error('stop'); } }).topUp({ listingDir: dir, amountWei: 5n, nth: 1, acknowledge: true }), /stop/, step);
    assert.equal((await m().topUp({ listingDir: dir, amountWei: 5n, nth: 1, acknowledge: true })).status, 'topped-up', step);
    assert.equal((await eventsOf('Funded', id)).length, 2, step);
  }
  const { dir, id } = await openDir();
  const { provider, ctl } = finality(w);
  await ctl.freeze();
  assert.equal((await m({ provider }).topUp({ listingDir: dir, amountWei: 5n, nth: 1, acknowledge: true })).pending, true);
  // the next top-up is refused while this one is not final, and signs nothing
  const signer = recordingSigner(w);
  await assert.rejects(m({ provider, signer }).topUp({ listingDir: dir, amountWei: 5n, nth: 2, acknowledge: true }), (e) => e.code === 'PAYMENT_OUTSTANDING');
  assert.deepEqual(signer.signed.transactions, []);
  ctl.number = null;
  assert.equal((await m({ provider }).topUp({ listingDir: dir, amountWei: 5n, nth: 1, acknowledge: true })).status, 'topped-up');
  assert.equal((await eventsOf('Funded', id)).length, 2);
});

test('hold: says what it does and sends nothing without --yes; held once, done only once final, and a run again sends nothing', async () => {
  const { dir, id } = await openDir();
  const signer = recordingSigner(w);
  const n = notices();
  await assert.rejects(m({ signer, onNotice: n.onNotice }).hold({ listingDir: dir }), (e) => e.code === 'NEEDS_ACKNOWLEDGEMENT');
  assert.ok(n.text().includes(`hold(${id}) stops new commits on it`));
  assert.ok(n.text().includes('Push the fix only once this says the hold is final.'));
  assert.deepEqual(signer.signed.transactions, []);
  const { provider, ctl } = finality(w);
  await ctl.freeze();
  const first = await m({ provider }).hold({ listingDir: dir, acknowledge: true });
  assert.equal(first.pending, true);
  assert.match(first.tx, /^0x[0-9a-f]{64}$/);
  const quiet = recordingSigner(w);
  assert.equal((await m({ provider, signer: quiet }).hold({ listingDir: dir, acknowledge: true })).pending, true);
  assert.deepEqual(quiet.signed.transactions, [], 'mined, not final: nothing sent again');
  ctl.number = null;
  const done = await m({ provider }).hold({ listingDir: dir, acknowledge: true });
  assert.equal(done.status, 'held');
  assert.equal(done.heldAt, await w.sa.heldAt(id));
  assert.equal((await eventsOf('Held', id)).length, 1);
  assert.equal(await w.sa.acceptsCommits(id), false);
});

test('hold: a transaction of the wallet still pending may be the hold, sent by a run that stopped: nothing is sent (WALLET_BUSY)', async () => {
  const { dir, id } = await openDir();
  await w.rpc('evm_setAutomine', [false]);
  try {
    await assert.rejects(m({ onStep: (s) => { if (s === 'hold:sent') throw new Error('stop'); } }).hold({ listingDir: dir, acknowledge: true }), /stop/);
    const signer = recordingSigner(w);
    await assert.rejects(m({ signer }).hold({ listingDir: dir, acknowledge: true }), (e) => e.code === 'WALLET_BUSY' && e.exitCode === 4);
    assert.deepEqual(signer.signed.transactions, []);
  } finally {
    await w.rpc('evm_setAutomine', [true]);
    await w.mine();
  }
  assert.equal((await m().hold({ listingDir: dir, acknowledge: true })).status, 'held');
  assert.equal((await eventsOf('Held', id)).length, 1);
});

test('roll-forward: to the successor folder\'s listing once it is open; another listing, one not open and this one are refused', async () => {
  const { dir, id } = await openDir();
  await assert.rejects(m().rollForward({ listingDir: dir, successorDir: dir, acknowledge: true }), (e) => e.code === 'BAD_SUCCESSOR' && /it is this listing/.test(e.message));
  const listedOnly = await readyDir();
  await assert.rejects(m({ onStep: (s) => { if (s === 'open:list-sent') throw new Error('stop'); } }).open({ listingDir: listedOnly, acknowledge: true }), /stop/);
  await assert.rejects(m().rollForward({ listingDir: dir, successorDir: listedOnly, acknowledge: true }), (e) => e.code === 'BAD_SUCCESSOR' && /Listed, not Open/.test(e.message));
  const { dir: heldDir, id: heldId } = await openDir();
  await (await asMaker().hold(heldId)).wait();
  await assert.rejects(m().rollForward({ listingDir: dir, successorDir: heldDir, acknowledge: true }), (e) => e.code === 'BAD_SUCCESSOR' && /on hold/.test(e.message));

  assert.equal((await m().hold({ listingDir: dir, acknowledge: true })).status, 'held');
  const { dir: fixed, id: fixedId } = await openDir();
  const n = notices();
  await assert.rejects(m({ onNotice: n.onNotice }).rollForward({ listingDir: dir, successorDir: fixed }), (e) => e.code === 'NEEDS_ACKNOWLEDGEMENT');
  assert.ok(n.text().includes(`rollForward(${id}, ${fixedId})`));
  const r = await m().rollForward({ listingDir: dir, successorDir: fixed, acknowledge: true });
  assert.equal(r.status, 'rolled');
  assert.equal(r.successorId, fixedId);
  const l = await w.sa.getListing(id);
  assert.deepEqual([Number(l.state), l.successor], [3, fixedId]);
  const signer = recordingSigner(w);
  assert.equal((await m({ signer }).rollForward({ listingDir: dir, successorDir: fixed, acknowledge: true })).status, 'rolled');
  assert.deepEqual(signer.signed.transactions, []);
  // a Rolled listing still takes a top-up, for the claims still settling against it, and no renewal
  assert.equal((await m().topUp({ listingDir: dir, amountWei: 7n, nth: 1, acknowledge: true })).state, 'Rolled');
  await assert.rejects(m().hold({ listingDir: dir, acknowledge: true }), (e) => e.code === 'LISTING_STATE');
});

test('close: refused while a claim is pending; then it returns the escrow once, and a run again sends nothing', async () => {
  const { dir, id } = await openDir();
  const claim = makeClaimDir();
  const { claimId } = await w.hunter().commit({ claimDir: claim, listingId: id, acknowledge: true });
  const signer = recordingSigner(w);
  await assert.rejects(m({ signer }).close({ listingDir: dir, acknowledge: true }), (e) => e.code === 'CLAIMS_PENDING');
  assert.deepEqual(signer.signed.transactions, []);
  // the claim's hunter lets it lapse: anyone expires it, and the listing has nothing pending
  const { discloseDeadline, revealDeadline } = await w.sa.claimTimes(claimId);
  const until = (revealDeadline > discloseDeadline ? revealDeadline : discloseDeadline) - (await w.chainNow()) + 1n;
  if (until > 0n) await w.increase(until);
  await (await w.sa.expire(claimId)).wait();
  const escrow = (await w.sa.getListing(id)).escrowWei;
  const n = notices();
  await assert.rejects(m({ onNotice: n.onNotice }).close({ listingDir: dir }), (e) => e.code === 'NEEDS_ACKNOWLEDGEMENT');
  assert.ok(n.text().includes(`escrow ${ethers.formatEther(escrow)} ETH`));
  const r = await m().close({ listingDir: dir, acknowledge: true });
  assert.equal(r.status, 'closed');
  assert.equal(r.escrowReturnedWei, escrow);
  assert.equal((await m({ signer }).close({ listingDir: dir, acknowledge: true })).escrowReturnedWei, escrow, 'closed already: nothing sent, and the amount read from its Closed event');
  assert.deepEqual(signer.signed.transactions, []);
  assert.equal((await eventsOf('Closed', id)).length, 1);
  // status after the close: the folder still finds its listing, closed
  const s = await m({ signer: undefined }).status({ listingDir: dir });
  assert.equal(s.listingId, id);
  assert.equal(s.listing.state, 'Closed');
  assert.deepEqual(s.next.close, { can: false, why: 'closed' });
});

test('withdraw: nothing to withdraw is said and is no failure; what the contract holds for the wallet is withdrawn once', async () => {
  const { dir, id } = await openDir();
  const none = await m().withdraw({ listingDir: dir, acknowledge: true });
  assert.deepEqual([none.status, none.amountWei, none.tx], ['nothing', 0n, null]);
  // the maker is made the fee recipient: its own renewal's fee is then held for it, to withdraw
  try {
    await (await w.sa.setFeeRecipient(maker)).wait();
    await (await asMaker().renew(id, { value: LISTING_FEE_WEI })).wait();
  } finally {
    await (await w.sa.setFeeRecipient(w.feeRecipient.address)).wait();
  }
  assert.equal(await w.sa.withdrawable(maker), LISTING_FEE_WEI);
  const n = notices();
  await assert.rejects(m({ onNotice: n.onNotice }).withdraw({ listingDir: dir }), (e) => e.code === 'NEEDS_ACKNOWLEDGEMENT');
  assert.ok(n.text().includes(`${ethers.formatEther(LISTING_FEE_WEI)} ETH now`));
  const r = await m().withdraw({ listingDir: dir, acknowledge: true });
  assert.deepEqual([r.status, r.amountWei], ['withdrawn', LISTING_FEE_WEI]);
  assert.equal(await w.sa.withdrawable(maker), 0n);
  assert.equal((await m().withdraw({ listingDir: dir, acknowledge: true })).status, 'nothing');
});

test('the CLI: exit 3 without --yes, 4 while a transaction of the wallet is not mined, 0 once final, and 2 for a missing or a malformed option', async () => {
  const { dir, id } = await openDir();
  const env = { extra: makerEnv(w, api) };
  const { fundedUntil } = await w.sa.getListing(id);
  const said = await runCli(w, ['maker', 'renew', dir], env);
  assert.equal(said.code, 3, said.stderr);
  assert.match(`${said.stdout}${said.stderr}`, new RegExp(`With --expect-paid-until ${fundedUntil} and --yes`));
  assert.equal(fs.existsSync(stateFile(dir, LEDGER_FILE)), true, 'the folder\'s open left its ledger');
  const done = await runCli(w, ['maker', 'renew', dir, '--expect-paid-until', String(fundedUntil), '--yes'], env);
  assert.equal(done.code, 0, done.stderr);
  assert.match(done.stdout, new RegExp(`^Listing ${id} renewed by this folder's transaction 0x[0-9a-f]{64}, final at block \\d+`, 'm'));
  const top = await runCli(w, ['maker', 'top-up', dir, '--amount-wei', '9', '--nth', '1', '--yes', '--json'], env);
  assert.equal(top.code, 0, top.stderr);
  assert.equal(JSON.parse(top.stdout).status, 'topped-up');
  for (const bad of [['top-up', '--nth', '1'], ['top-up', '--amount-wei', '0'], ['top-up', '--amount-wei', '1', '--nth', '0'], ['renew', '--expect-paid-until', '-1'], ['renew', '--escrow-wei', '1'], ['roll-forward', '--yes'], ['hold', '--nth', '1'], ['status', '--yes']]) {
    const r = await runCli(w, ['maker', bad[0], dir, ...bad.slice(1)], env);
    assert.equal(r.code, 2, bad.join(' '));
  }
  // a transaction of the wallet not mined yet: the hold sends nothing, and says so with the code of a pending run
  await w.rpc('evm_setAutomine', [false]);
  try {
    await asMaker().renew(id, { value: LISTING_FEE_WEI });
    const busy = await runCli(w, ['maker', 'hold', dir, '--yes'], env);
    assert.equal(busy.code, 4, busy.stderr);
    assert.match(busy.stderr, /WALLET_BUSY/);
  } finally {
    await w.rpc('evm_setAutomine', [true]);
    await w.mine();
  }
  const held = await runCli(w, ['maker', 'hold', dir, '--yes'], env);
  assert.equal(held.code, 0, held.stderr);
  assert.match(held.stdout, /The fix may be pushed now\./);
  assert.equal((await eventsOf('Held', id)).length, 1);
});

test('R1-F1: a top-up signed and not sent is never sent by another top-up\'s command, whose terms do not say it', async () => {
  const { dir, id } = await openDir();
  await assert.rejects(m({ onStep: (s) => { if (s === 'top-up:signed') throw new Error('stop'); } }).topUp({ listingDir: dir, amountWei: ethers.parseEther('0.25'), nth: 1, acknowledge: true }), /stop/);
  const first = ledgerOf(dir).find((x) => x.key === `top-up:${id}:1`);
  for (const nth of [2, 5, null]) {
    const n = notices();
    const signer = recordingSigner(w);
    await assert.rejects(m({ signer, onNotice: n.onNotice }).topUp({ listingDir: dir, amountWei: 1n, nth, acknowledge: true }), (e) => e.code === 'PAYMENT_OUTSTANDING' && e.message.includes('--nth 1'), String(nth));
    assert.ok(n.text().includes(`transaction ${first.hash}, for 0.25 ETH, is signed already`), String(nth));
    assert.deepEqual(signer.signed.transactions, [], String(nth));
    assert.equal(await w.provider.getTransactionReceipt(first.hash), null, `${nth}: not sent`);
  }
  // its own command sends it, as its terms say
  const n = notices();
  const r = await m({ onNotice: n.onNotice }).topUp({ listingDir: dir, amountWei: ethers.parseEther('0.25'), nth: 1, acknowledge: true });
  assert.equal(r.tx, first.hash);
  assert.ok(n.text().includes(`transaction ${first.hash}, is signed already, for 0.25 ETH`));
  assert.equal((await eventsOf('Funded', id)).length, 2);
});

test('R1-F2: a saved answer whose arguments of list() are not the draft\'s is refused by every upkeep verb and status, as by open: it never points a verb at another listing', async () => {
  const { dir: other, id } = await openDir();
  const theirs = JSON.parse(fs.readFileSync(stateFile(other, 'list.json'), 'utf8'));
  const report = JSON.parse(fs.readFileSync(stateFile(other, 'validation-report.json'), 'utf8'));
  // the site answers this folder's request with the other folder's listing, whole: its arguments, hash and report
  api.reset();
  api.alterView = (v) => (v.list ? { ...v, list: theirs, artifactHash: JSON.parse(fs.readFileSync(stateFile(other, 'view.json'), 'utf8')).artifactHash, validationReport: report } : v);
  const dir = await makeListingDir(w);
  assert.equal((await m().request({ listingDir: dir, acknowledge: true, wait: true })).listMatches, false);
  api.reset();
  const signer = recordingSigner(w);
  for (const [verb, o] of [['close', {}], ['hold', {}], ['topUp', { amountWei: 1n, nth: 1 }], ['renew', { expectPaidUntil: (await w.sa.getListing(id)).fundedUntil }], ['rollForward', { successorDir: other }]]) {
    await assert.rejects(m({ signer })[verb]({ listingDir: dir, acknowledge: true, ...o }), (e) => e.code === 'LIST_MISMATCH', verb);
  }
  await assert.rejects(m({ signer: undefined }).status({ listingDir: dir }), (e) => e.code === 'LIST_MISMATCH');
  // and as the successor of a roll forward
  await assert.rejects(m({ signer }).rollForward({ listingDir: other, successorDir: dir, acknowledge: true }), (e) => e.code === 'LIST_MISMATCH');
  assert.deepEqual(signer.signed.transactions, []);
  assert.equal(Number((await w.sa.getListing(id)).state), 1, 'the other listing is Open still');
});

test('R1-F3: a withdrawal of a credit the finalized block does not have is done only once its own block is final, in this run and in a run again', async () => {
  const { dir, id } = await openDir();
  const { provider, ctl } = finality(w);
  await ctl.freeze();
  try {
    await (await w.sa.setFeeRecipient(maker)).wait();
    await (await asMaker().renew(id, { value: LISTING_FEE_WEI })).wait();
  } finally {
    await (await w.sa.setFeeRecipient(w.feeRecipient.address)).wait();
  }
  const first = await m({ provider }).withdraw({ listingDir: dir, acknowledge: true });
  assert.equal(first.pending, true);
  assert.match(first.tx, /^0x[0-9a-f]{64}$/);
  assert.equal(await w.sa.withdrawable(maker), 0n, 'withdrawn at the newest block');
  const signer = recordingSigner(w);
  const again = await m({ provider, signer }).withdraw({ listingDir: dir, acknowledge: true });
  assert.equal(again.pending, true, 'a run again: a transaction of the wallet is above the finalized block');
  assert.deepEqual(signer.signed.transactions, []);
  ctl.number = null;
  assert.equal((await m({ provider }).withdraw({ listingDir: dir, acknowledge: true })).status, 'nothing');
});

test('R1-F5: a close done in a run that waited for its final block says what it returned, from its Closed event', async () => {
  const { dir, id } = await openDir();
  const escrow = (await w.sa.getListing(id)).escrowWei;
  const { provider, ctl } = finality(w);
  await ctl.freeze();
  const first = await m({ provider }).close({ listingDir: dir, acknowledge: true });
  assert.equal(first.pending, true);
  ctl.number = null;
  const done = await m({ provider }).close({ listingDir: dir, acknowledge: true });
  assert.deepEqual([done.status, done.tx, done.escrowReturnedWei], ['closed', null, escrow]);
});

test('R1-F6: a call due when the time given to wait is over is not signed', async () => {
  const { dir, id } = await openDir();
  const signer = recordingSigner(w);
  for (const verb of ['hold', 'close', 'withdraw']) {
    if (verb === 'withdraw') {
      try {
        await (await w.sa.setFeeRecipient(maker)).wait();
        await (await asMaker().renew(id, { value: LISTING_FEE_WEI })).wait();
      } finally {
        await (await w.sa.setFeeRecipient(w.feeRecipient.address)).wait();
      }
    }
    const r = await m({ signer })[verb]({ listingDir: dir, acknowledge: true, wait: true, maxWaitMs: 0 });
    assert.equal(r.pending, true, verb);
    assert.equal(r.tx, null, verb);
  }
  assert.deepEqual(signer.signed.transactions, []);
  // the withdrawal's credit, taken back for the tests after this one
  assert.equal((await m().withdraw({ listingDir: dir, acknowledge: true })).status, 'withdrawn');
});

test('R1-F7: status on a listing that is listed and not open gives the command that opens it', async () => {
  const dir = await readyDir();
  await assert.rejects(m({ onStep: (s) => { if (s === 'open:list-sent') throw new Error('stop'); } }).open({ listingDir: dir, acknowledge: true }), /stop/);
  const s = await m({ signer: undefined }).status({ listingDir: dir });
  assert.equal(s.listing.state, 'Listed');
  assert.equal(s.next.open, true);
  const cli = await runCli(w, ['maker', 'status', dir], { extra: { VERDIKTA_WALLET_KEY: '' } });
  assert.equal(cli.code, 0, cli.stderr);
  assert.match(cli.stdout, /^Open: maker open \S+ --yes: the listing is listed/m);
});

test('R1-F4: a ledger with a top-up recorded past the next is refused, and nothing in it is changed; a run with --yes and no --nth writes nothing', async () => {
  const { dir, id } = await openDir();
  await assert.rejects(m({ onStep: (s) => { if (s === 'top-up:signed') throw new Error('stop'); } }).topUp({ listingDir: dir, amountWei: 3n, nth: 1, acknowledge: true }), /stop/);
  const before_ = files(dir);
  await assert.rejects(m().topUp({ listingDir: dir, amountWei: 3n, acknowledge: true }), (e) => e.code === 'PAYMENT_OUTSTANDING');
  assert.deepEqual(files(dir), before_, 'no --nth: nothing written');
  // the record moved to key 2, with no top-up 1: the count is broken
  const file = stateFile(dir, LEDGER_FILE);
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  doc.records.find((x) => x.key === `top-up:${id}:1`).key = `top-up:${id}:2`;
  fs.writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`);
  const broken = files(dir);
  for (const nth of [2, 1]) await assert.rejects(m().topUp({ listingDir: dir, amountWei: 3n, nth, acknowledge: true }), (e) => e.code === 'LEDGER_INVALID', String(nth));
  assert.deepEqual(files(dir), broken);
});

test('R2-F1: with the disclosure key file kept elsewhere, status and every upkeep verb run on the folder; only open needs it', async () => {
  const { dir, id } = await openDir();
  const { dir: fixed } = await openDir();
  for (const d of [dir, fixed]) fs.rmSync(stateFile(d, 'disclosure-key.txt'));
  const s = await m({ signer: undefined }).status({ listingDir: dir });
  assert.equal(s.listingId, id);
  const { fundedUntil } = await w.sa.getListing(id);
  assert.equal((await m().renew({ listingDir: dir, acknowledge: true, expectPaidUntil: fundedUntil })).status, 'renewed');
  assert.equal((await m().topUp({ listingDir: dir, amountWei: 2n, nth: 1, acknowledge: true })).status, 'topped-up');
  assert.equal((await m().hold({ listingDir: dir, acknowledge: true })).status, 'held');
  assert.equal((await m().rollForward({ listingDir: dir, successorDir: fixed, acknowledge: true })).status, 'rolled');
  assert.equal((await m().close({ listingDir: dir, acknowledge: true })).status, 'closed');
  await assert.rejects(m().open({ listingDir: dir, acknowledge: true }), (e) => e.code === 'DISCLOSURE_KEY_MISSING');
});

/**
 * A provider of the world's chain whose calls of `methods` take `ms` of the test's clock each: a slow RPC, on a clock
 * the run reads as its own (the library's `now`).
 */
function slow(clock, methods, ms) {
  const request = async (call) => {
    if (methods.includes(call.method)) clock.t += ms;
    return w.hre.network.provider.request(call);
  };
  return new ethers.BrowserProvider({ request }, 31337, { cacheTimeout: -1, staticNetwork: true });
}

test('R1-F6 (round 2): time given to wait that a slow RPC uses up, in the first reads or in the fee read, signs nothing', async () => {
  const { dir, id } = await openDir();
  const { fundedUntil } = await w.sa.getListing(id);
  const runs = [
    ['hold', (o) => m(o).hold({ listingDir: dir, acknowledge: true, wait: true, maxWaitMs: 1000 })],
    ['renew', (o) => m(o).renew({ listingDir: dir, acknowledge: true, wait: true, maxWaitMs: 1000, expectPaidUntil: fundedUntil })],
  ];
  for (const [verb, run] of runs) {
    for (const [where, methods] of [['the first reads', ['eth_chainId']], ['the fee read', ['eth_gasPrice', 'eth_maxPriorityFeePerGas']]]) {
      const clock = { t: 0 };
      const signer = recordingSigner(w);
      const r = await run({ signer, now: () => clock.t, provider: slow(clock, methods, 1500) });
      assert.equal(r.pending, true, `${verb}, ${where}`);
      assert.deepEqual(signer.signed.transactions, [], `${verb}, ${where}`);
    }
  }
  assert.equal((await w.sa.heldAt(id)), 0n);
  assert.equal((await eventsOf('Renewed', id)).length, 0);
});

test('R4-F1: a folder whose open stopped before fund() keeps the listing its own list() made: a later listing of the same arguments never becomes the folder\'s', async () => {
  const dir = await readyDir();
  await assert.rejects(m({ onStep: (s) => { if (s === 'open:list-sent') throw new Error('stop'); } }).open({ listingDir: dir, acknowledge: true }), /stop/);
  assert.equal(ledgerOf(dir).find((x) => x.key === 'open:list').fate, null, 'open did not settle its list()');
  const first = (await m({ signer: undefined }).status({ listingDir: dir })).listingId;
  assert.equal((await m().close({ listingDir: dir, acknowledge: true })).listingId, first);
  // the same arguments listed again, elsewhere
  const list = JSON.parse(fs.readFileSync(stateFile(dir, 'list.json'), 'utf8'));
  await (await asMaker().list(list.params, list.listingCid, list.disputeCid, list.knownIssueIds)).wait();
  const later = await w.sa.listingCount();
  assert.notEqual(later, first);
  const signer = recordingSigner(w);
  const again = await m({ signer }).close({ listingDir: dir, acknowledge: true });
  assert.deepEqual([again.status, again.listingId, again.tx], ['closed', first, null]);
  assert.deepEqual(signer.signed.transactions, []);
  assert.equal(Number((await w.sa.getListing(later)).state), 0, 'the later listing is Listed still');
  assert.equal((await m({ signer: undefined }).status({ listingDir: dir })).listingId, first);
});

test('R4-F2: a call whose block is replaced before it is final is not reported done from the receipt it had', async () => {
  const { dir, id } = await openDir();
  const { provider, ctl } = finality(w);
  await ctl.freeze();
  const before_ = await w.rpc('evm_snapshot', []);
  try {
    await (await w.sa.setFeeRecipient(maker)).wait();
    await (await asMaker().renew(id, { value: LISTING_FEE_WEI })).wait();
  } finally {
    await (await w.sa.setFeeRecipient(w.feeRecipient.address)).wait();
  }
  // the withdrawal is mined, then the blocks of the credit and of the withdrawal are replaced, and the chain goes past
  // the withdrawal's height and is final there: both balances and both counts agree again
  let replaced = false;
  const sleep = async () => {
    if (replaced) return;
    replaced = true;
    await w.rpc('evm_revert', [before_]);
    await w.mine(8);
    ctl.number = null;
  };
  const r = await m({ provider, sleep }).withdraw({ listingDir: dir, acknowledge: true, wait: true, maxWaitMs: 2000 });
  assert.equal(replaced, true);
  assert.equal(r.pending, true, 'not withdrawn: its block is gone');
  assert.equal(await w.provider.getTransactionReceipt(r.tx), null);
  assert.equal(await w.sa.withdrawable(maker), 0n);
});

test('R5-F1: a folder that paid upkeep on a listing it found holds that listing: open run again after its close lists and pays nothing, and the same top-up pays nothing more', async () => {
  const dir = await readyDir();
  // listed and opened elsewhere, with the folder's own arguments
  const list = JSON.parse(fs.readFileSync(stateFile(dir, 'list.json'), 'utf8'));
  const rc = await (await asMaker().list(list.params, list.listingCid, list.disputeCid, list.knownIssueIds)).wait();
  const id = rc.logs.map((x) => w.sa.interface.parseLog(x)).find((e) => e?.name === 'Listed').args.listingId;
  await (await asMaker().fund(id, LISTING_FEE_WEI, { value: LISTING_FEE_WEI + BigInt(list.params.awards[3]) })).wait();
  assert.equal((await m().topUp({ listingDir: dir, amountWei: 4n, nth: 1, acknowledge: true })).listingId, id);
  assert.equal((await m().close({ listingDir: dir, acknowledge: true })).status, 'closed');
  const count = await w.sa.listingCount();
  const signer = recordingSigner(w);
  const n = notices();
  const r = await m({ signer, onNotice: n.onNotice }).open({ listingDir: dir, acknowledge: true });
  assert.deepEqual([r.status, r.listingId, r.state], ['opened', id, 'Closed']);
  assert.ok(n.text().includes('This folder has paid for it since, and holds it: nothing more is listed or paid from the folder.'));
  assert.equal(await w.sa.listingCount(), count, 'nothing listed');
  const again = await m({ signer }).topUp({ listingDir: dir, amountWei: 4n, nth: 1, acknowledge: true });
  assert.deepEqual([again.status, again.listingId], ['topped-up', id]);
  assert.deepEqual(signer.signed.transactions, []);
});

test('R5-F2: a paid period that ends between the finalized block and the newest is named among what differs', async () => {
  const { dir, id } = await openDir();
  const { provider, ctl } = finality(w);
  await ctl.freeze();
  const { fundedUntil } = await w.sa.getListing(id);
  await w.increase(fundedUntil - (await w.chainNow()) + 1n);
  const s = await m({ signer: undefined, provider }).status({ listingDir: dir });
  assert.deepEqual([s.listing.lapsed, s.final.lapsed, s.listing.acceptsCommits, s.final.acceptsCommits], [true, false, false, true]);
  assert.ok(s.notFinal.includes('lapsed') && s.notFinal.includes('acceptsCommits'), s.notFinal.join());
});

test('R6: a close of a listing whose list() is not final waits; a top-up waits while its escrow or debt differ between the two blocks; a listing found by open with no payment of the folder\'s is promised nothing', async () => {
  // the close
  const dir = await readyDir();
  const { provider, ctl } = finality(w);
  await ctl.freeze();
  await assert.rejects(m({ provider, onStep: (s) => { if (s === 'open:list-sent') throw new Error('stop'); } }).open({ listingDir: dir, acknowledge: true }), /stop/);
  const signer = recordingSigner(w);
  const r = await m({ provider, signer }).close({ listingDir: dir, acknowledge: true });
  assert.equal(r.pending, true);
  assert.match(r.waitingFor, /which the finalized block does not have yet/);
  assert.deepEqual(signer.signed.transactions, []);
  ctl.number = null;
  assert.equal((await m({ provider }).close({ listingDir: dir, acknowledge: true })).status, 'closed');
  // the top-up: a top-up from elsewhere above the finalized block changes the escrow the terms would say
  const { dir: open_, id } = await openDir();
  await ctl.freeze();
  await (await asMaker().fund(id, 0n, { value: 3n })).wait();
  const quiet = recordingSigner(w);
  assert.equal((await m({ provider, signer: quiet }).topUp({ listingDir: open_, amountWei: 3n, nth: 1, acknowledge: true })).pending, true);
  assert.deepEqual(quiet.signed.transactions, []);
  ctl.number = null;
  // open on a listing it finds, opened elsewhere, with no payment of the folder's: it says what it is, and no promise
  const found = await readyDir();
  const list = JSON.parse(fs.readFileSync(stateFile(found, 'list.json'), 'utf8'));
  const rc = await (await asMaker().list(list.params, list.listingCid, list.disputeCid, list.knownIssueIds)).wait();
  const fid = rc.logs.map((x) => w.sa.interface.parseLog(x)).find((e) => e?.name === 'Listed').args.listingId;
  await (await asMaker().fund(fid, LISTING_FEE_WEI, { value: LISTING_FEE_WEI + BigInt(list.params.awards[3]) })).wait();
  const n = notices();
  assert.equal((await m({ onNotice: n.onNotice }).open({ listingDir: found, acknowledge: true })).listingId, fid);
  assert.ok(n.text().includes(`Listing ${fid}, this folder's, was opened, and not by a payment of this folder's: it is Open now.`));
  assert.doesNotMatch(n.text(), /nothing more is listed or paid/);
});

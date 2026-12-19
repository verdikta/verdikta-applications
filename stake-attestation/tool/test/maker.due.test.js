// Node P53: `maker due`, what is due on a maker's listings and until when, in one read. Each listing folder's listing,
// and the open claims of its queue read from the chain, with what the maker may do now, its deadline and its command;
// exit 6 when something is due, for a scheduler; a folder that cannot be read said by its code, the others read.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ethers } from 'ethers';

import { RENEW_NOTICE_S } from '../src/maker/due.js';
import { LISTING_FEE_WEI } from './helpers/chain.js';
import { closeRpc, runCli } from './helpers/cli.js';
import { startListingApi } from './helpers/listingApi.js';
import { KEY_FILE, finality, makeListingDir, makerOf, stateFile } from './helpers/maker.js';
import { JUSTIFICATION_CID, REPORT, codeReview, makeClaimDir, makeWorld, tmpDir, vectorOf } from './helpers/world.js';

let w;
let api;
before(async () => {
  w = await makeWorld();
  api = await startListingApi(w);
});
after(async () => {
  await api.close();
  await closeRpc(w);
  await w.close();
});

const WINDOWS = { fixWindowDays: 1, disclosureGraceHours: 12 };
const m = (options = {}) => makerOf(w, api, { pollMs: 1, gateway: w.ipfs.url, ...options });
const keyless = (options = {}) => m({ signer: undefined, ...options });
const sha = (b) => `0x${crypto.createHash('sha256').update(b).digest('hex')}`;
const actions = (list) => list.map((x) => x.action);

/** A folder whose listing is open, under `parent` when given. */
async function openDir(stake = {}, parent = null) {
  api.reset();
  let dir = await makeListingDir(w, { draft: { stake } });
  assert.equal((await m().request({ listingDir: dir, acknowledge: true, wait: true })).status, 'ready');
  api.reset();
  const r = await m().open({ listingDir: dir, acknowledge: true });
  assert.equal(r.status, 'opened');
  if (parent) {
    const to = path.join(parent, path.basename(dir));
    fs.renameSync(dir, to);
    dir = to;
  }
  return { dir, id: r.listingId };
}

async function hunterClaim(id, n = 1) {
  const dir = makeClaimDir({ report: `${REPORT}\nFinding ${n} on listing ${id}.\n` });
  const { claimId } = await w.hunter().commit({ claimDir: dir, listingId: id, acknowledge: true });
  return { claimDir: dir, claimId };
}

async function judged(id, outcome) {
  const { claimDir, claimId } = await hunterClaim(id);
  await w.hunter().reveal({ claimDir, acknowledge: true });
  await (await w.scriptResult((await w.sa.getClaim(claimId)).requestId, vectorOf(outcome), JUSTIFICATION_CID)).wait();
  await (await w.sa.finalize(claimId)).wait();
  return claimId;
}

const one = async (dir) => (await keyless().due({ dir })).folders[0];

test('an open listing with nothing on it: nothing is due; exit 0, with --json the result', async () => {
  const { dir, id } = await openDir();
  const r = await keyless().due({ dir });
  assert.equal(r.due, 0);
  assert.deepEqual([r.folders[0].listingId, r.folders[0].state, r.folders[0].due, r.folders[0].claims], [id, 'Open', [], []]);
  const cli = await runCli(w, ['maker', 'due', dir], { extra: { VERDIKTA_WALLET_KEY: '' } });
  assert.equal(cli.code, 0, cli.stderr);
  assert.match(cli.stdout, /Nothing is due/);
  const json = await runCli(w, ['maker', 'due', dir, '--json'], { extra: { VERDIKTA_WALLET_KEY: '' } });
  assert.equal(JSON.parse(json.stdout).due, 0);
});

test('a claim\'s life on the listing: the disclosure waited for, the read, the decision or the flag, each with its deadline; exit 6', async () => {
  const { dir, id } = await openDir(WINDOWS);
  // committed, not disclosed: waited for
  const sa = w.sa.connect(w.hunterWallet);
  await (await sa.commit(id, sha(Buffer.from('a')), sha(Buffer.from('b')), { value: await w.sa.commitPrice(id) })).wait();
  const undisclosed = await w.sa.claimCount();
  // disclosed by the hunter's tool: a read is due until its fix window ends
  const { claimId } = await hunterClaim(id);
  let f = await one(dir);
  const byId = (fx, cid) => fx.claims.find((c) => c.claimId === cid);
  assert.match(byId(f, undisclosed).waitingFor, /its hunter's disclosure/);
  const times = await w.sa.claimTimes(claimId);
  assert.deepEqual(byId(f, claimId).due.map((x) => [x.action, x.until]), [['read', times.revealableAt]]);
  assert.match(byId(f, claimId).due[0].command, new RegExp(`maker read \\S+ --claim ${claimId}$`));
  const cli = await runCli(w, ['maker', 'due', dir], { extra: { VERDIKTA_WALLET_KEY: '' } });
  assert.equal(cli.code, 6, cli.stderr);
  assert.match(cli.stdout, new RegExp(`claim ${claimId}: Committed\\.`));
  // read, a match: the decision is due, until the same time
  assert.equal((await m({ signer: undefined }).read({ listingDir: dir, claimId })).verdict, 'match');
  f = await one(dir);
  assert.deepEqual(actions(byId(f, claimId).due), ['decide']);
  // a bad one: a read, then a flag until the grace ends
  const bad = Buffer.from('no age here');
  await (await sa.commit(id, sha(Buffer.from('c')), sha(bad), { value: await w.sa.commitPrice(id) })).wait();
  const badId = await w.sa.claimCount();
  await (await sa.disclose(badId, w.ipfs.put(bad))).wait();
  assert.equal((await m().read({ listingDir: dir, claimId: badId })).verdict, 'bad');
  f = await one(dir);
  const c = await w.sa.getClaim(badId);
  const { disclosureGrace } = await w.sa.getListing(id);
  assert.deepEqual(byId(f, badId).due.map((x) => [x.action, x.until]), [['flag', c.disclosedAt + disclosureGrace]]);
  await m().flag({ listingDir: dir, claimId: badId, acknowledge: true });
  assert.deepEqual(byId(await one(dir), badId).due, [], 'flagged: nothing more');
});

test('a valid verdict: its dispute is due until its deadline; an INVALID is not, and waits for its settle', async () => {
  const { dir, id } = await openDir();
  const high = await judged(id, 'HIGH');
  const f = await one(dir);
  const c = f.claims.find((x) => x.claimId === high);
  assert.deepEqual([c.state, c.outcome], ['Judged', 'HIGH']);
  assert.deepEqual(c.due.map((x) => [x.action, x.until]), [['dispute', await w.sa.disputeDeadline(high)]]);
  const other = await openDir();
  const invalid = await judged(other.id, 'INVALID');
  const g = (await one(other.dir)).claims.find((x) => x.claimId === invalid);
  assert.deepEqual(g.due, []);
  assert.match(g.waitingFor, /its settle, which anyone may send from/);
});

test('the listing\'s own: a renewal from three days before the paid period ends, a top-up of a Depleted listing, a close once rolled forward and empty', async () => {
  const { dir, id } = await openDir();
  const { fundedUntil } = await w.sa.getListing(id);
  await w.increase(fundedUntil - RENEW_NOTICE_S - (await w.chainNow()) + 1n);
  let f = await one(dir);
  assert.deepEqual(f.due.map((x) => [x.action, x.until]), [['renew', fundedUntil]]);
  assert.match(f.due[0].command, new RegExp(`--expect-paid-until ${fundedUntil} --yes$`));
  // renewed: nothing again
  await m().renew({ listingDir: dir, acknowledge: true, expectPaidUntil: fundedUntil });
  assert.deepEqual((await one(dir)).due, []);
  // Depleted by an award: a top-up, its amount the one that reopens it, the folder's next --nth
  const { claimDir, claimId } = await hunterClaim(id);
  await w.hunter().reveal({ claimDir, acknowledge: true });
  await (await w.scriptResult((await w.sa.getClaim(claimId)).requestId, vectorOf('CRITICAL'), JUSTIFICATION_CID)).wait();
  await (await w.sa.finalize(claimId)).wait();
  await w.increase((await w.sa.settleableAt(claimId)) - (await w.chainNow()) + 1n);
  await (await w.sa.settle(claimId)).wait();
  const l = await w.sa.getListing(id);
  assert.equal(Number(l.state), 2, 'Depleted');
  f = await one(dir);
  assert.deepEqual(actions(f.due), ['top-up']);
  assert.match(f.due[0].command, new RegExp(`--amount-wei ${l.awards[3]} --nth 1 --yes$`));
  // rolled forward, nothing left on it: a close
  const { dir: fixed } = await openDir();
  await m().topUp({ listingDir: dir, amountWei: l.awards[3], nth: 1, acknowledge: true });
  await m().hold({ listingDir: dir, acknowledge: true });
  await m().rollForward({ listingDir: dir, successorDir: fixed, acknowledge: true });
  assert.deepEqual(actions((await one(dir)).due), ['close']);
});

test('a folder of listing folders: each read, one that cannot be read said by its code; a listed one, one being built, the wallet\'s withdrawal', async () => {
  const parent = tmpDir('sa-listings-');
  const { id } = await openDir({}, parent);
  // listed, not open
  api.reset();
  const listed = await makeListingDir(w);
  await m().request({ listingDir: listed, acknowledge: true, wait: true });
  api.reset();
  await assert.rejects(m({ onStep: (s) => { if (s === 'open:list-sent') throw new Error('stop'); } }).open({ listingDir: listed, acknowledge: true }), /stop/);
  fs.renameSync(listed, path.join(parent, 'b-listed'));
  // a request the site is still building
  api.reset();
  api.pending = 1000;
  const building = await makeListingDir(w);
  assert.equal((await m().request({ listingDir: building, acknowledge: true })).pending, true);
  api.reset();
  fs.renameSync(building, path.join(parent, 'c-building'));
  // a folder whose state is spoiled
  const spoiled = await openDir();
  fs.writeFileSync(stateFile(spoiled.dir, 'state.json'), 'not json');
  fs.renameSync(spoiled.dir, path.join(parent, 'd-spoiled'));
  // the wallet is owed: its renewal fee, as the fee recipient
  try {
    await (await w.sa.setFeeRecipient(w.maker.address)).wait();
    await (await w.sa.connect(w.maker).renew(id, { value: LISTING_FEE_WEI })).wait();
  } finally {
    await (await w.sa.setFeeRecipient(w.feeRecipient.address)).wait();
  }
  // and no folder's key file is read
  for (const name of fs.readdirSync(parent)) fs.rmSync(path.join(parent, name, '.verdikta-listing', KEY_FILE), { force: true });
  const r = await keyless().due({ dir: parent });
  const named = Object.fromEntries(r.folders.map((f) => [path.basename(f.listingDir), f]));
  assert.deepEqual(actions(named['b-listed'].due), ['open']);
  assert.deepEqual(actions(named['c-building'].due), ['request']);
  assert.equal(named['d-spoiled'].error, 'STATE_INVALID');
  assert.deepEqual(r.wallets.map((x) => [x.maker, actions(x.due)]), [[w.maker.address, ['withdraw']]]);
  assert.equal(r.errors, 1);
  const cli = await runCli(w, ['maker', 'due', parent], { extra: { VERDIKTA_WALLET_KEY: '' } });
  assert.equal(cli.code, 6, cli.stderr);
  assert.match(cli.stdout, /d-spoiled: could not be read \(STATE_INVALID\)\./);
  // with the withdrawal taken and the others gone, only the spoiled folder: exit 1
  await m().withdraw({ listingDir: path.join(parent, fs.readdirSync(parent).sort()[0]), acknowledge: true });
  for (const name of ['b-listed', 'c-building']) fs.rmSync(path.join(parent, name), { recursive: true });
  const left = await runCli(w, ['maker', 'due', parent], { extra: { VERDIKTA_WALLET_KEY: '' } });
  assert.equal(left.code, 1, left.stdout);
});

test('--wait looks again until something is due, and ends with nothing due once its time is over', async () => {
  const { dir, id } = await openDir(WINDOWS);
  const idle = await keyless().due({ dir, wait: true, maxWaitMs: 50 });
  assert.equal(idle.due, 0);
  // a disclosure during the wait: it ends with the read due
  let once = false;
  const sleep = async () => { if (!once) { once = true; await hunterClaim(id); } };
  const r = await keyless({ sleep }).due({ dir, wait: true, maxWaitMs: 60_000 });
  assert.equal(once, true);
  assert.deepEqual(r.folders[0].claims.flatMap((c) => actions(c.due)), ['read']);
  // and the CLI takes no option of another verb's
  assert.equal((await runCli(w, ['maker', 'due', dir, '--yes'], { extra: { VERDIKTA_WALLET_KEY: '' } })).code, 2);
  assert.equal((await runCli(w, ['maker', 'due', tmpDir('sa-empty-')], { extra: { VERDIKTA_WALLET_KEY: '' } })).code, 2);
});

test('R1-F1: a read with the wrong key, or that fetched nothing, read nothing: the read is due again', async () => {
  const { dir, id } = await openDir(WINDOWS);
  const { claimId } = await hunterClaim(id);
  const keyFile = stateFile(dir, KEY_FILE);
  const kept = fs.readFileSync(keyFile);
  fs.writeFileSync(keyFile, `${codeReview.generateDisclosureKeyPair().identity}\n`);
  await assert.rejects(m().read({ listingDir: dir, claimId }), (e) => e.code === 'WRONG_KEY');
  fs.writeFileSync(keyFile, kept);
  const c = (await one(dir)).claims.find((x) => x.claimId === claimId);
  assert.deepEqual(actions(c.due), ['read']);
  assert.match(c.due[0].why, /another key than the listing's/);
});

test('R1-F2 and R1-F3: a folder whose wallet is no address, and one whose tool folder is a link, are said or left out; the others are read', async () => {
  const parent = tmpDir('sa-listings-');
  const good = await openDir({}, parent);
  const bad = await openDir({}, parent);
  const state = JSON.parse(fs.readFileSync(stateFile(bad.dir, 'state.json'), 'utf8'));
  fs.writeFileSync(stateFile(bad.dir, 'state.json'), JSON.stringify({ ...state, maker: 123 }));
  // a folder whose .verdikta-listing is a link to the good one's: not a listing folder
  const linked = path.join(parent, 'z-linked');
  fs.mkdirSync(linked);
  fs.symlinkSync(path.join(good.dir, '.verdikta-listing'), path.join(linked, '.verdikta-listing'));
  const r = await keyless().due({ dir: parent });
  assert.deepEqual(r.folders.map((f) => [path.basename(f.listingDir), f.error ?? f.listingId]), [[path.basename(good.dir), good.id], [path.basename(bad.dir), 'STATE_INVALID']].sort());
  // and a root that is a link is refused
  const root = path.join(tmpDir('sa-link-'), 'listings');
  fs.symlinkSync(parent, root);
  await assert.rejects(keyless().due({ dir: root }), (e) => e.code === 'USAGE');
});

test('R1-F4: a top-up of the folder\'s signed and not settled is named with its own amount, which its command sends', async () => {
  const { dir, id } = await openDir();
  const { claimDir, claimId } = await hunterClaim(id);
  await w.hunter().reveal({ claimDir, acknowledge: true });
  await (await w.scriptResult((await w.sa.getClaim(claimId)).requestId, vectorOf('CRITICAL'), JUSTIFICATION_CID)).wait();
  await (await w.sa.finalize(claimId)).wait();
  await w.increase((await w.sa.settleableAt(claimId)) - (await w.chainNow()) + 1n);
  await (await w.sa.settle(claimId)).wait();
  await assert.rejects(m({ onStep: (s) => { if (s === 'top-up:signed') throw new Error('stop'); } }).topUp({ listingDir: dir, amountWei: 12345n, nth: 1, acknowledge: true }), /stop/);
  const f = await one(dir);
  assert.deepEqual(actions(f.due), ['top-up']);
  assert.match(f.due[0].command, / --amount-wei 12345 --nth 1 --yes$/);
  assert.match(f.due[0].why, /is signed and not settled/);
});

test('R1-F9: a dispute of a claim the finalized block does not have yet is waited for', async () => {
  const { dir, id } = await openDir();
  const { provider, ctl } = finality(w);
  await ctl.freeze();
  const { claimDir, claimId } = await hunterClaim(id);
  await w.hunter().reveal({ claimDir, acknowledge: true });
  await (await w.scriptResult((await w.sa.getClaim(claimId)).requestId, vectorOf('HIGH'), JUSTIFICATION_CID)).wait();
  await (await w.sa.finalize(claimId)).wait();
  const file = path.join(tmpDir('sa-statement-'), 's.txt');
  fs.writeFileSync(file, 'A known issue.\n');
  const r = await m({ provider }).dispute({ listingDir: dir, claimId, statement: fs.readFileSync(file), maxFeeWei: await w.sa.disputeFee(id), acknowledge: true });
  assert.equal(r.pending, true);
  assert.match(r.waitingFor, /which the finalized block does not have yet/);
  ctl.number = null;
});

test('R1-F6: with --wait, a scan after the first stops once the time given is over, and the run answers with its last whole scan', async () => {
  const { dir, id } = await openDir();
  const sa = w.sa.connect(w.hunterWallet);
  for (const x of ['a', 'b', 'c']) await (await sa.commit(id, sha(Buffer.from(x)), sha(Buffer.from(`${x}x`)), { value: await w.sa.commitPrice(id) })).wait();
  const clock = { t: 0, slow: false };
  const request = async (call) => {
    if (clock.slow && call.method === 'eth_call') clock.t += 400;
    return w.hre.network.provider.request(call);
  };
  const provider = new ethers.BrowserProvider({ request }, 31337, { cacheTimeout: -1, staticNetwork: true });
  const firstBlock = Number(await w.rpc('eth_blockNumber', []));
  const sleep = async () => { await w.mine(); clock.slow = true; };
  const r = await keyless({ provider, now: () => clock.t, sleep }).due({ dir, wait: true, maxWaitMs: 1000 });
  assert.equal(clock.slow, true, 'a second scan started');
  assert.equal(r.block, firstBlock, 'the answer is the first scan, whole');
  assert.equal(r.folders[0].claims.length, 3);
});

test('R3-F1: a listing folder whose tool folder this user may not look into is said, not left out', async () => {
  const parent = tmpDir('sa-listings-');
  const { dir } = await openDir({}, parent);
  const shut = await openDir({}, parent);
  fs.chmodSync(path.join(shut.dir, '.verdikta-listing'), 0o000);
  try {
    const r = await keyless().due({ dir: parent });
    const named = Object.fromEntries(r.folders.map((f) => [f.listingDir, f]));
    assert.ok(named[dir].listingId);
    assert.ok(named[shut.dir].error, 'said by its code');
    const cli = await runCli(w, ['maker', 'due', parent], { extra: { VERDIKTA_WALLET_KEY: '' } });
    assert.equal(cli.code, 1, cli.stdout);
  } finally {
    fs.chmodSync(path.join(shut.dir, '.verdikta-listing'), 0o700);
  }
});

test('R6-F1: a waiting scan of a folder of listings reads a listing folder made in it during the wait', async () => {
  const parent = tmpDir('sa-listings-');
  const first = await openDir(WINDOWS, parent);
  let added = null;
  const sleep = async () => {
    if (added) return;
    added = await openDir(WINDOWS, parent);
    await hunterClaim(added.id);
  };
  const r = await keyless({ sleep }).due({ dir: parent, wait: true, maxWaitMs: 60_000 });
  assert.ok(added, 'it waited');
  assert.deepEqual(r.folders.map((f) => f.listingId).sort(), [first.id, added.id].sort());
  const found = r.folders.find((f) => f.listingId === added.id);
  assert.deepEqual(found.claims.flatMap((c) => actions(c.due)), ['read']);
  assert.ok(r.due > 0);
});

test('R7-F1: a folder of listings replaced by a link during the wait is not read through it: the wait ends with the last whole scan', async () => {
  const home = tmpDir('sa-listings-');
  const parent = path.join(home, 'listings');
  fs.mkdirSync(parent);
  const first = await openDir(WINDOWS, parent);
  let swapped = false;
  const sleep = async () => {
    if (swapped) return;
    swapped = true;
    // the folder becomes a link to where it now is, and a claim makes a read due there
    fs.renameSync(parent, `${parent}-moved`);
    fs.symlinkSync(`${parent}-moved`, parent);
    await hunterClaim(first.id);
  };
  const r = await keyless({ sleep }).due({ dir: parent, wait: true, maxWaitMs: 60_000 });
  assert.equal(swapped, true);
  assert.equal(r.due, 0, 'the last whole scan, from before the link');
  assert.deepEqual(r.folders[0].claims, []);
});

test('R7-F1 (round 8): a trailing slash does not lead through a link, at the first look or during the wait', async () => {
  const home = tmpDir('sa-listings-');
  const parent = path.join(home, 'listings');
  fs.mkdirSync(parent);
  const first = await openDir(WINDOWS, parent);
  // a link to the folder, named with a trailing slash: refused
  const link = path.join(tmpDir('sa-link-'), 'listings');
  fs.symlinkSync(parent, link);
  await assert.rejects(keyless().due({ dir: `${link}/` }), (e) => e.code === 'USAGE');
  // and every other spelling of it: the folder is named by its own path, worked out from the name alone
  for (const spelt of [`${link}//`, `${link}/.`, `${link}/./`, `${link}/./.`, `${path.dirname(link)}/./listings/.`]) {
    await assert.rejects(keyless().due({ dir: spelt }), (e) => e.code === 'USAGE', spelt);
  }
  // the folder itself, named with a trailing slash, and swapped for a link during the wait
  let swapped = false;
  const sleep = async () => {
    if (swapped) return;
    swapped = true;
    fs.renameSync(parent, `${parent}-moved`);
    fs.symlinkSync(`${parent}-moved`, parent);
    await hunterClaim(first.id);
  };
  const r = await keyless({ sleep }).due({ dir: `${parent}/.`, wait: true, maxWaitMs: 60_000 });
  assert.equal(swapped, true);
  assert.equal(r.due, 0);
  assert.deepEqual(r.folders[0].claims, []);
});

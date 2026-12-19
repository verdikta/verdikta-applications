// Node P57, issue #258: `maker open` on the send-once rule. list(), a wait until its block is final, then the opening
// fund(): each signed once and saved before it is sent, settled only in a final block, and a second signature made only
// when the first is settled there and paid nothing. The in-process chain's blocks are final as soon as they are mined;
// these tests put the finalized block where they want it (finality(), below), and replace blocks with evm_revert.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { ethers } from 'ethers';

import { MAKER_STEPS } from '../src/index.js';
import { LEDGER_FILE } from '../src/sendOnce.js';
import { LISTING_FEE_WEI } from './helpers/chain.js';
import { closeRpc, runCli } from './helpers/cli.js';
import { startListingApi } from './helpers/listingApi.js';
import { makeListingDir, makerEnv, makerOf, makerWallet, readState, recordingSigner, stateFile } from './helpers/maker.js';
import { makeWorld } from './helpers/world.js';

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

/**
 * A provider of the world's chain whose finalized block the test sets: `ctl.number` (a block number; null: the newest),
 * and `ctl.down`, a node that does not serve it. `ctl.lowFundEstimate` answers a gas estimate of fund() too low for it to
 * run, and `ctl.hideReceipts` holds the hashes whose receipts the node does not serve. Everything else is the chain's.
 */
function finality() {
  const ctl = { number: null, down: false, lowFundEstimate: false, hideReceipts: new Set(), onEstimate: null };
  const request = async (call) => {
    if (call.method === 'eth_estimateGas') ctl.onEstimate?.(call);
    if (call.method === 'eth_estimateGas' && ctl.lowFundEstimate && String(call.params?.[0]?.data ?? '').startsWith(w.sa.interface.getFunction('fund').selector)) return '0x7530';
    if (call.method === 'eth_getTransactionReceipt' && ctl.hideReceipts.has(String(call.params?.[0]).toLowerCase())) return null;
    if (call.method === 'eth_getBlockByNumber' && ['finalized', 'safe'].includes(call.params?.[0])) {
      if (ctl.down) throw Object.assign(new Error('unknown block tag finalized'), { code: -32602 });
      const n = ctl.number ?? Number(await w.rpc('eth_blockNumber', []));
      return w.hre.network.provider.request({ method: 'eth_getBlockByNumber', params: [`0x${n.toString(16)}`, call.params[1]] });
    }
    return w.hre.network.provider.request(call);
  };
  const provider = new ethers.BrowserProvider({ request }, 31337, { cacheTimeout: -1, staticNetwork: true });
  /** Freezes the finalized block at the newest one now. */
  ctl.freeze = async () => { ctl.number = Number(await w.rpc('eth_blockNumber', [])); };
  return { provider, ctl };
}

/** A folder whose request is ready: what `maker request` leaves. */
async function readyDir(over) {
  api.reset();
  const dir = await makeListingDir(w, over);
  assert.equal((await makerOf(w, api).request({ listingDir: dir, acknowledge: true, wait: true })).status, 'ready');
  api.reset();
  return dir;
}
const open = (dir, o = {}, options = {}) => makerOf(w, api, { pollMs: 1, ...options }).open({ listingDir: dir, ...o });
const ledgerOf = (dir) => (fs.existsSync(stateFile(dir, LEDGER_FILE)) ? JSON.parse(fs.readFileSync(stateFile(dir, LEDGER_FILE), 'utf8')).records : []);
const files = (dir) => Object.fromEntries(fs.readdirSync(stateFile(dir, '')).sort().map((f) => [f, fs.readFileSync(stateFile(dir, f), 'utf8')]));
/** The contract's Funded and Opened events of a listing: every payment into it. */
const paymentsInto = async (id) => {
  const logs = await w.provider.getLogs({ address: w.address, fromBlock: 0, toBlock: 'latest' });
  return logs.map((l) => w.sa.interface.parseLog(l)).filter((e) => e && ['Funded', 'OwedPaid'].includes(e.name) && e.args.listingId === BigInt(id));
};
const TOP = (dir) => BigInt(readState(dir, 'list.json').params.awards[3]);

test('without --yes it says the terms, the fee read live, the escrow and the total, signs nothing and changes nothing in the folder', async () => {
  const dir = await readyDir();
  const before_ = files(dir);
  const notices = [];
  const signer = recordingSigner(w);
  await assert.rejects(open(dir, {}, { signer, onNotice: (t) => notices.push(t) }), (e) => e.code === 'NEEDS_ACKNOWLEDGEMENT' && e.exitCode === 3);
  assert.deepEqual(signer.signed.transactions, []);
  assert.deepEqual(files(dir), before_, 'nothing written');
  const said = notices.join('\n');
  for (const part of [`Listing fee, read from the contract now: ${ethers.formatEther(LISTING_FEE_WEI)} ETH`, `Escrow: ${ethers.formatEther(TOP(dir))} ETH`, `Total the opening fund() sends: ${ethers.formatEther(LISTING_FEE_WEI + TOP(dir))} ETH`, 'Jury: 6 drawn, 5 promoted, 4 counted, 3 averaged, 900 s a round', 'waits until its block is final']) assert.ok(said.includes(part), part);
});

test('with --yes, on a chain whose blocks are final at once, it lists and opens in one run; a run again pays nothing more', async () => {
  const dir = await readyDir();
  const r = await open(dir, { acknowledge: true });
  assert.equal(r.status, 'opened');
  assert.equal(r.pending, false);
  const l = await w.sa.getListing(r.listingId);
  assert.equal(Number(l.state), 1, 'Open');
  assert.equal(l.escrowWei, TOP(dir));
  assert.equal(r.feeWei, LISTING_FEE_WEI);
  const ledger = ledgerOf(dir);
  assert.deepEqual(ledger.map((x) => [x.key, x.fate?.kind]), [['open:list', 'mined'], [`open:fund:${r.listingId}`, 'mined']]);
  assert.equal((await paymentsInto(r.listingId)).length, 1);
  // and again: opened, from the folder, with nothing signed
  const signer = recordingSigner(w);
  const again = await open(dir, { acknowledge: true }, { signer });
  assert.equal(again.status, 'opened');
  assert.equal(again.fundTx, r.fundTx);
  assert.deepEqual(signer.signed.transactions, []);
  assert.equal(ledgerOf(dir).length, 2, 'nothing new in the ledger');
});

test('it waits for list()\'s block to be final before it signs the opening fund(), and for fund()\'s before it says opened', async () => {
  const dir = await readyDir();
  const { provider, ctl } = finality();
  await ctl.freeze();
  const first = await open(dir, { acknowledge: true }, { provider });
  assert.equal(first.pending, true);
  assert.equal(first.waitingFor, 'list()');
  assert.ok(first.minedIn > first.finalized, 'mined, above the finalized block');
  assert.deepEqual(ledgerOf(dir).map((x) => x.key), ['open:list'], 'no fund() signed yet');
  // run again while it is not final: nothing new is signed
  const signer = recordingSigner(w);
  assert.equal((await open(dir, { acknowledge: true }, { provider, signer })).pending, true);
  assert.deepEqual(signer.signed.transactions, []);
  // final: the fund() goes out, and waits in turn
  await ctl.freeze();
  const second = await open(dir, { acknowledge: true }, { provider });
  assert.equal(second.pending, true);
  assert.equal(second.waitingFor, 'the opening fund()');
  ctl.number = null;
  const third = await open(dir, { acknowledge: true }, { provider });
  assert.equal(third.status, 'opened');
  assert.equal((await paymentsInto(third.listingId)).length, 1);
});

test('the CLI: exit 3 without --yes, exit 0 once open, and the terms and the result on its output', async () => {
  const dir = await readyDir();
  const said = await runCli(w, ['maker', 'open', dir], { extra: makerEnv(w, api) });
  assert.equal(said.code, 3, said.stderr);
  assert.match(`${said.stdout}${said.stderr}`, /Total the opening fund\(\) sends:/);
  assert.equal(fs.existsSync(stateFile(dir, LEDGER_FILE)), false);
  const done = await runCli(w, ['maker', 'open', dir, '--yes'], { extra: makerEnv(w, api) });
  assert.equal(done.code, 0, done.stderr);
  assert.match(done.stdout, /Opened by this folder's fund\(\), transaction 0x[0-9a-f]{64}/);
  const json = await runCli(w, ['--json', 'maker', 'open', dir, '--yes'].slice(1).concat('--json'), { extra: makerEnv(w, api) });
  assert.equal(json.code, 0, json.stderr);
  assert.equal(JSON.parse(json.stdout).status, 'opened');
  for (const bad of [['--escrow-wei', '0'], ['--escrow-wei', '1.5'], ['--send-again']]) {
    const r = await runCli(w, ['maker', 'open', dir, ...bad], { extra: makerEnv(w, api) });
    assert.equal(r.code, 2, bad.join(' '));
  }
});

test('a stop at each point and a run again: one list(), one opening fund(), at any point', async () => {
  for (const step of MAKER_STEPS.open.filter((s) => s !== 'open:resent')) {
    const dir = await readyDir();
    await assert.rejects(open(dir, { acknowledge: true }, { onStep: (s) => { if (s === step) throw new Error('stop'); } }), /stop/, step);
    const r = await open(dir, { acknowledge: true });
    assert.equal(r.status, 'opened', step);
    const ledger = ledgerOf(dir);
    assert.deepEqual(ledger.map((x) => x.fate?.kind), ['mined', 'mined'], step);
    assert.equal((await paymentsInto(r.listingId)).length, 1, step);
    assert.equal((await w.sa.getListing(r.listingId)).escrowWei, TOP(dir), step);
  }
});

test('a replaced block after fund() was sent: the same bytes go out again, and the listing is paid once', async () => {
  const dir = await readyDir();
  const { provider, ctl } = finality();
  let snap = null;
  // list() final at once; the finalized block then stays where it is, and the block that holds fund() is replaced
  const steps = async (s) => {
    if (s === 'open:list-sent') await ctl.freeze();
    if (s === 'open:fund-signed') snap = await w.rpc('evm_snapshot', []);
  };
  const first = await open(dir, { acknowledge: true }, { provider, onStep: steps });
  assert.equal(first.pending, true);
  assert.equal(first.waitingFor, 'the opening fund()');
  await w.rpc('evm_revert', [snap]);
  const fund = ledgerOf(dir).find((x) => x.key.startsWith('open:fund:'));
  assert.equal(await w.provider.getTransactionReceipt(fund.hash), null, 'the block that held it is gone');
  const resent = [];
  const second = await open(dir, { acknowledge: true }, { provider, onStep: (s) => resent.push(s) });
  assert.equal(second.pending, true);
  assert.ok(resent.includes('open:resent'), 'its own bytes went out again');
  ctl.number = null;
  const done = await open(dir, { acknowledge: true }, { provider });
  assert.equal(done.status, 'opened');
  assert.equal(done.fundTx, fund.hash, 'the same transaction');
  assert.equal(ledgerOf(dir).length, 2);
  assert.equal((await paymentsInto(done.listingId)).length, 1);
});

test('a replaced block after list(), whose listing id another listing of the wallet then takes: that listing is never paid', async () => {
  const dir = await readyDir();
  const other = await readyDir();
  const { provider, ctl } = finality();
  await ctl.freeze();
  const snap = await w.rpc('evm_snapshot', []);
  const first = await open(dir, { acknowledge: true }, { provider });
  assert.equal(first.waitingFor, 'list()');
  const idThen = BigInt(await w.sa.listingCount());
  await w.rpc('evm_revert', [snap]);
  // another folder of the same wallet lists, at the nonce and the id the first list() had
  assert.equal((await open(other, { acknowledge: true }, { provider })).waitingFor, 'list()');
  assert.equal(BigInt(await w.sa.listingCount()), idThen, 'the other listing has that id');
  // the first folder waits: its list() is not settled until the finalized block has its nonce
  const signer = recordingSigner(w);
  assert.equal((await open(dir, { acknowledge: true }, { provider, signer })).pending, true);
  assert.deepEqual(signer.signed.transactions, [], 'nothing signed while it is not settled');
  // final: its list() is dead there, replaced; it lists again and pays its own listing
  ctl.number = null;
  const done = await open(dir, { acknowledge: true }, { provider });
  assert.equal(done.status, 'opened');
  assert.notEqual(done.listingId, idThen);
  assert.deepEqual(ledgerOf(dir).map((x) => [x.key, x.fate?.kind]), [['open:list', 'replaced'], ['open:list', 'mined'], [`open:fund:${done.listingId}`, 'mined']]);
  assert.equal((await w.sa.getListing(idThen)).escrowWei, 0n, 'the other listing got nothing of this folder\'s');
  assert.equal((await paymentsInto(idThen)).length, 0);
});

test('a fee that changes between the signature and the send, to another value and to 0: the first fund() pays nothing, one more is signed for the new fee', async () => {
  for (const next of [LISTING_FEE_WEI * 2n, 0n]) {
    const dir = await readyDir();
    await assert.rejects(open(dir, { acknowledge: true }, { onStep: (s) => { if (s === 'open:fund-signed') throw new Error('stop'); } }), /stop/);
    await (await w.sa.setListingFee(next)).wait();
    try {
      const notices = [];
      const r = await open(dir, { acknowledge: true }, { onNotice: (t) => notices.push(t) });
      assert.equal(r.status, 'opened');
      assert.equal(r.feeWei, next);
      assert.ok(notices.join('\n').includes(`Listing fee, read from the contract now: ${ethers.formatEther(next)} ETH`));
      const kinds = ledgerOf(dir).filter((x) => x.key.startsWith('open:fund:')).map((x) => x.fate?.kind);
      assert.deepEqual(kinds, ['reverted', 'mined'], String(next));
      assert.equal((await w.sa.getListing(r.listingId)).escrowWei, TOP(dir), 'one escrow');
    } finally {
      await (await w.sa.setListingFee(LISTING_FEE_WEI)).wait();
    }
  }
});

test('a payment signed, then sent by someone else and mined: it is the folder\'s, and no second one is signed', async () => {
  const dir = await readyDir();
  await assert.rejects(open(dir, { acknowledge: true }, { onStep: (s) => { if (s === 'open:fund-signed') throw new Error('stop'); } }), /stop/);
  const fund = ledgerOf(dir).find((x) => x.key.startsWith('open:fund:'));
  await (await w.provider.broadcastTransaction(fund.raw)).wait();
  const signer = recordingSigner(w);
  const r = await open(dir, { acknowledge: true }, { signer });
  assert.equal(r.status, 'opened');
  assert.equal(r.fundTx, fund.hash);
  assert.deepEqual(signer.signed.transactions, []);
});

test('it opens at a listing fee of 0', async () => {
  const dir = await readyDir();
  await (await w.sa.setListingFee(0n)).wait();
  try {
    const r = await open(dir, { acknowledge: true });
    assert.equal(r.status, 'opened');
    assert.equal(r.feeWei, 0n);
    assert.equal((await paymentsInto(r.listingId)).length, 1);
    // a run again signs nothing: at a fee of 0, a second fund() would be a top-up
    const signer = recordingSigner(w);
    assert.equal((await open(dir, { acknowledge: true }, { signer })).status, 'opened');
    assert.deepEqual(signer.signed.transactions, []);
  } finally {
    await (await w.sa.setListingFee(LISTING_FEE_WEI)).wait();
  }
});

test('a node that does not serve the finalized block is refused by name, and a wallet with a transaction in flight signs nothing new', async () => {
  const dir = await readyDir();
  const { provider, ctl } = finality();
  ctl.down = true;
  const signer = recordingSigner(w);
  await assert.rejects(open(dir, { acknowledge: true }, { provider, signer }), (e) => e.code === 'FINALIZED_UNAVAILABLE');
  assert.deepEqual(signer.signed.transactions, []);
  ctl.down = false;
  // a transaction of the wallet, sent from elsewhere and not mined
  await w.rpc('evm_setAutomine', [false]);
  try {
    const tx = await makerWallet(w).sendTransaction({ to: maker, value: 1n });
    await assert.rejects(open(dir, { acknowledge: true }, { provider, signer }), (e) => e.code === 'WALLET_NOT_FINAL' && e.exitCode === 4);
    assert.deepEqual(signer.signed.transactions, []);
    await w.rpc('evm_mine', []);
    await tx.wait();
  } finally {
    await w.rpc('evm_setAutomine', [true]);
  }
  assert.equal((await open(dir, { acknowledge: true }, { provider })).status, 'opened');
});

test('the escrow: the top award unless --escrow-wei names more; below it refused; fixed once a fund() is signed', async () => {
  const dir = await readyDir();
  const top = TOP(dir);
  await assert.rejects(open(dir, { acknowledge: true, escrowWei: top - 1n }), (e) => e.code === 'ESCROW_BELOW_TOP_AWARD');
  await assert.rejects(open(dir, { acknowledge: true, escrowWei: top + 5n }, { onStep: (s) => { if (s === 'open:fund-signed') throw new Error('stop'); } }), /stop/);
  await assert.rejects(open(dir, { acknowledge: true, escrowWei: top + 6n }), (e) => e.code === 'ESCROW_SIGNED');
  const r = await open(dir, { acknowledge: true });
  assert.equal((await w.sa.getListing(r.listingId)).escrowWei, top + 5n);
});

test('the site\'s arguments of list() that are not the draft\'s, the jury among them, are refused before anything is signed', async () => {
  for (const [field, alter] of [
    ['disclosureKey', (p) => ({ ...p, disclosureKey: `0x${'11'.repeat(32)}` })],
    ['jury', (p) => ({ ...p, oracle: { ...p.oracle, jury: { ...p.oracle.jury, N: 1, P: 1 } } })],
  ]) {
    api.reset();
    api.alterView = (v) => (v.list ? { ...v, list: { ...v.list, params: alter(v.list.params) } } : v);
    const dir = await makeListingDir(w);
    assert.equal((await makerOf(w, api).request({ listingDir: dir, acknowledge: true, wait: true })).listMatches, false);
    api.reset();
    const signer = recordingSigner(w);
    await assert.rejects(open(dir, { acknowledge: true }, { signer }), (e) => e.code === 'LIST_MISMATCH' && e.message.includes(field), field);
    assert.deepEqual(signer.signed.transactions, []);
    assert.equal(fs.existsSync(stateFile(dir, LEDGER_FILE)), false);
  }
});

test('a listing of this version by the wallet: one with this folder\'s terms is taken as the folder\'s; one with other terms is refused', async () => {
  // listed elsewhere with this folder's own arguments: open funds it, and lists nothing
  const dir = await readyDir();
  const list = readState(dir, 'list.json');
  await (await w.sa.connect(makerWallet(w)).list(list.params, list.listingCid, list.disputeCid, list.knownIssueIds)).wait();
  const notices = [];
  const r = await open(dir, { acknowledge: true }, { onNotice: (t) => notices.push(t) });
  assert.equal(r.status, 'opened');
  assert.deepEqual(ledgerOf(dir).map((x) => x.key), [`open:fund:${r.listingId}`]);
  assert.match(notices.join('\n'), /stores this folder's arguments and was not listed by this folder's record/);
  // the same version with other terms, from another folder
  const commit = readState(dir, 'list.json').params.artifact.baseCommit;
  const mine = await readyDir({ draft: { baseCommit: commit.replace(/^./, (c) => (c === 'a' ? 'b' : 'a')) } });
  const theirs = await readyDir({ draft: { baseCommit: readState(mine, 'list.json').params.artifact.baseCommit, stake: { bondWei: '30000000000000000' } } });
  assert.equal((await open(theirs, { acknowledge: true })).status, 'opened');
  await assert.rejects(open(mine, { acknowledge: true }), (e) => e.code === 'ALREADY_LISTED');
});

// review round 1 of #262

test('R1-F1: a folder that paid a listing it found, then closed, lists and pays nothing more', async () => {
  const dir = await readyDir();
  const list = readState(dir, 'list.json');
  await (await w.sa.connect(makerWallet(w)).list(list.params, list.listingCid, list.disputeCid, list.knownIssueIds)).wait();
  const r = await open(dir, { acknowledge: true });
  assert.equal(r.status, 'opened');
  await (await w.sa.connect(makerWallet(w)).close(r.listingId)).wait();
  const signer = recordingSigner(w);
  const again = await open(dir, { acknowledge: true }, { signer });
  assert.equal(again.listingId, r.listingId, 'still the folder\'s one listing');
  assert.equal(again.state, 'Closed');
  assert.deepEqual(signer.signed.transactions, []);
  assert.equal(ledgerOf(dir).length, 1);
});

test('R1-F2: a run on an outstanding fund() says what that transaction sends, whatever the fee quoted now', async () => {
  const dir = await readyDir();
  await assert.rejects(open(dir, { acknowledge: true }, { onStep: (s) => { if (s === 'open:fund-signed') throw new Error('stop'); } }), /stop/);
  await (await w.sa.setListingFee(0n)).wait();
  try {
    const notices = [];
    await assert.rejects(open(dir, {}, { onNotice: (t) => notices.push(t) }), (e) => e.code === 'NEEDS_ACKNOWLEDGEMENT');
    const said = notices.join('\n');
    const total = ethers.formatEther(LISTING_FEE_WEI + TOP(dir));
    assert.match(said, new RegExp(`is signed already, for a fee of ${ethers.formatEther(LISTING_FEE_WEI).replace('.', '\\.')} ETH and an escrow of [0-9.]+ ETH: it sends ${total.replace('.', '\\.')} ETH in all if it is mined`));
    assert.match(said, /Listing fee, read from the contract now: 0\.0 ETH/);
    assert.doesNotMatch(said, /Total the opening fund\(\) sends/);
  } finally {
    await (await w.sa.setListingFee(LISTING_FEE_WEI)).wait();
  }
});

test('R1-F3: a fund() that reverts in a final block is not followed by another in the same run; nothing is signed past the time given', async () => {
  const dir = await readyDir();
  const { provider, ctl } = finality();
  ctl.lowFundEstimate = true;
  await assert.rejects(open(dir, { acknowledge: true }, { provider }), (e) => e.code === 'PAYMENT_UNPAID');
  assert.deepEqual(ledgerOf(dir).filter((x) => x.key.startsWith('open:fund:')).map((x) => x.fate?.kind), ['reverted']);
  ctl.lowFundEstimate = false;
  // a run with no time left to wait signs nothing
  const signer = recordingSigner(w);
  const late = await open(dir, { acknowledge: true, wait: true, maxWaitMs: 0 }, { provider, signer });
  assert.equal(late.pending, true);
  assert.deepEqual(signer.signed.transactions, []);
  // the next run signs the one more it may
  assert.equal((await open(dir, { acknowledge: true }, { provider })).status, 'opened');
});

test('R1-F4: the escrow is fixed by the first fund() signed, whatever became of it, and nothing is written for it before', async () => {
  const dir = await readyDir();
  const top = TOP(dir);
  const { provider, ctl } = finality();
  ctl.lowFundEstimate = true;
  await assert.rejects(open(dir, { acknowledge: true, escrowWei: top + 5n }, { provider }), (e) => e.code === 'PAYMENT_UNPAID');
  ctl.lowFundEstimate = false;
  await assert.rejects(open(dir, { acknowledge: true, escrowWei: top + 6n }, { provider }), (e) => e.code === 'ESCROW_SIGNED');
  assert.equal((await w.sa.getListing((await open(dir, { acknowledge: true }, { provider })).listingId)).escrowWei, top + 5n);
  assert.equal(readState(dir).open, undefined, 'no escrow in the state');
});

test('R1-F5: a fund() in a final block whose receipt the node does not serve is waited for', async () => {
  const dir = await readyDir();
  const { provider, ctl } = finality();
  let hash = null;
  const r = await open(dir, { acknowledge: true }, { provider, onStep: (s) => { if (s === 'open:fund-signed') { hash = ledgerOf(dir).at(-1).hash; ctl.hideReceipts.add(hash); } } });
  assert.equal(r.pending, true);
  assert.match(r.waitingFor, /receipt of the opening fund\(\)/);
  ctl.hideReceipts.clear();
  const done = await open(dir, { acknowledge: true }, { provider });
  assert.equal(done.status, 'opened');
  assert.equal(done.fundTx, hash);
});

test('R1-F3 (round 2): time that runs out during the reads before a signature signs nothing', async () => {
  const dir = await readyDir();
  const { provider, ctl } = finality();
  let skew = 0;
  ctl.onEstimate = () => { skew = 10 * 60 * 60 * 1000; };
  const signer = recordingSigner(w);
  const r = await open(dir, { acknowledge: true, wait: true, maxWaitMs: 60_000 }, { provider, signer, now: () => Date.now() + skew });
  assert.equal(r.pending, true);
  assert.deepEqual(signer.signed.transactions, []);
  assert.equal(ledgerOf(dir).length, 0);
});

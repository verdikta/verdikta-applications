// keep watch: the site's keeper, run from the chain alone (dispatcher TODO, next iteration, item 13). It looks at every
// claim that is not over and sends the call due on it, on the site keeper's conditions; with the site away a listing's
// claims go on moving.
import fs from 'node:fs';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

import { closeRpc, runCli } from './helpers/cli.js';
import { JUSTIFICATION_CID, makeClaimDir, makeWorld, ORACLE, vectorOf } from './helpers/world.js';
import { CONFIRM_MARGIN_S, MAX_STRIKES, WATCH_INTERVAL_MS, WATCH_ORDER, newWatchMemory, runKeepWatch, watchOnce } from '../src/keepWatch.js';
import { fail } from '../src/errors.js';

let w;
let keeper; // a wallet that is no party to any claim
before(async () => {
  w = await makeWorld();
  keeper = w.hre.ethers.Wallet.createRandom().connect(w.provider);
  await (await w.signers[0].sendTransaction({ to: keeper.address, value: w.hre.ethers.parseEther('1') })).wait();
});
after(async () => {
  await closeRpc(w);
  await w.close();
});

const revealed = async (over = {}) => {
  const l = await w.listing(over);
  const dir = makeClaimDir();
  const { claimId } = await w.hunter().commit({ claimDir: dir, listingId: l.listingId, acknowledge: true });
  await w.hunter().reveal({ claimDir: dir, acknowledge: true });
  const { requestId } = await w.sa.getClaim(claimId);
  return { l, dir, claimId, requestId };
};
const stateOf = async (claimId) => ['Committed', 'Revealable', 'Revealed', 'Judged', 'Disputed', 'Settled', 'Expired', 'RoundFailed'][Number(await w.sa.claimState(claimId))];
const phaseOf = async (requestId) => (await w.aggregator.getRoundInfo(requestId)).phase;
const steps = (look, claimId) => look.sent.filter((x) => x.claimId === claimId).map((x) => x.step);

test('a claim goes from its reveal to its settlement on a stranger\'s keep watch alone: the draw, close-commits, promote, finalize and settle, each only when due', async () => {
  // an 8-seat jury closes its commit phase by itself only at the 7th commit: with 5 someone must close it
  const c = await revealed({ oracle: { ...ORACLE, jury: { K: 8, M: 5, N: 4, P: 3, timeout: 900 } } });
  const k = w.hunter({ signer: keeper });
  const mem = newWatchMemory();
  const look = () => k.keepWatchOnce(mem, { listingId: c.l.listingId });
  const hunterNonce = await w.provider.getTransactionCount(w.hunterWallet.address);

  // the draw, from two blocks after the request
  let r = await look();
  assert.equal(r.open, 1);
  await w.mine(2);
  r = await look();
  assert.deepEqual(steps(r, c.claimId), ['drawJury']);
  assert.equal(await phaseOf(c.requestId), 3n);
  // inside the commit window nothing is due
  await (await w.aggregator.scriptCommits(c.requestId, 5)).wait();
  assert.deepEqual((await look()).sent, []);
  const info = await w.aggregator.getRoundInfo(c.requestId);
  await w.increase(info.windowEnd - (await w.chainNow()) + 1n);
  r = await look();
  assert.deepEqual(steps(r, c.claimId), ['closeCommits']);
  assert.equal(await phaseOf(c.requestId), 4n);
  // one call a claim a look: promote is the next look's, two blocks on
  await w.mine(2);
  r = await look();
  assert.deepEqual(steps(r, c.claimId), ['promote']);
  assert.ok(r.rewardsWei > 0n, 'promote\'s reward is this wallet\'s credit at the aggregator, and is left there');
  assert.equal(await w.aggregator.ethOwed(keeper.address), r.rewardsWei);

  // the jury answers: finalize, then settle only once anyone may
  await (await w.aggregator.scriptResult(c.requestId, vectorOf('HIGH'), JUSTIFICATION_CID)).wait();
  r = await look();
  assert.deepEqual(steps(r, c.claimId), ['finalize']);
  assert.equal(await stateOf(c.claimId), 'Judged');
  assert.deepEqual((await look()).sent, [], 'not settled before settleableAt');
  const at = await w.sa.settleableAt(c.claimId);
  await w.increase(at - (await w.chainNow()) + 1n);
  r = await look();
  assert.deepEqual(steps(r, c.claimId), ['settle']);
  assert.equal(await stateOf(c.claimId), 'Settled');
  // over: never read again
  r = await look();
  assert.equal(r.open, 0);
  assert.ok(mem.over.has(c.claimId));
  assert.equal(await w.provider.getTransactionCount(w.hunterWallet.address), hunterNonce, 'the hunter sent nothing after the reveal');
});

test('a watch run by the claim\'s own hunter never settles its INVALID early: the appeal is not waived', async () => {
  const c = await revealed();
  await (await w.scriptResult(c.requestId, vectorOf('INVALID'), JUSTIFICATION_CID)).wait();
  const mem = newWatchMemory();
  const look = () => w.hunter().keepWatchOnce(mem, { listingId: c.l.listingId });
  assert.deepEqual(steps(await look(), c.claimId), ['finalize']);
  const at = await w.sa.settleableAt(c.claimId);
  assert.ok(at > (await w.chainNow()), 'the hunter alone may settle yet');
  // the hunter's own settle would pass a dry run now, and waive the appeal: it is not sent
  await w.sa.connect(w.hunterWallet).settle.staticCall(c.claimId);
  assert.deepEqual((await look()).sent, []);
  assert.equal(await stateOf(c.claimId), 'Judged');
  await w.increase(at - (await w.chainNow()) + 1n);
  assert.deepEqual(steps(await look(), c.claimId), ['settle']);
});

test('a claim its hunter let lapse is expired, a dead round is finalized, and --listing keeps the watch to one listing', async () => {
  const lapsed = await w.listing();
  const dir = makeClaimDir();
  const { claimId } = await w.hunter().commit({ claimDir: dir, listingId: lapsed.listingId, acknowledge: true });
  const dead = await revealed();
  const k = w.hunter({ signer: keeper });
  await w.expireRound(dead.requestId);
  const { discloseDeadline, revealDeadline } = await w.sa.claimTimes(claimId);
  const until = (revealDeadline > discloseDeadline ? revealDeadline : discloseDeadline) - (await w.chainNow()) + 1n;
  if (until > 0n) await w.increase(until);

  // only the lapsed claim's listing: the other claim is not touched
  const one = await k.keepWatchOnce(newWatchMemory(), { listingId: lapsed.listingId });
  assert.equal(one.open, 1);
  assert.deepEqual(one.sent.map((x) => [x.claimId, x.step]), [[claimId, 'expire']]);
  assert.equal(await stateOf(claimId), 'Expired');
  assert.equal(await stateOf(dead.claimId), 'Revealed');
  // every listing: the dead round's claim is moved on
  const all = await k.keepWatchOnce(newWatchMemory());
  assert.ok(all.sent.some((x) => x.claimId === dead.claimId && WATCH_ORDER.includes(x.step)), JSON.stringify(all, (k, v) => (typeof v === 'bigint' ? String(v) : v)));
  assert.notEqual(await stateOf(dead.claimId), 'Revealed');
});

test('keep watch --once on the command line says what it sent; its options are refused on another verb', async () => {
  const c = await revealed();
  await (await w.scriptResult(c.requestId, vectorOf('HIGH'), JUSTIFICATION_CID)).wait();
  const cli = await runCli(w, ['keep', 'watch', '--once', '--listing', String(c.l.listingId)]);
  assert.equal(cli.code, 0, cli.stderr);
  assert.match(cli.stdout, new RegExp(`Watching 1 open claim of \\d+ on listing ${c.l.listingId}\\. A call is sent only when it is due and its dry run passes\\.`));
  assert.match(cli.stdout, new RegExp(`Claim ${c.claimId}: sent finalize: 0x[0-9a-f]{64} \\(now Judged, HIGH\\)`));
  assert.match(cli.stdout, /Done: 1 look, 1 call sent\./);
  const json = await runCli(w, ['keep', 'watch', '--once', '--json', '--listing', String(c.l.listingId)]);
  assert.equal(json.code, 0, json.stderr);
  const look = JSON.parse(json.stdout.trim().split('\n')[0]);
  assert.deepEqual([look.open, look.sent, look.busy], [1, [], false]);

  for (const [args, text] of [
    [['keep', 'watch', '7'], /keep watch takes no claim/],
    [['keep', 'watch', '--interval-ms', '5'], /--interval-ms is 1000 to 3600000/],
    [['keep', 'watch', '--interval-ms', 'soon'], /--interval-ms is a number/],
    [['keep', 'watch', '--listing', 'x'], /--listing is a listing id/],
    [['keep', 'expire', '3', '--once'], /--once and --interval-ms are keep watch's, and --listing is keep watch's and keep withdraw-rewards'/],
    [['keep'], /keep needs a verb: expire, confirm, recover, close-commits, promote, settle-round, withdraw-rewards or watch/],
  ]) {
    const r = await runCli(w, args);
    assert.equal(r.code, 2, args.join(' '));
    assert.match(r.stderr, text);
  }
});

// ---- the loop's own rules, on a chain that is told what to answer ----

/** A context whose one claim is Revealed with a finalize that passes its dry run; `send` decides what a send does. */
const AGG = { ethOwed: async () => 0n, getAddress: async () => '0x' + '33'.repeat(20) };
function scripted({ send = async () => ({ hash: '0xabc', receipt: {} }), pending = 0, claimCount = 1n, readFails = () => false } = {}) {
  const calls = { sends: 0, sleeps: 0 };
  const ctx = {
    contract: '0x' + '11'.repeat(20),
    calls,
    hunterAddress: async () => '0x' + '22'.repeat(20),
    ensureChain: async () => 84532n,
    rpc: async (fn) => fn(),
    now: () => 0,
    sleep: async () => { calls.sleeps += 1; },
    encode: (name, args) => `0x${name}${args.join('')}`,
    provider: {
      getTransactionCount: async (_a, tag) => (tag === 'pending' ? pending : 0),
      getBlock: async () => ({ timestamp: 1000 }),
      call: async () => '0x',
    },
    read: async (name) => {
      if (readFails(name)) throw fail('RPC_UNAVAILABLE', 'A read timed out.');
      if (name === 'claimCount') return claimCount;
      if (name === 'claimState') return 2n;            // Revealed
      if (name === 'openRound') return { requestId: `0x${'0'.repeat(64)}`, phase: 0n, deadline: 0n };
      if (name === 'getClaim') return { listingId: 1n, outcome: 0n };
      throw new Error(`unexpected read ${name}`);
    },
    readSettled: async () => ({ outcome: 0n }),
    aggregator: async () => AGG,
    aggregatorOfClaim: async () => AGG,
    aggregatorsMet: new Map([['0x' + '33'.repeat(20), AGG]]),
    sendSimple: async (x) => { calls.sends += 1; return send(x); },
  };
  return ctx;
}

test('a step that passed its dry run and was then refused lost a race: after four of those it is left alone', async () => {
  const ctx = scripted({ send: async () => { throw fail('CONTRACT_REFUSED', 'The transaction reverted.'); } });
  const mem = newWatchMemory();
  for (let i = 1; i <= MAX_STRIKES; i += 1) {
    const look = await watchOnce(ctx, mem);
    assert.deepEqual(look.lost, [{ claimId: 1n, step: 'finalize', strikes: i, left: i === MAX_STRIKES }]);
    assert.deepEqual(look.sent, []);
  }
  assert.equal(ctx.calls.sends, MAX_STRIKES);
  const after = await watchOnce(ctx, mem);
  assert.deepEqual([after.lost, after.sent], [[], []]);
  assert.equal(ctx.calls.sends, MAX_STRIKES, 'nothing more is sent for that step');
});

test('nothing is sent while a transaction of the wallet is not mined, and one claim\'s failed read does not stop the others', async () => {
  const busy = scripted({ pending: 1 });
  const look = await watchOnce(busy, newWatchMemory());
  assert.deepEqual([look.busy, look.open, look.sent, busy.calls.sends], [true, 1, [], 0]);

  let n = 0;
  const flaky = scripted({ claimCount: 2n, readFails: (name) => name === 'claimState' && (n += 1) === 1 });
  const r = await watchOnce(flaky, newWatchMemory());
  assert.deepEqual(r.errors, [{ claimId: 1n, code: 'RPC_UNAVAILABLE', detail: 'A read timed out.' }]);
  assert.deepEqual(r.sent.map((x) => [x.claimId, x.step]), [[2n, 'finalize']]);
});

test('the loop looks again after a look the node failed, and stops at the signal after the look in hand', async () => {
  let looks = 0;
  const stop = new AbortController();
  const ctx = scripted({ readFails: (name) => name === 'claimCount' && looks === 0 });
  const seen = [];
  const total = await runKeepWatch(ctx, {
    intervalMs: 1000, signal: stop.signal,
    onLook: (look) => { looks += 1; seen.push(look.failed ? look.failed.code : look.sent.map((x) => x.step)); if (looks === 3) stop.abort(); },
  });
  assert.deepEqual(seen, ['RPC_UNAVAILABLE', ['finalize'], ['finalize']]);
  assert.deepEqual(total, { looks: 3, sent: 2, stopped: true });
  assert.equal(ctx.calls.sleeps, 2, 'it paused between looks, and not after the last');
  // once: one look, and a failure is the run's own
  await assert.rejects(runKeepWatch(scripted({ readFails: (name) => name === 'claimCount' }), { once: true }), (e) => e.code === 'RPC_UNAVAILABLE');
  await assert.rejects(runKeepWatch(scripted(), { intervalMs: 5 }), (e) => e.code === 'USAGE');
  // a refusal no later look could mend ends the watch
  const wrong = scripted();
  let first = true;
  wrong.ensureChain = async () => { if (first) { first = false; return 1n; } throw fail('NOT_THE_CONTRACT'); };
  await assert.rejects(runKeepWatch(wrong, { intervalMs: 1000 }), (e) => e.code === 'NOT_THE_CONTRACT');
});

test('the documents say the watch\'s own figures: the pause, the confirm margin and the strikes', () => {
  assert.deepEqual([WATCH_INTERVAL_MS, CONFIRM_MARGIN_S, MAX_STRIKES], [15_000, 300n, 4]);
  const guide = fs.readFileSync(new URL('../../client/public/agents.txt', import.meta.url), 'utf8');
  const readme = fs.readFileSync(new URL('../../README.md', import.meta.url), 'utf8');
  const usage = fs.readFileSync(new URL('../src/usage.js', import.meta.url), 'utf8');
  assert.match(guide, /looks again \(every 15 s; `--interval-ms`\)/);
  assert.match(guide, /then refused four times is left alone/);
  assert.match(usage, /looks again every 15 s \(--interval-ms\)/);
  assert.match(readme, /not\s+in its last 300 s/);
  assert.match(readme, /after four of those the step is left\s+alone/);
  // the order is the site keeper's
  const keeper = fs.readFileSync(new URL('../../server/src/site/keeper.js', import.meta.url), 'utf8');
  assert.match(keeper, /const ORDER = \['finalize', 'confirm', 'settle', 'expire', \.\.\.ROUND_ACTIONS\];/);
  assert.match(keeper, /const ROUND_ACTIONS = Object\.freeze\(\['drawJury', \.\.\.Object\.keys\(AGGREGATOR_CALLS\)\]\);/);
  assert.match(keeper, /const AGGREGATOR_CALLS = Object\.freeze\(\{ closeCommits: 'closeCommits', promote: 'promote', settleRound: 'settle' \}\);/);
  assert.deepEqual(WATCH_ORDER, ['finalize', 'confirm', 'settle', 'expire', 'drawJury', 'closeCommits', 'promote', 'settleRound']);
});

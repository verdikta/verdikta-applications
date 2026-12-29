// keep: the calls anyone may send to move a claim on, which only the site's keeper sent before (dispatcher TODO, next
// iteration, item 13): the round's steps at the aggregator, the leftover prepay's recovery, expire and confirm. Each
// is sent only when its dry run passes; a call that is not due costs nothing and is NOT_READY.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

import { closeRpc, runCli } from './helpers/cli.js';
import { JUSTIFICATION_CID, makeClaimDir, makeWorld, ORACLE, vectorOf } from './helpers/world.js';

let w;
before(async () => { w = await makeWorld(); });
after(async () => {
  await closeRpc(w);
  await w.close();
});

const revealed = async (over = {}) => {
  const l = await w.listing(over);
  const dir = makeClaimDir();
  const { claimId } = await w.hunter().commit({ claimDir: dir, listingId: l.listingId, acknowledge: true });
  await w.hunter().reveal({ claimDir: dir, acknowledge: true });
  const { requestId, evalWallet } = await w.sa.getClaim(claimId);
  return { l, dir, claimId, requestId, evalWallet };
};
const notReady = (text) => (err) => err.code === 'NOT_READY' && (text === undefined || text.test(`${err.message} ${err.detail ?? ''}`));
const phaseOf = async (requestId) => (await w.aggregator.getRoundInfo(requestId)).phase;

test('keep sends nothing that is not due: every verb is refused by its dry run on a round just requested', async () => {
  const c = await revealed();
  const { hunter } = await w.hunter().status({ claimDir: c.dir });
  const nonce = await w.provider.getTransactionCount(hunter);
  for (const verb of ['expire', 'confirm', 'recover', 'close-commits', 'promote', 'settle-round']) {
    await assert.rejects(w.hunter().keep(verb, { claimDir: c.dir }), notReady(), verb);
  }
  await assert.rejects(w.hunter().keep('withdraw-rewards'), (err) => err.code === 'NOTHING_TO_WITHDRAW');
  await assert.rejects(async () => w.hunter().keep('nonsense', { claimDir: c.dir }), (err) => err.code === 'USAGE');
  assert.equal(await w.provider.getTransactionCount(hunter), nonce, 'no transaction left this wallet');
  // the aggregator's refusal is said by its error's name
  await assert.rejects(w.hunter().keep('settle-round', { claimDir: c.dir }), notReady(/The aggregator answered WrongPhase\./));
});

test('the round\'s steps at the aggregator: close-commits after T+, promote two blocks later (its reward this wallet\'s), withdraw-rewards, settle-round past the deadline', async () => {
  // an 8-seat jury closes its commit phase by itself only at the 7th commit: with 5 someone must close it
  const c = await revealed({ oracle: { ...ORACLE, jury: { K: 8, M: 5, N: 4, P: 3, timeout: 900 } } });
  const keep = (verb) => w.hunter().keep(verb, { claimDir: c.dir });
  const info = await w.draw(c.requestId);
  await (await w.aggregator.scriptCommits(c.requestId, 5)).wait();
  assert.equal(await phaseOf(c.requestId), 3n);
  await assert.rejects(keep('close-commits'), notReady(/WrongPhase/));              // inside T+
  await w.increase(info.windowEnd - (await w.chainNow()) + 1n);
  const closed = await keep('close-commits');
  assert.equal(closed.action, 'close-commits');
  assert.equal(closed.phase, 'Closing');
  assert.equal(closed.requestId, c.requestId);
  await assert.rejects(keep('close-commits'), notReady(/WrongPhase/));              // done once

  const { hunter } = await w.hunter().status({ claimDir: c.dir });
  assert.equal(await w.aggregator.ethOwed(hunter), 0n);
  await w.mine(2);
  const promoted = await keep('promote');
  assert.equal(promoted.phase, 'Reveal');
  assert.ok(promoted.rewardsWei > 0n, 'the aggregator pays promote\'s caller');
  assert.equal(await w.aggregator.ethOwed(hunter), promoted.rewardsWei);

  const before = await w.provider.getBalance(hunter);
  const cli = await runCli(w, ['keep', 'withdraw-rewards']);
  assert.equal(cli.code, 0, cli.stderr);
  assert.match(cli.stdout, /Sent withdrawEth: 0x[0-9a-f]{64}/);
  assert.match(cli.stdout, new RegExp(`Withdrew .* ETH from the aggregator ${w.aggregator.target}\\.`));
  assert.equal(await w.aggregator.ethOwed(hunter), 0n);
  assert.ok(await w.provider.getBalance(hunter) > before, 'the reward is more than the withdrawal\'s fee');
  await assert.rejects(w.hunter().keep('withdraw-rewards'), (err) => err.code === 'NOTHING_TO_WITHDRAW');

  await assert.rejects(keep('settle-round'), notReady(/NotDue/));
  const { deadline } = await w.aggregator.getRoundInfo(c.requestId);
  await w.increase(deadline - (await w.chainNow()) + 1n);
  const cliSettle = await runCli(w, ['keep', 'settle-round', c.dir]);
  assert.equal(cliSettle.code, 0, cliSettle.stderr);
  assert.match(cliSettle.stdout, /Sent settle: 0x[0-9a-f]{64}/);
  assert.match(cliSettle.stdout, /its round at the aggregator is now Failed\./);
  assert.equal(await phaseOf(c.requestId), 8n);
});

test('recover: a round\'s leftover prepay that its finalize could not return goes back to its funder', async () => {
  const c = await revealed();
  await (await w.aggregator.setArbiterFee(1n)).wait();
  await (await w.aggregator.setWithdrawBroken(true)).wait();
  try {
    await (await w.scriptResult(c.requestId, vectorOf('DUPLICATE'), JUSTIFICATION_CID)).wait();
    await (await w.sa.finalize(c.claimId)).wait();
    // still broken: the recovery would revert, so nothing is sent
    await assert.rejects(w.hunter().keep('recover', { claimDir: c.dir }), notReady());
  } finally {
    await (await w.aggregator.setWithdrawBroken(false)).wait();
    await (await w.aggregator.setArbiterFee(0n)).wait();
  }
  assert.ok(await w.aggregator.ethOwed(c.evalWallet) > 0n, 'the leftover is still the wallet\'s credit');
  const r = await w.hunter().keep('recover', { claimId: c.claimId });
  assert.equal(r.action, 'recover');
  assert.deepEqual(r.sent.map((s) => s.wallet), [c.evalWallet]);
  assert.equal(await w.aggregator.ethOwed(c.evalWallet), 0n);
  assert.equal(await w.provider.getBalance(c.evalWallet), 0n);
  await assert.rejects(w.hunter().keep('recover', { claimId: c.claimId }), notReady(/nothing to recover/));
});

test('expire: a claim its hunter let lapse is expired by anyone, from the command line', async () => {
  const l = await w.listing();
  const dir = makeClaimDir();
  const { claimId } = await w.hunter().commit({ claimDir: dir, listingId: l.listingId, acknowledge: true });
  await assert.rejects(w.hunter().keep('expire', { claimDir: dir }), notReady());
  const { discloseDeadline, revealDeadline } = await w.sa.claimTimes(claimId);
  const until = (revealDeadline > discloseDeadline ? revealDeadline : discloseDeadline) - (await w.chainNow()) + 1n;
  if (until > 0n) await w.increase(until);
  const cli = await runCli(w, ['keep', 'expire', String(claimId)]);
  assert.equal(cli.code, 0, cli.stderr);
  assert.match(cli.stdout, /Sent expire: 0x[0-9a-f]{64}/);
  assert.match(cli.stdout, new RegExp(`Claim ${claimId}: Expired \\((Unrevealed|Undisclosed)\\)\\.`));
  const json = await w.hunter().keep('expire', { claimId }).catch((e) => e);
  assert.equal(json.code, 'NOT_READY');
});

test('confirm: a judged claim that awaits the dispute panel\'s confirmation gets its round started, inside the window only', async () => {
  // a confirmation of every counted award, for listings made from now
  await (await w.sa.connect(w.owner).setConfirmAboveWei(0n)).wait();
  try {
    const c = await revealed();
    await (await w.scriptResult(c.requestId, vectorOf('HIGH'), JUSTIFICATION_CID)).wait();
    await (await w.sa.finalize(c.claimId)).wait();
    const [opensAt, deadline] = await w.sa.confirmWindow(c.claimId);
    assert.ok(deadline > 0n, 'the claim awaits a confirmation');
    await assert.rejects(w.hunter().keep('confirm', { claimId: c.claimId }), notReady());   // before the window
    await w.increase(opensAt - (await w.chainNow()));
    const r = await w.hunter().keep('confirm', { claimId: c.claimId });
    assert.equal(r.state, 'Disputed');
    assert.equal(r.disputeKind, 'Confirmation');
    assert.equal(r.dispute, 'Pending');
  } finally {
    await (await w.sa.connect(w.owner).setConfirmAboveWei(w.hre.ethers.MaxUint256)).wait();
  }
});

test('keep on the command line: a verb is needed, a claim where one is taken, and none where it is not', async () => {
  const none = await runCli(w, ['keep']);
  assert.notEqual(none.code, 0);
  assert.match(none.stderr, /keep needs a verb: expire, confirm, recover, close-commits, promote, settle-round, withdraw-rewards or watch/);
  const noClaim = await runCli(w, ['keep', 'promote']);
  assert.match(noClaim.stderr, /this needs a claim folder or a claim id/);
  const extra = await runCli(w, ['keep', 'withdraw-rewards', '3']);
  assert.match(extra.stderr, /keep withdraw-rewards takes no claim/);
});

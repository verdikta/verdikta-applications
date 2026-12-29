// Two aggregators (2026-12-29). The contract's owner may name another aggregator for new listings (setVerdikta, in
// force 2 days later); a listing keeps the one it was listed with (the contract's aggregatorOf). So the tool reads a
// claim's round, and sends its steps, at the claim's listing's aggregator, whatever verdikta() says now; and
// withdraw-rewards takes the listing whose aggregator holds the credit.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

import { closeRpc, runCli } from './helpers/cli.js';
import { JUSTIFICATION_CID, makeClaimDir, makeWorld, ORACLE, vectorOf } from './helpers/world.js';
import { newWatchMemory } from '../src/keepWatch.js';

const MEDIUM = { ...ORACLE, jury: { K: 8, M: 5, N: 4, P: 3, timeout: 900 } };
const DELAY = 2n * 86400n;

let w;
let first;
let second;
let olds; // listings made before the switch: on `first` for their whole lives (one a test: claims reveal in commit order)
let old;
before(async () => {
  w = await makeWorld();
  first = w.aggregator;
  second = await (await w.hre.ethers.getContractFactory('MockVerdiktaAggregator')).deploy();
  await second.waitForDeployment();
  olds = [await w.listing({ oracle: MEDIUM }), await w.listing({ oracle: MEDIUM }), await w.listing({ oracle: MEDIUM })];
  old = olds[0];
  await (await w.sa.connect(w.owner).setVerdikta(second.target)).wait();
  await w.increase(DELAY + 1n);
});
after(async () => {
  await closeRpc(w);
  await w.close();
});

const revealedOn = async (listingId) => {
  const dir = makeClaimDir();
  const { claimId } = await w.hunter().commit({ claimDir: dir, listingId, acknowledge: true });
  await w.hunter().reveal({ claimDir: dir, acknowledge: true });
  const { requestId } = await w.sa.getClaim(claimId);
  return { dir, claimId, requestId };
};
const phaseAt = async (aggregator, requestId) => (await aggregator.getRoundInfo(requestId)).phase;
/** Draw the claim's round through the contract (its wallet draws at the listing's aggregator). */
const draw = async (claimId) => {
  await w.mine(2);
  await (await w.sa.drawJury(claimId)).wait();
};

test('the switch took effect: new listings take the second aggregator, and the old listing keeps the first', async () => {
  assert.equal(await w.sa.verdikta(), second.target);
  assert.equal(await w.sa.aggregatorOf(old.listingId), first.target);
});

test('a claim made after the switch on the old listing: its round is read and stepped at the old aggregator, and withdraw-rewards --listing collects there', async () => {
  const c = await revealedOn(old.listingId);
  assert.equal(await phaseAt(first, c.requestId), 1n, 'the request went to the listing\'s aggregator');
  assert.equal((await second.getRoundInfo(c.requestId)).requestBlock, 0n, 'the aggregator new listings take never saw it');
  const keep = (verb) => w.hunter().keep(verb, { claimDir: c.dir });

  await draw(c.claimId);
  const info = await first.getRoundInfo(c.requestId);
  await (await first.scriptCommits(c.requestId, 5)).wait();
  await w.increase(info.windowEnd - (await w.chainNow()) + 1n);
  const closed = await keep('close-commits');
  assert.equal(closed.phase, 'Closing');
  assert.equal(await phaseAt(first, c.requestId), 4n, 'closed at the old aggregator');

  const { hunter } = await w.hunter().status({ claimDir: c.dir });
  await w.mine(2);
  const promoted = await keep('promote');
  assert.equal(promoted.phase, 'Reveal');
  assert.ok(promoted.rewardsWei > 0n);
  assert.equal(await first.ethOwed(hunter), promoted.rewardsWei, 'the reward is a credit at the old aggregator');
  assert.equal(await second.ethOwed(hunter), 0n);

  // without a listing it looks at the aggregator new listings take, which holds nothing of this wallet's
  await assert.rejects(w.hunter().keep('withdraw-rewards'), (err) => err.code === 'NOTHING_TO_WITHDRAW');
  assert.equal(await first.ethOwed(hunter), promoted.rewardsWei, 'untouched');
  const cli = await runCli(w, ['keep', 'withdraw-rewards', '--listing', String(old.listingId)]);
  assert.equal(cli.code, 0, cli.stderr);
  assert.match(cli.stdout, new RegExp(`Withdrew .* ETH from the aggregator ${first.target}\\.`));
  assert.equal(await first.ethOwed(hunter), 0n);
});

test('status reads a verdict where the round ran: the old listing\'s aggregator', async () => {
  const c = await revealedOn(olds[1].listingId);
  await draw(c.claimId);
  await (await first.scriptResult(c.requestId, vectorOf('HIGH'), JUSTIFICATION_CID)).wait();
  await (await w.sa.finalize(c.claimId)).wait();
  const s = await w.hunter().status({ claimDir: c.dir });
  assert.equal(s.state, 'Judged');
  assert.equal(s.outcome, 'HIGH');
});

test('--listing is refused on a keep verb that takes a claim', async () => {
  const cli = await runCli(w, ['keep', 'expire', '3', '--listing', '1']);
  assert.notEqual(cli.code, 0);
  assert.match(cli.stderr, /--once and --interval-ms are keep watch's, and --listing is keep watch's and keep withdraw-rewards'/);
});

test('keep watch drives a claim on each aggregator in one look: each round\'s step goes to its own listing\'s aggregator, and the credits are summed', async () => {
  const neu = await w.listing({ oracle: MEDIUM });
  assert.equal(await w.sa.aggregatorOf(neu.listingId), second.target);
  const a = await revealedOn(olds[2].listingId);
  const b = await revealedOn(neu.listingId);
  assert.equal(await phaseAt(second, b.requestId), 1n, 'the new listing\'s request went to the second aggregator');
  const keeper = w.hunter();
  const mem = newWatchMemory();
  const stepsOf = (look, claimId) => look.sent.filter((x) => x.claimId === claimId).map((x) => x.step);

  await w.mine(2);
  let look = await keeper.keepWatchOnce(mem);
  assert.deepEqual([stepsOf(look, a.claimId), stepsOf(look, b.claimId)], [['drawJury'], ['drawJury']]);
  assert.deepEqual([await phaseAt(first, a.requestId), await phaseAt(second, b.requestId)], [3n, 3n]);

  await (await first.scriptCommits(a.requestId, 5)).wait();
  await (await second.scriptCommits(b.requestId, 5)).wait();
  const ends = [(await first.getRoundInfo(a.requestId)).windowEnd, (await second.getRoundInfo(b.requestId)).windowEnd];
  await w.increase((ends[0] > ends[1] ? ends[0] : ends[1]) - (await w.chainNow()) + 1n);
  look = await keeper.keepWatchOnce(mem);
  assert.deepEqual([stepsOf(look, a.claimId), stepsOf(look, b.claimId)], [['closeCommits'], ['closeCommits']]);
  assert.deepEqual([await phaseAt(first, a.requestId), await phaseAt(second, b.requestId)], [4n, 4n]);

  await w.mine(2);
  look = await keeper.keepWatchOnce(mem);
  assert.deepEqual([stepsOf(look, a.claimId), stepsOf(look, b.claimId)], [['promote'], ['promote']]);
  const { hunter } = await w.hunter().status({ claimDir: a.dir });
  const [atFirst, atSecond] = [await first.ethOwed(hunter), await second.ethOwed(hunter)];
  assert.ok(atFirst > 0n && atSecond > 0n, 'a reward at each aggregator');
  assert.equal(look.rewardsWei, atFirst + atSecond, 'the look says their sum');

  // each is collected at its own: no listing is the one new listings take, --listing the old listing's
  const r2 = await w.hunter().keep('withdraw-rewards');
  assert.deepEqual([r2.amountWei, r2.aggregator], [atSecond, second.target]);
  const r1 = await w.hunter().keep('withdraw-rewards', { listingId: olds[2].listingId });
  assert.deepEqual([r1.amountWei, r1.aggregator], [atFirst, first.target]);
});

test('a listing that does not exist has no aggregator: refused, not answered with the current one', async () => {
  await assert.rejects(w.hunter().keep('withdraw-rewards', { listingId: 999999n }), (err) => err.code === 'CONTRACT_REFUSED');
});

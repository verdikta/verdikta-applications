/**
 * The round keeper (utils/roundKeeper.js): sends the step the escrow lens's nextAction names, after
 * simulating it, to the right contract; never resends while a tx may be in flight; finalizes only results
 * that do not pass, after a wait; withdraws its own rewards. Contracts are stubs.
 */
const { RoundKeeper, IN_FLIGHT_MS, MAX_SENDS_PER_STEP, FINALIZE_AFTER_MS } = require('../utils/roundKeeper');
const classPresets = require('../../shared/classPresets');

const quiet = { info() {}, warn() {}, debug() {} };
const AGG_ID = '0x' + '00'.repeat(31) + '07';

function stubContract(name, calls, { failEstimate = false } = {}) {
  const fn = (method) => {
    const f = async (...args) => { calls.push({ name, method, args: args.slice(0, -1), opts: args[args.length - 1] }); return { hash: `0x${name}-${method}` }; };
    f.estimateGas = async () => { if (failEstimate) throw new Error('execution reverted: TooEarly'); return 100_000n; };
    return f;
  };
  return new Proxy({}, { get: (_, prop) => (prop === 'then' ? undefined : prop === 'connect' ? () => stubContract(name, calls, { failEstimate }) : fn(prop)) });
}

function makeKeeper({ failEstimate = false, owed = 0n } = {}) {
  const calls = [];
  let t = 1_000_000;
  const escrow = stubContract('escrow', calls, { failEstimate });
  const agg = stubContract('aggregator', calls, { failEstimate });
  agg.ethOwed = async () => owed;
  const cs = {
    contract: escrow,
    provider: { getBalance: async () => 10n ** 18n },
    getAggregator: async () => agg,
    getAggregatorAddress: async () => '0xagg',
    getAggregatorAt: () => ({ ethOwed: async () => owed, connect: () => ({ withdrawEth: async () => { calls.push({ name: 'aggregator', method: 'withdrawEth' }); return { hash: '0xw' }; } }) })
  };
  const keeper = new RoundKeeper({ contractService: cs, signer: { getAddress: async () => '0xkeeper' }, logger: quiet, now: () => t });
  return { keeper, calls, advance: (ms) => { t += ms; } };
}

describe('RoundKeeper', () => {
  test('DRAW, CLOSE_FAILED and EXPIRE_RERUN go to the escrow with (bountyId, submissionId)', async () => {
    for (const action of ['DRAW', 'CLOSE_FAILED', 'EXPIRE_RERUN']) {
      const { keeper, calls } = makeKeeper();
      const r = await keeper.tend(5, 2, { nextAction: action, aggId: AGG_ID });
      expect(r.sent).toBe(true);
      expect(calls).toHaveLength(1);
      expect(calls[0].name).toBe('escrow');
      expect(calls[0].args).toEqual([5, 2]);
      expect(calls[0].opts.gasLimit).toBe(125_000n);   // estimate + 25%
    }
  });

  test('CLOSE_COMMITS and PROMOTE go to the escrow\'s aggregator with the round id', async () => {
    for (const [action, method] of [['CLOSE_COMMITS', 'closeCommits'], ['PROMOTE', 'promote']]) {
      const { keeper, calls } = makeKeeper();
      await keeper.tend(5, 2, { nextAction: action, aggId: AGG_ID });
      expect(calls[0]).toMatchObject({ name: 'aggregator', method, args: [AGG_ID] });
    }
  });

  test('leaves waits and resolved states alone', async () => {
    const { keeper, calls } = makeKeeper();
    for (const action of ['AWAIT_ORACLE', 'AWAIT_EARLIER', 'RERUN', 'DONE', undefined]) {
      expect((await keeper.tend(1, 0, { nextAction: action })).sent).toBe(false);
    }
    expect(calls).toHaveLength(0);
  });

  // Review 2026-12-01: an unfinalized result holds one of the bounty's 64 slots, and a hunter whose
  // round failed has no reason to pay for the finalize.
  test('FINALIZE: a pass is never sent, however long it waits', async () => {
    const { keeper, calls, advance } = makeKeeper();
    const state = { nextAction: 'FINALIZE', hasResult: true, outcome: 'pass', aggId: AGG_ID };
    expect(await keeper.tend(1, 0, state)).toMatchObject({ sent: false, reason: 'finalize_left_to_hunter' });
    advance(10 * FINALIZE_AFTER_MS);
    expect(await keeper.tend(1, 0, state)).toMatchObject({ sent: false, reason: 'finalize_left_to_hunter' });
    // nor a state the keeper cannot read as a failure
    expect((await keeper.tend(1, 0, { nextAction: 'FINALIZE', aggId: AGG_ID })).reason).toBe('finalize_left_to_hunter');
    expect((await keeper.tend(1, 0, { nextAction: 'FINALIZE', hasResult: true, outcome: 'unknown', aggId: AGG_ID })).reason).toBe('finalize_left_to_hunter');
    expect(calls).toHaveLength(0);
  });

  test('FINALIZE: a result that does not pass is finalized once it has waited, with the resolve gas floor', async () => {
    for (const outcome of ['hard_fail', 'soft_fail', 'no_result']) {
      const { keeper, calls, advance } = makeKeeper();
      const state = { nextAction: 'FINALIZE', hasResult: true, outcome, aggId: AGG_ID };
      expect(await keeper.tend(5, 2, state)).toMatchObject({ sent: false, reason: 'finalize_wait' });   // first seen now
      advance(FINALIZE_AFTER_MS - 1);
      expect(await keeper.tend(5, 2, state)).toMatchObject({ sent: false, reason: 'finalize_wait' });
      advance(1);
      expect(await keeper.tend(5, 2, state)).toMatchObject({ sent: true, action: 'FINALIZE' });
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ name: 'escrow', method: 'finalizeSubmission', args: [5, 2] });
      expect(calls[0].opts.gasLimit).toBe(300_000n);                 // the stub estimates 100k: the floor applies
      expect((await keeper.tend(5, 2, state)).reason).toBe('in_flight');
    }
  });

  test('FINALIZE: the wait is per round (a re-run starts it again) and can be configured', async () => {
    const { keeper, calls, advance } = makeKeeper();
    const first = { nextAction: 'FINALIZE', hasResult: true, outcome: 'soft_fail', aggId: AGG_ID };
    await keeper.tend(1, 0, first);
    advance(FINALIZE_AFTER_MS);
    const rerun = { ...first, aggId: '0x' + '00'.repeat(31) + '08' };
    expect((await keeper.tend(1, 0, rerun)).reason).toBe('finalize_wait');       // the new round's result was first seen now
    expect((await keeper.tend(1, 0, first)).sent).toBe(true);
    expect(calls).toHaveLength(1);

    const calls2 = [];
    const quick = new RoundKeeper({ contractService: { contract: stubContract('escrow', calls2) }, signer: { getAddress: async () => '0xkeeper' }, logger: quiet, now: () => 0, finalizeAfterMs: 0 });
    await quick.tend(1, 0, first);
    expect((await quick.tend(1, 0, first)).sent).toBe(true);
  });

  test('does not send a step whose simulation fails', async () => {
    const { keeper, calls } = makeKeeper({ failEstimate: true });
    const r = await keeper.tend(1, 0, { nextAction: 'DRAW', aggId: AGG_ID });
    expect(r).toMatchObject({ sent: false, reason: 'simulation_failed' });
    expect(calls).toHaveLength(0);
  });

  test('does not resend the same step while it may be in flight, then retries', async () => {
    const { keeper, calls, advance } = makeKeeper();
    await keeper.tend(1, 0, { nextAction: 'PROMOTE', aggId: AGG_ID });
    expect((await keeper.tend(1, 0, { nextAction: 'PROMOTE', aggId: AGG_ID })).reason).toBe('in_flight');
    advance(IN_FLIGHT_MS + 1);
    keeper.prune();
    expect((await keeper.tend(1, 0, { nextAction: 'PROMOTE', aggId: AGG_ID })).sent).toBe(true);
    expect(calls).toHaveLength(2);
  });

  // tend is called by the sync's hot poll and by the keeper's own loop (SyncService.keeperTick)
  test('two callers at once send a step once', async () => {
    const { keeper, calls } = makeKeeper();
    const [a, b] = await Promise.all([
      keeper.tend(1, 0, { nextAction: 'DRAW', phase: 1 }),
      keeper.tend(1, 0, { nextAction: 'DRAW', phase: 1 }),
    ]);
    expect([a.sent, b.sent].sort()).toEqual([false, true]);
    expect([a.reason, b.reason]).toContain('in_flight');
    expect(calls.filter((c) => c.method === 'drawJury' && c.kind !== 'estimate')).toHaveLength(1);
  });

  test('withdraws its own rewards from the aggregator when it owes them', async () => {
    const owing = makeKeeper({ owed: 5n });
    expect(await owing.keeper.withdrawRewards()).toHaveLength(1);
    const none = makeKeeper({ owed: 0n });
    expect(await none.keeper.withdrawRewards()).toHaveLength(0);
  });
});

describe('shared/classPresets', () => {
  test('presets follow item 15: a valid jury, R <= Q <= N, Jumbo alone has beacons, offers ascend', () => {
    let last = -1;
    for (const c of classPresets.CLASS_PRESETS) {
      const { K, M, N, P, timeout } = c.jury;
      // the escrow's createBounty rule, and the aggregator's default limits (maxJury 50, T+ 155 < timeout <= 3600)
      expect(P >= 2 && P <= N && N <= M && M <= K && N <= 40).toBe(true);
      expect(K).toBeLessThanOrEqual(50);
      expect(timeout > 155 && timeout <= 3600).toBe(true);
      expect(c.forfeitLine).toBeLessThanOrEqual(c.quota);
      expect(c.quota).toBeLessThanOrEqual(N);
      expect(c.withBeacons).toBe(c.key === 'jumbo');
      expect(c.offeredUpToUsd).toBeGreaterThan(last);
      last = c.offeredUpToUsd;
    }
  });

  test('presetForBounty picks the smallest class offered for the amount', () => {
    expect(classPresets.presetForBounty(20).key).toBe('bondless-small');
    expect(classPresets.presetForBounty(100).key).toBe('small');
    expect(classPresets.presetForBounty(500).key).toBe('medium');
    expect(classPresets.presetForBounty(5000).key).toBe('large');
    expect(classPresets.presetForBounty(1e6).key).toBe('jumbo');
  });

  test('toBountyParams converts USD at the given price and takes overrides', () => {
    const p = classPresets.toBountyParams('medium', 2500);
    expect(p).toMatchObject({ jury: { K: 8, M: 5, N: 4, P: 3, timeout: 900 }, quota: 3, forfeitLine: 2, withBeacons: false });
    // a copy: the preset's own jury stays frozen and unchanged
    p.jury.K = 9;
    expect(classPresets.presetByKey('medium').jury.K).toBe(8);
    expect(classPresets.toBountyParams('medium', 2500, { jury: { K: 9, M: 6, N: 5, P: 3, timeout: 1000 } }).jury).toEqual({ K: 9, M: 6, N: 5, P: 3, timeout: 1000 });
    expect(p.bond).toBe((10n ** 18n / 50n).toString());           // $50 at $2,500 = 0.02 ETH
    expect(p.minOracleFee).toBe((10n ** 14n).toString());          // $0.25 at $2,500 = 0.0001 ETH
    expect(classPresets.toBountyParams('medium', 2500, { bond: 0n }).bond).toBe('0');
    expect(() => classPresets.toBountyParams('nope', 2500)).toThrow(/unknown bounty class/);
    expect(() => classPresets.usdToWei(1, 0)).toThrow(/ethUsd/);
  });

  test('minAttemptCostWei is K x floor, plus 2 beacon values for Jumbo', () => {
    expect(classPresets.minAttemptCostWei('medium', 10n)).toBe(80n);
    expect(classPresets.minAttemptCostWei('jumbo', 10n)).toBe(520n);
  });
});

describe('GET /api/classes/presets', () => {
  jest.doMock('../utils/ethPrice', () => ({ getEthPriceUsd: async () => ({ usd: 2500 }) }));
  const express = require('express');
  const request = require('supertest');
  const app = express();
  app.use(require('../routes/classRoutes'));

  test('lists the presets with wei values and suggests a class for ?usd=', async () => {
    const res = await request(app).get('/api/classes/presets?usd=500');
    expect(res.status).toBe(200);
    expect(res.body.classes.map((c) => c.key)).toEqual(classPresets.CLASS_PRESETS.map((c) => c.key));
    expect(res.body.suggested).toBe('medium');
    expect(res.body.classes.find((c) => c.key === 'medium').wei.bond).toBe((10n ** 18n / 50n).toString());
    expect(res.body.classes.find((c) => c.key === 'jumbo').jury).toEqual({ K: 50, M: 38, N: 27, P: 17, timeout: 900 });
    expect(res.body).toMatchObject({ maxRounds: 6, rerunWindowSeconds: 7200, ethUsd: 2500 });
  });
});

describe('RoundKeeper gas near the per-transaction cap', () => {
  test('clamps estimate + margin to the cap, and simulates at the cap when estimateGas fails', async () => {
    const calls = [];
    let estimateFails = false;
    const mk = () => new Proxy({}, { get: (_, prop) => {
      if (prop === 'then') return undefined;
      if (prop === 'connect') return () => mk();
      const f = async (...a) => { calls.push({ method: prop, opts: a[a.length - 1] }); return { hash: '0x1' }; };
      f.estimateGas = async () => { if (estimateFails) throw new Error('gas required exceeds allowance'); return 13_500_000n; };
      f.staticCall = async () => true;
      return f;
    } });
    const cs = { contract: mk(), getAggregator: async () => mk() };
    const keeper = new RoundKeeper({ contractService: cs, signer: { getAddress: async () => '0xk' }, logger: quiet });
    await keeper.tend(1, 0, { nextAction: 'DRAW' });
    expect(calls[0].opts.gasLimit).toBe(16_500_000n);
    estimateFails = true;
    await keeper.tend(2, 0, { nextAction: 'DRAW' });
    expect(calls[1].opts.gasLimit).toBe(16_500_000n);
  });

  test('a step that simulates but never moves the round is not resent forever (gas griefing)', async () => {
    const { keeper, calls, advance } = makeKeeper();
    for (let i = 0; i < 50; i++) {               // 50 in-flight windows, ~75 minutes, nextAction stuck on DRAW
      await keeper.tend(9, 0, { nextAction: 'DRAW', aggId: AGG_ID });
      advance(IN_FLIGHT_MS + 1);
      keeper.prune();
    }
    expect(calls).toHaveLength(MAX_SENDS_PER_STEP);
    expect((await keeper.tend(9, 0, { nextAction: 'DRAW', aggId: AGG_ID })).reason).toBe('send_cap_reached');
    // A new round (re-run: new aggId) of the same submission is tended again.
    expect((await keeper.tend(9, 0, { nextAction: 'DRAW', aggId: '0x' + '00'.repeat(31) + '08' })).sent).toBe(true);
  });
});


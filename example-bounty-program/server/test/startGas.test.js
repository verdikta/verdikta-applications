// startPreparedSubmission's gas limit is a live estimate, not a constant: a start judges every
// sibling round in flight, so a crowded bounty costs far more than the 6M the server used to hand out.
const { ContractService, START_GAS_LIMIT, START_GAS_HEADROOM, TX_GAS_CAP } = require('../utils/contractService');

const ADDR = '0x' + '11'.repeat(20);
const HUNTER = '0x' + '22'.repeat(20);
const svc = (estimateGas) => Object.assign(Object.create(ContractService.prototype), { contractAddress: ADDR, provider: { estimateGas } });

describe('estimateStartGas', () => {
  test('a cheap start gets the floor', async () => {
    const seen = [];
    const r = await svc(async (tx) => { seen.push(tx); return 900_000n; }).estimateStartGas({ data: '0xabcd', value: 123n, from: HUNTER });
    expect(r).toEqual({ gasLimit: START_GAS_LIMIT.toString(), estimatedGas: '900000', source: 'estimate' });
    expect(seen[0]).toEqual({ to: ADDR, data: '0xabcd', value: 123n, from: HUNTER });   // the sender and the value the call needs
  });

  test('a crowded bounty gets its estimate plus 25% plus the absolute headroom, above the old fixed 6M', async () => {
    const r = await svc(async () => 8_000_000n).estimateStartGas({ data: '0xabcd', value: 1n, from: HUNTER });
    expect(r.gasLimit).toBe((10_000_000n + START_GAS_HEADROOM).toString());
    expect(BigInt(r.gasLimit) > 6_000_000n).toBe(true);
  });

  // review 2026-12-09: 25% of a mid-sized estimate is less than what the start costs if two of the
  // requester's rounds fall due (settled first: 3.35M) and a few siblings get a result (160k each)
  // between the estimate and the block.
  test('the headroom covers two due rounds settling first and four sibling results', async () => {
    expect(START_GAS_HEADROOM).toBe(3_350_000n + 4n * 160_000n);
    const estimate = 5_000_000n;
    const r = await svc(async () => estimate).estimateStartGas({ data: '0xabcd', value: 1n, from: HUNTER });
    expect(r.gasLimit).toBe('10240000');                                   // 6.25M + 3.99M
    expect(BigInt(r.gasLimit) >= estimate + 3_350_000n + 4n * 160_000n).toBe(true);
    // with 25% alone it was 6.25M: under what the same start costs after two rounds fall due
    expect((estimate * 125n) / 100n < estimate + 3_350_000n).toBe(true);
    // and the resolve calls, which settle nothing first, keep the plain margin
    const resolve = await svc(async () => estimate).estimateResolveGas({ data: '0xabcd' });
    expect(resolve.gasLimit).toBe('6250000');
  });

  test('the margin never passes the per-transaction cap', async () => {
    const r = await svc(async () => 15_000_000n).estimateStartGas({ data: '0xabcd', value: 1n, from: HUNTER });
    expect(r.gasLimit).toBe(TX_GAS_CAP.toString());
  });

  test('a start the node cannot estimate gets the cap and says why', async () => {
    const r = await svc(async () => { throw Object.assign(new Error('execution reverted'), { reason: 'creator window open' }); })
      .estimateStartGas({ data: '0xabcd', value: 1n, from: HUNTER });
    expect(r).toEqual({ gasLimit: TX_GAS_CAP.toString(), estimatedGas: null, source: 'fallback', reason: 'creator window open' });
  });
});

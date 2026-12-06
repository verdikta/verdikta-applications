// startPreparedSubmission's gas limit is a live estimate, not a constant: a start judges every
// sibling round in flight, so a crowded bounty costs far more than the 6M the server used to hand out.
const { ContractService, START_GAS_LIMIT, TX_GAS_CAP } = require('../utils/contractService');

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

  test('a crowded bounty gets its estimate plus 25%, above the old fixed 6M', async () => {
    const r = await svc(async () => 10_000_000n).estimateStartGas({ data: '0xabcd', value: 1n, from: HUNTER });
    expect(r.gasLimit).toBe('12500000');
    expect(BigInt(r.gasLimit) > 6_000_000n).toBe(true);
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

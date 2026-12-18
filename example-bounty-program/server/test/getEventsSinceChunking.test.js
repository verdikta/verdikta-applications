/**
 * getEventsSince must split long ranges under the RPC's 10,000-block eth_getLogs cap.
 * Before the fix it sent one call for the whole gap, so once the sync fell more
 * than 10K blocks behind (Base Sepolia: ~33 min of 0.2 s blocks) every cycle failed
 * with "range N exceeds limit of 10000" and the gap only grew.
 */

const { ethers } = require('ethers');
const { ContractService, BOUNTY_ESCROW_ABI, isRangeTooWide } = require('../utils/contractService');

const ADDRESS = '0x' + '11'.repeat(20);
const iface = new ethers.Interface(BOUNTY_ESCROW_ABI);
const closed = iface.getEvent('BountyClosed');

function closedLog(bountyId, blockNumber) {
  const encoded = iface.encodeEventLog(closed, closed.inputs.map((i) => {
    if (i.name === 'bountyId') return bountyId;
    if (i.type === 'address') return ADDRESS;
    return 0;
  }));
  return { ...encoded, blockNumber, transactionHash: '0x' + String(bountyId).padStart(64, '0') };
}

function serviceWith(getLogs) {
  const svc = new ContractService('http://127.0.0.1:1', ADDRESS);
  svc.provider = { getLogs };
  return svc;
}

describe('ContractService.getEventsSince', () => {
  test('splits a long range into calls of at most 10,000 blocks, in order', async () => {
    const calls = [];
    const getLogs = jest.fn(async (f) => {
      calls.push(f);
      if (f.toBlock - f.fromBlock + 1 > 10_000) throw new Error('range exceeds limit of 10000');
      // One event at the start of each chunk.
      return [closedLog(calls.length, f.fromBlock)];
    });
    const from = 54_121_256;
    const to = from + 957_166; // the stuck testnet gap
    const events = await serviceWith(getLogs).getEventsSince(from, to);

    expect(calls).toHaveLength(Math.ceil((to - from + 1) / 10_000));
    expect(calls[0].fromBlock).toBe(from);
    expect(calls[calls.length - 1].toBlock).toBe(to);
    for (let i = 1; i < calls.length; i++) expect(calls[i].fromBlock).toBe(calls[i - 1].toBlock + 1);
    expect(calls.every((c) => c.address === ADDRESS)).toBe(true);

    expect(events).toHaveLength(calls.length);
    expect(events[0]).toMatchObject({ name: 'BountyClosed', blockNumber: from });
    expect(events.map((e) => e.blockNumber)).toEqual(calls.map((c) => c.fromBlock));
  });

  test('a range within the cap is still one call', async () => {
    const getLogs = jest.fn(async () => []);
    await serviceWith(getLogs).getEventsSince(100, 10_099);
    expect(getLogs).toHaveBeenCalledTimes(1);
    expect(getLogs).toHaveBeenCalledWith({ address: ADDRESS, fromBlock: 100, toBlock: 10_099 });
  });

  test('an empty range makes no call', async () => {
    const getLogs = jest.fn(async () => []);
    expect(await serviceWith(getLogs).getEventsSince(200, 199)).toEqual([]);
    expect(getLogs).not.toHaveBeenCalled();
  });
  // Review 2026-12-01: sepolia.base.org answered any range over 200 blocks with -32614. The chunk
  // was fixed at 10,000, so a sync more than 200 blocks (40 s) behind failed every cycle for good.
  test('a provider with a smaller cap: the range shrinks to what it names, and the sync catches up', async () => {
    const calls = [];
    const getLogs = jest.fn(async (f) => {
      calls.push(f);
      if (f.toBlock - f.fromBlock + 1 > 200) {
        const e = new Error('could not coalesce error');
        e.error = { code: -32614, message: 'eth_getLogs is limited to a 200 range' };
        throw e;
      }
      return [closedLog(calls.length, f.fromBlock)];
    });
    const svc = serviceWith(getLogs);
    const events = await svc.getEventsSince(1000, 1000 + 1204);
    const ok = calls.filter((c) => c.toBlock - c.fromBlock + 1 <= 200);
    expect(calls.length - ok.length).toBe(1);                       // one refusal, then the named size
    expect(ok[0].fromBlock).toBe(1000);
    expect(ok[ok.length - 1].toBlock).toBe(2204);
    for (let i = 1; i < ok.length; i++) expect(ok[i].fromBlock).toBe(ok[i - 1].toBlock + 1);
    expect(events).toHaveLength(ok.length);
    // the smaller size is kept: the next call does not probe 10,000 again
    getLogs.mockClear();
    await svc.getEventsSince(3000, 3399);
    expect(getLogs).toHaveBeenCalledTimes(2);
  });

  test('a provider that names no size: the range halves until it is accepted', async () => {
    const getLogs = jest.fn(async (f) => {
      if (f.toBlock - f.fromBlock + 1 > 700) throw new Error('query exceeds max block range');
      return [];
    });
    const svc = serviceWith(getLogs);
    await svc.getEventsSince(0, 9_999);
    expect(svc._logChunk).toBe(625);                                // 10,000 -> 5,000 -> 2,500 -> 1,250 -> 625
    const sent = getLogs.mock.calls.map(([f]) => f).filter((f) => f.toBlock - f.fromBlock + 1 <= 700);
    expect(sent[0].fromBlock).toBe(0);
    expect(sent[sent.length - 1].toBlock).toBe(9_999);
  });

  test('any other error is thrown as before, and so is a refused one-block range', async () => {
    await expect(serviceWith(jest.fn(async () => { throw new Error('boom'); })).getEventsSince(1, 50)).rejects.toThrow('boom');
    const always = jest.fn(async () => { throw new Error('eth_getLogs is limited to a 0 range'); });
    await expect(serviceWith(always).getEventsSince(7, 7)).rejects.toThrow(/limited to/);
    expect(isRangeTooWide(new Error('range 957167 exceeds limit of 10000'))).toBe(10000);
    expect(isRangeTooWide(new Error('eth_getLogs is limited to a 200 range'))).toBe(200);
    expect(isRangeTooWide(new Error('query returned more than 10000 results'))).toBe(true);
    expect(isRangeTooWide(new Error('429 Too Many Requests'))).toBe(false);
    expect(isRangeTooWide(new Error('execution reverted'))).toBe(false);
  });
});

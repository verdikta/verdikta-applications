/**
 * DELETE /api/jobs/:jobId/submissions/:submissionId removes a Prepared submission only for the
 * hunter on its record, proven by a signed message bound to that submission, chain and escrow.
 * Everything else is refused and leaves jobs.json as it was.
 *
 * Runs the real router on a local server over an in-memory jobs.json; wallets are generated here.
 */
const mockEscrow = '0xabcdef1111111111111111111111111111111111';
const mockOldEscrow = '0x2222222222222222222222222222222222222222';
let mockStorageData = { jobs: [], nextId: 0 };
let mockOnRead = null;
jest.mock('fs', () => {
  const actual = jest.requireActual('fs');
  return { ...actual, promises: { ...actual.promises,
    mkdir: jest.fn().mockResolvedValue(undefined), access: jest.fn().mockResolvedValue(undefined),
    readFile: jest.fn().mockImplementation(async () => { const s = JSON.stringify(mockStorageData); mockOnRead?.(); return s; }),
    writeFile: jest.fn().mockImplementation(async (_p, data) => { mockStorageData = JSON.parse(data); }),
    rename: jest.fn().mockResolvedValue(undefined) } };
});
jest.mock('../config', () => ({ config: { network: 'base-sepolia', bountyEscrowAddress: mockEscrow, chainId: 84532, rpcUrl: 'http://127.0.0.1:1' } }));
// The smart-wallet check is the only chain read: answer it here, for one contract wallet.
const mockGetCode = jest.fn();
const mockCall = jest.fn();
jest.mock('ethers', () => {
  const actual = jest.requireActual('ethers');
  class FakeProvider {
    constructor() { this.provider = this; }
    getCode(a) { return mockGetCode(a); }
    call(tx) { return mockCall(tx); }
    async resolveName(n) { return n; }
  }
  return { ...actual, ethers: { ...actual.ethers, JsonRpcProvider: FakeProvider } };
});

const express = require('express');
const request = require('supertest');
const { ethers } = require('ethers');
const jobRoutes = require('../routes/jobRoutes');
const jobStorage = require('../utils/jobStorage');
const { buildCancelSubmissionMessage, buildPublicSubmissionsMessage } = require('../utils/messageAuth');

const CONTRACT_WALLET = '0xA3b423861e6D6501a05e87d1f500fFff2402f7B1';
const hunter = ethers.Wallet.createRandom();
const other = ethers.Wallet.createRandom();

const app = express();
app.use(express.json());
app.use('/api/jobs', jobRoutes);

const sub = (submissionId, over = {}) => ({ submissionId, hunter: hunter.address, hunterCid: 'QmWork', status: 'Prepared', onChainStatus: 'Prepared', ...over });
const job = (jobId, submissions, over = {}) => ({ jobId, title: 'T', creator: other.address, bountyAmount: 0.01, status: 'OPEN', createdAt: 1789000000,
  submissionCount: submissions.length, submissions, contractAddress: mockEscrow, onChain: true, syncedFromBlockchain: true, ...over });
const text = (over = {}) => buildCancelSubmissionMessage({ bountyId: 7, submissionId: 0, chainId: 84532, escrow: mockEscrow, ...over });
const proof = async (message = text(), wallet = hunter) => ({ message, signature: await wallet.signMessage(message) });
const cancel = (body, path = '/api/jobs/7/submissions/0') => {
  const r = request(app).delete(path);
  return body === undefined ? r : r.send(body);
};
const ago = (ms) => new Date(Date.now() - ms).toISOString();

let before;
const unchanged = () => expect(mockStorageData).toEqual(before);

beforeEach(() => {
  mockStorageData = { jobs: [job(7, [sub(0), sub(1)]), job(8, [sub(0)])], nextId: 9 };
  before = JSON.parse(JSON.stringify(mockStorageData));
  mockOnRead = null;
  mockGetCode.mockReset().mockResolvedValue('0x');
  mockCall.mockReset().mockRejectedValue(new Error('no call expected'));
});

describe('the hunter', () => {
  test('cancels with a signature, and only that submission goes', async () => {
    const res = await cancel(await proof());
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(mockStorageData.jobs[0].submissions.map((s) => s.submissionId)).toEqual([1]);
    expect(mockStorageData.jobs[0].submissionCount).toBe(1);
    expect(mockStorageData.jobs[1]).toEqual(before.jobs[1]);
    expect(mockGetCode).not.toHaveBeenCalled();
  });

  test('can sign the message a 401 carries', async () => {
    const refused = await cancel();
    expect(refused.status).toBe(401);
    expect(refused.body.hunter).toBe(hunter.address);
    unchanged();
    expect((await cancel(await proof(refused.body.signPayload.message))).status).toBe(200);
  });

  test('is matched whatever the letter case of the stored address and the escrow', async () => {
    mockStorageData.jobs[0].submissions[0].hunter = hunter.address.toLowerCase();
    expect((await cancel(await proof(text({ escrow: mockEscrow.toUpperCase().replace('0X', '0x') })))).status).toBe(200);
  });

  test('with a smart wallet is checked through EIP-1271', async () => {
    mockStorageData.jobs[0].submissions[0].hunter = CONTRACT_WALLET;
    mockGetCode.mockResolvedValue('0x6080');
    mockCall.mockResolvedValue(ethers.zeroPadBytes('0x1626ba7e', 32));
    const res = await cancel({ message: text(), signature: '0x' + 'ab'.repeat(120) });
    expect(res.status).toBe(200);
    expect(mockCall).toHaveBeenCalledTimes(1);
    expect(mockCall.mock.calls[0][0].to.toLowerCase()).toBe(CONTRACT_WALLET.toLowerCase());
    expect(mockStorageData.jobs[0].submissions).toHaveLength(1);
  });

  test('cannot cancel a submission that was started', async () => {
    mockStorageData.jobs[0].submissions[0].status = 'PENDING_EVALUATION';
    before = JSON.parse(JSON.stringify(mockStorageData));
    expect((await cancel(await proof())).status).toBe(400);
    unchanged();
  });
});

describe('refused, record unchanged', () => {
  const cases = {
    'no body': () => undefined,
    'an empty body': () => ({}),
    'a message without a signature': () => ({ message: text() }),
    'a signature without a message': async () => ({ signature: (await proof()).signature }),
    'a message that is not a string': async () => ({ ...(await proof()), message: [text()] }),
    'a signature that is not a string': async () => ({ message: text(), signature: { r: 1 } }),
    'a malformed signature': () => ({ message: text(), signature: '0xdeadbeef' }),
    'another wallet\'s signature': () => proof(text(), other),
    'a proof for another job': () => proof(text({ bountyId: 8 })),
    'a proof for another submission': () => proof(text({ submissionId: 1 })),
    'a proof for another chain': () => proof(text({ chainId: 8453 })),
    'a proof for another escrow': () => proof(text({ escrow: mockOldEscrow })),
    'an expired proof': () => proof(text({ timestamp: ago(6 * 60 * 1000) })),
    'a proof from the future': () => proof(text({ timestamp: ago(-5 * 60 * 1000) })),
    'an unreadable timestamp': () => proof(text({ timestamp: 'soon' })),
    'no timestamp': () => proof(text().split('\n').slice(0, -1).join('\n')),
    'a repeated field': () => proof(text({ submissionId: '1\nSubmission ID: 0' })),
    'extra text': () => proof(`${text()}\nand more`),
    'a signature for another action': () => proof(buildPublicSubmissionsMessage({ bountyId: 7, publicSubmissions: true })),
    'a message changed after signing': async () => ({ message: text(), signature: (await proof(text({ submissionId: 1 }))).signature }),
  };
  test.each(Object.entries(cases))('%s', async (_name, body) => {
    const res = await cancel(await body());
    expect(res.status).toBe(401);
    unchanged();
  });

  test.each([
    ['rejects the signature', async () => ethers.zeroPadBytes('0xffffffff', 32)],
    ['cannot be read', async () => { throw new Error('rpc down'); }],
  ])('a smart wallet that %s', async (_name, impl) => {
    mockStorageData.jobs[0].submissions[0].hunter = CONTRACT_WALLET;
    before = JSON.parse(JSON.stringify(mockStorageData));
    mockGetCode.mockResolvedValue('0x6080');
    mockCall.mockImplementation(impl);
    expect((await cancel(await proof())).status).toBe(401);
    unchanged();
  });

  test.each([[undefined], [null], ['']])('a record whose hunter is %p', async (value) => {
    mockStorageData.jobs[0].submissions[0].hunter = value;
    before = JSON.parse(JSON.stringify(mockStorageData));
    expect((await cancel(await proof())).status).toBe(403);
    unchanged();
  });

  test('a job or submission that does not exist', async () => {
    expect((await cancel(await proof(), '/api/jobs/99/submissions/0')).status).toBe(404);
    expect((await cancel(await proof(), '/api/jobs/7/submissions/9')).status).toBe(404);
    unchanged();
  });
});

describe('the record checked is the record removed', () => {
  test('a hunter that changed between the signature check and the removal is refused', async () => {
    // First read: the route's. Anything after it sees another hunter on the record.
    mockOnRead = () => { mockStorageData.jobs[0].submissions[0].hunter = other.address; };
    const res = await cancel(await proof());
    expect(res.status).toBe(403);
    expect(mockStorageData.jobs[0].submissions).toHaveLength(2);
  });

  test('with the same job id on an earlier escrow, the current escrow\'s record is both', async () => {
    const old = job(7, [sub(0, { hunter: other.address })], { contractAddress: mockOldEscrow });
    mockStorageData.jobs.unshift(old);
    const expected = JSON.parse(JSON.stringify(old));
    expect((await cancel(await proof(text(), other))).status).toBe(401);
    expect((await cancel(await proof())).status).toBe(200);
    expect(mockStorageData.jobs[0]).toEqual(expected);
    expect(mockStorageData.jobs[1].submissions.map((s) => s.submissionId)).toEqual([1]);
  });

  test('a job only an earlier escrow has is cancelled by a message naming that escrow', async () => {
    mockStorageData.jobs[0].contractAddress = mockOldEscrow;
    before = JSON.parse(JSON.stringify(mockStorageData));
    const refused = await cancel(await proof());
    expect(refused.status).toBe(401);
    expect(refused.body.signPayload.message).toContain(`Escrow: ${mockOldEscrow}`);
    unchanged();
    expect((await cancel(await proof(text({ escrow: mockOldEscrow })))).status).toBe(200);
  });

  test('storage itself refuses without the hunter\'s address', async () => {
    await expect(jobStorage.cancelSubmission(7, 0)).rejects.toThrow('Not authorized');
    await expect(jobStorage.cancelSubmission(7, 0, other.address)).rejects.toThrow('Not authorized');
    unchanged();
  });
});

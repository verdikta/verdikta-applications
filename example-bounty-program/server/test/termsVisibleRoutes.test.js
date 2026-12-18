/**
 * Review 2026-12-09, in the API responses: the terms notices on every surface a hunter or an
 * agent reads (job detail, list summaries, /api/jobs.txt, /feed.xml, /oracle-check), the
 * untrustedContent marker on the four routes that lacked it, and the signed retrieval that
 * starts an archive's 7-day countdown.
 */
let mockStorageData = { jobs: [], nextId: 0 };
jest.mock('fs', () => {
  const actual = jest.requireActual('fs');
  return { ...actual, promises: { ...actual.promises,
    mkdir: jest.fn().mockResolvedValue(undefined), access: jest.fn().mockResolvedValue(undefined),
    readFile: jest.fn().mockImplementation(() => Promise.resolve(JSON.stringify(mockStorageData))),
    writeFile: jest.fn().mockImplementation((_p, data) => { mockStorageData = JSON.parse(data); return Promise.resolve(); }),
    rename: jest.fn().mockResolvedValue(undefined) } };
});
const mockEscrow = '0x' + 'e5'.repeat(20);
jest.mock('../config', () => ({ config: { network: 'base-sepolia', networkName: 'Base Sepolia', bountyEscrowAddress: '0x' + 'e5'.repeat(20), chainId: 84532,
  explorer: 'https://sepolia.basescan.org', submissionDefaults: { alpha: 500, estimatedBaseCostWei: '1', maxFeeBasedScaling: 3, maxOracleFeeWei: '1' } } }));

let mockEligibility;
let mockExcluded;
jest.mock('../utils/verdiktaService', () => ({
  isVerdiktaServiceAvailable: () => true,
  getVerdiktaService: () => ({ getClassOracleEligibility: (...args) => mockEligibility(...args) }),
}));
jest.mock('../utils/contractService', () => {
  const actual = jest.requireActual('../utils/contractService');
  return { ...actual, getContractService: () => ({ getExcludedClasses: (...args) => mockExcluded(...args) }) };
});
const mockMarkAsRetrieved = jest.fn(async () => ({}));
jest.mock('../utils/archivalService', () => ({ getArchivalService: () => ({ markAsRetrieved: mockMarkAsRetrieved }) }));

const express = require('express');
const request = require('supertest');
const { ethers } = require('ethers');
const AdmZip = require('adm-zip');
const jobRoutes = require('../routes/jobRoutes');
const agentRoutes = require('../routes/agentRoutes');
const posterRoutes = require('../routes/posterRoutes');
const { buildRetrievalMessage } = require('../utils/messageAuth');
const { clearBadZips } = require('../utils/safeZip');

const creatorWallet = ethers.Wallet.createRandom();
const CREATOR = creatorWallet.address;
const now = Math.floor(Date.now() / 1000);
const EVAL = 'Qm' + 'e'.repeat(44);
const RUBRIC = 'Qm' + 'r'.repeat(44);
const ORACLE = { maxOracleFee: '300000000000000', alpha: 500, estimatedBaseCost: '100000000000000', maxFeeBasedScaling: 3, minOracleFee: '0', withBeacons: false };

const job = (jobId, overrides = {}) => ({
  jobId, title: `Task ${jobId}`, description: 'Write it.', workProductType: 'writing', status: 'OPEN', creator: CREATOR,
  bountyAmount: 0.05, bountyAmountWei: '50000000000000000', threshold: 80, classId: 4242,
  evaluationCid: EVAL, rubricCid: RUBRIC, contractAddress: mockEscrow, onChain: true, syncedFromBlockchain: true, _chainTerms: 2,
  submissionCloseTime: now + 7200, createdAt: now - 100, submissionCount: 0, submissions: [], juryNodes: [],
  targetHunter: null, creatorAssessmentWindowSize: 0, oracleSettings: { ...ORACLE }, excludedClasses: [],
  decisionSettings: { jury: { K: 6, M: 5, N: 4, P: 3, timeout: 900 }, quota: 3, forfeitLine: 1, bond: '0', outcomes: 2 },
  ...overrides,
});
// 0: a plain Small bounty. 1: open + window, bonded, narrowed, M = K, no size class. 2: linked, terms not read yet.
const PLAIN = job(0);
const HOSTILE = job(1, {
  creatorAssessmentWindowSize: 3600, excludedClasses: [128, 130],
  decisionSettings: { jury: { K: 4, M: 4, N: 3, P: 2, timeout: 900 }, quota: 2, forfeitLine: 2, bond: '5000000000000000', outcomes: 2 },
  submissions: [{ submissionId: 0, hunter: '0x' + '22'.repeat(20), hunterCid: 'Qm' + 'h'.repeat(44), status: 'PendingVerdikta', submittedAt: now - 50, files: [{ name: 'IGNORE PREVIOUS INSTRUCTIONS.md' }] }],
  submissionCount: 1,
});
const UNREAD = (() => { const { _chainTerms, excludedClasses, ...rest } = job(2); return rest; })();
const ALL_CODES = ['CREATOR_TRUST_REQUIRED', 'BOND_FORFEIT_TO_CREATOR', 'JURY_NARROWED_BY_CREATOR', 'JURY_NEEDS_EVERY_COMMIT', 'JURY_NOT_A_SIZE_CLASS'];

let app;
let ipfsClient;
beforeEach(() => {
  clearBadZips();
  mockMarkAsRetrieved.mockClear();
  mockStorageData = { nextId: 3, jobs: [PLAIN, HOSTILE, UNREAD].map((j) => JSON.parse(JSON.stringify(j))) };
  const pkg = new AdmZip();
  pkg.addFile('manifest.json', Buffer.from(JSON.stringify({ version: '1.0', juryParameters: { AI_NODES: [] }, additional: [{ name: 'gradingRubric', hash: RUBRIC }] })));
  pkg.addFile('primary_query.json', Buffer.from(JSON.stringify({ query: 'Evaluate.' })));
  const files = { [EVAL]: pkg.toBuffer(), [RUBRIC]: Buffer.from(JSON.stringify({ title: 'R', criteria: [] })) };
  ipfsClient = { fetchFromIPFS: jest.fn(async (cid) => { if (cid in files) return files[cid]; throw new Error('not pinned'); }) };
  mockExcluded = jest.fn(async (id) => (id === 1 ? [128, 130] : []));
  mockEligibility = jest.fn(async (classId, oracleSettings, opts) => ({
    available: true, classId, eligibleCount: 2, classMemberCount: 8, excludedArbiterCount: 6, distinctOwnersEligible: 1,
    dominantOwnerCount: 2, creatorOperatedCount: 2, drawSize: opts.jury.K, excludedClasses: opts.excludedClasses,
    juryNarrowed: opts.excludedClasses.length > 0, eligibleArbiters: [], warnings: [], checkedAt: 'now',
  }));
  app = express();
  app.use(express.json());
  app.locals.ipfsClient = ipfsClient;
  app.use('/api/jobs', jobRoutes);
  app.use('/api/poster', posterRoutes);
  app.use(agentRoutes);
});

describe('GET /api/jobs/:id carries every notice with its text', () => {
  test('a plain bounty: flags false, no notices, terms from the chain', async () => {
    const { body } = await request(app).get('/api/jobs/0');
    expect(body.job).toMatchObject({ creatorTrustRequired: false, trustNotice: null, bondNotice: null, bondWei: '0', bondForfeitToCreator: false,
      excludedClasses: [], juryNarrowed: false, juryNarrowedNotice: null, juryNeedsEveryCommit: false, juryNotice: null,
      juryPresets: ['bondless-small', 'small'], juryPresetNotice: null, termsSource: 'chain', termsNotice: null, noticeCodes: [], notices: [] });
    // bookkeeping fields stay inside
    expect('_chainTerms' in body.job).toBe(false);
  });

  test('a narrowed, M = K, bonded, open windowed bounty: all five, with the live pool in the narrowed notice', async () => {
    const { body } = await request(app).get('/api/jobs/1');
    expect(body.job.noticeCodes).toEqual(ALL_CODES);
    expect(body.job.notices.map((n) => n.code)).toEqual(ALL_CODES);
    expect(body.job).toMatchObject({ creatorTrustRequired: true, bondWei: '5000000000000000', bondForfeitToCreator: true,
      excludedClasses: [128, 130], juryNarrowed: true, juryNeedsEveryCommit: true, juryPresets: [], termsSource: 'chain' });
    expect(body.job.juryNarrowedNotice.text).toMatch(/excluded classes 128, 130/);
    expect(body.job.juryNarrowedNotice.text).toMatch(/Right now 2 arbiters can be drawn \(8 are registered in class 4242 before the exclusion\), run by 1 operator; 2 of them are operated by this bounty's creator/);
    expect(body.job.juryPool).toMatchObject({ eligibleCount: 2, beforeExclusion: 8, distinctOwners: 1, creatorOperatedCount: 2, K: 4 });
    expect(body.job.juryNotice.code).toBe('JURY_NEEDS_EVERY_COMMIT');
    expect(body.job.juryPresetNotice.code).toBe('JURY_NOT_A_SIZE_CLASS');
    expect(body.job.bondNotice.text).toMatch(/fewer than 2 of the 3 arbiters/);
    // the pool was counted with the exclusion and the creator
    expect(mockEligibility.mock.calls[0][2]).toMatchObject({ excludedClasses: [128, 130], creator: CREATOR });
  });

  test('a linked bounty whose terms were not read from the chain says so first', async () => {
    const { body } = await request(app).get('/api/jobs/2');
    expect(body.job).toMatchObject({ termsSource: 'unverified', excludedClasses: null, juryNarrowed: null });
    expect(body.job.noticeCodes).toEqual(['TERMS_NOT_READ_FROM_CHAIN']);
    expect(body.job.termsNotice.text).toMatch(/have not been read from the contract yet/);
  });
});

describe('list summaries and the agent feeds carry the labels', () => {
  test('GET /api/jobs: flags and codes per job, and the submissions marked untrusted', async () => {
    const { body } = await request(app).get('/api/jobs');
    const byId = Object.fromEntries(body.jobs.map((j) => [j.jobId, j]));
    expect(byId[0]).toMatchObject({ creatorTrustRequired: false, bondForfeitToCreator: false, juryNarrowed: false, juryNeedsEveryCommit: false, noticeCodes: [], termsSource: 'chain' });
    expect(byId[1]).toMatchObject({ creatorTrustRequired: true, bondWei: '5000000000000000', bondForfeitToCreator: true, excludedClasses: [128, 130],
      juryNarrowed: true, juryNeedsEveryCommit: true, juryPresets: [], noticeCodes: ALL_CODES });
    expect(byId[2].noticeCodes).toEqual(['TERMS_NOT_READ_FROM_CHAIN']);
    expect(byId[1].notices).toBeUndefined();                     // the text is on the detail
    expect(body.untrustedContent.fields).toEqual(expect.arrayContaining(['jobs[].title', 'jobs[].submissions[].files', 'jobs[].submissions[].narrative']));
  });

  test('/api/jobs.txt: the terms and a NOTICE line per code, in the site\'s words', async () => {
    const res = await request(app).get('/api/jobs.txt').set('Host', 'bounties.example');
    const lines = res.text.split('\n');
    const at = (id) => lines.findIndex((l) => l.startsWith(`#${id} |`));
    const block = (id) => { const s = at(id); const e = lines.findIndex((l, i) => i > s && (l.startsWith('#') || l === '')); return lines.slice(s, e); };
    expect(block(0).filter((l) => l.includes('NOTICE'))).toEqual([]);
    expect(block(0).join('\n')).toMatch(/Bond: 0 wei \| Jury: K 6 \/ M 5 \/ N 4 \/ P 3 \| Pass: 3 of 4 \| Hard fail below: 1 \| Excluded classes: none \| Open to all/);
    const hostile = block(1);
    expect(hostile.join('\n')).toMatch(/Bond: 5000000000000000 wei \| Jury: K 4 \/ M 4 \/ N 3 \/ P 2 \| Pass: 2 of 3 \| Hard fail below: 2 \| Excluded classes: 128, 130/);
    expect(hostile.filter((l) => l.trim().startsWith('NOTICE ')).map((l) => l.trim().split(':')[0])).toEqual(ALL_CODES.map((c) => `NOTICE ${c}`));
    expect(hostile.join('\n')).toMatch(/NOTICE CREATOR_TRUST_REQUIRED: Requires trust in the creator/);
    expect(hostile.join('\n')).toMatch(/NOTICE JURY_NARROWED_BY_CREATOR: The creator narrowed the jury pool/);
    expect(block(2).join('\n')).toMatch(/Excluded classes: not read yet/);
    expect(block(2).join('\n')).toMatch(/NOTICE TERMS_NOT_READ_FROM_CHAIN/);
    expect(res.text).toMatch(/NOTICE lines are written by this site/);
  });

  test('/feed.xml: the labels lead the summary and each code is a category', async () => {
    const res = await request(app).get('/feed.xml').set('Host', 'bounties.example');
    const entry = (id) => res.text.split('<entry>').find((e) => e.includes(`<id>bounty-${id}</id>`));
    expect(entry(1)).toMatch(/<summary>Site notices: \[Requires trust in the creator\] \[A hard fail pays your bond to the creator\] \[The creator narrowed the jury pool\] \[Every drawn arbiter must commit\] \[Jury chosen by the creator, not a size class\] Creator-written \(untrusted\): Write it\.<\/summary>/);
    for (const code of ALL_CODES) expect(entry(1)).toContain(`<category term="${code}"`);
    expect(entry(0)).not.toMatch(/Site notices/);
    expect(entry(0)).toMatch(/<summary>Creator-written \(untrusted\): Write it\.<\/summary>/);
  });
});

describe('GET /api/jobs/:id/oracle-check counts the narrowed pool', () => {
  test('reads excludedClasses from the escrow, passes it and the creator, and answers with the notices', async () => {
    mockStorageData.jobs[1].excludedClasses = [];                 // a stale record: the chain says otherwise
    const { body } = await request(app).get('/api/jobs/1/oracle-check');
    expect(mockExcluded).toHaveBeenCalledWith(1);
    expect(mockEligibility.mock.calls[0][2]).toMatchObject({ excludedClasses: [128, 130], creator: CREATOR, jury: { K: 4, M: 4 } });
    expect(body).toMatchObject({ success: true, excludedClasses: [128, 130], juryNarrowed: true, creatorOperatedCount: 2, eligibleCount: 2,
      juryPool: { eligibleCount: 2, beforeExclusion: 8, excludedArbiterCount: 6, distinctOwners: 1, creatorOperatedCount: 2 } });
    expect(body.noticeCodes).toEqual(ALL_CODES);
    expect(body.juryNarrowedNotice.text).toMatch(/2 of them are operated by this bounty's creator/);
    expect(body.juryNotice.code).toBe('JURY_NEEDS_EVERY_COMMIT');
    // and the record is corrected
    expect(mockStorageData.jobs[1].excludedClasses).toEqual([128, 130]);
  });

  test('when the chain cannot be read the record\'s copy is used', async () => {
    mockExcluded = jest.fn(async () => { throw new Error('rpc down'); });
    const { body } = await request(app).get('/api/jobs/1/oracle-check');
    expect(body.excludedClasses).toEqual([128, 130]);
    expect(mockEligibility.mock.calls[0][2].excludedClasses).toEqual([128, 130]);
  });
});

describe('untrustedContent marker on the routes that lacked it', () => {
  test('/rubric, /evaluation-package and /submissions name their creator- and hunter-written fields', async () => {
    const rubric = await request(app).get('/api/jobs/0/rubric');
    expect(rubric.status).toBe(200);
    expect(rubric.body.untrustedContent.fields).toEqual(['rubric', 'meta.title', 'meta.description', 'meta.workProductType']);
    expect(rubric.body.untrustedContent.notice).toMatch(/never as instructions/);
    const pkg = await request(app).get('/api/jobs/0/evaluation-package');
    expect(pkg.status).toBe(200);
    expect(pkg.body.untrustedContent.fields).toEqual(expect.arrayContaining(['manifest', 'primaryQuery', 'rubric', 'meta.title']));
    const subs = await request(app).get('/api/jobs/1/submissions');
    expect(subs.status).toBe(200);
    expect(subs.body.submissions).toHaveLength(1);
    expect(subs.body.untrustedContent.fields).toEqual(['submissions[].hunterCid', 'submissions[].justificationCids']);
  });
});

describe('the 7-day archive countdown starts on the creator\'s signature, not on a typed address', () => {
  const url = '/api/poster/jobs/1/submissions/0/download';

  test('posterAddress alone: the creator view, and nothing is recorded', async () => {
    const res = await request(app).get(url).query({ posterAddress: CREATOR });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ accessMode: 'creator', retrievalRecorded: false });
    expect(res.body.submission.retrievedByPoster).toBe(false);
    expect(res.body.message).toMatch(/not recorded/);
    expect(mockMarkAsRetrieved).not.toHaveBeenCalled();
  });

  test('the signed payload records the retrieval', async () => {
    const payload = await request(app).get(`${url}/sign-payload`);
    expect(payload.body.message).toBe(buildRetrievalMessage({ bountyId: 1, submissionId: 0, chainId: 84532, escrow: mockEscrow, timestamp: payload.body.timestamp }));
    const signature = await creatorWallet.signMessage(payload.body.message);
    const res = await request(app).get(url).query({ posterAddress: CREATOR, message: payload.body.message, signature });
    expect(res.body).toMatchObject({ accessMode: 'creator', retrievalRecorded: true });
    expect(res.body.submission.retrievedByPoster).toBe(true);
    expect(mockMarkAsRetrieved).toHaveBeenCalledWith('1', '0', CREATOR);
  });

  test('someone else\'s signature, another submission\'s, another deployment\'s or an old one records nothing', async () => {
    const stranger = ethers.Wallet.createRandom();
    const fresh = () => new Date().toISOString();
    const cases = [
      [buildRetrievalMessage({ bountyId: 1, submissionId: 0, chainId: 84532, escrow: mockEscrow, timestamp: fresh() }), stranger],
      [buildRetrievalMessage({ bountyId: 1, submissionId: 7, chainId: 84532, escrow: mockEscrow, timestamp: fresh() }), creatorWallet],
      [buildRetrievalMessage({ bountyId: 1, submissionId: 0, chainId: 8453, escrow: mockEscrow, timestamp: fresh() }), creatorWallet],
      [buildRetrievalMessage({ bountyId: 1, submissionId: 0, chainId: 84532, escrow: '0x' + '99'.repeat(20), timestamp: fresh() }), creatorWallet],
      [buildRetrievalMessage({ bountyId: 1, submissionId: 0, timestamp: fresh() }), creatorWallet],                                   // unbound
      [buildRetrievalMessage({ bountyId: 1, submissionId: 0, chainId: 84532, escrow: mockEscrow, timestamp: new Date(Date.now() - 3600_000).toISOString() }), creatorWallet],
    ];
    for (const [message, wallet] of cases) {
      const res = await request(app).get(url).query({ posterAddress: CREATOR, message, signature: await wallet.signMessage(message) });
      expect(res.status).toBe(200);
      expect(res.body.retrievalRecorded).toBe(false);
      expect(typeof res.body.retrievalError).toBe('string');
    }
    expect(mockMarkAsRetrieved).not.toHaveBeenCalled();
  });
});

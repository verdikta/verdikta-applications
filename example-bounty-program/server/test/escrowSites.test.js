/**
 * More than one BountyEscrow on a network: one site serves one escrow, and the site names the
 * others (utils/escrowSites.js, GET /api/escrows, 409 ESCROW_RETIRED on a retired escrow's site).
 */
const express = require('express');
const request = require('supertest');
const { parseOtherEscrows, escrowDirectory, cleanSiteUrl } = require('../utils/escrowSites');

const OWN = '0x' + '11'.repeat(20);
const A = '0x' + 'aA'.repeat(20);
const B = '0x' + 'bb'.repeat(20);

describe('parseOtherEscrows', () => {
  test('reads address, site, label and the current mark; separators are ";" and line breaks', () => {
    const { entries, problems } = parseOtherEscrows(
      `${A}|https://old.example/|aggregator of 2026-12-11 ; \n ${B} | https://new.example/site/ | | current`, OWN);
    expect(problems).toEqual([]);
    expect(entries).toEqual([
      { address: A, siteUrl: 'https://old.example', label: 'aggregator of 2026-12-11', current: false },
      { address: B, siteUrl: 'https://new.example/site', label: '', current: true }
    ]);
  });

  test('"current" may stand in the third field when there is no label', () => {
    expect(parseOtherEscrows(`${A}|https://x.example|current`).entries[0]).toEqual({ address: A, siteUrl: 'https://x.example', label: '', current: true });
  });

  test('an empty or missing value is an empty list', () => {
    for (const v of [undefined, null, '', ' ; \n ']) expect(parseOtherEscrows(v, OWN)).toEqual({ entries: [], problems: [] });
  });

  test('an entry that cannot be used is left out and named, and the rest stay', () => {
    const { entries, problems } = parseOtherEscrows([
      'not-an-address|https://x.example',
      `${OWN}|https://self.example`,
      `${A}|javascript:alert(1)`,
      `${A}|https://user:pw@x.example`,
      `${A}|https://x.example/?next=1`,
      `${A}|https://x.example|label|now`,
      `${A}|https://x.example|a|current|more`,
      `${A}|https://ok.example|kept`,
      `${A.toLowerCase()}|https://twice.example`
    ].join(';'), OWN);
    expect(entries).toEqual([{ address: A, siteUrl: 'https://ok.example', label: 'kept', current: false }]);
    expect(problems).toHaveLength(8);
    expect(problems.join('\n')).toMatch(/not an address/);
    expect(problems.join('\n')).toMatch(/the escrow this site serves/);
    expect(problems.join('\n')).toMatch(/listed twice/);
  });

  test('only the first "current" keeps the mark', () => {
    const { entries, problems } = parseOtherEscrows(`${A}|https://a.example|current;${B}|https://b.example|current`);
    expect(entries.map((e) => e.current)).toEqual([true, false]);
    expect(problems).toHaveLength(1);
  });

  test('a label is one line of plain text of at most 80 characters', () => {
    const { entries } = parseOtherEscrows(`${A}|https://a.example|<b>x</b>\t${'y'.repeat(200)}`);
    expect(entries[0].label).not.toMatch(/[<>\t]/);
    expect(entries[0].label.length).toBeLessThanOrEqual(80);
  });

  test('cleanSiteUrl keeps a path and drops the trailing slash; http is allowed for a local site', () => {
    expect(cleanSiteUrl('http://localhost:5173/')).toBe('http://localhost:5173');
    expect(cleanSiteUrl('https://x.example/old/')).toBe('https://x.example/old');
    expect(cleanSiteUrl('ftp://x.example')).toBeNull();
    expect(cleanSiteUrl('')).toBeNull();
  });
});

describe('escrowDirectory', () => {
  const base = { network: 'base-sepolia', chainId: 84532, bountyEscrowAddress: OWN, publicSiteUrl: 'https://here.example', deploymentBlock: 123 };

  test('the site of the current escrow: not retired, no createAt', () => {
    const d = escrowDirectory({ ...base, otherEscrows: [{ address: A, siteUrl: 'https://old.example', label: 'old', current: false }] }, B);
    expect(d.escrow).toEqual({ address: OWN, siteUrl: 'https://here.example', aggregator: B, deploymentBlock: 123, retired: false, current: true });
    expect(d.others).toHaveLength(1);
    expect(d.createAt).toBeNull();
  });

  test('a retired escrow names where new bounties go', () => {
    const d = escrowDirectory({ ...base, escrowRetired: true, otherEscrows: [{ address: A, siteUrl: 'https://new.example', label: '', current: true }] });
    expect(d.escrow.retired).toBe(true);
    expect(d.escrow.current).toBe(false);
    expect(d.createAt).toEqual({ address: A, siteUrl: 'https://new.example' });
  });

  test('a retired escrow with no entry marked current has no createAt', () => {
    expect(escrowDirectory({ ...base, escrowRetired: true, otherEscrows: [] }).createAt).toBeNull();
  });
});

describe('config', () => {
  const saved = { ...process.env };
  afterEach(() => { process.env = { ...saved }; jest.resetModules(); });

  function load(env) {
    jest.resetModules();
    process.env = { ...saved, NETWORK: 'base-sepolia', BOUNTY_ESCROW_ADDRESS_BASE_SEPOLIA: OWN, ...env };
    for (const k of Object.keys(env)) if (env[k] === undefined) delete process.env[k];
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const { config } = require('../config');
    const warned = warn.mock.calls.length;
    warn.mockRestore();
    return { config, warned };
  }

  test('no settings: one escrow, not retired, the recorded deploy block', () => {
    const { config, warned } = load({ BOUNTY_ESCROW_OTHERS_BASE_SEPOLIA: undefined, BOUNTY_ESCROW_RETIRED_BASE_SEPOLIA: undefined, BOUNTY_ESCROW_DEPLOY_BLOCK_BASE_SEPOLIA: undefined });
    expect(config.otherEscrows).toEqual([]);
    expect(config.escrowRetired).toBe(false);
    expect(config.deploymentBlock).toBeGreaterThan(0);
    expect(warned).toBe(0);
  });

  test('the list, the retired flag and the deploy block are read per network', () => {
    const { config } = load({
      BOUNTY_ESCROW_OTHERS_BASE_SEPOLIA: `${A}|https://new.example|current`,
      BOUNTY_ESCROW_RETIRED_BASE_SEPOLIA: 'true',
      BOUNTY_ESCROW_DEPLOY_BLOCK_BASE_SEPOLIA: '777',
      BOUNTY_ESCROW_OTHERS_BASE: `${B}|https://mainnet.example`
    });
    expect(config.otherEscrows).toEqual([{ address: A, siteUrl: 'https://new.example', label: '', current: true }]);
    expect(config.escrowRetired).toBe(true);
    expect(config.deploymentBlock).toBe(777);
  });

  test('a wrong entry is warned about and does not stop the config; a wrong deploy block is ignored', () => {
    const { config, warned } = load({ BOUNTY_ESCROW_OTHERS_BASE_SEPOLIA: 'nonsense', BOUNTY_ESCROW_DEPLOY_BLOCK_BASE_SEPOLIA: 'abc' });
    expect(config.otherEscrows).toEqual([]);
    expect(warned).toBe(1);
    expect(config.deploymentBlock).toBeGreaterThan(777);
  });
});

describe('routes', () => {
  afterEach(() => jest.resetModules());

  function app(configExtra) {
    jest.resetModules();
    jest.doMock('../config', () => ({
      config: {
        network: 'base-sepolia', networkName: 'Base Sepolia', chainId: 84532, bountyEscrowAddress: OWN,
        publicSiteUrl: 'https://here.example', deploymentBlock: 123,
        submissionDefaults: { maxOracleFeeWei: '20000000000000', alpha: 500, estimatedBaseCostWei: '10000000000000', maxFeeBasedScaling: 3 },
        ...configExtra
      }
    }));
    jest.doMock('../utils/verdiktaService', () => ({ isVerdiktaServiceAvailable: () => false }));
    jest.doMock('../utils/contractService', () => ({ getContractService: () => ({ provider: {}, contract: {} }) }));
    const createJob = jest.fn(async (data) => ({ ...data, jobId: 0 }));
    jest.doMock('../utils/jobStorage', () => ({ readStorage: jest.fn(async () => ({ jobs: [] })), createJob, listJobs: jest.fn(async () => []) }));
    const a = express();
    a.use(express.json());
    a.use(require('../middleware/clientIdentification'));
    a.use('/api/jobs', require('../routes/jobRoutes'));
    a.use(require('../routes/agentRoutes'));
    a.locals.aggregatorCheck = { aggregator: B };
    return { a, createJob };
  }

  test('GET /api/escrows is public and names this escrow and the others', async () => {
    const { a } = app({ otherEscrows: [{ address: A, siteUrl: 'https://old.example', label: 'old', current: false }] });
    const res = await request(a).get('/api/escrows');
    expect(res.status).toBe(200);
    expect(res.body.escrow).toMatchObject({ address: OWN, siteUrl: 'https://here.example', aggregator: B, retired: false, current: true });
    expect(res.body.others).toEqual([{ address: A, siteUrl: 'https://old.example', label: 'old', current: false }]);
    expect(res.body.createAt).toBeNull();
    expect(res.body.note).toMatch(/New bounties are created here/);
  });

  test('agents.txt says which escrow the site serves and lists the others', async () => {
    const { a } = app({ escrowRetired: true, otherEscrows: [{ address: A, siteUrl: 'https://new.example', label: 'v-next', current: true }] });
    const res = await request(a).get('/agents.txt');
    expect(res.status).toBe(200);
    expect(res.text).toContain('This site serves that one BountyEscrow');
    expect(res.text).toContain('EARLIER escrow');
    expect(res.text).toContain(`${A}  https://new.example  (current: new bounties)  v-next`);
  });

  test('agents.txt of a site with no other escrow adds one line and no list', async () => {
    const { a } = app({});
    const res = await request(a).get('/agents.txt');
    expect(res.text).toContain('This site serves that one BountyEscrow');
    expect(res.text).not.toContain('Other BountyEscrow contracts');
    expect(res.text).not.toContain('EARLIER escrow');
  });

  test('a retired escrow refuses POST /jobs/create before anything is stored, and says where to look', async () => {
    jest.resetModules();
    jest.doMock('../config', () => ({ config: { network: 'base-sepolia', chainId: 84532, bountyEscrowAddress: OWN, escrowRetired: true, otherEscrows: [], submissionDefaults: { maxOracleFeeWei: '20000000000000', alpha: 500, estimatedBaseCostWei: '10000000000000', maxFeeBasedScaling: 3 } } }));
    jest.doMock('../utils/verdiktaService', () => ({ isVerdiktaServiceAvailable: () => false }));
    jest.doMock('../utils/contractService', () => ({ getContractService: () => ({ provider: {}, contract: {} }) }));
    const createJob = jest.fn();
    jest.doMock('../utils/jobStorage', () => ({ readStorage: jest.fn(async () => ({ jobs: [] })), createJob, listJobs: jest.fn(async () => []) }));
    const a = express();
    a.use(express.json());
    a.use('/jobs', require('../routes/jobRoutes'));
    const res = await request(a).post('/jobs/create').send({ title: 't' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('ESCROW_RETIRED');
    expect(res.body.createAt).toBeNull();
    expect(res.body.fix).toContain('/api/escrows');
    expect(createJob).not.toHaveBeenCalled();
  });
});

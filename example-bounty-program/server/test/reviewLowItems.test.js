/**
 * Review 2026-12-09, Low (web): bot keys stored as hashes in a per-network file, signed actions
 * bound to the chain and the escrow, the configured aggregator checked against the escrow's own,
 * and /api/diagnostics/tmp without the server's paths.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ethers } = require('ethers');
const { createBotRegistry, hashKey } = require('../utils/botRegistry');
const { resolveAggregator } = require('../utils/aggregatorCheck');
const {
  buildPublicSubmissionsMessage, parsePublicSubmissionsMessage, verifyPublicSubmissionsAction,
} = require('../utils/messageAuth');

describe('bot registry: hashes, mode 0600, one file per network', () => {
  let dir;
  let legacyFile;
  const fileFor = (network) => path.join(dir, network, 'bots.json');
  const OLD_KEY = 'bot-' + 'ab'.repeat(24);
  const OTHER_KEY = 'bot-' + 'cd'.repeat(24);
  const legacy = () => ({ bots: [
    { id: 'bot-1', name: 'Old', ownerAddress: '0x' + '11'.repeat(20), apiKey: OLD_KEY, registeredAt: '2026-09-01T00:00:00.000Z', active: true },
    { id: 'bot-2', name: 'Gone', ownerAddress: '0x' + '22'.repeat(20), apiKey: OTHER_KEY, registeredAt: '2026-09-02T00:00:00.000Z', active: false },
  ] });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-registry-'));
    legacyFile = path.join(dir, 'bots.json');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('a plaintext shared file keeps working before, during and after the migration', () => {
    fs.writeFileSync(legacyFile, JSON.stringify(legacy()), { mode: 0o644 });
    const mainnet = createBotRegistry({ file: fileFor('base'), legacyFile });
    const testnet = createBotRegistry({ file: fileFor('base-sepolia'), legacyFile });

    // before any migration: the old key is found (by its hash), a wrong one is not
    expect(mainnet.findByKey(OLD_KEY)).toMatchObject({ id: 'bot-1', active: true });
    expect(mainnet.findByKey(OLD_KEY).apiKey).toBeUndefined();
    expect(mainnet.findByKey('bot-' + 'ee'.repeat(24))).toBeNull();
    expect(mainnet.findByKey(hashKey(OLD_KEY))).toBeNull();          // the stored hash is not a key

    // mainnet's process migrates first
    expect(mainnet.migrate()).toEqual({ createdFromLegacy: true, hashedFile: false, hashedLegacy: true });
    for (const f of [fileFor('base'), legacyFile]) {
      const text = fs.readFileSync(f, 'utf8');
      expect(text).not.toContain(OLD_KEY);
      expect(text).not.toContain(OTHER_KEY);
      expect(text).toContain(hashKey(OLD_KEY));
      expect(fs.statSync(f).mode & 0o777).toBe(0o600);
    }
    expect(JSON.parse(fs.readFileSync(fileFor('base'), 'utf8')).bots[0]).toEqual({
      id: 'bot-1', name: 'Old', ownerAddress: '0x' + '11'.repeat(20), registeredAt: '2026-09-01T00:00:00.000Z', active: true, apiKeyHash: hashKey(OLD_KEY),
    });

    // testnet's process, not yet migrated, reads the hashed legacy file: the key still works
    expect(testnet.findByKey(OLD_KEY)).toMatchObject({ id: 'bot-1' });
    expect(testnet.migrate()).toEqual({ createdFromLegacy: true, hashedFile: false, hashedLegacy: false });
    expect(testnet.findByKey(OLD_KEY)).toMatchObject({ id: 'bot-1' });
    expect(testnet.findByKey(OTHER_KEY)).toMatchObject({ id: 'bot-2', active: false });
    expect(mainnet.migrate()).toEqual({ createdFromLegacy: false, hashedFile: false, hashedLegacy: false });   // idempotent
  });

  test('after the split a registration on one network does not rewrite the other\'s file', () => {
    fs.writeFileSync(legacyFile, JSON.stringify(legacy()));
    const mainnet = createBotRegistry({ file: fileFor('base'), legacyFile });
    const testnet = createBotRegistry({ file: fileFor('base-sepolia'), legacyFile });
    mainnet.migrate();
    testnet.migrate();
    const NEW_KEY = 'bot-' + '77'.repeat(24);
    const reg = mainnet.load();
    mainnet.save({ ...reg, bots: [...reg.bots, { id: 'bot-3', name: 'New', active: true, apiKeyHash: hashKey(NEW_KEY) }] });
    expect(mainnet.findByKey(NEW_KEY)).toMatchObject({ id: 'bot-3' });
    expect(testnet.findByKey(NEW_KEY)).toBeNull();
    expect(testnet.load().bots).toHaveLength(2);
    expect(fs.statSync(fileFor('base')).mode & 0o777).toBe(0o600);
    // a record saved with a plaintext key by mistake is hashed on the way to disk
    mainnet.save({ bots: [{ id: 'bot-4', active: true, apiKey: NEW_KEY }] });
    expect(fs.readFileSync(fileFor('base'), 'utf8')).not.toContain(NEW_KEY);
    expect(mainnet.findByKey(NEW_KEY)).toMatchObject({ id: 'bot-4' });
  });

  test('no file at all is an empty registry, and non-string keys find nothing', () => {
    const r = createBotRegistry({ file: fileFor('base'), legacyFile });
    expect(r.load()).toEqual({ bots: [] });
    expect(r.findByKey(undefined)).toBeNull();
    expect(r.findByKey(['bot-x'])).toBeNull();
    expect(r.migrate()).toEqual({ createdFromLegacy: false, hashedFile: false, hashedLegacy: false });
  });

  test('the routes and the middleware use it: no plaintext key is written or compared', () => {
    const routes = fs.readFileSync(path.join(__dirname, '../routes/botRoutes.js'), 'utf8');
    expect(routes).toMatch(/apiKeyHash: hashKey\(apiKey\)/);
    expect(routes).not.toMatch(/^\s+apiKey,\s*$/m);                    // the record no longer holds the key
    expect(routes).not.toMatch(/bots\.json/);
    const mw = fs.readFileSync(path.join(__dirname, '../middleware/clientIdentification.js'), 'utf8');
    expect(mw).toMatch(/getBotRegistry\(\)\.findByKey\(botApiKey\)/);
    expect(mw).not.toMatch(/bots\.json/);
    expect(fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8')).toMatch(/getBotRegistry\(\)\.migrate\(\)/);
  });
});

describe('signed creator actions name the chain and the escrow', () => {
  const wallet = ethers.Wallet.createRandom();
  const ESCROW = '0x' + 'e5'.repeat(20);
  const verify = (message, signature, extra = {}) => verifyPublicSubmissionsAction({
    message, signature, expectedSigner: wallet.address, expectedBountyId: 148, expectedChainId: 8453, expectedEscrow: ESCROW,
    provider: { getCode: async () => '0x' }, ...extra,
  });

  test('the bound message verifies here and nowhere else', async () => {
    const message = buildPublicSubmissionsMessage({ bountyId: 148, publicSubmissions: true, chainId: 8453, escrow: ESCROW });
    expect(message.split('\n').slice(0, 5)).toEqual(['Verdikta Bounty: set public submissions', 'Bounty ID: 148', 'Public: true', 'Chain ID: 8453', `Escrow: ${ESCROW}`]);
    const signature = await wallet.signMessage(message);
    expect(await verify(message, signature)).toMatchObject({ bountyId: 148, publicSubmissions: true, chainId: 8453, escrow: ESCROW });
    // the same signature offered to the testnet server, or to a server on another escrow
    await expect(verify(message, signature, { expectedChainId: 84532 })).rejects.toThrow(/Chain ID is not this network's/);
    await expect(verify(message, signature, { expectedEscrow: '0x' + '99'.repeat(20) })).rejects.toThrow(/Escrow is not this deployment's/);
  });

  test('the older unbound message is still accepted, until REQUIRE_BOUND_SIGNATURES', async () => {
    const message = buildPublicSubmissionsMessage({ bountyId: 148, publicSubmissions: false });
    expect(message).not.toMatch(/Chain ID|Escrow/);
    const signature = await wallet.signMessage(message);
    expect(await verify(message, signature)).toMatchObject({ bountyId: 148, publicSubmissions: false, chainId: null, escrow: null });
    await expect(verify(message, signature, { requireBinding: true })).rejects.toThrow(/must name the Chain ID and Escrow/);
    process.env.REQUIRE_BOUND_SIGNATURES = 'true';
    try {
      await expect(verify(message, signature)).rejects.toThrow(/must name the Chain ID and Escrow/);
    } finally {
      delete process.env.REQUIRE_BOUND_SIGNATURES;
    }
  });

  test('half a binding, a malformed one or a repeated field is refused', () => {
    const base = ['Verdikta Bounty: set public submissions', 'Bounty ID: 1', 'Public: true'];
    const ts = `Timestamp: ${new Date().toISOString()}`;
    expect(() => parsePublicSubmissionsMessage([...base, 'Chain ID: 8453', ts].join('\n'))).toThrow(/both Chain ID and Escrow/);
    expect(() => parsePublicSubmissionsMessage([...base, 'Chain ID: base', `Escrow: ${ESCROW}`, ts].join('\n'))).toThrow(/Invalid Chain ID/);
    expect(() => parsePublicSubmissionsMessage([...base, 'Chain ID: 8453', 'Escrow: 0x1234', ts].join('\n'))).toThrow(/Invalid Escrow/);
    expect(() => parsePublicSubmissionsMessage([...base, 'Public: false', ts].join('\n'))).toThrow(/repeats the field "Public"/);
    expect(() => parsePublicSubmissionsMessage([...base, 'Chain ID: 1', `Escrow: ${ESCROW}`, 'Chain ID: 8453', ts].join('\n'))).toThrow(/repeats the field/);
  });

  test('the sign payload is bound and the PATCH checks it', () => {
    const routes = fs.readFileSync(path.join(__dirname, '../routes/jobRoutes.js'), 'utf8');
    expect(routes).toMatch(/buildPublicSubmissionsMessage\(\{\s+bountyId: parseInt\(jobId, 10\),\s+publicSubmissions,\s+chainId: config\.chainId,\s+escrow: config\.bountyEscrowAddress,/);
    expect(routes).toMatch(/expectedChainId: config\.chainId,\s+expectedEscrow: config\.bountyEscrowAddress,/);
  });
});

describe('the configured aggregator must be the escrow\'s', () => {
  const A = '0x' + 'a1'.repeat(20);
  const B = '0x' + 'b2'.repeat(20);
  const quiet = () => ({ error: jest.fn(), warn: jest.fn(), info: jest.fn() });

  test('equal (any case), or none configured: the escrow\'s, verified, nothing logged', async () => {
    const logger = quiet();
    expect(await resolveAggregator({ configured: A.toUpperCase().replace('0X', '0x'), readEscrowAggregator: async () => A, logger }))
      .toMatchObject({ aggregator: A, source: 'escrow', verified: true, mismatch: false });
    expect(await resolveAggregator({ configured: null, readEscrowAggregator: async () => A, logger }))
      .toMatchObject({ aggregator: A, source: 'escrow', verified: true, mismatch: false });
    expect(logger.error).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  test('a different address is a configuration error at start, and the escrow\'s is used', async () => {
    const logger = quiet();
    const r = await resolveAggregator({ configured: B, readEscrowAggregator: async () => A, logger });
    expect(r).toEqual({ aggregator: A, source: 'escrow', verified: true, mismatch: true, configured: B, onChain: A });
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error.mock.calls[0][0]).toMatch(/CONFIGURATION ERROR/);
    expect(logger.error.mock.calls[0][1]).toEqual({ configured: B, escrowAggregator: A });
  });

  test('an unreadable escrow: the configured value, marked unverified, with a warning; nothing configured: none', async () => {
    const logger = quiet();
    const down = async () => { throw new Error('rpc down'); };
    expect(await resolveAggregator({ configured: B, readEscrowAggregator: down, logger })).toMatchObject({ aggregator: B, source: 'config', verified: false });
    expect(logger.warn.mock.calls[0][0]).toMatch(/UNVERIFIED/);
    expect(await resolveAggregator({ configured: null, readEscrowAggregator: down, logger })).toMatchObject({ aggregator: null, source: 'none' });
    expect(await resolveAggregator({ configured: null, readEscrowAggregator: async () => ethers.ZeroAddress, logger })).toMatchObject({ aggregator: null, source: 'none' });
  });

  test('server.js resolves the aggregator through it', () => {
    const server = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
    expect(server).toMatch(/await resolveAggregator\(\{\s+configured: config\.verdiktaAggregator,/);
    expect(server).not.toMatch(/let aggregator = config\.verdiktaAggregator/);
  });
});

describe('/api/diagnostics/tmp does not tell an anonymous caller the server\'s paths', () => {
  // server.js starts the server when required, so the handler is taken from its source and run alone.
  const source = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
  const start = source.indexOf("app.get('/api/diagnostics/tmp'");
  const end = source.indexOf('\n});', start) + 4;
  const routes = {};
  const app = { get: (p, h) => { routes[p] = h; }, locals: { tmpBase: '/home/operator/checkout/server/tmp' } };
  const logger = { warn: jest.fn() };
  // eslint-disable-next-line no-new-func
  const requireFromServer = (m) => require(m.startsWith('./') ? path.join(__dirname, '..', m) : m);
  new Function('app', 'require', 'process', 'logger', source.slice(start, end))(app, requireFromServer, process, logger);
  const call = (headers = {}) => { let body; routes['/api/diagnostics/tmp']({ headers }, { json: (b) => { body = b; }, status: () => ({ json: (b) => { body = b; } }) }); return body; };

  test('anonymous: whether it exists and where the setting came from, not the path', () => {
    const body = call();
    expect(body).toEqual({ exists: false, resolvedFrom: 'app.locals.tmpBase' });
    expect(JSON.stringify(body)).not.toMatch(/operator|checkout|\//);
  });

  test('the operator (X-Admin-Key) still gets the path', () => {
    process.env.ADMIN_API_KEY = 'op-key-for-this-test';
    try {
      expect(call({ 'x-admin-key': 'op-key-for-this-test' }).tmpBase).toBe('/home/operator/checkout/server/tmp');
      expect(call({ 'x-admin-key': 'wrong' }).tmpBase).toBeUndefined();
    } finally {
      delete process.env.ADMIN_API_KEY;
    }
    expect(call({ 'x-admin-key': '' }).tmpBase).toBeUndefined();        // no ADMIN_API_KEY: nobody is the operator
  });
});

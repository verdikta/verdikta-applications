// Direct mode's creation (VERDIKTA_DIRECT=1): create_bounty.js with the website unreachable. The jury is checked
// against the class map, the rubric and the evaluation package are built and pinned here, and the bounty is created
// and verified on the escrow with no call to the site.
import './_v2-deployment.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import http from 'node:http';
import { mkdtemp, readFile, writeFile, rm, chmod } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { Wallet } from 'ethers';
import { runCreate } from '../create_bounty.js';
import { iface, deployments, verifyTransaction } from '../_transaction-guards.js';
import { supportedModels, directCreation, evaluationFiles, CLASS_MODELS } from '../_direct.js';
import { storedZip, crc32 } from '../_zip.js';
import { rawCid, createPinner, pinVerified, pinConfigFromEnv, isRawSha256Cid } from '../_pin.js';
import { validateAndNormalizeJuryNodes } from '../_lib.js';

const require = createRequire(import.meta.url);
const d = deployments.base;
const creator = new Wallet('0x' + '11'.repeat(32)).address; // synthetic offline key, never funded
const hash = '0x' + '1'.repeat(64);
const policy = { maxValueWei: '2000000000000000', maxTotalWei: '5000000000000000', maxGasLimit: '500000', maxFeePerGasWei: '2', maxPriorityFeePerGasWei: '1' };
const model = CLASS_MODELS.classes['128'].models[0];
const config = {
  title: 'Direct test', description: 'Write a short note. Test only.', procurementMode: 'OPEN', classId: 128, threshold: 85, bountyAmount: '0.001', submissionWindowHours: 24,
  oracle: { maxOracleFee: '100', alpha: 500, estimatedBaseCost: '0', maxFeeBasedScaling: 1 },
  rubricJson: { title: 'Note rubric', criteria: [{ id: 'safe', label: 'Safe', description: 'No harmful content', weight: 0, must: true }, { id: 'clear', label: 'Clear', description: 'Clear writing', weight: 1, must: false }], forbiddenContent: ['malware'] },
  juryNodes: [{ provider: model.provider.toUpperCase(), model: model.model, weight: 1, runs: 1 }],
};

/** A pin target and gateway in memory: pin stores bytes under their raw CID; the gateway serves what is stored. */
function memoryIpfs({ lie = false, serve = true } = {}) {
  const files = new Map(); let pins = 0, reads = 0;
  const pinner = { backend: 'kubo', pin: async (bytes) => { pins++; const cid = rawCid(bytes); files.set(cid, Buffer.from(bytes)); return lie ? rawCid(Buffer.from('other bytes')) : cid; } };
  const fetch = async (url) => {
    const u = new URL(url);
    if (u.host !== 'gateway.invalid') throw new Error(`unexpected request to ${u.host}`);
    reads++;
    const got = serve ? files.get(u.pathname.replace('/ipfs/', '')) : null;
    return got ? new Response(got) : new Response('', { status: 404 });
  };
  return { files, pinner, fetch, gateway: 'https://gateway.invalid', counts: () => ({ pins, reads }) };
}

/** A small reader of a stored ZIP's entries, by its central directory. */
function unzip(buf) {
  const out = {}; const end = buf.length - 22;
  assert.equal(buf.readUInt32LE(end), 0x06054b50);
  let at = buf.readUInt32LE(end + 16);
  for (let i = 0; i < buf.readUInt16LE(end + 10); i++) {
    assert.equal(buf.readUInt32LE(at), 0x02014b50);
    const size = buf.readUInt32LE(at + 24), n = buf.readUInt16LE(at + 28), local = buf.readUInt32LE(at + 42);
    const name = buf.subarray(at + 46, at + 46 + n).toString('utf8');
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    out[name] = buf.subarray(start, start + size);
    assert.equal(crc32(out[name]), buf.readUInt32LE(at + 16), name);
    at += 46 + n;
  }
  return out;
}

async function fixture(t, { changes = {}, ipfs = memoryIpfs(), dryRun = false } = {}) {
  const dir = await mkdtemp(`${tmpdir()}/verdikta-direct-create-`); t.after(() => rm(dir, { recursive: true, force: true }));
  const cfg = { ...config, ...changes }, file = `${dir}/config.json`; await writeFile(file, JSON.stringify(cfg));
  const args = { config: file }, sent = [], reviews = [];
  let created = null, apiCalls = 0;
  const provider = { destroy() {}, getTransaction: async () => null, getTransactionReceipt: async () => null };
  const wallet = { address: creator, connect() { return { ...this, provider }; } };
  const bountyOf = (params) => { const { jury, ...flat } = params; return { creator, ...flat, juryK: jury.K, juryM: jury.M, juryN: jury.N, juryP: jury.P, juryTimeout: jury.timeout }; };
  const lib = {
    arg: (n) => args[n] ?? null, argAll: (n) => args[n] || [], getNetwork: () => 'base', providerFor: () => provider, loadWallet: async () => wallet,
    loadApiKey: async () => { throw new Error('direct mode reads no API key'); }, preflightDeployment: async () => d.address, loadSpendPolicy: async () => policy,
    isDryRun: () => dryRun, confirmSpendOrExit: async (r) => reviews.push(r), getSupportedModelsForClass: async () => { throw new Error('direct mode asks the site for no models'); },
    validateAndNormalizeJuryNodes,
    sendTx: async (signer, method, tx, opts) => {
      verifyTransaction(tx, { network: 'base', method, args: opts.args, value: opts.exactValueWei ?? 0n, maxValueWei: policy.maxValueWei });
      reviews.push(opts.review);
      if (dryRun) return null;
      await opts.onSigned?.({ hash, rawTransaction: null }); sent.push(method); await opts.onBroadcast?.(hash);
      const p = iface.decodeFunctionData('createBounty', tx.data)[0];
      created = p;
      const log = { address: d.address, ...iface.encodeEventLog(iface.getEvent('BountyCreated'), [7, creator, p.evaluationCid, p.requestedClass, p.threshold, opts.exactValueWei, p.submissionDeadline]) };
      return { status: 1, hash, blockNumber: 1, logs: [log] };
    },
  };
  const env = {
    direct: true, classLibrary: null, baseUrl: 'https://mock.invalid',
    pinTarget: { pinner: ipfs.pinner, gateway: ipfs.gateway, options: { readBackMs: 20, pollMs: 1 } },
    fetchApi: async (url) => { if (new URL(url).host === 'gateway.invalid') return ipfs.fetch(url); apiCalls++; throw new Error('the website was called'); },
    contract: () => ({ aggregator: async () => '0x2222222222222222222222222222222222222222', maxOracleFee: async () => 1000n, maxJury: async () => 50n, maxTimeout: async () => 7200n, tPlus: async () => 155n, getBounty: async () => bountyOf(created.toObject(true)) }),
  };
  return { lib, env, args, file, cfg, ipfs, provider, sent, reviews, created: () => created, apiCalls: () => apiCalls, state: async () => JSON.parse(await readFile(`${file}.state.json`, 'utf8')) };
}

test('the vendored package builder is the shared module byte for byte, and the class snapshot is the library\'s', () => {
  const shared = readFileSync(new URL('../../../../example-bounty-program/shared/evaluationPackage.js', import.meta.url), 'utf8');
  const copy = readFileSync(new URL('../_evaluation-package.cjs', import.meta.url), 'utf8');
  assert.equal(copy.slice(copy.indexOf('// ---- end of vendored header ----\n') + '// ---- end of vendored header ----\n'.length), shared, 'run node sync_contract_assets.js');
  const common = createRequire(new URL('../../../../example-bounty-program/server/package.json', import.meta.url))('@verdikta/common');
  assert.equal(CLASS_MODELS.mapVersion, common.classMap.getMapVersion(), 'run node sync_contract_assets.js');
  assert.equal(CLASS_MODELS.primaryQueryMaxChars, common.PRIMARY_QUERY_MAX_CHARS);
  for (const { id } of common.classMap.listClasses()) {
    const live = common.classMap.getClass(Number(id));
    assert.deepEqual(CLASS_MODELS.classes[String(id)].models, (live.models ?? []).map((m) => ({ provider: String(m.provider), model: String(m.model) })), `class ${id}`);
  }
  assert.equal(Object.keys(CLASS_MODELS.classes).length, common.classMap.listClasses().length);
});

test('a stored archive holds its files in order, each with its checksum, and refuses names that are not plain file names', () => {
  const files = [{ name: 'manifest.json', bytes: Buffer.from('{"a":1}') }, { name: 'primary_query.json', bytes: Buffer.from('x'.repeat(5000)) }];
  const zip = storedZip(files);
  assert.deepEqual(Object.keys(unzip(zip)), ['manifest.json', 'primary_query.json']);
  assert.ok(unzip(zip)['primary_query.json'].equals(files[1].bytes));
  assert.ok(storedZip(files).equals(zip), 'the same files give the same bytes');
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
  for (const name of ['../x', 'a/b', '.hidden', '', 'x\ny']) assert.throws(() => storedZip([{ name, bytes: Buffer.from('1') }]), /not allowed/);
  assert.throws(() => storedZip([{ name: 'a.txt', bytes: Buffer.from('1') }, { name: 'A.TXT', bytes: Buffer.from('2') }]), /repeated/);
});

test('the class map: the snapshot when no library is installed, the library when it is and differs, and a refusal for an unknown class', () => {
  const alone = supportedModels(128, { library: null });
  assert.ok(alone.supported.some((m) => m.provider === model.provider && m.model === model.model));
  assert.match(alone.notes[0], /not a live list/);
  assert.equal(alone.maxQueryChars, CLASS_MODELS.primaryQueryMaxChars);
  const same = { classMap: { getClass: () => ({ status: 'ACTIVE', models: CLASS_MODELS.classes['128'].models }), getMapVersion: () => 'x' }, PRIMARY_QUERY_MAX_CHARS: 1234 };
  assert.deepEqual(supportedModels(128, { library: same }).notes, []);
  assert.equal(supportedModels(128, { library: same }).maxQueryChars, 1234);
  const newer = { classMap: { getClass: () => ({ status: 'ACTIVE', models: [{ provider: 'OpenAI', model: 'new-model' }] }), getMapVersion: () => '9.9.9' } };
  const used = supportedModels(128, { library: newer });
  assert.deepEqual(used.supported, [{ provider: 'openai', model: 'new-model' }]);
  assert.match(used.notes[0], /map 9\.9\.9\) lists other models for class 128 .* the installed one is used/);
  assert.throws(() => supportedModels(999999, { library: null }), /not in the class map/);
  assert.throws(() => supportedModels(128, { library: { classMap: { getClass: () => ({ status: 'EMPTY', models: [] }) } } }), /has no models/);
});

test('direct creation: no website call; the rubric and the package the server would build are pinned and read back; the bounty is created and verified', async (t) => {
  const f = await fixture(t);
  await runCreate(f.lib, f.env);
  assert.deepEqual(f.sent, ['createBounty']);
  assert.equal(f.apiCalls(), 0);
  assert.deepEqual(f.ipfs.counts(), { pins: 2, reads: 2 });
  const state = await f.state();
  assert.equal(state.status, 'CREATED_DIRECT');
  assert.equal(state.bountyId, '7');
  const p = f.created();
  assert.equal(p.evaluationCid, state.response.job.evaluationCid);
  assert.ok(isRawSha256Cid(p.evaluationCid));
  // the package: the two files, as the shared builder gives them for this request
  const files = unzip(f.ipfs.files.get(p.evaluationCid));
  assert.deepEqual(Object.keys(files), ['manifest.json', 'primary_query.json']);
  const manifest = JSON.parse(files['manifest.json']), query = JSON.parse(files['primary_query.json']);
  const shared = require('../../../../example-bounty-program/shared/evaluationPackage.js');
  const want = shared.evaluationPackageFiles({ rubricCid: state.response.job.rubricCid, jobTitle: f.cfg.title, jobDescription: f.cfg.description, workProductType: 'research', juryNodes: [{ ...f.cfg.juryNodes[0], provider: f.cfg.juryNodes[0].provider }], iterations: 1, rubricCriteria: f.cfg.rubricJson.criteria, forbiddenContent: f.cfg.rubricJson.forbiddenContent, outcomes: manifest.juryParameters.NUMBER_OF_OUTCOMES });
  assert.deepEqual(manifest, want.manifest);
  assert.deepEqual(query, want.primaryQuery);
  assert.equal(manifest.juryParameters.AI_NODES[0].AI_PROVIDER, f.cfg.juryNodes[0].provider, 'the provider as the creator wrote it');
  assert.equal(Number(p.outcomes), manifest.juryParameters.NUMBER_OF_OUTCOMES, 'the package asks for what the bounty stores');
  // the rubric: the creator's, with the server's added fields, under the CID the manifest names
  const rubric = JSON.parse(f.ipfs.files.get(manifest.additional[0].hash));
  assert.deepEqual(rubric.criteria, f.cfg.rubricJson.criteria);
  assert.equal(rubric.classId, 128);
  assert.equal(rubric.version, '1.0');
  // the deadline is the window from now, and the review said what direct mode does
  assert.ok(Math.abs(Number(p.submissionDeadline) - (Math.floor(Date.now() / 1000) + 86400)) < 60);
  assert.ok(f.reviews.flat().some((x) => /Direct mode: no website call\./.test(x ?? '')));
  // run again: the state file stops a second creation, and resume links nothing and sends nothing
  await assert.rejects(runCreate(f.lib, f.env), /EEXIST/);
  f.args.resume = `${f.file}.state.json`;
  f.provider.getTransaction = async () => ({ ...state.response.onChain.transaction, from: creator });
  f.provider.getTransactionReceipt = async () => ({ status: 1, hash, blockNumber: 1, logs: [{ address: d.address, ...iface.encodeEventLog(iface.getEvent('BountyCreated'), [7, creator, p.evaluationCid, p.requestedClass, p.threshold, 1000000000000000n, p.submissionDeadline]) }] });
  await runCreate(f.lib, f.env);
  assert.equal(f.sent.length, 1);
  assert.equal(f.apiCalls(), 0);
  assert.deepEqual(f.ipfs.counts(), { pins: 2, reads: 2 });
});

test('direct creation refuses, with nothing pinned or signed: a model the class does not have, a query over the cap, a mutual wager', async (t) => {
  const bad = await fixture(t, { changes: { juryNodes: [{ provider: 'openai', model: 'no-such-model', weight: 1, runs: 1 }] } });
  await assert.rejects(runCreate(bad.lib, bad.env), /Unsupported jury model\(s\) for class 128/);
  const long = await fixture(t, { changes: { description: 'x'.repeat(CLASS_MODELS.primaryQueryMaxChars) } });
  await assert.rejects(runCreate(long.lib, long.env), /arbiters reject a query over 32000/);
  const bet = await fixture(t, { changes: { description: 'MUTUAL WAGER TERMS\nA bet on a game.' } });
  await assert.rejects(runCreate(bet.lib, bet.env), /A mutual wager cannot be created in direct mode/);
  for (const f of [bad, long, bet]) { assert.deepEqual(f.reviews, []); await assert.rejects(f.state(), /ENOENT/); assert.deepEqual(f.sent, []); assert.deepEqual(f.ipfs.counts(), { pins: 0, reads: 0 }); assert.equal(f.apiCalls(), 0); }
  assert.throws(() => evaluationFiles({ ...config, description: 'x'.repeat(40000) }, { juryNodes: config.juryNodes, outcomes: 2, rubricCid: 'Qm', maxQueryChars: 32000 }), /Shorten the description or the criteria by \d+ characters/);
});

test('direct creation signs nothing when a pin cannot be proved: another CID answered, or bytes that do not come back', async (t) => {
  const lying = await fixture(t, { ipfs: memoryIpfs({ lie: true }) });
  await assert.rejects(runCreate(lying.lib, lying.env), /is not the CID of the bytes sent/);
  const dark = await fixture(t, { ipfs: memoryIpfs({ serve: false }) });
  await assert.rejects(runCreate(dark.lib, dark.env), /Pin not readable: .* Nothing was signed/);
  for (const f of [lying, dark]) {
    assert.deepEqual(f.sent, []);
    assert.equal((await f.state()).status, 'DIRECT_PIN_PENDING');
    f.args.resume = `${f.file}.state.json`;
    await assert.rejects(runCreate(f.lib, f.env), /was not pinned and read back in the earlier run, and nothing was signed/);
  }
});

test('direct creation stopped after the pins and before the signature resumes from its state: no second pin, one transaction', async (t) => {
  const f = await fixture(t);
  const send = f.lib.sendTx; let stop = true;
  f.lib.sendTx = async (...a) => { if (stop) throw new Error('stopped before signing'); return send(...a); };
  await assert.rejects(runCreate(f.lib, f.env), /stopped before signing/);
  assert.equal((await f.state()).status, 'DIRECT_PINNED');
  assert.deepEqual(f.ipfs.counts(), { pins: 2, reads: 2 });
  stop = false; f.args.resume = `${f.file}.state.json`;
  await runCreate(f.lib, f.env);
  assert.deepEqual(f.sent, ['createBounty']);
  assert.deepEqual(f.ipfs.counts(), { pins: 2, reads: 2 });
  assert.equal((await f.state()).status, 'CREATED_DIRECT');
  assert.equal(f.created().evaluationCid, (await f.state()).response.job.evaluationCid);
});

test('a direct dry run pins nothing, writes no state and still reviews the exact transaction', async (t) => {
  const f = await fixture(t, { dryRun: true });
  await runCreate(f.lib, f.env);
  assert.deepEqual(f.sent, []);
  assert.deepEqual(f.ipfs.counts(), { pins: 0, reads: 0 });
  await assert.rejects(f.state(), /ENOENT/);
  assert.ok(f.reviews.flat().some((x) => x?.includes('Submission deadline:')));
});

test('the pin target: each backend\'s request, the token never in a refusal, and the configuration\'s refusals', async (t) => {
  const seen = [];
  const answer = (body) => async (url, init) => { seen.push({ url: String(url), auth: init.headers.authorization ?? null, names: [...init.body.keys()] }); return new Response(body); };
  const bytes = Buffer.from('some bytes');
  assert.equal(await createPinner({ backend: 'kubo', url: 'http://127.0.0.1:5001' }, { fetch: answer(`{"Hash":"${rawCid(bytes)}"}\n`) }).pin(bytes, 'f'), rawCid(bytes));
  assert.match(seen[0].url, /^http:\/\/127\.0\.0\.1:5001\/api\/v0\/add\?pin=true&cid-version=1&raw-leaves=true&hash=sha2-256&quieter=true$/);
  assert.equal(seen[0].auth, null);
  assert.equal(await createPinner({ backend: 'pinata', url: 'https://api.pinata.cloud', token: 'SECRET-TOKEN' }, { fetch: answer('{"IpfsHash":"bafyX"}') }).pin(bytes, 'f'), 'bafyX');
  assert.equal(seen[1].url, 'https://api.pinata.cloud/pinning/pinFileToIPFS');
  assert.equal(seen[1].auth, 'Bearer SECRET-TOKEN');
  assert.deepEqual(seen[1].names, ['file', 'pinataOptions', 'pinataMetadata']);
  // a service that echoes the token in its error is never quoted
  const refused = createPinner({ backend: 'filebase', url: 'https://rpc.filebase.io', token: 'SECRET-TOKEN' }, { fetch: async () => new Response('bad token SECRET-TOKEN', { status: 401 }) });
  await assert.rejects(refused.pin(bytes, 'f'), (e) => /filebase answered HTTP 401/.test(e.message) && !e.message.includes('SECRET-TOKEN'));
  // a CID the escrow cannot store
  await assert.rejects(pinVerified({ pin: async () => 'not a cid!' }, bytes, 'f', { gateway: 'https://g.invalid', fetch: async () => new Response('') }), /no CID the escrow can store/);
  // a gateway that serves other bytes under the CID
  await assert.rejects(pinVerified({ pin: async () => rawCid(bytes) }, bytes, 'f', { gateway: 'https://g.invalid', fetch: async () => new Response('other') }), /serves other bytes/);
  // the environment
  const ok = { VERDIKTA_PIN_BACKEND: 'kubo', VERDIKTA_PIN_URL: 'http://127.0.0.1:5001', VERDIKTA_IPFS_GATEWAY: 'https://ipfs.io' };
  assert.deepEqual(pinConfigFromEnv(ok), { backend: 'kubo', url: 'http://127.0.0.1:5001', token: null, gateway: 'https://ipfs.io' });
  assert.throws(() => pinConfigFromEnv({}), /set VERDIKTA_PIN_BACKEND to kubo, filebase or pinata/);
  assert.throws(() => pinConfigFromEnv({ VERDIKTA_PIN_BACKEND: 'kubo', VERDIKTA_IPFS_GATEWAY: 'https://ipfs.io' }), /kubo needs VERDIKTA_PIN_URL/);
  assert.throws(() => pinConfigFromEnv({ ...ok, VERDIKTA_IPFS_GATEWAY: '' }), /set VERDIKTA_IPFS_GATEWAY/);
  assert.throws(() => pinConfigFromEnv({ VERDIKTA_PIN_BACKEND: 'pinata', VERDIKTA_IPFS_GATEWAY: 'https://ipfs.io' }), /pinata needs a token/);
  assert.equal(pinConfigFromEnv({ VERDIKTA_PIN_BACKEND: 'pinata', VERDIKTA_IPFS_GATEWAY: 'https://ipfs.io', VERDIKTA_PIN_TOKEN: 'abc' }).url, 'https://api.pinata.cloud');
  // the token file: mode 600, outside the skill
  const dir = await mkdtemp(`${tmpdir()}/verdikta-pin-token-`); t.after(() => rm(dir, { recursive: true, force: true }));
  const file = `${dir}/token`; await writeFile(file, 'from-file\n', { mode: 0o600 });
  assert.equal(pinConfigFromEnv({ VERDIKTA_PIN_BACKEND: 'filebase', VERDIKTA_IPFS_GATEWAY: 'https://ipfs.io', VERDIKTA_PIN_TOKEN_FILE: file }).token, 'from-file');
  await chmod(file, 0o644);
  assert.throws(() => pinConfigFromEnv({ VERDIKTA_PIN_BACKEND: 'filebase', VERDIKTA_IPFS_GATEWAY: 'https://ipfs.io', VERDIKTA_PIN_TOKEN_FILE: file }), /VERDIKTA_PIN_TOKEN_FILE must not be readable or writable by group or others/);
});

test('directCreation answers as the API does: a transaction for createBounty with the pinned package and the deadline', async () => {
  const { creationTerms } = await import('../_transaction-guards.js');
  const ipfs = memoryIpfs();
  const terms = creationTerms(config), now = 1_800_000_000;
  const made = await directCreation({ config, terms, network: 'base', juryNodes: config.juryNodes, maxQueryChars: 32000, now, pinner: ipfs.pinner, gateway: ipfs.gateway, fetch: ipfs.fetch, pinOptions: { readBackMs: 20, pollMs: 1 } });
  assert.equal(made.response.success, true);
  assert.equal(made.response.job.submissionCloseTime - made.response.job.submissionOpenTime, 86400);
  const p = iface.decodeFunctionData('createBounty', made.response.onChain.transaction.data)[0];
  assert.equal(p.evaluationCid, made.evaluationCid);
  assert.equal(Number(p.submissionDeadline), now + 86400);
  assert.equal(made.response.onChain.transaction.to, d.address);
  assert.equal(JSON.parse(ipfs.files.get(made.rubricCid)).createdAt, new Date(now * 1000).toISOString());
});

test('the website\'s sync reads a package made here: the title, the description and the jury, from the archive alone', async () => {
  // utils/syncService.js is what lists a bounty the site did not create: it reads the package under the bounty's CID
  const sync = createRequire(new URL('../../../../example-bounty-program/server/package.json', import.meta.url))('./utils/syncService.js');
  const { creationTerms } = await import('../_transaction-guards.js');
  const ipfs = memoryIpfs();
  const made = await directCreation({ config, terms: creationTerms(config), network: 'base', juryNodes: config.juryNodes, maxQueryChars: 32000, pinner: ipfs.pinner, gateway: ipfs.gateway, fetch: ipfs.fetch, pinOptions: { readBackMs: 20, pollMs: 1 } });
  const meta = await sync.fetchEvaluationMetadata(made.evaluationCid, { reads: { begin: () => true, end: () => {}, finish: () => {}, done: () => {} }, fetchGateway: async (_gateway, cid) => ipfs.files.get(cid) ?? null });
  assert.equal(meta.invalidPackage, undefined, JSON.stringify(meta));
  assert.equal(meta.title, config.title);
  assert.ok(String(meta.description).includes(config.description), meta.description);
  assert.deepEqual(meta.juryNodes.map((n) => [n.provider, n.model, n.runs, n.weight]), config.juryNodes.map((n) => [n.provider, n.model, n.runs, n.weight]));
});

test('the pin and the read-back over real HTTP: a stand-in IPFS node receives the bytes whole and serves them back', async (t) => {
  // a local server in the shape of kubo's /api/v0/add and a gateway's /ipfs/<cid>; no outside network
  const stored = new Map();
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.method === 'POST' && req.url.startsWith('/api/v0/add')) {
        const body = Buffer.concat(chunks), boundary = /boundary=(.+)$/.exec(req.headers['content-type'])[1];
        const head = body.indexOf('\r\n\r\n') + 4, tail = body.lastIndexOf(`\r\n--${boundary}--`);
        const bytes = body.subarray(head, tail), cid = rawCid(bytes);
        stored.set(cid, bytes);
        res.end(JSON.stringify({ Name: 'f', Hash: cid, Size: String(bytes.length) }) + '\n');
      } else if (req.method === 'GET' && stored.has(req.url.replace('/ipfs/', ''))) res.end(stored.get(req.url.replace('/ipfs/', '')));
      else { res.statusCode = 404; res.end(); }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r)); t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}`;
  const cfg = pinConfigFromEnv({ VERDIKTA_PIN_BACKEND: 'kubo', VERDIKTA_PIN_URL: origin, VERDIKTA_IPFS_GATEWAY: origin });
  const bytes = storedZip([{ name: 'manifest.json', bytes: Buffer.from('{"a":1}') }, { name: 'primary_query.json', bytes: Buffer.alloc(70000, 7) }]);
  const cid = await pinVerified(createPinner(cfg), bytes, 'evaluation.zip', { gateway: cfg.gateway, readBackMs: 5000, pollMs: 10 });
  assert.equal(cid, rawCid(bytes));
  assert.ok(stored.get(cid).equals(bytes));
});

// ---- class coverage, from the keeper ----

// A keeper with `arbiters` in the class ({ key, operator, owner, eligible }): by default eight eligible ones, each with
// an operator contract of its own and an owner of its own. `eligible` overrides the keeper's count at the fee ceiling.
const ARBITER = (n, over = {}) => ({ key: '0x' + String(n).padStart(64, '0'), operator: '0x' + String(n).padStart(40, 'a'), owner: '0x' + String(n).padStart(40, 'b'), eligible: true, ...over });
const EIGHT = Array.from({ length: 8 }, (_, i) => ARBITER(i + 1));
const NO_CAP = (1n << 256n) - 1n;
function keeperWorld({ eligible, arbiters = EIGHT, slots = 10n, listed = 10n, maxScan = 400n, fail = null, quorum = 3, selectable, scansAll = true } = {}) {
  const asked = [];
  const count = () => eligible ?? BigInt(arbiters.filter((a) => a.eligible).length);
  const contract = (address, abi) => {
    const text = abi.join(' ');
    if (text.includes('keeper()')) return { keeper: async () => { if (fail === 'keeper') throw new Error('no keeper'); return '0x' + '77'.repeat(20); } };
    if (text.includes('beacons()')) return { beacons: async () => { if (fail === 'beacons') throw new Error('x'); return '0x' + '88'.repeat(20); } };
    if (text.includes('quorum()')) return { quorum: async () => BigInt(quorum) };
    if (text.includes('owner()')) return { owner: async () => { const a = arbiters.find((x) => x.operator === address); if (!a || a.owner === null) throw new Error('no owner'); return a.owner; } };
    return {
      eligibleCount: async (cls, fee) => {
        asked.push([cls, fee]);
        if (fail === 'eligibleCount') throw Object.assign(new Error('long'), { shortMessage: 'execution reverted' });
        return fee === NO_CAP ? BigInt(selectable ?? arbiters.length) : count();
      },
      classStats: async () => { if (fail === 'classStats') throw new Error('x'); return { slots, listed, ghosts: 0n, 0: slots }; },
      maxScan: async () => maxScan,
      scansAll: async () => scansAll,
      classKeys: async (cls, offset, limit) => { if (fail === 'classKeys') throw Object.assign(new Error('long'), { shortMessage: 'unknown function' }); return arbiters.slice(Number(offset), Number(offset + limit)).map((a) => a.key); },
      isEligible: async (key) => arbiters.find((a) => a.key === key).eligible,
      getArbiter: async (key) => ({ oracle: arbiters.find((a) => a.key === key).operator }),
    };
  };
  return { contract, asked };
}
const OPERATORS_8 = { checked: true, eligible: 8, distinct: 8, dominant: EIGHT[0].owner, dominantCount: 1, creatorOperated: null }; // the first of eight equals

test('class coverage is the keeper\'s own count: none eligible is a refusal, fewer than the jury a warning, an unreadable keeper is said and passed', async () => {
  const { classCoverage } = await import('../_direct.js');
  const ask = (world, K = 6) => classCoverage({ provider: {}, aggregatorAddress: '0x' + '66'.repeat(20), classId: 128, maxOracleFee: 100n, K, contract: world.contract });
  const fine = keeperWorld();
  assert.deepEqual(await ask(fine), { checked: true, eligible: 8, slots: 10, listed: 10, maxScan: 400, beacons: null, operators: OPERATORS_8, refusal: null, warnings: [] });
  assert.deepEqual(fine.asked, [[128n, 100n]], 'asked for the class at the bounty\'s fee ceiling');
  const none = await ask(keeperWorld({ eligible: 0n }));
  assert.match(none.refusal, /No arbiter registered for class 128 is selectable and priced at or below this bounty's fee ceiling \(100 wei\)\. Every draw would fail/);
  assert.equal(none.operators, null, 'a refusal reads no further');
  const few = await ask(keeperWorld({ arbiters: EIGHT.slice(0, 3) }));
  assert.equal(few.refusal, null);
  assert.match(few.warnings[0], /Only 3 arbiter\(s\) in class 128 .* this jury draws 6: the draw repeats arbiters/);
  const long = await ask(keeperWorld({ slots: 900n, maxScan: 400n }));
  assert.match(long.warnings[0], /list has 900 slots and a draw visits at most 400 of them/);
  for (const fail of ['keeper', 'eligibleCount']) {
    const unread = await ask(keeperWorld({ fail }));
    assert.deepEqual([unread.checked, unread.refusal, unread.eligible], [false, null, null]);
    assert.match(unread.warnings[0], /Could not check that an arbiter can serve class 128 at this fee/);
  }
  // the list's health is extra: the count stands without it, and so do the operators
  const noStats = await ask(keeperWorld({ fail: 'classStats' }));
  assert.deepEqual([noStats.checked, noStats.eligible, noStats.slots, noStats.listed, noStats.maxScan, noStats.refusal], [true, 8, null, null, null, null]);
  assert.equal(noStats.operators.checked, false);
  assert.match(noStats.warnings[0], /Not checked: whether one operator holds most of class 128's eligible arbiters/);
});

test('operator concentration: one owner with half the eligible pool is a warning, unknown owners count apart, and the creator\'s own arbiters are said', async () => {
  const { classCoverage, MAX_OPERATOR_READS } = await import('../_direct.js');
  const ask = (world, extra = {}) => classCoverage({ provider: {}, aggregatorAddress: '0x' + '66'.repeat(20), classId: 128, maxOracleFee: 100n, K: 6, contract: world.contract, ...extra });
  const BIG = '0x' + 'c'.repeat(40);
  // one owner behind four operator contracts of eight eligible: half the pool
  const half = await ask(keeperWorld({ arbiters: EIGHT.map((a, i) => (i < 4 ? { ...a, owner: BIG } : a)) }));
  assert.deepEqual(half.operators, { checked: true, eligible: 8, distinct: 5, dominant: BIG, dominantCount: 4, creatorOperated: null });
  assert.deepEqual(half.warnings, [`${BIG} controls 4 of the 8 eligible arbiter(s), at least half the pool. A single party could dominate the jury.`]);
  assert.equal(half.refusal, null, 'a warning only, as on the site');
  // three of eight is under half: no warning
  const under = await ask(keeperWorld({ arbiters: EIGHT.map((a, i) => (i < 3 ? { ...a, owner: BIG } : a)) }));
  assert.deepEqual([under.operators.dominantCount, under.warnings], [3, []]);
  // one operator contract holding several arbiters is one party, whoever owns it
  const shared = await ask(keeperWorld({ arbiters: EIGHT.map((a, i) => (i < 5 ? { ...a, operator: EIGHT[0].operator, owner: EIGHT[0].owner } : a)) }));
  assert.deepEqual([shared.operators.distinct, shared.operators.dominantCount], [4, 5]);
  // only eligible arbiters count: the owner's four priced-out ones do not make it dominant
  const priced = await ask(keeperWorld({ arbiters: EIGHT.map((a, i) => (i < 4 ? { ...a, owner: BIG, eligible: false } : a)) }));
  assert.deepEqual([priced.eligible, priced.operators.eligible, priced.operators.dominantCount], [4, 4, 1]);
  assert.match(priced.warnings[0], /Only 4 arbiter\(s\)/);
  assert.equal(priced.warnings.length, 1);
  // an operator whose owner cannot be read is its own party, and is not named
  const unknown = await ask(keeperWorld({ arbiters: [ARBITER(1, { owner: null }), ARBITER(2, { owner: null })] }));
  assert.deepEqual(unknown.operators, { checked: true, eligible: 2, distinct: 2, dominant: null, dominantCount: 1, creatorOperated: null });
  assert.match(unknown.warnings.at(-1), /^One operator controls 1 of the 2 eligible arbiter\(s\), at least half the pool/);
  // the creator's own: as the owner of an operator, or as the operator itself (any letter case)
  const mine = await ask(keeperWorld({ arbiters: EIGHT.map((a, i) => (i === 0 ? { ...a, owner: BIG } : a)) }), { creator: BIG.toUpperCase().replace('0X', '0x') });
  assert.equal(mine.operators.creatorOperated, 1);
  assert.deepEqual(mine.warnings, ['The bounty\'s creator operates 1 of the 8 arbiter(s) that can be drawn.']);
  assert.equal((await ask(keeperWorld(), { creator: EIGHT[2].operator })).operators.creatorOperated, 1);
  assert.equal((await ask(keeperWorld(), { creator: BIG })).operators.creatorOperated, 0);
  // a keeper from before classKeys: not checked, and said; the count stands
  const old = await ask(keeperWorld({ fail: 'classKeys' }));
  assert.deepEqual([old.checked, old.eligible, old.refusal, old.operators.checked], [true, 8, null, false]);
  assert.deepEqual(old.warnings, ['Not checked: whether one operator holds most of class 128\'s eligible arbiters (this keeper does not list a class\'s arbiters: unknown function).']);
  // a class too long to read is said, never half read
  const many = Array.from({ length: MAX_OPERATOR_READS + 1 }, (_, i) => ARBITER(i + 1));
  const big = await ask(keeperWorld({ arbiters: many, slots: BigInt(many.length), listed: BigInt(many.length), maxScan: 2000n }));
  assert.equal(big.operators.checked, false);
  assert.match(big.warnings[0], new RegExp(`the class lists ${many.length} arbiters, more than the ${MAX_OPERATOR_READS} this reads`));
});

test('a beacon bounty\'s quorum: enough selectable arbiters at any fee, or a warning; nothing is read for a bounty without beacons', async () => {
  const { classCoverage } = await import('../_direct.js');
  const ask = (world, withBeacons = true) => classCoverage({ provider: {}, aggregatorAddress: '0x' + '66'.repeat(20), classId: 128, maxOracleFee: 100n, K: 6, contract: world.contract, withBeacons });
  const fine = keeperWorld({ quorum: 3 });
  const ok = await ask(fine);
  assert.deepEqual(ok.beacons, { quorum: 3, selectable: 8, scansAll: true });
  assert.deepEqual(ok.warnings, []);
  assert.deepEqual(fine.asked, [[128n, 100n], [128n, NO_CAP]], 'beacons have no fee cap: counted at no ceiling');
  const short = await ask(keeperWorld({ quorum: 5, selectable: 4 }));
  assert.equal(short.refusal, null, 'a warning only, as on the site');
  assert.match(short.warnings[0], /the beacon stage needs 5 selectable arbiter\(s\) in class 128 \(beacons have no fee cap\), but only 4 are\. A beacon contract with the thin-pool rule \(in the source since 2026-12-29\) repeats the ones there are to fill the stage, so the draw's seed rests on those alone; an earlier one fails the draw at the beacon stage \(refunded\)\./);
  const unread = await ask(keeperWorld({ fail: 'beacons' }));
  assert.equal(unread.beacons.quorum, null);
  assert.match(unread.warnings[0], /uses beacons, but the beacon quorum could not be read/);
  const long = await ask(keeperWorld({ scansAll: false }));
  assert.match(long.warnings[0], /Class 128 is longer than one selection walk covers.*After a beacon stage a draw that finds none sends the unspent prepay to the arbiter pool/);
  const without = keeperWorld({ quorum: 99 });
  const plain = await ask(without, false);
  assert.equal(plain.beacons, null);
  assert.deepEqual(plain.warnings, []);
  assert.deepEqual(without.asked, [[128n, 100n]]);
});

test('direct creation refuses a class no arbiter can serve, before any review, state file or pin; with arbiters it goes on', async (t) => {
  const withKeeper = (f, world) => {
    const inner = f.env.contract;
    f.env.contract = (address, abi, provider) => (Array.isArray(abi) && abi.some((x) => /keeper\(\)|eligibleCount/.test(x)) ? world.contract(address, abi) : inner(address, abi, provider));
  };
  const empty = await fixture(t);
  withKeeper(empty, keeperWorld({ eligible: 0n }));
  await assert.rejects(runCreate(empty.lib, empty.env), /No arbiter registered for class 128 is selectable/);
  assert.deepEqual(empty.sent, []); assert.deepEqual(empty.reviews, []); assert.deepEqual(empty.ipfs.counts(), { pins: 0, reads: 0 });
  await assert.rejects(empty.state(), /ENOENT/);
  const served = await fixture(t);
  const world = keeperWorld();
  withKeeper(served, world);
  await runCreate(served.lib, served.env);
  assert.deepEqual(served.sent, ['createBounty']);
  assert.equal(world.asked.length, 1);
  assert.equal(world.asked[0][1], served.created().oracle.maxOracleFee, 'the count is asked at the fee ceiling the bounty stores');
});

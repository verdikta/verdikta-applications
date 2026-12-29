// Direct mode's submission (VERDIKTA_DIRECT=1): submit_to_bounty.js with the website unreachable. The bounty's
// evaluation package is read from IPFS, the work archive is built on the site's file rules, pinned and read back, and
// every transaction is encoded here.
import './_v2-deployment.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { deflateRawSync } from 'node:zlib';
import { runSubmit } from '../submit_to_bounty.js';
import { iface, deployments, verifyTransaction } from '../_transaction-guards.js';
import { submissionArchive, readEvaluationPackage, imageSize, MAX_ARCHIVE_BYTES } from '../_direct.js';
import { storedZip, readZip, crc32 } from '../_zip.js';
import { rawCid } from '../_pin.js';

const serverRequire = createRequire(new URL('../../../../example-bounty-program/server/package.json', import.meta.url));
const d = deployments.base;
const hunter = '0x1111111111111111111111111111111111111111', creator = '0x3333333333333333333333333333333333333333';
const hash = '0x' + '1'.repeat(64);
const policy = { maxValueWei: '2000000000000000', maxTotalWei: '5000000000000000', maxGasLimit: '500000', maxFeePerGasWei: '2', maxPriorityFeePerGasWei: '1' };
const ZERO = '0x0000000000000000000000000000000000000000';

/** An evaluation package as the site builds one, and its CID. */
function evaluationPackage(description = 'Write a short note.') {
  const shared = serverRequire('../shared/evaluationPackage.js');
  const { manifest, primaryQuery } = shared.evaluationPackageFiles({ rubricCid: 'Qm' + 'r'.repeat(44), jobTitle: 'Note', jobDescription: description, workProductType: 'research', juryNodes: [{ provider: 'openai', model: 'm', runs: 1, weight: 1 }], rubricCriteria: [{ id: 'clear', description: 'Clear', weight: 1, must: false }] });
  const bytes = storedZip([{ name: 'manifest.json', bytes: Buffer.from(JSON.stringify(manifest)) }, { name: 'primary_query.json', bytes: Buffer.from(JSON.stringify(primaryQuery)) }]);
  return { bytes, cid: rawCid(bytes) };
}

function memoryIpfs(seed = []) {
  const files = new Map(seed.map((b) => [rawCid(b), b])); let pins = 0;
  const pinner = { backend: 'kubo', pin: async (bytes) => { pins++; const cid = rawCid(bytes); files.set(cid, Buffer.from(bytes)); return cid; } };
  const fetch = async (url) => { const got = files.get(new URL(url).pathname.replace('/ipfs/', '')); return got ? new Response(got) : new Response('', { status: 404 }); };
  return { files, pinner, fetch, gateway: 'https://gateway.invalid', pins: () => pins };
}

async function fixture(t, { windowed = false, files = { 'report.md': '# Report\nThe work.' }, pkg = evaluationPackage(), narrative = null, dryRun = false, next = 'AWAIT_ORACLE' } = {}) {
  const dir = await mkdtemp(`${tmpdir()}/verdikta-direct-submit-`); t.after(() => rm(dir, { recursive: true, force: true }));
  const paths = [];
  for (const [name, body] of Object.entries(files)) { await writeFile(`${dir}/${name}`, body); paths.push(`${dir}/${name}`); }
  const ipfs = memoryIpfs([pkg.bytes]);
  const args = { jobId: '7', file: paths, state: `${dir}/state.json`, ...(narrative ? { narrative } : {}) };
  const sent = [], reviews = []; let apiCalls = 0, submitted = null;
  const bounty = { creator, evaluationCid: pkg.cid, targetHunter: ZERO, creatorAssessmentWindowSize: windowed ? 3600n : 0n, bond: 23n, quota: 4n, forfeitLine: 2n, juryK: 6n, juryM: 5n, juryN: 4n, juryP: 3n, juryTimeout: 900n, requestedClass: 128n, threshold: 85n };
  const provider = { destroy() {}, getTransaction: async () => null, getTransactionReceipt: async () => null };
  const wallet = { address: hunter, connect() { return { ...this, provider }; } };
  const lib = {
    arg: (n) => args[n] ?? null, argAll: (n) => args[n] || [], hasFlag: (n) => windowed && n === 'accept-creator-trust', getNetwork: () => 'base', providerFor: () => provider, loadWallet: async () => wallet,
    loadApiKey: async () => { throw new Error('direct mode reads no API key'); }, preflightDeployment: async () => d.address, loadSpendPolicy: async () => policy, isDryRun: () => dryRun, confirmSpendOrExit: async (r) => reviews.push(r),
    sendTx: async (signer, method, tx, opts) => {
      verifyTransaction(tx, { network: 'base', method, args: opts.args, value: opts.exactValueWei ?? 0n, maxValueWei: policy.maxValueWei });
      if (dryRun) return null;
      await opts.onSigned?.({ hash }); sent.push({ method, value: BigInt(tx.value), args: opts.args });
      if (method === 'startPreparedSubmission') return { status: 1, hash, logs: [] };
      submitted = opts.args[2];
      return { status: 1, hash, logs: [{ address: d.address, ...iface.encodeEventLog(iface.getEvent('SubmissionPrepared'), [7, 0, hunter, creator, 100n, pkg.cid]) }] };
    },
  };
  const env = {
    direct: true, baseUrl: 'https://mock.invalid', pause: async () => {},
    pinTarget: { pinner: ipfs.pinner, gateway: ipfs.gateway, options: { readBackMs: 20, pollMs: 1 } },
    fetchApi: async (url) => { if (new URL(url).host === 'gateway.invalid') return ipfs.fetch(url); apiCalls++; throw new Error('the website was called'); },
    contract: () => ({ getBounty: async () => bounty, excludedClasses: async () => 0n, isAcceptingSubmissions: async () => true, juryProblem: async () => '',
      getSubmission: async () => ({ hunter, hunterCid: submitted }), nextAction: async () => next, startValue: async () => 123n, requiredPrepay: async () => 100n }),
  };
  return { lib, env, args, dir, ipfs, sent, reviews, apiCalls: () => apiCalls, submitted: () => submitted, state: async () => JSON.parse(await readFile(args.state, 'utf8')) };
}

test('the vendored submission rules and description reader are the server\'s files byte for byte', () => {
  for (const [from, to] of [['shared/submissionPackage.js', '_submission-package.cjs'], ['server/utils/taskDescription.js', '_task-description.cjs']]) {
    const source = readFileSync(new URL(`../../../../example-bounty-program/${from}`, import.meta.url), 'utf8');
    const copy = readFileSync(new URL(`../${to}`, import.meta.url), 'utf8');
    const mark = '// ---- end of vendored header ----\n';
    assert.equal(copy.slice(copy.indexOf(mark) + mark.length), source, `${to}: run node sync_contract_assets.js`);
  }
  assert.equal(MAX_ARCHIVE_BYTES, 64 * 1024 * 1024);
});

test('direct submission: no website call; the archive the site would build is pinned and read back; one submitAndStart with the live start value', async (t) => {
  const f = await fixture(t, { files: { 'report.md': '# Report\nThe work.', 'data.csv': 'a,b\n1,2\n' }, narrative: 'Here is my work.' });
  await runSubmit(f.lib, f.env);
  assert.equal(f.apiCalls(), 0);
  assert.equal(f.ipfs.pins(), 1);
  assert.deepEqual(f.sent.map((s) => [s.method, s.value]), [['submitAndStart', 123n]]);
  const cid = f.submitted();
  assert.equal((await f.state()).hunterCid, cid);
  const files = readZip(f.ipfs.files.get(cid));
  assert.deepEqual([...files.keys()], ['manifest.json', 'primary_query.json', 'submission/report.md', 'submission/data.csv']);
  // the manifest and the query: the server's own builder, for the same files
  const want = serverRequire('../shared/submissionPackage.js').hunterSubmissionFiles({ workProducts: [{ name: 'report.md', type: 'application/octet-stream' }, { name: 'data.csv', type: 'application/octet-stream' }], submissionNarrative: 'Here is my work.' });
  assert.deepEqual(JSON.parse(files.get('manifest.json')), want.manifest);
  assert.deepEqual(JSON.parse(files.get('primary_query.json')), want.primaryQuery);
  assert.equal(files.get('submission/report.md').toString(), '# Report\nThe work.');
  // the server's own reader opens it
  const AdmZip = serverRequire('adm-zip');
  assert.deepEqual(new AdmZip(f.ipfs.files.get(cid)).getEntries().map((e) => e.entryName), [...files.keys()]);
  assert.ok(f.reviews.flat().some((x) => /Direct mode: no website call\. The work files are pinned to your pin target \(kubo\)/.test(x ?? '')));
});

test('direct submission on a windowed bounty: prepare with no value, then the start with the live start value, both encoded here', async (t) => {
  const f = await fixture(t, { windowed: true, next: 'START' });
  await runSubmit(f.lib, f.env);
  assert.equal(f.apiCalls(), 0);
  assert.deepEqual(f.sent.map((s) => [s.method, s.value]), [['prepareSubmission', 0n], ['startPreparedSubmission', 123n]]);
});

test('direct submission refuses files the site refuses, before any review, state file or pin', async (t) => {
  const zipHead = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]);
  const tallPng = Buffer.alloc(24); Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(tallPng); tallPng.writeUInt32BE(2560, 16); tallPng.writeUInt32BE(12268, 20);
  for (const [files, pattern] of [
    [{ 'empty.md': '' }, /empty\.md is 0 bytes/],
    [{ 'work.zip': 'x' }, /files of type \.zip are not taken/],
    [{ 'renamed.txt': zipHead }, /renamed\.txt is actually a ZIP archive \(detected by content\)/],
    [{ 'tall.png': tallPng }, /tall\.png is 2560 x 12268 px .* too large for the AI models/],
    [{ 'bad name$.md': 'x' }, /rename it to letters, digits/],
  ]) {
    const f = await fixture(t, { files });
    await assert.rejects(runSubmit(f.lib, f.env), (e) => /Submission files refused, nothing pinned/.test(e.message) && pattern.test(e.message), JSON.stringify(Object.keys(files)));
    assert.deepEqual(f.sent, []); assert.deepEqual(f.reviews, []); assert.equal(f.ipfs.pins(), 0);
    await assert.rejects(f.state(), /ENOENT/);
  }
  await assert.rejects(submissionArchive({ files: [] }), /takes 1 to 10 files/);
  await assert.rejects(submissionArchive({ files: Array(11).fill('/x/a.md'), read: async () => Buffer.from('x') }), /takes 1 to 10 files/);
  await assert.rejects(submissionArchive({ files: ['/x/a.md', '/y/A.md'], read: async () => Buffer.from('x') }), /two files have this name/);
  await assert.rejects(submissionArchive({ files: ['/x/a.md'], narrative: 'w '.repeat(201), read: async () => Buffer.from('x') }), /The narrative is 201 words; the most is 200/);
  // a .docx is ZIP-based and taken
  assert.ok((await submissionArchive({ files: ['/x/a.docx'], read: async () => zipHead })).length > 0);
});

test('direct submission stops when the bounty\'s evaluation package cannot be evaluated against', async (t) => {
  const notZip = { bytes: Buffer.from('<html>gateway error</html>'), cid: rawCid(Buffer.from('<html>gateway error</html>')) };
  const f = await fixture(t, { pkg: notZip });
  await assert.rejects(runSubmit(f.lib, f.env), /evaluation package .* cannot be read: not a ZIP archive\. Do not submit/);
  const noJury = storedZip([{ name: 'manifest.json', bytes: Buffer.from('{"primary":{"filename":"primary_query.json"}}') }, { name: 'primary_query.json', bytes: Buffer.from('{"query":"q"}') }]);
  const g = await fixture(t, { pkg: { bytes: noJury, cid: rawCid(noJury) } });
  await assert.rejects(runSubmit(g.lib, g.env), /has no query or no jury models/);
  const missing = await fixture(t);
  missing.ipfs.files.clear();
  await assert.rejects(runSubmit(missing.lib, missing.env), /The gateway answered HTTP 404/);
  for (const x of [f, g, missing]) { assert.deepEqual(x.sent, []); assert.equal(x.ipfs.pins(), 0); }
});

test('a package made by the site (deflated) is read, and its description is the one the site reads', async () => {
  const shared = serverRequire('../shared/evaluationPackage.js');
  const description = 'Line one.\n\n=== A HEADER OF ITS OWN ===\nLine two.';
  const { manifest, primaryQuery } = shared.evaluationPackageFiles({ rubricCid: 'Qm' + 'r'.repeat(44), jobTitle: 'Note', jobDescription: description, juryNodes: [{ provider: 'openai', model: 'm', runs: 1, weight: 1 }], rubricCriteria: [{ id: 'c', description: 'C', weight: 1, must: false }] });
  const AdmZip = serverRequire('adm-zip');
  const zip = new AdmZip(); zip.addFile('manifest.json', Buffer.from(JSON.stringify(manifest, null, 2))); zip.addFile('primary_query.json', Buffer.from(JSON.stringify(primaryQuery, null, 2)));
  const bytes = zip.toBuffer(), ipfs = memoryIpfs([bytes]);
  assert.ok(bytes.includes(deflateRawSync(Buffer.from(JSON.stringify(primaryQuery, null, 2))).subarray(0, 16)), 'the fixture is deflated');
  const read = await readEvaluationPackage({ cid: rawCid(bytes), gateway: ipfs.gateway, fetch: ipfs.fetch });
  assert.equal(read.description, description);
  assert.equal(read.description, serverRequire('./utils/taskDescription.js').extractTaskDescription(primaryQuery.query));
  assert.equal(read.juryNodes.length, 1);
});

test('readZip keeps its bounds, and imageSize reads a PNG\'s and a JPEG\'s header', () => {
  const zip = storedZip([{ name: 'a.txt', bytes: Buffer.alloc(100, 1) }, { name: 'b.txt', bytes: Buffer.alloc(100, 2) }]);
  assert.throws(() => readZip(zip, { maxEntries: 1 }), /has 2 entries, over the 1 read here/);
  assert.throws(() => readZip(zip, { maxBytes: 150 }), /unpacks to more than 150 bytes/);
  const bad = Buffer.from(zip); bad[40] ^= 0xff;
  assert.throws(() => readZip(bad), /does not match its checksum/);
  assert.throws(() => readZip(Buffer.from('nothing')), /not a ZIP archive/);
  assert.equal(crc32(Buffer.alloc(0)), 0);
  const jpeg = Buffer.concat([Buffer.from('ffd8ffe000104a46494600010100000100010000', 'hex'), Buffer.from('ffc0001108', 'hex'), Buffer.from([0x01, 0x90, 0x02, 0x80]), Buffer.alloc(12)]);
  assert.deepEqual(imageSize(jpeg), { format: 'JPEG', width: 640, height: 400 });
  assert.equal(imageSize(Buffer.from('plain text, long enough')), null);
  assert.equal(imageSize(Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(20)])).unreadable, true);
});

test('a direct dry run with a given work CID pins nothing and signs nothing', async (t) => {
  const f = await fixture(t, { dryRun: true });
  f.args.hunterCid = 'Qm' + 'b'.repeat(44);
  await runSubmit(f.lib, f.env);
  assert.deepEqual(f.sent, []); assert.equal(f.ipfs.pins(), 0); assert.equal(f.apiCalls(), 0);
});

test('a bounty for preflight, from the escrow and IPFS alone: the job fields, and a package that cannot be read is said', async () => {
  const { directJob } = await import('../_direct.js');
  const pkg = evaluationPackage('Write a short note.');
  const ipfs = memoryIpfs([pkg.bytes]);
  const escrow = { getBounty: async (id) => { assert.equal(id, 7n); return { evaluationCid: pkg.cid, requestedClass: 128n, threshold: 85n, submissionDeadline: 1_900_000_000n }; } };
  const good = await directJob({ escrow, jobId: '7', gateway: ipfs.gateway, fetch: ipfs.fetch });
  assert.deepEqual(good, { job: { jobId: '7', status: 'OPEN', onChain: true, evaluationCid: pkg.cid, classId: 128, threshold: 85, submissionCloseTime: 1_900_000_000, title: 'Note - Evaluation for Payment Release', description: 'Write a short note.' }, packageProblem: null });   // the title as the package's manifest names it
  ipfs.files.clear();
  const gone = await directJob({ escrow, jobId: '7', gateway: ipfs.gateway, fetch: ipfs.fetch });
  assert.match(gone.packageProblem, /The gateway answered HTTP 404/);
  assert.equal(gone.job.evaluationCid, pkg.cid);
  await assert.rejects(directJob({ escrow: { getBounty: async () => { throw new Error('bad bountyId'); } }, jobId: '9', gateway: ipfs.gateway, fetch: ipfs.fetch }), /bad bountyId/);
});

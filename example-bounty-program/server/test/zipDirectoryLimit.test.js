/**
 * Review 2026-12-09, H4: an "archive" that is only a central directory.
 *
 * adm-zip builds one object per DECLARED central-directory record: 20,000 records (1.08 MB)
 * blocked the process for 4.9 s and took 178 MB of heap, 100,000 took 21 s and 718 MB, and a
 * 1-wei createBounty naming such a CID made the sync read it on its own. utils/safeZip.js openZip()
 * reads the end record from the raw bytes and refuses the archive before adm-zip is constructed;
 * every site that opens fetched or uploaded bytes goes through it. Reviewer PoCs: zipdos_validate.js
 * and zipmany.js, at sizes that would take seconds without the check and take milliseconds with it.
 */
let mockStorageData = { jobs: [], nextId: 0 };
jest.mock('fs', () => {
  const actual = jest.requireActual('fs');
  return {
    ...actual,
    promises: {
      ...actual.promises,
      mkdir: jest.fn().mockResolvedValue(undefined),
      access: jest.fn().mockResolvedValue(undefined),
      readFile: jest.fn().mockImplementation(() => Promise.resolve(JSON.stringify(mockStorageData))),
      writeFile: jest.fn().mockImplementation((_path, data) => { mockStorageData = JSON.parse(data); return Promise.resolve(); }),
      rename: jest.fn().mockResolvedValue(undefined),
    },
  };
});
jest.mock('../config', () => ({
  config: { network: 'base-sepolia', bountyEscrowAddress: '0xabc123', chainId: 84532, explorer: 'https://sepolia.basescan.org', ipfsReadGateways: ['https://gateway.invalid'] },
}));

const os = require('os');
const path = require('path');
const realFs = jest.requireActual('fs');
const express = require('express');
const request = require('supertest');
const AdmZip = require('adm-zip');
const safeZip = require('../utils/safeZip');
const { openZip, assertZipDirectory, InvalidZipError, knownBadZip, clearBadZips, MAX_ZIP_ENTRIES } = safeZip;
const { validateBounty } = require('../utils/bountyValidator');
const { validateArchiveShape } = require('../utils/archiveShapeValidator');
const { packageRubricHash } = require('../utils/rubricSource');
const { fetchEvaluationMetadata, healJobMetadata } = require('../utils/syncService');
const { createPackageReads, MAX_UNFINISHED } = require('../utils/packageReads');
const { boundFetchFromIPFS } = require('../utils/boundedIpfsFetch');
const jobRoutes = require('../routes/jobRoutes');

/**
 * The reviewer's archive: `n` central-directory records and nothing else, declared through a zip64
 * end record (zip64 = true) or the classic one. `declared` overrides the count in the end record;
 * `nameLen` pads each record's name.
 */
function directoryOnly(n, { zip64 = true, declared = n, nameLen = 8, localHeader = true } = {}) {
  const rec = 46 + nameLen;
  const cenSize = n * rec;
  const lead = localHeader ? 4 : 0;
  const buf = Buffer.alloc(lead + cenSize + (zip64 ? 56 + 20 : 0) + 22);
  if (localHeader) buf.writeUInt32LE(0x04034b50, 0);   // "PK\3\4", so a magic-number check passes
  let o = lead;
  const cenStart = o;
  for (let i = 0; i < n; i++) {
    buf.writeUInt32LE(0x02014b50, o); buf.writeUInt16LE(20, o + 4); buf.writeUInt16LE(20, o + 6);
    buf.writeUInt16LE(nameLen, o + 28); buf.write(i.toString(16).padStart(nameLen, '0'), o + 46);
    o += rec;
  }
  if (zip64) {
    const z64 = o;
    buf.writeUInt32LE(0x06064b50, o); buf.writeBigUInt64LE(44n, o + 4); buf.writeUInt16LE(45, o + 12); buf.writeUInt16LE(45, o + 14);
    buf.writeBigUInt64LE(BigInt(declared), o + 24); buf.writeBigUInt64LE(BigInt(declared), o + 32);
    buf.writeBigUInt64LE(BigInt(cenSize), o + 40); buf.writeBigUInt64LE(BigInt(cenStart), o + 48); o += 56;
    buf.writeUInt32LE(0x07064b50, o); buf.writeBigUInt64LE(BigInt(z64), o + 8); buf.writeUInt32LE(1, o + 16); o += 20;
    buf.writeUInt32LE(0x06054b50, o); buf.writeUInt16LE(0xffff, o + 8); buf.writeUInt16LE(0xffff, o + 10);
    buf.writeUInt32LE(0xffffffff, o + 12); buf.writeUInt32LE(0xffffffff, o + 16);
  } else {
    buf.writeUInt32LE(0x06054b50, o); buf.writeUInt16LE(declared, o + 8); buf.writeUInt16LE(declared, o + 10);
    buf.writeUInt32LE(cenSize, o + 12); buf.writeUInt32LE(cenStart, o + 16);
  }
  return buf;
}

function realZip(files) {
  const zip = new AdmZip();
  for (const [name, content] of Object.entries(files)) zip.addFile(name, Buffer.from(content, 'utf8'));
  return zip.toBuffer();
}

/** Runs fn and returns [result-or-error, elapsed ms]. */
async function timed(fn) {
  const t0 = process.hrtime.bigint();
  let out;
  try { out = await fn(); } catch (e) { out = e; }
  return [out, Number(process.hrtime.bigint() - t0) / 1e6];
}

// Far below what adm-zip needs for these archives (seconds), far above what the check needs (well
// under a millisecond for a refusal by count), with room for a loaded 2-core box.
const FAST_MS = 250;
const BIG = 60000;                         // records; ~3.2 MB. adm-zip: ~15 s and ~500 MB.
const CID = (c) => 'Qm' + c.repeat(44);

beforeEach(() => clearBadZips());

describe('safeZip.openZip refuses a bad central directory from the raw bytes', () => {
  test('60,000 records through a zip64 end record: refused in milliseconds, adm-zip never built', async () => {
    const pkg = directoryOnly(BIG);
    const [err, ms] = await timed(() => openZip(pkg));
    expect(err).toBeInstanceOf(InvalidZipError);
    expect(err.reason).toBe('too-many-entries');
    expect(err.message).toMatch(/declares 60000 entries \(limit 2000\)/);
    expect(ms).toBeLessThan(FAST_MS);
  });

  test('the classic end record counts too (65,535 declared)', () => {
    expect(() => openZip(directoryOnly(3000, { zip64: false }))).toThrow(/declares 3000 entries/);
    expect(() => openZip(directoryOnly(10, { zip64: false, declared: 0xffff }))).toThrow(/declares 65535 entries/);
  });

  test('a central directory over 1 MB is refused even under the entry limit', () => {
    const pkg = directoryOnly(1500, { nameLen: 700 });   // 1500 x 746 bytes = 1.12 MB
    let err; try { openZip(pkg); } catch (e) { err = e; }
    expect(err.reason).toBe('directory-too-large');
  });

  test('declared counts that the bytes do not hold are refused', () => {
    // more entries declared than records present
    let err; try { openZip(directoryOnly(10, { declared: 500 })); } catch (e) { err = e; }
    expect(err.reason).toBe('inconsistent');
    // a directory said to start past the end of the buffer
    const pkg = directoryOnly(10, { zip64: false });
    pkg.writeUInt32LE(pkg.length + 1000, pkg.length - 22 + 16);
    try { err = null; openZip(pkg); } catch (e) { err = e; }
    expect(err.reason).toBe('inconsistent');
    // records that are not records
    const junk = directoryOnly(10, { zip64: false });
    junk.writeUInt32LE(0xdeadbeef, 4 + 3 * 54);
    try { err = null; openZip(junk); } catch (e) { err = e; }
    expect(err.reason).toBe('inconsistent');
    // a truncated zip64 record and no end record at all
    expect(() => openZip(Buffer.from('<html>502 Bad Gateway</html>'))).toThrow(InvalidZipError);
    expect(() => openZip(Buffer.alloc(0))).toThrow(InvalidZipError);
    expect(() => openZip('not a buffer')).toThrow(InvalidZipError);
  });

  test('an ordinary archive opens, up to the limit and not past it', () => {
    const zip = openZip(realZip({ 'manifest.json': '{"a":1}', 'primary_query.json': '{}' }));
    expect(zip.getEntries().map((e) => e.entryName).sort()).toEqual(['manifest.json', 'primary_query.json']);
    expect(MAX_ZIP_ENTRIES).toBe(2000);
    const many = new AdmZip();
    for (let i = 0; i < 40; i++) many.addFile(`f${i}.txt`, Buffer.from('x'));
    expect(assertZipDirectory(many.toBuffer(), { maxEntries: 40 }).entries).toBe(40);
    expect(() => assertZipDirectory(many.toBuffer(), { maxEntries: 39 })).toThrow(/declares 40 entries \(limit 39\)/);
  });

  test('a refusal is remembered for its CID', () => {
    expect(knownBadZip(CID('a'))).toBeNull();
    expect(() => openZip(directoryOnly(BIG), { cid: CID('a') })).toThrow(InvalidZipError);
    expect(knownBadZip(CID('a')).reason).toBe('too-many-entries');
    expect(knownBadZip(CID('b'))).toBeNull();
  });
});

describe('every reader of fetched bytes treats the archive as an invalid package', () => {
  const pkg = directoryOnly(BIG);

  test('validateBounty (POST /api/jobs/validate and the gate of every submit route): one INVALID_FORMAT issue, no stall, no second fetch', async () => {
    const ipfsClient = { fetchFromIPFS: jest.fn(async () => pkg) };
    const [r, ms] = await timed(() => validateBounty({ evaluationCid: CID('a'), classId: 128, ipfsClient }));
    expect(ms).toBeLessThan(FAST_MS);
    expect(r.valid).toBe(false);
    expect(r.issues.map((i) => i.type)).toEqual(['INVALID_FORMAT']);
    expect(r.issues[0].message).toMatch(/declares 60000 entries/);
    const again = await validateBounty({ evaluationCid: CID('a'), classId: 128, ipfsClient });
    expect(again.issues.map((i) => i.type)).toEqual(['INVALID_FORMAT']);
    expect(ipfsClient.fetchFromIPFS).toHaveBeenCalledTimes(1);
  });

  test('validateArchiveShape (uploads): over-arbiter-limits, not a crash', async () => {
    const [r, ms] = await timed(() => validateArchiveShape(pkg));
    expect(ms).toBeLessThan(FAST_MS);
    expect(r).toMatchObject({ ok: false, check: 'over-arbiter-limits' });
    expect(validateArchiveShape(directoryOnly(10, { declared: 500 }))).toMatchObject({ ok: false, check: 'not-a-zip' });
  });

  test('packageRubricHash: null, and the CID is not fetched again', async () => {
    const ipfsClient = { fetchFromIPFS: jest.fn(async () => pkg) };
    expect(await packageRubricHash(ipfsClient, CID('c'))).toBeNull();
    expect(await packageRubricHash(ipfsClient, CID('c'))).toBeNull();
    expect(ipfsClient.fetchFromIPFS).toHaveBeenCalledTimes(1);
  });

  test('the sync: the package is "read, invalid", so the job is recorded and never healed again', async () => {
    const fetchGateway = jest.fn(async () => pkg);
    const reads = createPackageReads(null);
    const [meta, ms] = await timed(() => fetchEvaluationMetadata(CID('d'), { reads, fetchGateway }));
    expect(ms).toBeLessThan(FAST_MS);
    expect(meta).toEqual({ title: null, description: null, workProductType: null, juryNodes: [], invalidPackage: 'too-many-entries' });
    expect(fetchGateway).toHaveBeenCalledTimes(1);          // not once per gateway
    expect(reads.unfinished(CID('d'))).toBe(0);
    // within the negative-cache time not even the fetch is repeated
    await fetchEvaluationMetadata(CID('d'), { reads, fetchGateway });
    expect(fetchGateway).toHaveBeenCalledTimes(1);

    const job = { jobId: 9, title: 'Bounty #9', evaluationCid: CID('d'), syncedFromBlockchain: true };
    expect(await healJobMetadata(job, 1_800_000_000, async () => meta)).toBe('no-title');
    expect(job).toMatchObject({ _metadataHealDone: true, packageInvalid: 'too-many-entries' });
  });

  test('the sync does not open a package whose read was left unfinished twice (the process died reading it)', async () => {
    const file = path.join(os.tmpdir(), `package-reads-${process.pid}-${Date.now()}.json`);
    try {
      const good = realZip({ 'manifest.json': JSON.stringify({ name: 'A real title' }) });
      const fetchGateway = jest.fn(async () => good);
      // two processes began reading this CID and never returned
      for (let i = 0; i < MAX_UNFINISHED; i++) expect(createPackageReads(file).begin(CID('e'))).toBe(true);
      expect(JSON.parse(realFs.readFileSync(file, 'utf8'))).toEqual({ [CID('e')]: { n: MAX_UNFINISHED, at: expect.any(Number) } });
      // the third process reads the tombstone and records the job without opening the package
      const meta = await fetchEvaluationMetadata(CID('e'), { reads: createPackageReads(file), fetchGateway });
      expect(meta).toMatchObject({ title: null, invalidPackage: 'read-unfinished' });
      // another CID is read as usual, and its entry is removed when the read returns
      const reads = createPackageReads(file);
      expect(await fetchEvaluationMetadata(CID('f'), { reads, fetchGateway })).toMatchObject({ title: 'A real title' });
      expect(JSON.parse(realFs.readFileSync(file, 'utf8'))).toEqual({ [CID('e')]: { n: MAX_UNFINISHED, at: expect.any(Number) } });
    } finally {
      realFs.rmSync(file, { force: true });
    }
  });
});

describe('routes any anonymous client can call', () => {
  const pkg = directoryOnly(BIG);
  const EVAL = CID('g');
  let app;
  let ipfsClient;

  beforeEach(() => {
    mockStorageData = {
      nextId: 1,
      jobs: [{ jobId: 0, title: 't', description: 'd', status: 'OPEN', evaluationCid: EVAL, creator: '0x' + '11'.repeat(20),
        onChain: true, syncedFromBlockchain: true, contractAddress: '0xabc123', submissions: [], juryNodes: [],
        submissionCloseTime: Math.floor(Date.now() / 1000) + 3600, classId: 128, threshold: 80 }],
    };
    ipfsClient = { fetchFromIPFS: jest.fn(async () => pkg) };
    app = express();
    app.use(express.json());
    app.locals.ipfsClient = ipfsClient;
    app.use('/api/jobs', jobRoutes);
  });

  test('GET /:jobId?includeRubric=true parses nothing and fetches the package once, however often it is asked', async () => {
    const t0 = Date.now();
    for (let i = 0; i < 3; i++) {
      const res = await request(app).get('/api/jobs/0?includeRubric=true');
      expect(res.status).toBe(200);
      expect(res.body.job.rubricContent == null).toBe(true);
    }
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(ipfsClient.fetchFromIPFS.mock.calls.filter(([cid]) => cid === EVAL)).toHaveLength(1);
  });

  test('GET /:jobId/evaluation-package answers 422 INVALID_PACKAGE; /task-spec answers no spec', async () => {
    const res = await request(app).get('/api/jobs/0/evaluation-package');
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ success: false, code: 'INVALID_PACKAGE', evaluationCid: EVAL });
    const spec = await request(app).get('/api/jobs/0/task-spec');
    expect(spec.status).toBe(200);
    expect(spec.body).toMatchObject({ success: true, taskSpec: null, invalidPackage: true });
    expect(ipfsClient.fetchFromIPFS).toHaveBeenCalledTimes(1);
  });

  test('POST /validate refuses an evaluationCid that is not a CID before any fetch', async () => {
    for (const evaluationCid of ['../../etc/passwd', 'QmShort', 'http://127.0.0.1:5005/x', `${EVAL}?filename=a`, `${EVAL}/../x`, { a: 1 }, 7]) {
      const res = await request(app).post('/api/jobs/validate').send({ evaluationCid });
      expect(res.status).toBe(400);
      expect(res.body.valid).toBe(false);
    }
    expect(ipfsClient.fetchFromIPFS).not.toHaveBeenCalled();
    const ok = await request(app).post('/api/jobs/validate').send({ evaluationCid: EVAL });
    expect(ok.status).toBe(200);
    expect(ok.body.valid).toBe(false);
    expect(ipfsClient.fetchFromIPFS).toHaveBeenCalledTimes(1);
  });
});

describe('boundFetchFromIPFS (server.js): the byte cap goes to the client, one fetch per CID at a time', () => {
  test('passes maxBytes down, never above the server limit, and refuses a body past it', async () => {
    const calls = [];
    // bare CIDs: the bounded client refuses anything else before fetching (reviewSecondPass.test.js)
    const [a, b, c, big] = [CID('1'), CID('2'), CID('3'), CID('9')];
    const client = { fetchFromIPFS: async (cid, options) => { calls.push([cid, options]); return Buffer.alloc(cid === big ? 2000 : 10); } };
    boundFetchFromIPFS(client, { maxBytes: 1000 });
    await client.fetchFromIPFS(a);
    await client.fetchFromIPFS(b, { maxBytes: 100 });
    await client.fetchFromIPFS(c, { maxBytes: 10_000_000 });
    expect(calls).toEqual([[a, { maxBytes: 1000 }], [b, { maxBytes: 100 }], [c, { maxBytes: 1000 }]]);
    await expect(client.fetchFromIPFS(big)).rejects.toMatchObject({ code: 'IPFS_TOO_LARGE' });
    // cached: no second call, and the per-call cap still holds for cached bytes
    await client.fetchFromIPFS(a);
    expect(calls).toHaveLength(4);
    await expect(client.fetchFromIPFS(a, { maxBytes: 5 })).rejects.toMatchObject({ code: 'IPFS_TOO_LARGE' });
  });

  test('ten requests for one slow CID are one download', async () => {
    let started = 0;
    let release;
    const gate = new Promise((r) => { release = r; });
    const client = { fetchFromIPFS: async () => { started++; await gate; return Buffer.from('x'); } };
    boundFetchFromIPFS(client, { maxBytes: 1000 });
    const all = Array.from({ length: 10 }, () => client.fetchFromIPFS(CID('5')));
    await new Promise((r) => setImmediate(r));
    expect(started).toBe(1);
    release();
    expect((await Promise.all(all)).every((b) => b.toString() === 'x')).toBe(true);
  });
});

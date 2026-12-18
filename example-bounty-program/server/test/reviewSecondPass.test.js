/**
 * Review 2026-12-09, second pass over the first round's fixes.
 *
 *  1. safeZip: entry NAMES are bounded (length, depth, depth summed over the archive): adm-zip
 *     builds every path prefix of every name and an entry object for each.
 *  2. /submissions/:id/content?includeFileContent=true caps what it reads, per file and in total.
 *  3. Entries that declare 0 bytes are inflated under a cap everywhere (poster routes, evidence).
 *  4. A pending API job is linked to a chain bounty by CID; by creator + deadline only when it
 *     stored no CID, and then its task text is the chain package's and the record is flagged.
 *  5. The package-read tombstone window ends after the synchronous parse, and tombstones expire.
 *  6. Only a bare CID becomes part of a gateway URL.
 *  7. Admin-only verify, a throttled analytics refresh, cancel needs its hunter, wager limit per address.
 *  8. Oversized archive not re-downloaded, jury notices on /start, aggregator re-check, cache expiry.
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
  config: {
    network: 'base-sepolia', bountyEscrowAddress: '0x' + 'ab'.repeat(20), chainId: 84532, explorer: 'https://sepolia.basescan.org',
    ipfsReadGateways: ['https://gw-one.invalid', 'https://gw-two.invalid'],
  },
}));
jest.mock('../utils/contractService', () => ({
  getContractService: () => ({
    contract: {
      getSubmission: async () => ({ status: 0, creatorWindowEnd: 0, ethMaxBudget: { toString: () => '1' } }),
      startValue: async () => 245000000000000n,
      requiredPrepay: async () => 240000000000000n,
    },
  }),
}));
const mockForceVerify = jest.fn(async () => ({ verified: true }));
jest.mock('../utils/archivalService', () => ({
  getArchivalService: () => ({ forceVerify: mockForceVerify }),
  initializeArchivalService: jest.fn(),
}));

const os = require('os');
const path = require('path');
const zlib = require('zlib');
const realFs = jest.requireActual('fs');
const express = require('express');
const request = require('supertest');
const AdmZip = require('adm-zip');
const { ethers } = require('ethers');
const { openZip, assertZipDirectory, readEntry, InvalidZipError, MAX_ZIP_NAME_BYTES, MAX_ZIP_NAME_SEGMENTS } = require('../utils/safeZip');
const { validateArchiveShape, fetchArchiveBuffer, fetchAndValidateArchiveShape } = require('../utils/archiveShapeValidator');
const { createPackageReads, MAX_UNFINISHED, TOMBSTONE_TTL_MS } = require('../utils/packageReads');
const { boundFetchFromIPFS, isBareCid, assertBareCid } = require('../utils/boundedIpfsFetch');
const { fetchEvaluationMetadata, findPendingJobForBountyCreated, adoptChainPackage, needsMetadataHeal, healJobMetadata } = require('../utils/syncService');
const { jobTermsFields } = require('../utils/hunterNotices');
const { resolveAggregator, recheckUntilVerified } = require('../utils/aggregatorCheck');
const { buildCancelSubmissionMessage, buildRetrievalMessage } = require('../utils/messageAuth');
const { analyticsCache } = require('../utils/analyticsCacheService');
const jobRoutes = require('../routes/jobRoutes');
const posterRoutes = require('../routes/posterRoutes');
const analyticsRoutes = require('../routes/analyticsRoutes');
const createWagerRouter = require('../routes/wagerRoutes');

const CID = (c) => 'Qm' + c.repeat(44);
const ESCROW = '0x' + 'ab'.repeat(20);
const FAST_MS = 250;   // as zipDirectoryLimit.test.js: far under what adm-zip needs, with room for a loaded box

/** Runs fn and returns [result-or-error, elapsed ms]. */
function timed(fn) {
  const t0 = process.hrtime.bigint();
  let out;
  try { out = fn(); } catch (e) { out = e; }
  return [out, Number(process.hrtime.bigint() - t0) / 1e6];
}

/** An archive that is a central directory of these names and nothing else (the reviewer's shape). */
function namesOnly(names) {
  const records = names.map((name) => {
    const n = Buffer.from(name);
    const b = Buffer.alloc(46 + n.length);
    b.writeUInt32LE(0x02014b50, 0); b.writeUInt16LE(20, 4); b.writeUInt16LE(20, 6); b.writeUInt16LE(n.length, 28);
    n.copy(b, 46);
    return b;
  });
  const directory = Buffer.concat(records);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(names.length, 8); end.writeUInt16LE(names.length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(4, 16);
  return Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), directory, end]);
}

function realZip(files) {
  const zip = new AdmZip();
  for (const [name, content] of Object.entries(files)) zip.addFile(name, Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8'));
  return zip.toBuffer();
}

/**
 * A one-entry archive whose headers DECLARE `declared` bytes while the deflate stream holds
 * `actual` zero bytes: with declared = 0, adm-zip's getData() inflates all of it.
 */
function lyingZip(name, actual, declared = 0, extra = {}) {
  const data = zlib.deflateRawSync(Buffer.alloc(actual));
  const n = Buffer.from(name);
  const local = Buffer.alloc(30 + n.length);
  local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8);
  local.writeUInt32LE(data.length, 18); local.writeUInt32LE(declared, 22); local.writeUInt16LE(n.length, 26);
  n.copy(local, 30);
  const central = Buffer.alloc(46 + n.length);
  central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(8, 10);
  central.writeUInt32LE(data.length, 20); central.writeUInt32LE(declared, 24); central.writeUInt16LE(n.length, 28);
  central.writeUInt32LE(0, 42);
  n.copy(central, 46);
  const others = Object.entries(extra);
  if (others.length) throw new Error('lyingZip holds one entry');
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length, 12); end.writeUInt32LE(local.length + data.length, 16);
  return Buffer.concat([local, data, central, end]);
}

const quiet = () => ({ error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() });
const realFetch = global.fetch;
afterEach(() => { global.fetch = realFetch; });

describe('1. safeZip bounds entry names, not only their number', () => {
  test('one record with a 20,000-slash name (20 KB) is refused in milliseconds; adm-zip took 9 s and 390 MB for it', () => {
    const pkg = namesOnly(['/'.repeat(20000)]);
    expect(pkg.length).toBeLessThan(21000);
    const [err, ms] = timed(() => openZip(pkg));
    expect(err).toBeInstanceOf(InvalidZipError);
    expect(err.reason).toBe('name-too-long');
    expect(ms).toBeLessThan(FAST_MS);
  });

  test('a name within the length limit is still bounded in depth, and a path component in length', () => {
    expect(MAX_ZIP_NAME_BYTES).toBe(1024);
    expect(MAX_ZIP_NAME_SEGMENTS).toBe(64);
    let [err, ms] = timed(() => openZip(namesOnly(['/'.repeat(1000)])));          // 1,001 segments in 1,000 bytes
    expect(err.reason).toBe('too-deep');
    expect(ms).toBeLessThan(FAST_MS);
    [err] = timed(() => openZip(namesOnly([Array.from({ length: 65 }, (_, i) => `d${i}`).join('/')])));
    expect(err.reason).toBe('too-deep');
    expect(err.message).toMatch(/65 path segments deep \(limit 64\)/);
    [err] = timed(() => openZip(namesOnly(['a/' + 'x'.repeat(256) + '/b'])));
    expect(err.reason).toBe('name-too-long');
    expect(err.message).toMatch(/component over 255 bytes/);
    [err] = timed(() => openZip(namesOnly(['a/'.repeat(400) + 'x'.repeat(300)])));  // 1,100 bytes
    expect(err.reason).toBe('name-too-long');
    // at the limits it opens
    const ok = Array.from({ length: 64 }, (_, i) => `d${i}`).join('/');
    expect(assertZipDirectory(namesOnly([ok, 'x'.repeat(255)])).entries).toBe(2);
  });

  test('depth is bounded over the whole archive: records x depth cannot pass 4 segments per allowed entry', () => {
    // 150 records of 60 segments each: every one within the per-name limits, 9,000 prefixes together
    const names = Array.from({ length: 150 }, (_, i) => Array.from({ length: 60 }, (_, j) => `${i}_${j}`).join('/'));
    const [err, ms] = timed(() => openZip(namesOnly(names)));
    expect(err.reason).toBe('too-deep');
    expect(err.message).toMatch(/over 8000 path segments together/);
    expect(ms).toBeLessThan(FAST_MS);
    // the multiple follows maxEntries, and can be set
    const few = Array.from({ length: 10 }, (_, i) => `a${i}/b/c/d/e`);
    expect(() => assertZipDirectory(namesOnly(few), { maxEntries: 10 })).toThrow(/over 40 path segments/);
    expect(assertZipDirectory(namesOnly(few), { maxEntries: 10, maxTotalSegments: 50 }).entries).toBe(10);
    expect(assertZipDirectory(namesOnly(few)).entries).toBe(10);
  });

  test('an entry named __proto__ is refused (adm-zip keeps entries in a plain object keyed by name)', () => {
    const [err] = timed(() => openZip(namesOnly(['manifest.json', '__proto__'])));
    expect(err).toBeInstanceOf(InvalidZipError);
    expect(err.reason).toBe('inconsistent');
    expect(assertZipDirectory(namesOnly(['__proto__/x', 'a/__proto__x'])).entries).toBe(2);
  });

  test('an ordinary nested archive opens and reads as before', () => {
    const zip = openZip(realZip({
      'manifest.json': '{"a":1}',
      'submission/src/main/java/org/example/app/Main.java': 'class Main {}',
      'submission/docs/notes/2026/q4/summary.md': '# notes',
      'submission/empty-dir/': '',
    }));
    expect(zip.getEntries().map((e) => e.entryName).sort()).toEqual([
      'manifest.json', 'submission/docs/notes/2026/q4/summary.md', 'submission/empty-dir/', 'submission/src/main/java/org/example/app/Main.java',
    ]);
    expect(readEntry(zip.getEntry('submission/docs/notes/2026/q4/summary.md'), 100).toString()).toBe('# notes');
  });

  test('the shape check reports a path past the limits as over the arbiters\' limits, not as "not a ZIP"', () => {
    const r = validateArchiveShape(namesOnly(['/'.repeat(5000)]));
    expect(r).toMatchObject({ ok: false, check: 'over-arbiter-limits' });
    expect(r.message).toMatch(/1024 bytes/);
  });
});

describe('2 and 3. entries are read under a cap whatever they declare', () => {
  const MIB = 1024 * 1024;

  test('readEntry caps an entry that declares 0 bytes; checkCrc refuses bytes that do not match the directory', () => {
    const zip = openZip(lyingZip('manifest.json', 8 * MIB, 0));
    const entry = zip.getEntry('manifest.json');
    expect(entry.header.size).toBe(0);
    expect(() => readEntry(entry, 256 * 1024)).toThrow(expect.objectContaining({ code: 'TOO_LARGE' }));
    const good = openZip(realZip({ 'a.txt': 'hello' })).getEntry('a.txt');
    expect(readEntry(good, 100, { checkCrc: true }).toString()).toBe('hello');
    const broken = realZip({ 'a.txt': 'hello' });
    const at = broken.lastIndexOf(Buffer.from([0x50, 0x4b, 1, 2]));
    broken.writeUInt32LE(0xdeadbeef, at + 16);                       // the CRC-32 in the central directory
    expect(() => readEntry(openZip(broken).getEntry('a.txt'), 100, { checkCrc: true })).toThrow(/CRC-32/);
    expect(() => readEntry({ header: {}, entryName: 'x' }, 100)).toThrow(/not a zip entry/);
  });

  describe('routes', () => {
    const HUNTER = '0x' + '22'.repeat(20);
    let app;
    let served;
    const job = (hunterCid) => ({
      jobId: 0, title: 't', description: 'd', status: 'OPEN', evaluationCid: CID('e'), creator: '0x' + '11'.repeat(20),
      onChain: true, syncedFromBlockchain: true, contractAddress: ESCROW, juryNodes: [], publicSubmissions: true,
      submissionCloseTime: Math.floor(Date.now() / 1000) + 3600, classId: 128, threshold: 80,
      submissions: [{ submissionId: 0, hunter: HUNTER, hunterCid, status: 'PENDING_EVALUATION', clientType: 'bot', clientId: 'bot-1' }],
    });

    beforeEach(() => {
      served = null;
      global.fetch = jest.fn(async () => new Response(served, { status: 200 }));
      app = express();
      app.use(express.json());
      app.locals.ipfsClient = { fetchFromIPFS: jest.fn() };   // the route requires one; the archive comes from the gateway
      app.use('/api/jobs', jobRoutes);
      app.use('/api/poster', posterRoutes);
    });

    test('includeFileContent reads at most 100,000 bytes of a file that declares fewer, and stops inlining at the total', async () => {
      const zip = new AdmZip();
      zip.addFile('manifest.json', Buffer.from('{}'));
      for (let i = 0; i < 30; i++) zip.addFile(`submission/f${String(i).padStart(2, '0')}.txt`, Buffer.alloc(90000, 97 + (i % 26)));
      zip.addFile('submission/image.png', Buffer.from('png'));
      served = zip.toBuffer();
      mockStorageData = { nextId: 1, jobs: [job(CID('h'))] };
      let res = await request(app).get('/api/jobs/0/submissions/0/content?includeFileContent=true');
      expect(res.status).toBe(200);
      const texts = res.body.files.filter((f) => f.filename.endsWith('.txt'));
      expect(texts).toHaveLength(30);
      const inlined = texts.filter((f) => typeof f.content === 'string');
      const total = inlined.reduce((n, f) => n + f.content.length, 0);
      expect(total).toBeLessThanOrEqual(2 * MIB);
      expect(inlined.length).toBe(23);                                // 23 x 90,000 bytes fit in 2 MiB; the 24th would pass it
      expect(inlined.every((f) => f.content.length === 90000)).toBe(true);
      const rest = texts.filter((f) => f.content === null);
      expect(rest.every((f) => /Response size limit reached/.test(f.contentNote))).toBe(true);
      expect(res.body.files.find((f) => f.filename === 'image.png').contentNote).toMatch(/Binary file/);

      // a file declaring 0 bytes that inflates to 8 MiB: listed, not inlined
      served = lyingZip('submission/bomb.txt', 8 * MIB, 0);
      mockStorageData = { nextId: 1, jobs: [job(CID('i'))] };
      res = await request(app).get('/api/jobs/0/submissions/0/content?includeFileContent=true');
      expect(res.status).toBe(200);
      expect(res.body.files).toHaveLength(1);
      expect(res.body.files[0]).toMatchObject({ filename: 'bomb.txt', size: 0, content: null, contentNote: 'File too large' });
    });

    test('poster preview and file stream do not inflate an entry that declares 0 bytes past their limits', async () => {
      // preview: 5 MiB limit, 6 MiB of zeros behind a declared size of 0 (compresses to ~6 KB)
      served = lyingZip('submission/report.md', 6 * MIB, 0);
      mockStorageData = { nextId: 1, jobs: [job(CID('j'))] };
      const preview = await request(app).get('/api/poster/jobs/0/submissions/0/preview');
      expect(preview.status).toBe(200);
      expect(preview.body).toMatchObject({ previewable: false, reason: 'too-large' });
      expect(preview.body.content).toBeUndefined();
      // file stream: 20 MiB limit, 21 MiB of zeros behind a declared size of 0 (~21 KB compressed)
      served = lyingZip('submission/report.pdf', 21 * MIB, 0);
      mockStorageData = { nextId: 1, jobs: [job(CID('k'))] };
      const file = await request(app).get('/api/poster/jobs/0/submissions/0/file?path=submission/report.pdf');
      expect(file.status).toBe(413);
      expect(file.body.error).toMatch(/streaming size limit/);
      // and an honest small file is still served
      served = realZip({ 'submission/report.pdf': '%PDF-1.4 small' });
      mockStorageData = { nextId: 1, jobs: [job(CID('l'))] };
      const small = await request(app).get('/api/poster/jobs/0/submissions/0/file?path=submission/report.pdf');
      expect(small.status).toBe(200);
      expect(small.body.toString()).toBe('%PDF-1.4 small');
    });
  });

  test('campaign evidence reads a package entry under its 1 MiB limit whatever it declares', () => {
    const src = realFs.readFileSync(path.join(__dirname, '../campaign/evidence.js'), 'utf8');
    expect(src).not.toMatch(/\.getData\(/);
    expect(src).toMatch(/readEntry\(entry, 1024 \* 1024, \{ checkCrc: true \}\)/);
  });

  test('no server source reads an archive entry with adm-zip\'s own uncapped readers', () => {
    const dirs = ['routes', 'utils', 'campaign', 'middleware'];
    const offenders = [];
    for (const dir of dirs) {
      const root = path.join(__dirname, '..', dir);
      if (!realFs.existsSync(root)) continue;
      for (const f of realFs.readdirSync(root)) {
        if (!f.endsWith('.js')) continue;
        const text = realFs.readFileSync(path.join(root, f), 'utf8').split('\n')
          .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
        if (/\.getData\(|\.getDataAsync\(|\.readAsText\(|\.readAsTextAsync\(|extractAllTo|extractEntryTo|zip\.readFile\(/.test(text)) offenders.push(`${dir}/${f}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe('4. a pending API job is linked to a chain bounty by its package', () => {
  const CREATOR = '0x' + 'c'.repeat(40);
  const pending = (over = {}) => ({
    jobId: 40, title: 'Translate the manual', description: 'API text', workProductType: 'Translation', creator: CREATOR,
    evaluationCid: CID('a'), submissionCloseTime: 1789400000, status: 'OPEN', juryNodes: [{ model: 'm' }], rubricCid: CID('r'),
    rubricContent: { title: 'Translate the manual' }, ...over,
  });

  test('a job whose CID differs is not linked by creator + deadline', () => {
    expect(findPendingJobForBountyCreated([pending()], { evaluationCid: CID('z'), creator: CREATOR, deadline: 1789400000 })).toBeNull();
    expect(findPendingJobForBountyCreated([pending()], { evaluationCid: CID('a'), creator: CREATOR, deadline: 1 }).jobId).toBe(40);
  });

  test('a job that stored no CID still links, takes the chain package and is flagged', async () => {
    const job = pending({ evaluationCid: undefined });
    const hit = findPendingJobForBountyCreated([job], { evaluationCid: CID('z'), creator: CREATOR, deadline: 1789400030 });
    expect(hit).toBe(job);
    expect(findPendingJobForBountyCreated([job], { evaluationCid: CID('z'), creator: '0x' + 'd'.repeat(40), deadline: 1789400030 })).toBeNull();
    expect(findPendingJobForBountyCreated([job], { evaluationCid: CID('z'), creator: undefined, deadline: 1789400030 })).toBeNull();

    adoptChainPackage(job, 12, CID('z'));
    expect(job).toMatchObject({
      linkedWithoutCid: true, evaluationCid: CID('z'), title: 'Bounty #12', description: 'Fetched from blockchain',
      workProductType: 'Work Product', juryNodes: [],
    });
    expect(job.rubricContent).toBeUndefined();
    expect(job.rubricCid).toBeUndefined();
    // as the event handler leaves it: linked at the chain's id, so the metadata heal reads the CHAIN package
    Object.assign(job, { jobId: 12, syncedFromBlockchain: true, contractAddress: ESCROW });
    expect(needsMetadataHeal(job, ESCROW)).toBe(true);
    const outcome = await healJobMetadata(job, 1_800_000_000, async (cid) => {
      expect(cid).toBe(CID('z'));
      return { title: 'What the chain package says', description: 'Chain text', workProductType: 'Report', juryNodes: [] };
    });
    expect(outcome).toBe('healed');
    expect(job).toMatchObject({ title: 'What the chain package says', description: 'Chain text', workProductType: 'Report' });

    const terms = jobTermsFields(job, { full: true });
    expect(terms.noticeCodes).toContain('LINKED_WITHOUT_PACKAGE_CID');
    expect(terms.notices.find((n) => n.code === 'LINKED_WITHOUT_PACKAGE_CID').text).toMatch(/creator and deadline/);
    expect(jobTermsFields(pending(), { full: true }).noticeCodes).not.toContain('LINKED_WITHOUT_PACKAGE_CID');
  });
});

describe('5. package-read tombstones', () => {
  test('the mark is gone before the rubric is fetched: a restart during that wait is not a failed read', async () => {
    const reads = createPackageReads(null);
    const pkg = realZip({ 'manifest.json': JSON.stringify({ additional: [{ name: 'gradingRubric', hash: CID('r') }] }) });
    const during = [];
    const fetchGateway = jest.fn(async (_gateway, cid) => {
      if (cid === CID('p')) return pkg;
      during.push(reads.unfinished(CID('p')));      // the rubric fetch: the archive is already parsed
      return Buffer.from(JSON.stringify({ title: 'From the rubric', description: 'd' }));
    });
    const meta = await fetchEvaluationMetadata(CID('p'), { reads, fetchGateway });
    expect(meta).toMatchObject({ title: 'From the rubric' });
    expect(during).toEqual([0]);
    expect(reads.unfinished(CID('p'))).toBe(0);
  });

  test('a tombstone expires after a few days; the earlier number-only file is read as marked now', () => {
    expect(TOMBSTONE_TTL_MS).toBe(3 * 24 * 60 * 60 * 1000);
    const file = path.join(os.tmpdir(), `package-reads-2-${process.pid}-${Date.now()}.json`);
    try {
      let clock = 1_800_000_000_000;
      const now = () => clock;
      for (let i = 0; i < MAX_UNFINISHED; i++) expect(createPackageReads(file, { now }).begin(CID('t'))).toBe(true);
      expect(createPackageReads(file, { now }).begin(CID('t'))).toBe(false);
      clock += TOMBSTONE_TTL_MS - 1000;
      expect(createPackageReads(file, { now }).begin(CID('t'))).toBe(false);
      clock += 2000;
      const reads = createPackageReads(file, { now });
      expect(reads.unfinished(CID('t'))).toBe(0);
      expect(reads.begin(CID('t'))).toBe(true);                       // read again
      reads.end(CID('t'));
      expect(JSON.parse(realFs.readFileSync(file, 'utf8'))).toEqual({});

      // the first format: { cid: count }
      realFs.writeFileSync(file, JSON.stringify({ [CID('u')]: MAX_UNFINISHED }));
      expect(createPackageReads(file, { now }).begin(CID('u'))).toBe(false);
      clock += TOMBSTONE_TTL_MS + 1;
      expect(createPackageReads(file, { now }).begin(CID('u'))).toBe(false);   // each load of the old format dates it "now"
      // once rewritten in the new format (any begin saves), it ages
      const again = createPackageReads(file, { now });
      expect(again.begin(CID('v'))).toBe(true);
      again.end(CID('v'));
      clock += TOMBSTONE_TTL_MS + 1;
      expect(createPackageReads(file, { now }).begin(CID('u'))).toBe(true);
    } finally {
      realFs.rmSync(file, { force: true });
    }
  });
});

describe('6. only a bare CID becomes part of a gateway URL', () => {
  const BAD = ['Qm' + 'a'.repeat(44) + '/../../api/v0/pin/ls', CID('a') + '?filename=x', '../' + CID('a'), CID('a') + '#x', ' ' + CID('a') + '\n/x',
    'short', '', null, undefined, 42, { toString: () => CID('a') }, CID('a') + '%2F..', 'Qm' + 'a'.repeat(120)];

  test('isBareCid / assertBareCid', () => {
    expect(isBareCid(CID('a'))).toBe(true);
    expect(isBareCid('bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi')).toBe(true);
    for (const bad of BAD) expect(isBareCid(bad)).toBe(false);
    expect(() => assertBareCid('x/../y')).toThrow(expect.objectContaining({ code: 'INVALID_CID' }));
  });

  test('the bounded IPFS client refuses before the client is called (rubric hashes from manifests, body.rubricCid)', async () => {
    const original = jest.fn(async () => Buffer.from('x'));
    const client = { fetchFromIPFS: original };
    boundFetchFromIPFS(client, { maxBytes: 1000 });
    for (const bad of BAD) await expect(client.fetchFromIPFS(bad)).rejects.toMatchObject({ code: 'INVALID_CID' });
    expect(original).not.toHaveBeenCalled();
    expect((await client.fetchFromIPFS(`  ${CID('a')} `)).toString()).toBe('x');   // surrounding whitespace is trimmed, as before
    expect(original).toHaveBeenCalledWith(CID('a'), { maxBytes: 1000 });
  });

  test('the sync\'s gateway fetch and the archive fetch make no request for anything else', async () => {
    global.fetch = jest.fn(async () => new Response('x', { status: 200 }));
    const pkg = realZip({ 'manifest.json': JSON.stringify({ additional: [{ name: 'gradingRubric', hash: `${CID('r')}/../../x` }] }) });
    global.fetch.mockImplementation(async () => new Response(pkg, { status: 200 }));
    const meta = await fetchEvaluationMetadata(CID('k'), { reads: createPackageReads(null) });
    expect(meta).toMatchObject({ title: null, incomplete: true });
    expect(global.fetch.mock.calls.map(([u]) => u)).toEqual([`https://gw-one.invalid/ipfs/${CID('k')}`]);   // the package, never the "rubric"

    global.fetch.mockClear();
    expect(await fetchEvaluationMetadata(`${CID('k')}/../x`, { reads: createPackageReads(null) })).toBeNull();
    await expect(fetchArchiveBuffer(`${CID('k')}?x=1`)).rejects.toThrow(/bare IPFS CID/);
    expect(global.fetch).not.toHaveBeenCalled();
  });
});

describe('7. state-changing routes', () => {
  const OLD_ENV = { ...process.env };
  afterEach(() => { process.env = { ...OLD_ENV }; });

  test('POST /api/poster/jobs/:id/submissions/:sid/verify needs the operator key', async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/poster', posterRoutes);
    mockStorageData = { nextId: 1, jobs: [{ jobId: 0, creator: '0x' + '11'.repeat(20), submissions: [{ submissionId: 0 }] }] };
    delete process.env.ADMIN_API_KEY;
    expect((await request(app).post('/api/poster/jobs/0/submissions/0/verify').send({})).status).toBe(403);
    process.env.ADMIN_API_KEY = 'operator-key';
    expect((await request(app).post('/api/poster/jobs/0/submissions/0/verify').send({})).status).toBe(403);
    expect((await request(app).post('/api/poster/jobs/0/submissions/0/verify').set('X-Admin-Key', 'wrong').send({})).status).toBe(403);
    expect(mockForceVerify).not.toHaveBeenCalled();
    const ok = await request(app).post('/api/poster/jobs/0/submissions/0/verify').set('X-Admin-Key', 'operator-key').send({});
    expect(ok.status).toBe(200);
    expect(mockForceVerify).toHaveBeenCalledTimes(1);
  });

  test('POST /api/analytics/refresh clears the cache at most once per interval for everyone; the operator key is not throttled', async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/analytics', analyticsRoutes);
    const clear = jest.spyOn(analyticsCache, 'clear');
    try {
      process.env.ADMIN_API_KEY = 'operator-key';
      const first = await request(app).post('/api/analytics/refresh');
      expect(first.status).toBe(200);
      expect(first.body.success).toBe(true);
      expect(first.body.throttled).toBeUndefined();
      expect(clear).toHaveBeenCalledTimes(1);
      for (let i = 0; i < 5; i++) {
        const again = await request(app).post('/api/analytics/refresh');
        expect(again.status).toBe(200);                               // the site's Refresh button still succeeds
        expect(again.body).toMatchObject({ success: true, throttled: true });
      }
      expect(clear).toHaveBeenCalledTimes(1);
      expect((await request(app).post('/api/analytics/refresh').set('X-Admin-Key', 'operator-key')).body.throttled).toBeUndefined();
      expect(clear).toHaveBeenCalledTimes(2);
    } finally {
      clear.mockRestore();
    }
  });

  describe('DELETE /api/jobs/:jobId/submissions/:submissionId', () => {
    const wallet = ethers.Wallet.createRandom();
    const other = ethers.Wallet.createRandom();
    const as = (clientType, clientId) => {
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => { req.clientType = clientType; req.clientId = clientId; next(); });
      app.use('/api/jobs', jobRoutes);
      return app;
    };
    const store = (sub = {}) => {
      mockStorageData = { nextId: 8, jobs: [{
        jobId: 7, title: 't', status: 'OPEN', creator: '0x' + '11'.repeat(20), contractAddress: ESCROW, onChain: true, submissionCount: 1,
        submissions: [{ submissionId: 0, hunter: wallet.address, status: 'Prepared', clientType: 'bot', clientId: 'bot-1', ...sub }],
      }] };
    };
    const left = () => mockStorageData.jobs[0].submissions.length;
    const message = (over = {}) => buildCancelSubmissionMessage({ bountyId: 7, submissionId: 0, chainId: 84532, escrow: ESCROW, ...over });

    test('another bot key cannot delete a hunter\'s Prepared record; the 401 carries the message to sign', async () => {
      store();
      const res = await request(as('bot', 'bot-2')).delete('/api/jobs/7/submissions/0');
      expect(res.status).toBe(401);
      expect(res.body.hunter).toBe(wallet.address);
      expect(res.body.signPayload.message).toMatch(/^Verdikta Bounty: cancel prepared submission\nBounty ID: 7\nSubmission ID: 0\nChain ID: 84532\nEscrow: 0x/);
      expect(left()).toBe(1);
      // nor can the website's key delete a record a bot made
      expect((await request(as('frontend', 'official-frontend')).delete('/api/jobs/7/submissions/0')).status).toBe(401);
      expect(left()).toBe(1);
    });

    test('the bot key that created the record can', async () => {
      store();
      const res = await request(as('bot', 'bot-1')).delete('/api/jobs/7/submissions/0');
      expect(res.status).toBe(200);
      expect(left()).toBe(0);
    });

    test('the hunter\'s signature works from any key; anyone else\'s, another submission\'s, another action\'s or a stale one does not', async () => {
      store();
      const bot2 = as('bot', 'bot-2');
      const send = (m, signer = wallet) => signer.signMessage(m).then((signature) => request(bot2).delete('/api/jobs/7/submissions/0').send({ message: m, signature }));
      expect((await send(message(), other)).status).toBe(401);
      expect((await send(message({ submissionId: 1 }))).status).toBe(401);
      expect((await send(message({ bountyId: 8 }))).status).toBe(401);
      expect((await send(message({ escrow: '0x' + 'cd'.repeat(20) }))).status).toBe(401);
      expect((await send(message({ timestamp: new Date(Date.now() - 3600_000).toISOString() }))).status).toBe(401);
      expect((await send(buildRetrievalMessage({ bountyId: 7, submissionId: 0, chainId: 84532, escrow: ESCROW }))).status).toBe(401);
      expect((await request(bot2).delete('/api/jobs/7/submissions/0').send({ message: message() })).status).toBe(401);
      expect(left()).toBe(1);
      const ok = await send(message());
      expect(ok.status).toBe(200);
      expect(left()).toBe(0);
    });

    test('the website, which sends no signature yet, still cancels records the website made, until REQUIRE_SIGNED_CANCEL', async () => {
      store({ clientType: 'frontend', clientId: 'official-frontend' });
      expect((await request(as('bot', 'bot-2')).delete('/api/jobs/7/submissions/0')).status).toBe(401);
      process.env.REQUIRE_SIGNED_CANCEL = 'true';
      expect((await request(as('frontend', 'official-frontend')).delete('/api/jobs/7/submissions/0')).status).toBe(401);
      expect(left()).toBe(1);
      delete process.env.REQUIRE_SIGNED_CANCEL;
      expect((await request(as('frontend', 'official-frontend')).delete('/api/jobs/7/submissions/0')).status).toBe(200);
      expect(left()).toBe(0);
    });

    test('only a Prepared record is cancelled, as before; an unknown one is 404', async () => {
      store({ status: 'PENDING_EVALUATION' });
      expect((await request(as('bot', 'bot-1')).delete('/api/jobs/7/submissions/0')).status).toBe(400);
      expect((await request(as('bot', 'bot-1')).delete('/api/jobs/7/submissions/5')).status).toBe(404);
      expect(left()).toBe(1);
    });
  });

  test('the wager rate limit is per client address for the website, per key for a bot', async () => {
    const router = createWagerRouter({
      readWagerRecords: async () => ({ status: null, job: null }), linkedWagerJobs: async () => [],
      resolveOracleSettings: () => ({}), resolveDecisionSettings: () => ({}),
    });
    const hit = jest.spyOn(router._limiter, 'hit');
    const app = express();
    app.use((req, _res, next) => {
      req.clientType = req.headers['x-type']; req.clientId = req.headers['x-id'];
      Object.defineProperty(req, 'socket', { value: { remoteAddress: req.headers['x-peer'] } });
      next();
    });
    app.use('/api/wagers', router);
    await request(app).get('/api/wagers/none').set({ 'x-type': 'frontend', 'x-id': 'official-frontend', 'x-peer': '203.0.113.5' });
    await request(app).get('/api/wagers/none').set({ 'x-type': 'frontend', 'x-id': 'official-frontend', 'x-peer': '203.0.113.6' });
    await request(app).get('/api/wagers/none').set({ 'x-type': 'bot', 'x-id': 'bot-9', 'x-peer': '203.0.113.5' });
    expect(hit.mock.calls.map(([key]) => key)).toEqual(['addr:203.0.113.5', 'addr:203.0.113.6', 'bot:bot-9']);
    // one visitor using up the budget does not block another
    router._limiter.reset();
    for (let i = 0; i < 30; i++) await request(app).get('/api/wagers/none').set({ 'x-type': 'frontend', 'x-id': 'official-frontend', 'x-peer': '203.0.113.5' });
    expect((await request(app).get('/api/wagers/none').set({ 'x-type': 'frontend', 'x-id': 'official-frontend', 'x-peer': '203.0.113.5' })).status).toBe(429);
    expect((await request(app).get('/api/wagers/none').set({ 'x-type': 'frontend', 'x-id': 'official-frontend', 'x-peer': '203.0.113.6' })).status).not.toBe(429);
  });
});

describe('8. smaller items', () => {
  test('an archive over the limit is refused at the first gateway, not downloaded from each', async () => {
    global.fetch = jest.fn(async () => new Response(Buffer.alloc(5000), { status: 200 }));
    await expect(fetchArchiveBuffer(CID('o'), { maxBytes: 1000 })).rejects.toMatchObject({ tooLarge: true, code: 'TOO_LARGE' });
    expect(global.fetch).toHaveBeenCalledTimes(1);
    global.fetch.mockClear();
    global.fetch.mockImplementation(async () => new Response(Buffer.alloc(8), { status: 200, headers: { 'content-length': String(1024 * 1024 * 1024) } }));
    const r = await fetchAndValidateArchiveShape(CID('o'));
    expect(r).toMatchObject({ ok: false, check: 'archive-too-large' });
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  test('POST /submissions/:id/start carries the bond notice and the jury notices with the live bond', async () => {
    const HUNTER = '0x' + '22'.repeat(20);
    mockStorageData = { nextId: 1, jobs: [{
      jobId: 0, title: 't', creator: '0x' + '11'.repeat(20), status: 'OPEN', evaluationCid: CID('e'), contractAddress: ESCROW,
      onChain: true, syncedFromBlockchain: true, creatorAssessmentWindowSize: 0, classId: 128, _chainTerms: 2,
      decisionSettings: { jury: { K: 4, M: 4, N: 3, P: 2, timeout: 600 }, quota: 2, forfeitLine: 1, bond: '5000000000000', outcomes: 2 },
      excludedClasses: ['129'],
      submissions: [{ submissionId: 0, hunter: HUNTER, status: 'Prepared' }],
    }] };
    const app = express();
    app.use(express.json());
    app.use('/api/jobs', jobRoutes);
    const res = await request(app).post('/api/jobs/0/submissions/0/start').send({ hunter: HUNTER });
    expect(res.status).toBe(200);
    expect(res.body.bondWei).toBe('5000000000000');
    expect(res.body.bondNotice.code).toBe('BOND_FORFEIT_TO_CREATOR');
    expect(res.body.juryNarrowedNotice.code).toBe('JURY_NARROWED_BY_CREATOR');
    expect(res.body.excludedClasses).toEqual(['129']);
    expect(res.body.juryNotice.code).toBe('JURY_NEEDS_EVERY_COMMIT');
  });

  test('an aggregator left unverified at start is read again until the escrow answers, and then the escrow\'s is used', async () => {
    const A = '0x' + 'a1'.repeat(20);
    const B = '0x' + 'b2'.repeat(20);
    const logger = quiet();
    let up = false;
    const readEscrowAggregator = jest.fn(async () => { if (!up) throw new Error('rpc down'); return A; });
    const first = await resolveAggregator({ configured: B, readEscrowAggregator, logger });
    expect(first).toMatchObject({ aggregator: B, verified: false });

    const timers = [];
    const setTimer = (fn, ms) => { timers.push({ fn, ms }); return { unref() {} }; };
    const onResolved = jest.fn();
    recheckUntilVerified({ first, configured: B, readEscrowAggregator, onResolved, logger, minDelayMs: 1000, maxDelayMs: 3000, setTimer, clearTimer() {} });
    expect(timers.map((t) => t.ms)).toEqual([1000]);
    await timers[0].fn();                                   // still down: asks again, later
    await timers[1].fn();
    await timers[2].fn();
    expect(timers.map((t) => t.ms)).toEqual([1000, 2000, 3000, 3000]);
    expect(onResolved).not.toHaveBeenCalled();
    up = true;
    await timers[3].fn();
    expect(onResolved).toHaveBeenCalledTimes(1);
    expect(onResolved.mock.calls[0][0]).toMatchObject({ aggregator: A, source: 'escrow', verified: true, mismatch: true });
    expect(onResolved.mock.calls[0][1]).toEqual({ changed: true });
    expect(logger.error.mock.calls.some(([m]) => /CONFIGURATION ERROR/.test(m))).toBe(true);
    expect(timers).toHaveLength(4);                         // one success ends it

    // the configured address was right: verified, nothing to re-point
    const same = jest.fn();
    const t2 = [];
    recheckUntilVerified({ first: { aggregator: A, verified: false }, configured: A, readEscrowAggregator, onResolved: same, logger: quiet(), setTimer: (fn) => { t2.push(fn); return {}; } });
    await t2[0]();
    expect(same.mock.calls[0][1]).toEqual({ changed: false });
    // a verified start schedules nothing
    const t3 = [];
    recheckUntilVerified({ first: { aggregator: A, verified: true }, readEscrowAggregator, onResolved: same, setTimer: (fn) => { t3.push(fn); return {}; } });
    expect(t3).toHaveLength(0);
  });

  test('cached IPFS bytes expire', async () => {
    let clock = 1_000_000;
    const original = jest.fn(async () => Buffer.from('x'));
    const client = { fetchFromIPFS: original };
    boundFetchFromIPFS(client, { maxBytes: 1000, cacheTtlMs: 60_000, now: () => clock });
    await client.fetchFromIPFS(CID('c'));
    clock += 59_000;
    await client.fetchFromIPFS(CID('c'));
    expect(original).toHaveBeenCalledTimes(1);
    clock += 2_000;                                         // a hit does not extend the life of an entry
    await client.fetchFromIPFS(CID('c'));
    expect(original).toHaveBeenCalledTimes(2);
    await client.fetchFromIPFS(CID('c'));
    expect(original).toHaveBeenCalledTimes(2);
  });

  test('the onboarding skill no longer says the site\'s counts ignore the exclusion', () => {
    const skill = realFs.readFileSync(path.join(__dirname, '../../../skills/verdikta-bounties-onboarding/SKILL.md'), 'utf8');
    expect(skill).not.toMatch(/arbiter counts ignore the exclusion/);
    expect(skill).toMatch(/counts the pool that is left after the exclusion/);
  });
});

// Review 2026-12-09: the start hook installs nothing; /api/fetch gives the client's refusals their own status and
// caches for a year only bytes checked against the CID; /api/upload removes a partial file on a timeout.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');

const { IPFSClient, defaultConfig } = require('@verdikta/common');
const {
  CACHE_UNVERIFIED, CACHE_VERIFIED, FETCH_BUDGET_MS, FETCH_MAX_BYTES, FETCH_TIMEOUT_MS, TrackingIPFSClient, UPLOAD_MAX_BYTES,
  createIpfsClient, fetchFailure, fetchHeaders, receiveUpload, removeUploads, trackedDiskStorage,
} = require('../utils/ipfsFetch');

const SERVER_DIR = path.join(__dirname, '..');
const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ef-upload-'));

test('starting the server installs nothing: no prestart hook, and the version script only reports', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(SERVER_DIR, 'package.json'), 'utf8'));
  for (const [name, cmd] of Object.entries(pkg.scripts)) {
    assert.ok(!/^pre|^post/.test(name) || !/check-verdikta-updates/.test(cmd), `${name} does not run the version script`);
    assert.doesNotMatch(cmd, /npm (i|install|update|ci)\b/, `${name} installs nothing`);
  }
  assert.equal(pkg.scripts.prestart, undefined);
  assert.match(pkg.dependencies['@verdikta/common'], /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/, 'common is pinned to one exact version');
  const src = fs.readFileSync(path.join(SERVER_DIR, 'scripts', 'check-verdikta-updates.js'), 'utf8');
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.doesNotMatch(code, /['"`](install|i|update|ci|add)['"`]/, 'the script passes npm no installing command');
  assert.doesNotMatch(code, /@latest/);
  assert.doesNotMatch(code, /writeFile|execSync\(/, 'it writes nothing and runs no shell string');
  // and the shell scripts that start the server do not install at start either
  for (const f of ['startServer.sh']) {
    const sh = fs.readFileSync(path.join(SERVER_DIR, f), 'utf8');
    assert.doesNotMatch(sh, /@latest/);
  }
});

test('the version script reports a pin that is not exact, a missing install and a drifted install, and changes nothing', () => {
  const { report } = require('../scripts/check-verdikta-updates');
  const dir = tmp();
  const write = (pin, installed) => {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies: { '@verdikta/common': pin } }));
    fs.rmSync(path.join(dir, 'node_modules'), { recursive: true, force: true });
    if (installed) {
      fs.mkdirSync(path.join(dir, 'node_modules', '@verdikta', 'common'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'node_modules', '@verdikta', 'common', 'package.json'), JSON.stringify({ version: installed }));
    }
  };
  write('1.10.0-beacon.1', '1.10.0-beacon.1');
  assert.equal(report(dir).ok, true);
  write('1.10.0-beacon.1', '1.11.0');
  assert.equal(report(dir).ok, false);
  assert.match(report(dir).lines.join('\n'), /not the pinned one/);
  write('^1.10.0', '1.10.0');
  assert.equal(report(dir).exact, false);
  write('1.10.0', null);
  assert.match(report(dir).lines.join('\n'), /not installed/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).dependencies['@verdikta/common'], '1.10.0');
  assert.equal(report(SERVER_DIR).ok, true, 'this checkout runs its pin');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the fetch limits are the common client\'s: one request, the whole call, the largest body', () => {
  assert.equal(typeof IPFSClient.prototype._runSweep, 'function', 'the sweep TrackingIPFSClient reads still exists in this common');
  const c = createIpfsClient({ pinningService: 'https://pin.invalid', pinningKey: '' }, quiet);
  assert.ok(c instanceof TrackingIPFSClient);
  assert.equal(c.timeout, FETCH_TIMEOUT_MS);
  assert.equal(c.maxFetchMs, FETCH_BUDGET_MS);
  assert.equal(c.maxBytes, FETCH_MAX_BYTES);
  assert.equal(c.verify, 'best-effort');
  assert.equal(FETCH_BUDGET_MS, defaultConfig.ipfs.maxFetchMs);
  assert.equal(FETCH_TIMEOUT_MS, defaultConfig.ipfs.timeout);
  assert.ok(FETCH_MAX_BYTES <= defaultConfig.ipfs.maxBytes, 'never more than common reads by default');
  assert.equal(FETCH_MAX_BYTES, UPLOAD_MAX_BYTES, 'what can be uploaded here can be fetched here');
});

test('a body is cached for a year only when the sweep said it was verified', async () => {
  const c = createIpfsClient({ pinningService: 'https://pin.invalid', pinningKey: '', retryOptions: { retries: 0 } }, quiet);
  const CID = 'bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy';
  const sweeps = [
    [{ ok: true, buffer: Buffer.from('proved'), verified: true }, true],
    [{ ok: true, buffer: Buffer.from('a gateway said so'), verified: false }, false],
    [{ ok: true, buffer: Buffer.from('nobody said') }, false],
  ];
  for (const [answer, expected] of sweeps) {
    IPFSClient.prototype._runSweepSaved ??= IPFSClient.prototype._runSweep;
    IPFSClient.prototype._runSweep = async () => answer;
    try {
      const r = await c.fetchWithProof(CID);
      assert.equal(r.verified, expected);
      assert.equal(r.data.toString(), answer.buffer.toString());
      const h = fetchHeaders({ length: r.data.length, verified: r.verified });
      assert.equal(h['Cache-Control'], expected ? CACHE_VERIFIED : CACHE_UNVERIFIED);
      assert.equal(h['X-IPFS-Verified'], String(expected));
      assert.equal(h['X-Content-Type-Options'], 'nosniff');
    } finally {
      IPFSClient.prototype._runSweep = IPFSClient.prototype._runSweepSaved;
    }
  }
  delete IPFSClient.prototype._runSweepSaved;
  assert.equal(CACHE_UNVERIFIED, 'no-store');
  assert.match(CACHE_VERIFIED, /max-age=31536000/);
  // two calls at once do not read each other's answer
  let n = 0;
  const saved = IPFSClient.prototype._runSweep;
  IPFSClient.prototype._runSweep = async () => {
    const mine = n++;
    await new Promise((r) => setTimeout(r, mine === 0 ? 30 : 1));
    return { ok: true, buffer: Buffer.from(String(mine)), verified: mine === 0 };
  };
  try {
    const [a, b] = await Promise.all([c.fetchWithProof(CID), c.fetchWithProof(CID)]);
    assert.deepEqual([a.data.toString(), a.verified, b.data.toString(), b.verified], ['0', true, '1', false]);
  } finally {
    IPFSClient.prototype._runSweep = saved;
  }
});

test('the client\'s refusals have their own status, not 500', () => {
  const err = (message, code) => Object.assign(new Error(message), code ? { code } : {});
  assert.equal(fetchFailure(err('Failed to fetch from IPFS after 1 attempts across 5 gateways: IPFS response exceeds maxBytes (52428800)', 'IPFS_TOO_LARGE')).status, 413);
  assert.equal(fetchFailure(err('cannot be verified in strict mode', 'IPFS_UNVERIFIABLE')).status, 422);
  assert.equal(fetchFailure(err('served other bytes', 'IPFS_CONTENT_MISMATCH')).status, 502);
  assert.equal(fetchFailure(err('HTTP 404 not found')).status, 404);
  assert.equal(fetchFailure(err('Failed to fetch from IPFS after 2 attempts: IPFS fetch budget exhausted')).status, 504);
  assert.equal(fetchFailure(err('request timed out')).status, 504);
  assert.equal(fetchFailure(err('boom')).status, 500);
  assert.equal(fetchFailure(undefined).status, 500);
  const big = fetchFailure(err('x', 'IPFS_TOO_LARGE')).body;
  assert.equal(big.code, 'IPFS_TOO_LARGE');
  assert.ok(!big.details.includes('gateways'), 'a fixed sentence, not the gateway\'s text');
});

test('server.js uses them: no year-long cache header written by hand, and every failure is no-store', () => {
  const src = fs.readFileSync(path.join(SERVER_DIR, 'server.js'), 'utf8');
  assert.doesNotMatch(src, /max-age=31536000/);
  assert.doesNotMatch(src, /ipfsClient\.fetchFromIPFS\(/, 'the route asks for the proof with the bytes');
  assert.match(src, /fetchFailure\(error\)/);
  assert.match(src, /receiveUpload\(\{ upload, req, res, timeoutMs: UPLOAD_TIMEOUT \}\)/);
  assert.match(src, /finally \{[\s\S]{0,120}await removeUploads\(req\);/);
});

function uploadOf(storage, req, body) {
  // what multer does with one file field, reduced to the storage call
  return (rq, _res, cb) => {
    const file = { originalname: '../../evil.zip', stream: body };
    storage._handleFile(rq, file, (err, info) => {
      if (!err) rq.file = { ...file, ...info };
      cb(err);
    });
  };
}

test('an upload that runs out of time leaves no partial file behind', async () => {
  const dir = tmp();
  const storage = trackedDiskStorage({ destination: dir, filename: (_req, file) => `1-${file.originalname}` });
  const body = new PassThrough();
  const req = { unpipe() { this.unpiped = true; } };
  const pending = receiveUpload({ upload: uploadOf(storage, req, body), req, res: {}, timeoutMs: 60 });
  body.write(crypto.randomBytes(4096)); // the client stalls here, never ending the body
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(fs.readdirSync(dir), ['1-.._.._evil.zip'], 'the partial file exists, inside the folder, while the upload runs');
  await assert.rejects(pending, (err) => err.code === 'UPLOAD_TIMEOUT' && err.message === 'Upload timeout');
  assert.equal(req.unpiped, true);
  assert.deepEqual(fs.readdirSync(dir), [], 'and is gone after the timeout');
  assert.ok(req.uploadWrites.every((w) => w.stream.destroyed), 'its descriptor is closed');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('an upload that completes is kept until the route removes it; a failed one is removed at once', async () => {
  const dir = tmp();
  const storage = trackedDiskStorage({ destination: dir, filename: () => 'ok.zip' });
  const body = new PassThrough();
  const req = { unpipe() {} };
  const pending = receiveUpload({ upload: uploadOf(storage, req, body), req, res: {}, timeoutMs: 5000 });
  body.end(Buffer.from('PK'));
  const file = await pending;
  assert.equal(file.path, path.join(dir, 'ok.zip'));
  assert.equal(file.size, 2);
  assert.equal(fs.readFileSync(file.path, 'utf8'), 'PK');
  assert.deepEqual(await removeUploads(req), [path.join(dir, 'ok.zip')]);
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.deepEqual(await removeUploads({}), [], 'nothing written, nothing removed, no throw');

  // multer reports an error (say, the size limit) after the file was opened
  const req2 = { unpipe() {} };
  const failing = (rq, _res, cb) => {
    storage._handleFile(rq, { originalname: 'x', stream: new PassThrough() }, () => {});
    setTimeout(() => cb(new Error('File too large')), 10);
  };
  await assert.rejects(receiveUpload({ upload: failing, req: req2, res: {}, timeoutMs: 5000 }), /File too large/);
  assert.deepEqual(fs.readdirSync(dir), []);
  fs.rmSync(dir, { recursive: true, force: true });
});

// A stand-in for the site's listing API (server/src/app.js) on a loopback port, for the maker's verbs (node P50). The
// tool's tests cannot start the server package: its dependencies are not installed where the tool's are. So this
// answers the six routes the tool calls, and is held to the server in two ways. The sign-in is the server's own: the
// message is shared's authMessageText, and a listing request's signature is checked with shared's verifySiteRequest,
// as the production signing job checks it (the wallet signed exactly these bytes). And test/maker.shapes.test.js reads
// the server's source for the routes, the fields of each answer and the codes used here.
//
// A test sets what the site does next on the object this returns: `status` and `statusCode`, `invalid` (the issues of
// a 400, at the challenge or with `invalidAt: 'submit'` at the request), `outcome` (ready, refused or error),
// `pending` (how many reads say building first), `scanStatus`, `tamper` (a function over a challenge before it is
// answered), `alterView` and `alterScan` (one over a listing's view, or its scan, as it is read), `submitAnswer` (what a
// request with a good sign-in is answered, in the place of a job), `submitDelayMs` (how long a request's answer takes), `submitFirst` (what any request is answered, before its sign-in is read), `notFound` (the error of a 404), `limited` (a route the web server in front answers `limitedStatus`, 429 unless set, with a page of its own, passing nothing on), `dropAnswer` (the request is taken, and the connection cut before its answer), `noId` (it is taken,
// and answered 202 with no id), and `viewDelayMs`, `statusDelayMs` and `scanDelayMs` (how long a read of a listing,
// of the status, or a scan's challenge takes to answer).
import crypto from 'node:crypto';
import http from 'node:http';
import { ethers } from 'ethers';
import { LIST_ACTION, authMessageText } from '@verdikta/stake-attestation-shared/auth-message';
import { encodeSiteAuth, encodeSiteRequest, verifySiteRequest } from '@verdikta/stake-attestation-shared/site-request';

import { DEFAULT_LISTING_CLASS, listingOracleOf } from '@verdikta/stake-attestation-shared/class-presets';

import { IMAGE, ORACLE, buildArchives, listParamsFor } from './world.js';

export const SCAN_MARKER = 'SCAN-FINDING-MARKER-5d1e';
export const iso = (ms) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(/\.[0-9]{3}Z$/, 'Z');
const plain = (v) => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x)));
const LIMITS = { cpus: 2, memoryMb: 4096, buildSeconds: 13, testSeconds: 5, runSeconds: 34, maxPatchBytes: 2000000 };

export async function startListingApi(w) {
  const api = { calls: [], listings: new Map(), challenges: new Map(), accepted: 0 };
  api.reset = () => Object.assign(api, {
    calls: [], accepted: 0, status: { chainId: 31337, contract: w.address, keeper: { enabled: true, rounds: true, error: null } }, statusCode: 200, alterPin: null, statementFirst: null, afterPin: null, invalid: null, invalidAt: 'challenge', outcome: 'ready', pending: 0, scanStatus: 'done', tamper: null, alterView: null, alterScan: null, submitAnswer: null, submitFirst: null, limited: null, limitedStatus: 429, submitDelayMs: 0, notFound: 'LISTING_NOT_FOUND', dropAnswer: false, noId: false, viewDelayMs: 0, statusDelayMs: 0, scanDelayMs: 0,
  });
  api.reset();

  const challenge = (action, resource, address) => {
    const c = { action, resource, address: ethers.getAddress(address), nonce: crypto.randomBytes(16).toString('hex'), issuedAt: iso(Date.now()), expiresAt: iso(Date.now() + 300000) };
    c.message = authMessageText(c);
    api.challenges.set(c.nonce, c);
    return api.tamper ? api.tamper({ ...c }) : c;
  };
  const used = (nonce) => {
    const c = api.challenges.get(nonce);
    api.challenges.delete(nonce);
    return c ?? null;
  };

  /** The view of server/src/listing/service.js, with what the builder and the pinner would have made of the draft. */
  function view(job, queued = false) {
    const status = queued ? 'queued' : job.reads >= job.pending ? job.outcome : 'building';
    const { spec, knownIssues = null, allowlist = [] } = job.body;
    const out = {
      id: job.id, status, createdAt: job.at, updatedAt: job.at,
      listing: { repo: spec.repo, baseCommit: spec.baseCommit, artifact: spec.artifact ?? { kind: 'repo' } },
      maker: job.body.maker, juryClass: job.body.juryClass ?? DEFAULT_LISTING_CLASS, refusal: null, scan: { status: 'pending' }, artifactHash: null,
      disclosureKey: { recipient: spec.stake.disclosureKey, bytes32: null },
      validationReport: null, run: null, error: null, archives: null, list: null, trust: null, devTrust: null,
    };
    if (status === 'refused' || status === 'error') out.scan = { status: 'not_run' };
    if (status === 'refused') out.validationReport = { kind: 'verdikta-listing-validation', status: 'refused', steps: [{ name: 'spec', status: 'ok' }, { name: 'build', status: 'refused' }], refusals: [{ step: 'build', code: 'BUILD_FAILED', detail: 'forge build exited 1' }] };
    if (status === 'error') out.error = { code: 'PIN_FAILED', detail: 'the kubo backend failed' };
    if (status !== 'ready') return out;
    const built = { ...spec, env: { image: IMAGE, from: spec.env.from, platform: 'linux/amd64', unpackedBytes: 812000000 }, limits: LIMITS };
    const archives = buildArchives(built, w.builderKey, { knownIssues });
    const cids = { listing: w.ipfs.put(archives.listing), dispute: w.ipfs.put(archives.dispute) };
    // the site's oracle, with the jury and the beacon flag of the request's class (server/src/listing/listParams.js listingOracle)
    const { params, knownIssueIds } = listParamsFor(built, { knownIssues, allowlist, oracle: { ...ORACLE, ...listingOracleOf(job.body.juryClass ?? DEFAULT_LISTING_CLASS) } });
    if (spec.artifact?.kind === 'contract') params.artifact = { kind: 1, repo: spec.repo, baseCommit: spec.baseCommit, chainId: BigInt(spec.artifact.chainId), addr: ethers.getAddress(spec.artifact.address.toLowerCase()) };
    const a = params.artifact;
    const coder = ethers.AbiCoder.defaultAbiCoder();
    return {
      ...out,
      artifactHash: ethers.keccak256(Number(a.kind) === 1 ? coder.encode(['uint8', 'string', 'string', 'uint64', 'address'], [1, a.repo, a.baseCommit, a.chainId, a.addr]) : coder.encode(['uint8', 'string', 'string'], [0, a.repo, a.baseCommit])),
      scan: api.scanStatus === 'done' ? { status: 'done', finishedAt: job.at } : { status: api.scanStatus },
      validationReport: { kind: 'verdikta-listing-validation', status: 'accepted', control: { maker: job.body.maker, repo: spec.repo, commit: spec.baseCommit }, steps: [{ name: 'spec', status: 'ok' }, { name: 'build', status: 'ok' }] },
      archives: { listing: { cid: cids.listing }, dispute: { cid: cids.dispute } },
      list: plain({ params, listingCid: cids.listing, disputeCid: cids.dispute, knownIssueIds }),
      trust: 'dev',
    };
  }

  /**
   * A dispute's statement (node P52; server/src/dispute/statement.js): the claim's listing's maker signs in, while the
   * lens's disputeDeadline says the claim can be disputed, and the statement is pinned on the world's store. A test
   * sets `statementFirst` (what any call is answered) or `alterPin` (a function over the CID answered).
   */
  async function statement(method, claimId, isChallenge, body) {
    if (method !== 'POST') return [404, { error: 'NOT_FOUND' }];
    if (api.statementFirst) return api.statementFirst;
    if (claimId > await w.sa.claimCount()) return [404, { error: 'CLAIM_NOT_FOUND' }];
    const claim = await w.sa.getClaim(claimId);
    const { maker } = await w.sa.getListing(claim.listingId);
    const deadline = await w.sa.disputeDeadline(claimId);
    const now = BigInt((await w.hre.ethers.provider.getBlock('latest')).timestamp);
    if (deadline === 0n || now >= deadline) return [409, { error: 'CLAIM_NOT_DISPUTABLE' }];
    if (isChallenge) return [200, challenge('pin-dispute', `claim:${claimId}`, maker)];
    const text = body?.statement;
    if (typeof text !== 'string' || !text.trim()) return [400, { error: 'STATEMENT_INVALID' }];
    const bytes = Buffer.from(text, 'utf8');
    if (bytes.length > 4096) return [413, { error: 'STATEMENT_TOO_LONG' }];
    const c = used(body.nonce);
    let signer = null;
    try {
      signer = ethers.verifyMessage(authMessageText({ ...c, action: 'pin-dispute', resource: `claim:${claimId}` }), body.signature);
    } catch { /* below */ }
    if (!c || signer !== c.address) return [c ? 403 : 401, { error: c ? 'NOT_THE_MAKER' : 'CHALLENGE_UNKNOWN' }];
    const cid = w.ipfs.put(bytes);
    if (api.afterPin) await api.afterPin();
    return [200, { claimId: String(claimId), cid: api.alterPin ? api.alterPin(cid) : cid, bytes: bytes.length, sha256: `0x${crypto.createHash('sha256').update(bytes).digest('hex')}` }];
  }

  async function answer(method, route, body) {
    const listing = /^\/api\/listings\/([0-9a-f]{32})(\/scan(?:\/challenge)?)?$/.exec(route);
    const job = listing ? api.listings.get(listing[1]) : null;
    const claim = /^\/api\/claims\/([1-9][0-9]{0,19})\/dispute-statement(\/challenge)?$/.exec(route);
    if (claim) return statement(method, BigInt(claim[1]), Boolean(claim[2]), body);
    if (method === 'GET' && route === '/api/status') return [api.statusCode, api.status];
    if (method === 'POST' && route === '/api/listings/challenge') {
      if (api.invalid && api.invalidAt === 'challenge') return [400, { error: 'LISTING_REQUEST_INVALID', issues: api.invalid }];
      const digest = crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex');
      return [200, challenge(LIST_ACTION, `list-request:${digest}`, body.maker)];
    }
    if (method === 'POST' && route === '/api/listings') {
      if (api.submitFirst) return api.submitFirst;
      if (api.invalid) return [400, { error: 'LISTING_REQUEST_INVALID', issues: api.invalid }];
      const { auth, ...signed } = body;
      const c = used(auth?.nonce);
      try {
        if (!c) throw new Error('CHALLENGE_UNKNOWN');
        verifySiteRequest({ request: encodeSiteRequest(JSON.stringify(signed)), auth: encodeSiteAuth({ nonce: c.nonce, issuedAt: c.issuedAt, expiresAt: c.expiresAt, signature: auth.signature }), maker: signed.maker }, ethers);
      } catch (err) {
        return [401, { error: 'MAKER_SIGNATURE_INVALID', detail: err.message }];
      }
      if (api.submitAnswer) return api.submitAnswer;
      api.accepted += 1;
      const made = { id: crypto.randomBytes(16).toString('hex'), body: signed, at: new Date().toISOString(), reads: 0, pending: api.pending, outcome: api.outcome };
      api.listings.set(made.id, made);
      return [202, api.noId ? { status: 'queued' } : view(made, true)];
    }
    if (listing && !job) return [404, { error: api.notFound }];
    if (method === 'GET' && job && !listing[2]) {
      const v = view(job);
      job.reads += 1;
      return [200, api.alterView ? api.alterView(v) : v];
    }
    if (method === 'POST' && job && listing[2] === '/scan/challenge') return [200, challenge('read-scan', `listing:${job.id}`, job.body.maker)];
    if (method === 'POST' && job && listing[2] === '/scan') {
      if (api.scanStatus !== 'done') return [409, { error: 'SCAN_NOT_READY', scan: { status: api.scanStatus } }];
      const c = used(body.nonce);
      let signer = null;
      try {
        signer = ethers.verifyMessage(authMessageText({ ...c, action: 'read-scan', resource: `listing:${job.id}` }), body.signature);
      } catch { /* below */ }
      if (!c || signer !== c.address) return [c ? 403 : 401, { error: c ? 'NOT_THE_MAKER' : 'CHALLENGE_UNKNOWN', detail: 'the sign-in does not check' }];
      return [200, (api.alterScan ?? ((x) => x))({ id: job.id, maker: job.body.maker, status: 'done', scan: { version: 1, status: 'ok', tools: {}, files: { inScope: ['src/Vault.sol'], skipped: [] }, findings: [{ tool: 'slither', rule: 'reentrancy-eth', severity: 'High', path: 'src/Vault.sol', line: 12, message: SCAN_MARKER }] }, error: null })];
    }
    return [404, { error: 'NOT_FOUND' }];
  }

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const text = Buffer.concat(chunks).toString('utf8');
      const body = text ? JSON.parse(text) : null;
      const route = new URL(req.url, 'http://x').pathname;
      api.calls.push({ method: req.method, route, body });
      if (api.limited === route) {
        res.writeHead(api.limitedStatus, { 'content-type': 'text/html' });
        return res.end(`<html><head><title>${api.limitedStatus} ${http.STATUS_CODES[api.limitedStatus]}</title></head><body><center><h1>${api.limitedStatus}</h1></center></body></html>`);
      }
      let status = 500;
      let out = { error: 'INTERNAL' };
      try {
        [status, out] = await answer(req.method, route, body);
      } catch (err) {
        api.failed = err; // a fault of this stand-in: the test's own assertions then fail fast, and say why
      }
      if (api.dropAnswer && req.method === 'POST' && route === '/api/listings') return res.destroy();
      res.writeHead(status, { 'content-type': 'application/json' });
      const delay = route.endsWith('/scan/challenge') ? api.scanDelayMs : route === '/api/listings' ? api.submitDelayMs : req.method !== 'GET' ? 0 : route === '/api/status' ? api.statusDelayMs : api.viewDelayMs;
      return setTimeout(() => res.end(JSON.stringify(out)), delay);
    });
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  api.url = `http://127.0.0.1:${server.address().port}`;
  api.posts = (route) => api.calls.filter((c) => c.method === 'POST' && c.route === route);
  api.close = () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); });
  return api;
}

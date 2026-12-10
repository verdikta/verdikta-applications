// Security review 2026-12-09, the build slot: the one build slot was taken before the project's proof
// was checked, so a request with no proof that named a slow or large repository held it for the git
// check's whole time limit. The proof is now checked outside the slots, a few at a time and under a
// short limit, and queue room is checked before the maker's challenge is used up.
import { test, describe, after } from 'node:test';
import { Wallet } from 'ethers';
import assert from 'node:assert/strict';

import { MAKER, MAKER_WALLET, draftSpec, fakeBuilder, listingRequest, testConfig } from './helpers/fixtures.js';
import { startApi } from './helpers/http.js';
import { loadConfig } from '../src/config.js';
import { proofFile } from './helpers/gitRepo.js';

const servers = [];
async function api(opts) {
  const s = await startApi(opts);
  servers.push(s);
  return s;
}
after(() => Promise.all(servers.map((s) => s.close())));
const proven = () => ({ reachable: true, ref: 'refs/heads/main', file: { blob: 'b'.repeat(40), text: proofFile(MAKER), problem: null } });
const SLOW = 'https://github.com/acme/enormous';
const slowRequest = () => listingRequest({ spec: draftSpec({ repo: SLOW }) });
const statusOf = async (s, id) => (await (await s.get(`/api/listings/${id}`)).json()).status;

describe('the project\'s proof is checked outside the build slot', () => {
  test('requests whose proof check hangs hold no slot: a proven request builds while they wait', async () => {
    const asked = [];
    let release;
    const hung = new Promise((r) => { release = r; });
    const builder = fakeBuilder();
    const s = await api({
      builder,
      config: testConfig({ SA_MAX_CONCURRENT_BUILDS: '1', SA_MAX_QUEUED_BUILDS: '8', SA_PROOF_CHECK_TIMEOUT_MS: '60000', SA_MAX_PROOF_CHECKS_PER_WALLET: '8', SA_MAX_LATE_PROOF_CHECKS: '0' }),
      checkRepository: async (o) => { asked.push(o); if (o.repo === SLOW) await hung; return proven(); },
    });
    const stuck = [];
    for (let i = 0; i < 3; i += 1) {
      const res = await s.submit(slowRequest());
      assert.equal(res.status, 202);
      stuck.push((await res.json()).id);
    }
    const honest = await s.submit(listingRequest());
    assert.equal(honest.status, 202);
    const view = await s.settle((await honest.json()).id);
    assert.equal(view.status, 'ready', JSON.stringify(view.error));
    assert.equal(builder.calls.length, 1, 'only the proven request reached the builder');
    for (const id of stuck) assert.equal(await statusOf(s, id), 'checking');
    // the check is told the short limit
    assert.ok(asked.every((o) => o.timeoutMs === 60000), JSON.stringify(asked));
    release();
    for (const id of stuck) assert.equal((await s.settle(id)).status, 'ready');
  });

  test('a proof check that gives no answer within the limit ends the request, and the slot was never taken', async () => {
    const builder = fakeBuilder();
    const s = await api({
      builder,
      config: testConfig({ SA_PROOF_CHECK_TIMEOUT_MS: '100' }),
      checkRepository: async (o) => { if (o.repo === SLOW) await new Promise(() => {}); return proven(); },
    });
    const started = Date.now();
    const res = await s.submit(slowRequest());
    const view = await s.settle((await res.json()).id, 5000);
    assert.equal(view.status, 'error');
    assert.equal(view.error.code, 'PROOF_CHECK_TIMEOUT');
    assert.match(view.error.detail, /within 100 ms, the limit for one listing request/);
    assert.ok(Date.now() - started < 4000);
    assert.equal(builder.calls.length, 0);
    assert.equal(view.scan.status, 'not_run');
    const next = await s.submit(listingRequest());
    assert.equal((await s.settle((await next.json()).id)).status, 'ready');
  });

  test('at most SA_MAX_PROOF_CHECKS run at once', async () => {
    let inFlight = 0;
    let most = 0;
    let release;
    const hung = new Promise((r) => { release = r; });
    const s = await api({
      builder: fakeBuilder(),
      config: testConfig({ SA_MAX_CONCURRENT_BUILDS: '1', SA_MAX_QUEUED_BUILDS: '4', SA_MAX_PROOF_CHECKS: '2', SA_MAX_PROOF_CHECKS_PER_WALLET: '8', SA_MAX_LATE_PROOF_CHECKS: '0' }),
      checkRepository: async () => { inFlight += 1; most = Math.max(most, inFlight); await hung; inFlight -= 1; return proven(); },
    });
    const ids = [];
    for (let i = 0; i < 5; i += 1) {
      const res = await s.submit(listingRequest());
      assert.equal(res.status, 202, `request ${i + 1}`);
      ids.push((await res.json()).id);
    }
    assert.equal(most, 2);
    release();
    for (const id of ids) assert.equal((await s.settle(id)).status, 'ready');
    assert.equal(most, 2);
  });

  // Second review 2026-12-09: requests being checked were counted with the build queue, so requests with no proof
  // filled the room the proven ones need.
  test('the proof stage has its own room: unproven requests take none of the build queue\'s, and a full stage is said before the challenge is used', async () => {
    let release;
    const hung = new Promise((r) => { release = r; });
    const builder = fakeBuilder({ delayMs: Infinity });
    const wallets = Array.from({ length: 4 }, () => Wallet.createRandom());
    const s = await api({
      builder,
      // one slot, one queue place; two checks at once and two waiting
      config: testConfig({ SA_MAX_CONCURRENT_BUILDS: '1', SA_MAX_QUEUED_BUILDS: '1', SA_MAX_PROOF_CHECKS: '2', SA_MAX_QUEUED_PROOF_CHECKS: '2', SA_MAX_PROOF_CHECKS_PER_WALLET: '1', SA_MAX_LATE_PROOF_CHECKS: '0' }),
      checkRepository: async (o) => { if (o.repo === SLOW) await hung; return proven(); },
    });
    // four wallets' requests with a hanging check fill the proof stage
    const stuck = [];
    for (const wallet of wallets) {
      const res = await s.submit(listingRequest({ spec: draftSpec({ repo: SLOW }), maker: wallet.address }), { wallet });
      assert.equal(res.status, 202);
      stuck.push((await res.json()).id);
    }
    // the stage is full: said with its own code, the challenge unused
    const body = listingRequest();
    const challenge = await (await s.post('/api/listings/challenge', body)).json();
    const signed = { ...body, auth: { nonce: challenge.nonce, signature: await MAKER_WALLET.signMessage(challenge.message) } };
    const full = await s.post('/api/listings', signed);
    assert.equal(full.status, 429);
    assert.equal((await full.json()).error, 'PROOF_QUEUE_FULL');
    // none of them holds a slot or a queue place: once checks end, the proven request is admitted with the same signature
    release();
    for (const id of stuck) await s.settle(id); // their proof names another wallet: refused, nothing built
    const again = await s.post('/api/listings', signed);
    assert.equal(again.status, 202, 'the same signature');
    const id = (await again.json()).id;
    for (let i = 0; i < 200 && builder.calls.length === 0; i += 1) await new Promise((r) => setTimeout(r, 10));
    assert.equal(builder.calls.length, 1);
    builder.release();
    assert.equal((await s.settle(id)).status, 'ready');
    for (const sid of stuck) assert.equal(await statusOf(s, sid), 'refused');
  });

  test('the build queue is full only of proven requests, however many are being checked', async () => {
    let release;
    const hung = new Promise((r) => { release = r; });
    const builder = fakeBuilder({ delayMs: Infinity });
    const s = await api({
      builder,
      config: testConfig({ SA_MAX_CONCURRENT_BUILDS: '1', SA_MAX_QUEUED_BUILDS: '1', SA_MAX_PROOF_CHECKS: '8', SA_MAX_QUEUED_PROOF_CHECKS: '8', SA_MAX_PROOF_CHECKS_PER_WALLET: '8', SA_MAX_LATE_PROOF_CHECKS: '0' }),
      checkRepository: async (o) => { if (o.repo === SLOW) await hung; return proven(); },
    });
    // more unproven requests than the build queue and slot together hold (2): under the old count the next was refused
    for (let i = 0; i < 4; i += 1) assert.equal((await s.submit(slowRequest())).status, 202);
    const first = await s.submit(listingRequest());
    assert.equal(first.status, 202);
    const firstId = (await first.json()).id;
    for (let i = 0; i < 200 && builder.calls.length === 0; i += 1) await new Promise((r) => setTimeout(r, 10));
    assert.equal(await statusOf(s, firstId), 'building');
    const second = await s.submit(listingRequest());
    assert.equal(second.status, 202, 'the one queue place');
    const secondId = (await second.json()).id;
    for (let i = 0; i < 200 && await statusOf(s, secondId) !== 'queued'; i += 1) await new Promise((r) => setTimeout(r, 10));
    const third = await s.submit(listingRequest());
    assert.equal(third.status, 429);
    assert.equal((await third.json()).error, 'BUILD_QUEUE_FULL');
    builder.release();
    release();
    assert.equal((await s.settle(firstId)).status, 'ready');
    assert.equal((await s.settle(secondId)).status, 'ready');
  });

  test('one wallet has SA_MAX_PROOF_CHECKS_PER_WALLET requests in the proof stage; another wallet is not held back by them', async () => {
    let release;
    const hung = new Promise((r) => { release = r; });
    const other = Wallet.createRandom();
    const s = await api({
      builder: fakeBuilder(),
      config: testConfig({ SA_MAX_PROOF_CHECKS: '1', SA_MAX_QUEUED_PROOF_CHECKS: '8', SA_MAX_PROOF_CHECKS_PER_WALLET: '2', SA_MAX_LATE_PROOF_CHECKS: '0' }),
      checkRepository: async (o) => { if (o.repo === SLOW) await hung; return proven(); },
    });
    const ids = [];
    for (let i = 0; i < 2; i += 1) {
      const res = await s.submit(slowRequest());
      assert.equal(res.status, 202);
      ids.push((await res.json()).id);
    }
    // the third: refused before its challenge is used
    const body = slowRequest();
    const challenge = await (await s.post('/api/listings/challenge', body)).json();
    const signed = { ...body, auth: { nonce: challenge.nonce, signature: await MAKER_WALLET.signMessage(challenge.message) } };
    const third = await s.post('/api/listings', signed);
    assert.equal(third.status, 429);
    assert.equal((await third.json()).error, 'MAKER_PROOF_CHECKS_IN_PROGRESS');
    // a request that only names the wallet, signed by another, takes none of its places and is not admitted
    const forged = await s.submit(listingRequest({ maker: other.address }), { wallet: MAKER_WALLET });
    assert.equal(forged.status, 403);
    // another wallet's request is admitted beside them
    const theirs = await s.submit(listingRequest({ maker: other.address }), { wallet: other });
    assert.equal(theirs.status, 202);
    release();
    for (const id of ids) assert.equal((await s.settle(id)).status, 'ready');
    const after = await s.post('/api/listings', signed);
    assert.equal(after.status, 202, 'the same signature, once one has ended');
  });

  // Second review 2026-12-09: 30 s is short for the first fetch of a repository with a long history, which then
  // failed on every try with text that read as trouble at the git host.
  test('a check that passes the request\'s limit goes on, and its answer serves the maker\'s next request', async () => {
    const asked = [];
    let finish;
    const slow = new Promise((r) => { finish = r; });
    const s = await api({
      builder: fakeBuilder(),
      config: testConfig({ SA_PROOF_CHECK_TIMEOUT_MS: '100', SA_MAX_LATE_PROOF_CHECKS: '1' }),
      checkRepository: async (o) => { asked.push(o); if (o.repo === SLOW) await slow; return proven(); },
    });
    const first = await s.settle((await (await s.submit(slowRequest())).json()).id, 5000);
    assert.equal(first.status, 'error');
    assert.equal(first.error.code, 'PROOF_CHECK_TIMEOUT');
    assert.match(first.error.detail, /within 100 ms, the limit for one listing request/);
    assert.match(first.error.detail, /goes on for up to 120 s in all and its answer is kept for 15 minutes: submit the request again/);
    assert.equal(asked[0].timeoutMs, undefined, 'started under the git check\'s own limit');
    // a second repository while that one runs on: the one late place is taken, so this check has the request's limit
    const OTHER = 'https://github.com/acme/also-enormous';
    const s2asked = asked.length;
    const other = await s.submit(listingRequest({ spec: draftSpec({ repo: OTHER }) }));
    assert.equal((await s.settle((await other.json()).id)).status, 'ready');
    assert.equal(asked[s2asked].repo, OTHER);
    assert.equal(asked[s2asked].timeoutMs, 100, 'bounded: no second check may run past its request');
    // the same request again while the check still runs: it waits on that check, and starts no other
    const second = await s.submit(slowRequest());
    const secondId = (await second.json()).id;
    await new Promise((r) => setTimeout(r, 30));
    finish();
    assert.equal((await s.settle(secondId)).status, 'ready');
    assert.equal(asked.filter((o) => o.repo === SLOW).length, 1);
  });

  test('the late answer is kept for a request sent after the check ended, and a stopped check says so', async () => {
    const asked = [];
    const s = await api({
      builder: fakeBuilder(),
      config: testConfig({ SA_PROOF_CHECK_TIMEOUT_MS: '100', SA_MAX_LATE_PROOF_CHECKS: '1' }),
      checkRepository: async (o) => {
        asked.push(o);
        if (o.repo === SLOW) await new Promise((r) => setTimeout(r, 1500));
        // a check given the request's limit stops itself at it (gitCheck.js)
        if (o.timeoutMs) throw Object.assign(new Error('REPO_CHECK_TIMEOUT'), { code: 'REPO_CHECK_TIMEOUT', timedOut: true });
        return proven();
      },
    });
    const first = await s.settle((await (await s.submit(slowRequest())).json()).id, 5000);
    assert.equal(first.error.code, 'PROOF_CHECK_TIMEOUT');
    const stopped = await s.settle((await (await s.submit(listingRequest({ spec: draftSpec({ repo: 'https://github.com/acme/second' }) }))).json()).id, 5000);
    assert.equal(stopped.error.code, 'PROOF_CHECK_TIMEOUT');
    assert.match(stopped.error.detail, /The check was stopped/);
    await new Promise((r) => setTimeout(r, 1600));
    const again = await s.settle((await (await s.submit(slowRequest())).json()).id, 5000);
    assert.equal(again.status, 'ready');
    assert.equal(asked.filter((o) => o.repo === SLOW).length, 1, 'answered from the check that ran on');
  });

  test('a check that passes the git check\'s own limit too is said to, and kept so the next request is not told to try again', async () => {
    let calls = 0;
    const s = await api({
      builder: fakeBuilder(),
      config: testConfig({ SA_PROOF_CHECK_TIMEOUT_MS: '100', SA_MAX_LATE_PROOF_CHECKS: '1' }),
      checkRepository: async () => { calls += 1; await new Promise((r) => setTimeout(r, 1300)); throw Object.assign(new Error('REPO_UNAVAILABLE'), { code: 'REPO_UNAVAILABLE', timedOut: true }); },
    });
    const first = await s.settle((await (await s.submit(slowRequest())).json()).id, 5000);
    assert.match(first.error.detail, /submit the request again/);
    await new Promise((r) => setTimeout(r, 1400));
    const again = await s.settle((await (await s.submit(slowRequest())).json()).id, 5000);
    assert.equal(again.error.code, 'PROOF_CHECK_TIMEOUT');
    assert.match(again.error.detail, /within 120 s, the longest this site waits for one repository/);
    assert.match(again.error.detail, /SA_CONTROL_CHECK_TIMEOUT_MS/);
    assert.equal(calls, 1);
  });

  test('a full queue is answered before the challenge is used: the same signature works once there is room', async () => {
    const builder = fakeBuilder({ delayMs: Infinity });
    const s = await api({ builder, config: testConfig({ SA_MAX_CONCURRENT_BUILDS: '1', SA_MAX_QUEUED_BUILDS: '0' }) });
    const first = await s.submit(listingRequest());
    assert.equal(first.status, 202);
    const firstId = (await first.json()).id;
    const body = listingRequest();
    const challenge = await (await s.post('/api/listings/challenge', body)).json();
    const signed = { ...body, auth: { nonce: challenge.nonce, signature: await MAKER_WALLET.signMessage(challenge.message) } };
    const full = await s.post('/api/listings', signed);
    assert.equal(full.status, 429);
    builder.release();
    assert.equal((await s.settle(firstId)).status, 'ready');
    const again = await s.post('/api/listings', signed);
    assert.equal(again.status, 202);
    assert.equal((await s.settle((await again.json()).id)).status, 'ready');
    // and once used, it is used
    const replay = await s.post('/api/listings', signed);
    assert.equal(replay.status, 401);
  });

  test('the limits are configured, with defaults', () => {
    const d = loadConfig({ SA_ATTESTATION_TRUST: 'dev', SA_CHAIN_ID: '31337', SA_PINNING: 'mock' }).builds;
    assert.equal(d.maxProofChecks, 4);
    assert.equal(d.proofTimeoutMs, 30000);
    assert.equal(d.maxProofQueued, 16);
    assert.equal(d.maxProofChecksPerWallet, 2);
    assert.equal(d.maxLateProofChecks, 2);
    assert.throws(() => testConfig({ SA_MAX_PROOF_CHECKS: '0' }));
  });
});

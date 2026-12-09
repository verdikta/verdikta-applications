// Security review 2026-12-09, the build slot: the one build slot was taken before the project's proof
// was checked, so a request with no proof that named a slow or large repository held it for the git
// check's whole time limit. The proof is now checked outside the slots, a few at a time and under a
// short limit, and queue room is checked before the maker's challenge is used up.
import { test, describe, after } from 'node:test';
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
      config: testConfig({ SA_MAX_CONCURRENT_BUILDS: '1', SA_MAX_QUEUED_BUILDS: '8', SA_PROOF_CHECK_TIMEOUT_MS: '60000' }),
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
    assert.equal(view.error.code, 'REPO_UNAVAILABLE');
    assert.ok(Date.now() - started < 4000);
    assert.equal(builder.calls.length, 0);
    assert.equal(view.scan.status, 'not_run');
    const next = await s.submit(listingRequest());
    assert.equal((await s.settle((await next.json()).id)).status, 'ready');
  });

  test('at most SA_MAX_PROOF_CHECKS run at once, and requests being checked count toward the queue\'s room', async () => {
    let inFlight = 0;
    let most = 0;
    let release;
    const hung = new Promise((r) => { release = r; });
    const s = await api({
      builder: fakeBuilder(),
      config: testConfig({ SA_MAX_CONCURRENT_BUILDS: '1', SA_MAX_QUEUED_BUILDS: '4', SA_MAX_PROOF_CHECKS: '2' }),
      checkRepository: async () => { inFlight += 1; most = Math.max(most, inFlight); await hung; inFlight -= 1; return proven(); },
    });
    const ids = [];
    for (let i = 0; i < 5; i += 1) { // one free slot + four queue places
      const res = await s.submit(listingRequest());
      assert.equal(res.status, 202, `request ${i + 1}`);
      ids.push((await res.json()).id);
    }
    const sixth = await s.submit(listingRequest());
    assert.equal(sixth.status, 429);
    assert.equal((await sixth.json()).error, 'BUILD_QUEUE_FULL');
    assert.equal(most, 2);
    release();
    for (const id of ids) assert.equal((await s.settle(id)).status, 'ready');
    assert.equal(most, 2);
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
    assert.throws(() => testConfig({ SA_MAX_PROOF_CHECKS: '0' }));
  });
});

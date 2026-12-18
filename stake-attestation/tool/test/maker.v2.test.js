// Node P50 on v2 (beacon), and the five findings of its review round 21. A listing's jury is a class preset the request
// names (jury_class.json in the folder), and `maker request` holds the jury and the beacon flag the site answers to
// that class's before anything is signed for list(). And the tool reads the site's answers with the checks that keep
// a stop or a hostile answer from costing the folder its listing: a size cap on every answer, a saved request id held
// to the site's form, a saved view that says it is ready, a web server's page taken for the no it is, and a notice
// that says what the run would do from the folder's stage.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { ethers } from 'ethers';
import { listingOracleOf } from '@verdikta/stake-attestation-shared/class-presets';

import { RESPONSE_MAX_BYTES, siteCall } from '../src/maker/site.js';
import { closeRpc } from './helpers/cli.js';
import { startListingApi } from './helpers/listingApi.js';
import { KEY_FILE, makeListingDir, makerOf, readState, recordingSigner, stateFile, writeDraft } from './helpers/maker.js';
import { makeWorld } from './helpers/world.js';

let w;
let api;
before(async () => {
  w = await makeWorld();
  api = await startListingApi(w);
});
after(async () => {
  await api.close();
  await closeRpc(w);
  await w.close();
});

const files = (dir) => fs.readdirSync(stateFile(dir, '')).sort();
const bytesOf = (dir) => Object.fromEntries(files(dir).map((f) => [f, fs.readFileSync(stateFile(dir, f), 'utf8')]));
const ready = async (dir, options = {}) => makerOf(w, api, options).request({ listingDir: dir, acknowledge: true, wait: true });

test('jury_class.json names the class: it goes in the request, the notice says it, and a jury of that class matches', async () => {
  api.reset();
  const dir = await makeListingDir(w);
  writeDraft(dir, 'medium', 'jury_class.json');
  const notices = [];
  await assert.rejects(makerOf(w, api, { onNotice: (t) => notices.push(t) }).request({ listingDir: dir }), (e) => e.code === 'NEEDS_ACKNOWLEDGEMENT');
  assert.match(notices.join('\n'), /Jury class: medium\./);
  const r = await ready(dir);
  assert.equal(r.status, 'ready');
  assert.equal(api.posts('/api/listings')[0].body.juryClass, 'medium');
  assert.deepEqual(Object.keys(api.posts('/api/listings')[0].body).filter((k) => k !== 'auth'), ['spec', 'allowlist', 'juryClass', 'maker'], 'in the order of the server\'s fields');
  assert.deepEqual(r.listDiffers, []);
  assert.equal(r.listMatches, true);
  // with none, the request names none and the site's default (small) is the jury compared
  api.reset();
  const plain = await makeListingDir(w);
  const p = await ready(plain);
  assert.equal(Object.hasOwn(api.posts('/api/listings')[0].body, 'juryClass'), false);
  assert.deepEqual(p.listDiffers, []);
});

test('a jury other than the class\'s, or the class\'s beacons turned off, is said as a mismatch before anything is signed for list()', async () => {
  for (const [cls, alter, said] of [
    ['small', (o) => ({ ...o, jury: { ...listingOracleOf('large').jury } }), ['jury']],
    ['medium', (o) => ({ ...o, jury: { ...o.jury, N: 1, P: 1 } }), ['jury']],
    ['jumbo', (o) => ({ ...o, withBeacons: false }), ['withBeacons']],
    ['small', (o) => ({ ...o, withBeacons: true }), []],
  ]) {
    api.reset();
    api.alterView = (v) => (v.list ? { ...v, list: { ...v.list, params: { ...v.list.params, oracle: alter(v.list.params.oracle) } } } : v);
    const dir = await makeListingDir(w);
    writeDraft(dir, cls, 'jury_class.json');
    const signer = recordingSigner(w);
    const r = await ready(dir, { signer });
    assert.deepEqual(r.listDiffers, said, cls);
    assert.equal(r.listMatches, said.length === 0, cls);
    assert.equal(signer.signed.transactions.length, 0, 'request sends nothing to the chain');
  }
});

test('a jury_class.json that names no listing class is refused before anything is asked', async () => {
  for (const bad of ['bondless-small', 'huge', 3, null, ['small']]) {
    api.reset();
    const dir = await makeListingDir(w);
    writeDraft(dir, bad, 'jury_class.json');
    await assert.rejects(ready(dir), (e) => e.code === 'DRAFT_INVALID' && /jury_class\.json/.test(e.message), JSON.stringify(bad));
    assert.deepEqual(api.calls, [], JSON.stringify(bad));
  }
});

// R21-F4: no answer is read past RESPONSE_MAX_BYTES, whether it says its length or not
test('an answer larger than the cap is no answer: said as SITE_UNAVAILABLE, and not read past the cap', async () => {
  api.reset();
  const dir = await makeListingDir(w);
  api.alterView = (v) => ({ ...v, padding: 'x'.repeat(RESPONSE_MAX_BYTES) });
  await assert.rejects(ready(dir), (e) => e.code === 'SITE_UNAVAILABLE' && /more than \d+ bytes/.test(e.message));
  assert.equal(readState(dir).request.stage, 'sent', 'the request stays followed by its id');
  // a body that does not say its length is read to the cap and no further
  let pulled = 0;
  const chunk = new Uint8Array(1024 * 1024).fill(0x20);
  const endless = new ReadableStream({ pull(c) { pulled += chunk.length; c.enqueue(chunk); } });
  const ctx = { site: 'http://127.0.0.1:9', fetch: async () => new Response(endless, { status: 200 }) };
  await assert.rejects(siteCall(ctx, 'status'), (e) => e.code === 'SITE_UNAVAILABLE' && /more than/.test(e.message));
  assert.ok(pulled <= RESPONSE_MAX_BYTES + 3 * chunk.length, `read ${pulled} bytes`);
  // and one that is within it is read whole, at the cap exactly
  const exact = `{"chainId":1,"pad":"${'y'.repeat(RESPONSE_MAX_BYTES - 22)}"}`;
  assert.equal(Buffer.byteLength(exact), RESPONSE_MAX_BYTES);
  const fits = await siteCall({ site: 'http://127.0.0.1:9', fetch: async () => new Response(exact, { status: 200 }) }, 'status');
  assert.equal(fits.json.chainId, 1);
});

// R21-F2: a 4xx page of the web server in front is a no that passed nothing on, like its 429
test('an HTML 403 or 413 to the request is the no it is: a first try is forgotten, and a draft can be mended', async () => {
  for (const status of [403, 413]) {
    api.reset();
    api.limited = '/api/listings';
    api.limitedStatus = status;
    const dir = await makeListingDir(w);
    await assert.rejects(ready(dir), (e) => ['REQUEST_NOT_TAKEN', 'SITE_REFUSED'].includes(e.code) && e.message.includes(`HTTP ${status}`), String(status));
    assert.deepEqual(files(dir).filter((f) => !f.startsWith('.')), [KEY_FILE], `${status}: the folder is as it was before it asked`);
    // the draft can change and be asked for anew
    api.reset();
    const draft = JSON.parse(fs.readFileSync(`${dir}/code_review.json`, 'utf8'));
    writeDraft(dir, { ...draft, stake: { ...draft.stake, bondWei: String(BigInt(draft.stake.bondWei) + 1n) } });
    assert.equal((await ready(dir)).status, 'ready', String(status));
  }
});

// R21-F1: a request id that is not of the site's form is no request of the site's
test('a saved request id not of the site\'s form is refused as it is: nothing is asked, nothing removed', async () => {
  api.reset();
  const dir = await makeListingDir(w);
  await ready(dir);
  const state = readState(dir);
  for (const id of [state.request.id.slice(1), state.request.id.toUpperCase(), '../x', 7, null]) {
    for (const stage of ['sent', 'ready']) {
      fs.writeFileSync(stateFile(dir), JSON.stringify({ ...state, request: { ...state.request, stage, id } }), { mode: 0o600 });
      const before = bytesOf(dir);
      api.reset();
      await assert.rejects(ready(dir), (e) => e.code === 'STATE_INVALID', `${stage} ${JSON.stringify(id)}`);
      assert.deepEqual(api.calls, []);
      assert.deepEqual(bytesOf(dir), before, 'every file is as it was');
    }
  }
});

// R21-F3: the saved view is a ready answer only when it says so
test('a saved view that does not say ready is not reported ready, and is not promoted from a stop at sent', async () => {
  api.reset();
  const dir = await makeListingDir(w);
  await ready(dir);
  const view = JSON.parse(fs.readFileSync(stateFile(dir, 'view.json'), 'utf8'));
  const state = readState(dir);
  for (const status of ['error', 'building', undefined]) {
    fs.writeFileSync(stateFile(dir, 'view.json'), JSON.stringify({ ...view, status }), { mode: 0o600 });
    api.reset();
    await assert.rejects(ready(dir), (e) => e.code === 'SAVED_ANSWER_CHANGED', String(status));
    // at sent, a view that is not ready is not taken from the folder: the site is asked about the request, and its
    // ready answer is the one saved
    fs.writeFileSync(stateFile(dir), JSON.stringify({ ...state, request: { digest: state.request.digest, site: state.request.site, stage: 'sent', id: state.request.id } }), { mode: 0o600 });
    api.reset();
    assert.equal((await ready(dir)).status, 'ready', String(status));
    assert.ok(api.calls.some((c) => c.method === 'GET' && c.route === `/api/listings/${state.request.id}`), 'the site was asked');
    assert.equal(JSON.parse(fs.readFileSync(stateFile(dir, 'view.json'), 'utf8')).status, 'ready');
  }
});

// R21-F5: the notice of a run without --yes is what a run with it would do from where the folder is
test('without --yes the notice says what the run would do from the folder\'s stage: a new request, the saved one sent again, or the build followed', async () => {
  const notice = async (dir) => {
    const said = [];
    await assert.rejects(makerOf(w, api, { onNotice: (t) => said.push(t) }).request({ listingDir: dir }), (e) => e.code === 'NEEDS_ACKNOWLEDGEMENT');
    return said.join('\n');
  };
  api.reset();
  const dir = await makeListingDir(w);
  assert.match(await notice(dir), /This asks .* to build and sign a listing/);
  // stopped after the signature was saved
  api.reset();
  await assert.rejects(makerOf(w, api, { onStep: (s) => { if (s === 'request:signed') throw new Error('stop'); } }).request({ listingDir: dir, acknowledge: true }), /stop/);
  const signed = await notice(dir);
  assert.match(signed, /sends those same bytes with that same sign-in, signs nothing new for it/);
  assert.doesNotMatch(signed, /This asks/);
  // stopped after the site took it
  api.reset();
  api.pending = 5;
  await assert.rejects(makerOf(w, api, { onStep: (s) => { if (s === 'request:sent') throw new Error('stop'); } }).request({ listingDir: dir, acknowledge: true }), /stop/);
  const sent = await notice(dir);
  assert.match(sent, new RegExp(`request ${readState(dir).request.id} is with .*: this follows its build, signs nothing new for it`));
  assert.doesNotMatch(sent, /This asks/);
});

// R22-F1: a folder whose state is older than its saved answer (a state.json restored from an earlier backup, or none at
// all) is not acted on: replaying a spent sign-in, asking anew, or following another id would each remove the answer
test('a whole saved answer that the folder\'s state does not lead to is refused, with nothing asked of the site and every file kept', async () => {
  api.reset();
  const dir = await makeListingDir(w);
  await ready(dir);
  const state = readState(dir);
  const { digest, site, id } = state.request;
  const otherId = id.replace(/.$/, (c) => (c === '0' ? '1' : '0'));
  const older = [
    ['signed and tried', { ...state, request: { digest, site, stage: 'signed', auth: { nonce: 'ab'.repeat(16), signature: `0x${'11'.repeat(65)}` }, tried: true } }],
    ['signed', { ...state, request: { digest, site, stage: 'signed', auth: { nonce: 'ab'.repeat(16), signature: `0x${'11'.repeat(65)}` } } }],
    ['sent with another id', { ...state, request: { digest, site, stage: 'sent', id: otherId } }],
    ['marked unanswered', { ...state, request: { digest, site, stage: 'unanswered' } }],
    ['no request', { ...state, request: null }],
    ['no state file', null],
  ];
  for (const [what, value] of older) {
    if (value === null) fs.rmSync(stateFile(dir));
    else fs.writeFileSync(stateFile(dir), JSON.stringify(value), { mode: 0o600 });
    const before = bytesOf(dir);
    for (const o of [{ acknowledge: true, wait: true }, { acknowledge: true, sendAgain: true }, {}]) {
      api.reset();
      await assert.rejects(makerOf(w, api).request({ listingDir: dir, ...o }), (e) => e.code === 'SAVED_ANSWER_CHANGED' && e.message.includes(id), `${what} ${JSON.stringify(o)}`);
      assert.deepEqual(api.calls, [], `${what}: nothing asked`);
      assert.deepEqual(bytesOf(dir), before, `${what}: every file kept`);
    }
  }
  // and with no state file, run with another wallet: that wallet's whole answer is kept too
  fs.rmSync(stateFile(dir), { force: true });
  const before = bytesOf(dir);
  const other = new ethers.Wallet(w.keyOf(2), w.provider);
  for (const o of [{ acknowledge: true, wait: true }, {}]) {
    api.reset();
    await assert.rejects(makerOf(w, api, { signer: other }).request({ listingDir: dir, ...o }), (e) => e.code === 'SAVED_ANSWER_CHANGED' && e.message.includes(id) && e.message.includes('not this one'), JSON.stringify(o));
    assert.deepEqual(api.calls, []);
    assert.deepEqual(bytesOf(dir), before, 'every file kept');
  }
  // the state put back, the folder is ready as it was, from the folder alone
  fs.writeFileSync(stateFile(dir), JSON.stringify(state), { mode: 0o600 });
  api.reset();
  assert.equal((await ready(dir)).status, 'ready');
  assert.equal(api.accepted, 0, 'no second request');
});

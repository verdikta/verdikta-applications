// Node P50, issue #255: `maker request`. The listing page asks the site to build and sign a listing: a form, a wallet
// in the browser, a key shown once. This is the same request from a folder, with the checks an agent would otherwise
// have to trust the site for: the draft's key is the folder's, the site serves the tool's chain and contract, and the
// wallet signs only a sign-in message the tool has built itself. The site here is helpers/listingApi.js.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { authMessageText } from '@verdikta/stake-attestation-shared/auth-message';

import { MAKER_STEPS, USAGE } from '../src/index.js';
import { artifactHashOf } from '../src/maker/request.js';
import { closeRpc, runCli } from './helpers/cli.js';
import { SCAN_MARKER, iso, startListingApi } from './helpers/listingApi.js';
import { KEY_FILE, KNOWN_ISSUES, STATE_DIR, identityIn, makeListingDir, makerEnv, makerOf, makerWallet, otherFiles, readDraft, readState, recordingSigner, stateFile, stopAt, writeDraft } from './helpers/maker.js';
import { allForms, codeReview, makeWorld, tmpDir } from './helpers/world.js';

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

/** Makes each read of `file` in a tool's folder fail, at the open (EACCES) or after it (EIO), until the function it returns is called. */
function failRead(file, afterOpen) {
  const real = { openSync: fs.openSync, readFileSync: fs.readFileSync };
  let fd = null;
  fs.openSync = (p, ...rest) => {
    if (!String(p).endsWith(file)) return real.openSync(p, ...rest);
    if (!afterOpen) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    return (fd = real.openSync(p, ...rest));
  };
  fs.readFileSync = (from, ...rest) => {
    if (from === fd) throw Object.assign(new Error('EIO'), { code: 'EIO' });
    return real.readFileSync(from, ...rest);
  };
  return () => Object.assign(fs, real);
}

const routes = () => api.calls.map((c) => `${c.method} ${c.route.replace(/[0-9a-f]{32}/, ':id')}`);
const saved = (dir) => fs.readdirSync(path.dirname(stateFile(dir))).filter((f) => !f.startsWith('.')).sort();
const INVITED = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';

test('without --yes it prints what it would sign and send, exits 3, and nothing reaches the site or is saved', async () => {
  api.reset();
  const dir = await makeListingDir(w);
  const signer = recordingSigner(w);
  const notices = [];
  await assert.rejects(makerOf(w, api, { signer, onNotice: (t) => notices.push(t) }).request({ listingDir: dir }), (e) => e.code === 'NEEDS_ACKNOWLEDGEMENT' && e.exitCode === 3);
  assert.deepEqual(api.calls, []);
  assert.deepEqual(signer.signed, { messages: [], transactions: [] });
  assert.deepEqual(saved(dir), [KEY_FILE], 'only the key is in the folder');
  const said = notices.join('\n');
  for (const part of [api.url, makerWallet(w).address, readDraft(dir).repo, readDraft(dir).baseCommit, readDraft(dir).stake.disclosureKey]) assert.ok(said.includes(part), part);
  assert.match(said, /sign-in message/);
  const cli = await runCli(w, ['maker', 'request', dir], { extra: makerEnv(w, api) });
  assert.equal(cli.code, 3, cli.stderr);
  assert.match(cli.stderr, /NEEDS_ACKNOWLEDGEMENT/);
  assert.deepEqual(api.calls, []);
});

test('with --yes it asks the status, signs the challenge it rebuilt, sends the request once, waits for the build, and saves the report, both CIDs, the arguments of list() and the scan', async () => {
  api.reset();
  api.pending = 2;
  const dir = await makeListingDir(w, { knownIssues: KNOWN_ISSUES, allowlist: [INVITED] });
  const signer = recordingSigner(w);
  const r = await makerOf(w, api, { signer }).request({ listingDir: dir, acknowledge: true, wait: true });
  assert.equal(r.status, 'ready');
  assert.equal(r.pending, false);
  assert.deepEqual(routes().slice(0, 3), ['GET /api/status', 'POST /api/listings/challenge', 'POST /api/listings'], 'the status first, then the challenge, then the request');
  assert.equal(api.posts('/api/listings').length, 1);
  assert.equal(api.accepted, 1, 'the site took the signature: shared\'s verifySiteRequest, as the signing job checks it');
  // what was sent is the folder's draft, with this wallet as its maker
  const { auth, ...body } = api.posts('/api/listings')[0].body;
  assert.deepEqual(body, { spec: readDraft(dir), knownIssues: KNOWN_ISSUES, allowlist: [INVITED], maker: makerWallet(w).address });
  assert.deepEqual(Object.keys(auth), ['nonce', 'signature']);
  assert.deepEqual(readState(dir, 'request.json'), body);
  // each message signed is one the tool built: the two sign-ins, for this request and this listing, for this wallet
  const id = readState(dir).request.id;
  assert.equal(signer.signed.messages.length, 2);
  assert.match(signer.signed.messages[0], new RegExp(`\\nAction: list-version\\nResource: list-request:[0-9a-f]{64}\\nAddress: ${makerWallet(w).address}\\n`));
  assert.match(signer.signed.messages[1], new RegExp(`\\nAction: read-scan\\nResource: listing:${id}\\nAddress: ${makerWallet(w).address}\\n`));
  assert.deepEqual(signer.signed.transactions, [], 'request sends nothing to the chain');
  // the answer, saved
  const view = readState(dir, 'view.json');
  assert.equal(view.id, id);
  assert.deepEqual(readState(dir, 'validation-report.json'), view.validationReport);
  assert.deepEqual(readState(dir, 'list.json'), view.list);
  assert.equal(r.listingCid, view.list.listingCid);
  assert.equal(r.disputeCid, view.list.disputeCid);
  assert.deepEqual([r.listMatches, r.listDiffers], [true, []], 'the arguments of list() are the draft\'s, by the page\'s rule');
  assert.ok(JSON.stringify(readState(dir, 'scan.json')).includes(SCAN_MARKER), 'the scan\'s findings, for this wallet');
  assert.deepEqual(saved(dir), [KEY_FILE, 'list.json', 'request.json', 'scan.json', 'state.json', 'validation-report.json', 'view.json']);
  for (const f of saved(dir)) assert.equal(fs.statSync(stateFile(dir, f)).mode & 0o777, 0o600, f);
  // a run again has nothing to send or sign, --yes or not
  const calls = api.calls.length;
  const again = await makerOf(w, api, { signer }).request({ listingDir: dir });
  assert.equal(again.status, 'ready');
  assert.equal(api.calls.length, calls);
  assert.equal(signer.signed.messages.length, 2);
});

test('a draft whose disclosure key is not the folder\'s is refused, naming both, before any network call', async () => {
  api.reset();
  const dir = await makeListingDir(w);
  const mine = readDraft(dir).stake.disclosureKey;
  const other = codeReview.generateDisclosureKeyPair();
  const offline = { provider: new Proxy({}, { get: () => { throw new Error('the chain was asked'); } }) };
  writeDraft(dir, { ...readDraft(dir), stake: { ...readDraft(dir).stake, disclosureKey: other.recipient } });
  await assert.rejects(makerOf(w, api, offline).request({ listingDir: dir, acknowledge: true }), (e) => e.code === 'DISCLOSURE_KEY_MISMATCH' && e.message.includes(other.recipient) && e.message.includes(mine));
  // a private key written where the public half goes is refused the same way, and never repeated
  writeDraft(dir, { ...readDraft(dir), stake: { ...readDraft(dir).stake, disclosureKey: other.identity } });
  await assert.rejects(makerOf(w, api, offline).request({ listingDir: dir, acknowledge: true }), (e) => e.code === 'DISCLOSURE_KEY_MISMATCH' && !allForms(e).includes(other.identity));
  // A draft that holds this folder's private half, anywhere in it, goes nowhere: the draft is sent to the site, and
  // its listing is published. The refusal does not repeat the key.
  const leaky = await makeListingDir(w, { knownIssues: [{ ...KNOWN_ISSUES[0], description: `decrypt with ${identityIn(dir)}` }] });
  fs.writeFileSync(path.join(leaky, 'known_issues.json'), fs.readFileSync(path.join(leaky, 'known_issues.json'), 'utf8').replace(identityIn(dir), identityIn(leaky)));
  const holds = (e) => e.code === 'DRAFT_HOLDS_PRIVATE_KEY' && e.message.includes('known_issues.json') && !allForms(e).toLowerCase().includes(identityIn(leaky).toLowerCase());
  await assert.rejects(makerOf(w, api, offline).request({ listingDir: leaky, acknowledge: true }), holds);
  // what is sent is the draft as it is read and written out again, so that is held too, in any letter case: a key
  // with one character written as an escape, or in small letters, is the key
  const leak = fs.readFileSync(path.join(leaky, 'known_issues.json'), 'utf8');
  for (const hidden of [identityIn(leaky).replace('AGE', '\\u0041GE'), identityIn(leaky).toLowerCase()]) {
    fs.writeFileSync(path.join(leaky, 'known_issues.json'), leak.replace(identityIn(leaky), hidden));
    await assert.rejects(makerOf(w, api, offline).request({ listingDir: leaky, acknowledge: true }), holds, hidden.slice(0, 12));
  }
  // the CLI makes the same check before it asks the chain anything: here its RPC is not there
  const cli = await runCli(w, ['maker', 'request', dir, '--yes'], { extra: { ...makerEnv(w, api), VERDIKTA_RPC_URL: 'http://127.0.0.1:9' } });
  assert.match(cli.stderr, /^verdikta-attest: DISCLOSURE_KEY_MISMATCH: /);
  // a draft file that is a link to a file elsewhere is not read, so nothing of that file can reach the site
  writeDraft(dir, { ...readDraft(dir), stake: { ...readDraft(dir).stake, disclosureKey: mine } });
  fs.symlinkSync(stateFile(dir, 'state.json'), path.join(dir, 'deployment_proof.json'));
  await assert.rejects(makerOf(w, api, offline).request({ listingDir: dir, acknowledge: true }), (e) => e.code === 'DRAFT_INVALID' && e.message.includes('deployment_proof.json'));
  fs.rmSync(path.join(dir, 'deployment_proof.json'));
  // and a folder with no key says to make one
  fs.rmSync(stateFile(dir, KEY_FILE));
  await assert.rejects(makerOf(w, api, offline).request({ listingDir: dir, acknowledge: true }), (e) => e.code === 'DISCLOSURE_KEY_MISSING');
  assert.deepEqual(api.calls, []);
});

test('a site whose status names another contract, another chain or no deployment is refused before the challenge is asked: nothing is signed', async () => {
  const dir = await makeListingDir(w);
  for (const [status, code] of [
    [{ chainId: 31337, contract: `0x${'22'.repeat(20)}` }, 200],
    [{ chainId: 84532, contract: w.address }, 200],
    [{ chainId: '31337' }, 200],
    // a chain id is a number or a decimal string as one is written: an array or a padded string only reads like this chain's
    [{ chainId: [31337], contract: w.address }, 200],
    [{ chainId: '031337', contract: w.address }, 200],
    [{ error: 'CHAIN_NOT_CONFIGURED' }, 503],
  ]) {
    api.reset();
    Object.assign(api, { status, statusCode: code });
    const signer = recordingSigner(w);
    await assert.rejects(makerOf(w, api, { signer }).request({ listingDir: dir, acknowledge: true }), (e) => e.code === 'SITE_MISMATCH' && e.message.includes(w.address), JSON.stringify(status));
    assert.deepEqual(routes(), ['GET /api/status']);
    assert.deepEqual(signer.signed.messages, []);
  }
  // the web server's own 429 at the status is the site limiting requests, not a site of another chain
  api.reset();
  api.limited = '/api/status';
  await assert.rejects(makerOf(w, api).request({ listingDir: dir, acknowledge: true }), (e) => e.code === 'SITE_UNAVAILABLE' && e.message.includes('429'));
});

test('a challenge whose text is not the one the tool builds from its own fields is never signed', async () => {
  const dir = await makeListingDir(w);
  const rebuilt = (c, over) => { const next = { ...c, ...over }; return { ...next, message: authMessageText(next) }; };
  const cases = {
    'another action, in the text alone': (c) => ({ ...c, message: c.message.replace('Action: list-version', 'Action: pin-dispute') }),
    'another statement': (c) => ({ ...c, message: c.message.replace('Sign to ask the site', 'Sign to let the site') }),
    'another request, text and field': (c) => rebuilt(c, { resource: `list-request:${'0'.repeat(64)}` }),
    'another address, text and field': (c) => rebuilt(c, { address: w.hunterWallet.address }),
    'a nonce in the text that is not the field': (c) => ({ ...c, message: c.message.replace(c.nonce, 'f'.repeat(32)) }),
    'a line added': (c) => ({ ...c, message: `${c.message}\nChain ID: 1` }),
    'a nonce that could add a line': (c) => rebuilt(c, { nonce: `${c.nonce}\nAction: pin-dispute` }),
    'expired already': (c) => rebuilt(c, { issuedAt: iso(Date.now() - 3600000), expiresAt: iso(Date.now() - 3000000) }),
    'issued in the future': (c) => rebuilt(c, { issuedAt: iso(Date.now() + 3600000), expiresAt: iso(Date.now() + 3900000) }),
    'good for a month': (c) => rebuilt(c, { expiresAt: iso(Date.now() + 30 * 86400000) }),
    'no message': ({ message: _m, ...c }) => c,
    'another action in the field alone': (c) => ({ ...c, action: 'pin-dispute' }),
    'another address in the field alone': (c) => ({ ...c, address: w.hunterWallet.address }),
    'no resource stated': ({ resource: _r, ...c }) => c,
  };
  for (const [name, tamper] of Object.entries(cases)) {
    api.reset();
    api.tamper = tamper;
    const signer = recordingSigner(w);
    await assert.rejects(makerOf(w, api, { signer }).request({ listingDir: dir, acknowledge: true }), (e) => e.code === 'SIGN_IN_MISMATCH', name);
    assert.deepEqual(signer.signed.messages, [], name);
    assert.equal(api.posts('/api/listings').length, 0, name);
    assert.equal(fs.existsSync(stateFile(dir)), false, `${name}: nothing was saved`);
  }
});

test('the scan\'s sign-in is held the same way: a challenge for another listing is not signed, the listing stays saved, and a run again reads the scan', async () => {
  api.reset();
  api.tamper = (c) => (c.action === 'read-scan' ? { ...c, resource: `listing:${'ab'.repeat(16)}`, message: authMessageText({ ...c, resource: `listing:${'ab'.repeat(16)}` }) } : c);
  const dir = await makeListingDir(w);
  const signer = recordingSigner(w);
  await assert.rejects(makerOf(w, api, { signer }).request({ listingDir: dir, acknowledge: true, wait: true }), (e) => e.code === 'SIGN_IN_MISMATCH');
  assert.equal(signer.signed.messages.length, 1, 'the request\'s sign-in only');
  assert.equal(readState(dir).request.stage, 'ready');
  assert.equal(fs.existsSync(stateFile(dir, 'scan.json')), false);
  // without --yes a run again says the scan needs a sign-in, and signs nothing
  await assert.rejects(makerOf(w, api, { signer }).request({ listingDir: dir }), (e) => e.code === 'NEEDS_ACKNOWLEDGEMENT');
  assert.equal(signer.signed.messages.length, 1);
  api.tamper = null;
  const r = await makerOf(w, api, { signer }).request({ listingDir: dir, acknowledge: true });
  assert.equal(r.status, 'ready');
  assert.equal(api.posts('/api/listings').length, 1, 'no second request');
  assert.ok(JSON.stringify(readState(dir, 'scan.json')).includes(SCAN_MARKER));
  // a wait that runs out before the scan is read leaves the listing ready and the scan for the next run: nothing is
  // signed for it past the time given
  api.reset();
  api.scanDelayMs = 5000;
  const dir2 = await makeListingDir(w);
  const signer2 = recordingSigner(w);
  const at = Date.now();
  const late = await makerOf(w, api, { signer: signer2 }).request({ listingDir: dir2, acknowledge: true, wait: true, maxWaitMs: 1200 });
  assert.deepEqual([late.status, late.pending, late.scan, signer2.signed.messages.length], ['ready', false, 'unread', 1]);
  assert.ok(Date.now() - at < 3500, `${Date.now() - at} ms`);
  api.scanDelayMs = 0;
  assert.equal((await makerOf(w, api, { signer: signer2 }).request({ listingDir: dir2, acknowledge: true })).scan, 'saved');
  // nor with a challenge in hand: here the clock passes the time given as the site answers it, before the signature
  api.reset();
  const now = () => Date.now() + (api.posts('/api/listings/challenge').length ? 3000 : 0);
  await assert.rejects(makerOf(w, api, { signer: signer2, now }).request({ listingDir: await makeListingDir(w), acknowledge: true, wait: true, maxWaitMs: 2000 }), (e) => e.code === 'SITE_UNAVAILABLE' && /time given/.test(e.message));
  assert.equal(signer2.signed.messages.length, 2, 'the request and the scan above, and nothing here');
});

test('a ready request says whether the arguments of list() the site answered are the draft\'s, and where they differ; it refuses nothing on it', async () => {
  api.reset();
  // a site that answers a disclosure key of its own and nobody invited: arguments the page would not send
  const other = `0x${Buffer.from(codeReview.parseDisclosureKey(codeReview.generateDisclosureKeyPair().recipient)).toString('hex')}`;
  api.alterView = (v) => ({ ...v, list: { ...v.list, params: { ...v.list.params, disclosureKey: other, allowlist: [] } } });
  const dir = await makeListingDir(w, { allowlist: [INVITED] });
  const r = await makerOf(w, api).request({ listingDir: dir, acknowledge: true, wait: true });
  assert.deepEqual([r.status, r.listMatches, r.listDiffers], ['ready', false, ['disclosureKey', 'allowlist']]);
  // a run again says it from what the folder holds, in the text and in --json, and still ends 0
  const said = await runCli(w, ['maker', 'request', dir], { extra: makerEnv(w, api) });
  assert.equal(said.code, 0, said.stderr);
  assert.match(said.stdout, /They are NOT the draft's: they differ in disclosureKey, allowlist\. Do not send them to the chain\./);
  const json = JSON.parse((await runCli(w, ['maker', 'request', dir, '--json'], { extra: makerEnv(w, api) })).stdout);
  assert.deepEqual([json.listMatches, json.listDiffers], [false, ['disclosureKey', 'allowlist']]);
  // A saved answer that is not a whole one is said, not reported on. Here both files lose their arguments, then hold
  // an array of awards that only reads like the draft's four: list() takes neither.
  const view = readState(dir, 'view.json');
  const put = (list) => { for (const [f, v] of [['view.json', { ...view, list }], ['list.json', list]]) fs.writeFileSync(stateFile(dir, f), JSON.stringify(v)); };
  for (const broken of [{}, { ...view.list, params: { ...view.list.params, awards: [view.list.params.awards.join()] } }]) {
    put(broken);
    await assert.rejects(makerOf(w, api).request({ listingDir: dir }), (e) => e.code === 'SAVED_ANSWER_CHANGED' && e.message.includes('not a whole answer'));
  }
  // list.json is what a sender reads. With its keys in another order it is the same arguments; one that is no longer
  // the site's answer, in a CID alone, is said and not reported on, and so is a saved answer to another request.
  put(view.list);
  fs.writeFileSync(stateFile(dir, 'list.json'), JSON.stringify(Object.fromEntries(Object.entries({ ...view.list, params: Object.fromEntries(Object.entries(view.list.params).reverse()) }).reverse())));
  assert.deepEqual((await makerOf(w, api).request({ listingDir: dir })).listDiffers, ['disclosureKey', 'allowlist']);
  fs.writeFileSync(stateFile(dir, 'list.json'), JSON.stringify({ ...view.list, listingCid: view.list.disputeCid }));
  await assert.rejects(makerOf(w, api).request({ listingDir: dir }), (e) => e.code === 'SAVED_ANSWER_CHANGED' && e.message.includes('list.json'));
  put(view.list);
  fs.writeFileSync(stateFile(dir, 'view.json'), JSON.stringify({ ...view, id: 'f'.repeat(32) }));
  await assert.rejects(makerOf(w, api).request({ listingDir: dir }), (e) => e.code === 'SAVED_ANSWER_CHANGED' && e.message.includes('another request'));
  // nor one whose artifact hash, well formed, is not the hash of the artifact its own arguments name
  fs.writeFileSync(stateFile(dir, 'view.json'), JSON.stringify({ ...view, artifactHash: `0x${'ab'.repeat(32)}` }));
  await assert.rejects(makerOf(w, api).request({ listingDir: dir }), (e) => e.code === 'SAVED_ANSWER_CHANGED' && e.message.includes('not a whole answer'));
  // the report's own file is held the same way, and a file that is gone is said as that
  put(view.list);
  fs.writeFileSync(stateFile(dir, 'validation-report.json'), JSON.stringify({ ...view.validationReport, status: 'refused' }));
  await assert.rejects(makerOf(w, api).request({ listingDir: dir }), (e) => e.code === 'SAVED_ANSWER_CHANGED' && e.message.includes('validation-report.json'));
  fs.rmSync(stateFile(dir, 'validation-report.json'));
  await assert.rejects(makerOf(w, api).request({ listingDir: dir }), (e) => e.code === 'SAVED_ANSWER_CHANGED' && e.message.includes('validation-report.json is missing'));
  fs.writeFileSync(stateFile(dir, 'view.json'), 'null');
  await assert.rejects(makerOf(w, api).request({ listingDir: dir }), (e) => e.code === 'SAVED_ANSWER_CHANGED' && e.message.includes('view.json'));
});

test('a ready answer is saved only whole and only if it is this request\'s, and a saved one is held before anything is signed on it', async () => {
  api.reset();
  const dir = await makeListingDir(w);
  // an archive CID is missing or is no CID, the report, the artifact hash or an argument is missing, or the answer
  // names another wallet as its maker: nothing is saved, the request stays as sent
  const noOracle = (v) => ({ ...v, list: { ...v.list, params: { ...v.list.params, oracle: undefined } } }); // an argument list() takes, and the draft does not name
  const notCid = (v) => ({ ...v, list: { ...v.list, listingCid: `${v.list.listingCid.slice(0, 50)}/../x` } }); // list() takes any string; the contract and the page take a CID's form
  // the accepted report is one for this wallet, and for the repository and the commit of the arguments: not any report
  const reportFor = (over) => (v) => ({ ...v, validationReport: { ...v.validationReport, control: { ...v.validationReport.control, ...over } } });
  const otherReports = [reportFor({ maker: `0x${'11'.repeat(20)}` }), reportFor({ repo: 'https://github.com/acme/other' }), reportFor({ commit: 'f'.repeat(40) })];
  for (const short of [...otherReports, (v) => ({ ...v, list: { ...v.list, disputeCid: '' } }), notCid, (v) => ({ ...v, validationReport: null }), (v) => ({ ...v, artifactHash: null }), noOracle, (v) => ({ ...v, maker: `0x${'11'.repeat(20)}` }), (v) => ({ ...v, artifactHash: `0x${'ab'.repeat(32)}` }), (v) => ({ ...v, artifactHash: v.artifactHash.replace('0x', '0X') })]) {
    api.alterView = short;
    await assert.rejects(makerOf(w, api).request({ listingDir: dir, acknowledge: true, wait: true }), (e) => e.code === 'SITE_UNAVAILABLE' && e.message.includes('the artifact hash or the accepted report'));
  }
  const { id, stage } = readState(dir).request;
  assert.deepEqual([stage, saved(dir)], ['sent', [KEY_FILE, 'request.json', 'state.json']]);
  // the site answers with another request's listing, refused: this request is neither refused nor forgotten
  api.alterView = (v) => ({ ...v, id: 'f'.repeat(32), status: 'refused' });
  await assert.rejects(makerOf(w, api).request({ listingDir: dir, acknowledge: true }), (e) => e.code === 'SITE_UNAVAILABLE' && e.message.includes('another request'));
  assert.equal(readState(dir).request.id, id);
  // the whole answer, once the site gives it, is taken by the same id; the run stops before the scan is read
  api.alterView = null;
  const signer = recordingSigner(w);
  await assert.rejects(makerOf(w, api, { signer, onStep: stopAt('request:ready') }).request({ listingDir: dir, acknowledge: true }), /stop/);
  assert.deepEqual([readState(dir).request.id, api.posts('/api/listings').length], [id, 1]);
  // list.json changed in a CID before the run again: nothing is signed for the scan, and it stays unread
  const list = readState(dir, 'list.json');
  fs.writeFileSync(stateFile(dir, 'list.json'), JSON.stringify({ ...list, listingCid: list.disputeCid }));
  const calls = api.calls.length;
  await assert.rejects(makerOf(w, api, { signer }).request({ listingDir: dir, acknowledge: true }), (e) => e.code === 'SAVED_ANSWER_CHANGED');
  assert.deepEqual([signer.signed.messages, api.calls.length, readState(dir).request.scan], [[], calls, 'unread']);
  // the file as it was, the scan is asked for: another request's scan is not saved as this one's
  fs.writeFileSync(stateFile(dir, 'list.json'), JSON.stringify(list));
  // nor is an answer saved as a scan that is no document with findings and no error with a code, or is of one not over
  for (const not of [(s) => ({ ...s, id: 'f'.repeat(32) }), (s) => ({ id: s.id }), (s) => ({ ...s, scan: [] }), (s) => ({ id: s.id, error: {} }), (s) => ({ ...s, status: 'running' }), (s) => ({ ...s, scan: { ...s.scan, status: 'pending' } })]) {
    api.alterScan = not;
    await assert.rejects(makerOf(w, api, { signer }).request({ listingDir: dir, acknowledge: true }), (e) => e.code === 'SITE_UNAVAILABLE' && e.message.includes('scan'));
    assert.deepEqual([readState(dir).request.scan, saved(dir).includes('scan.json')], ['unread', false]);
  }
  api.alterScan = null;
  const read = await makerOf(w, api).request({ listingDir: dir, acknowledge: true });
  assert.deepEqual([read.scan, read.findings, api.posts('/api/listings').length], ['saved', 1, 1]);
  assert.deepEqual([read.scanStatus, read.scanError, readState(dir, 'scan.json').id], ['ok', null, id]);
  // A folder restored without its scan, with a file that is no scan, or with another request's, does not call it
  // saved: without --yes it says the scan is to be read, and with it the scan is read again, with no second request.
  for (const restored of [null, '{}', '[]', JSON.stringify({ ...readState(dir, 'scan.json'), id: 'f'.repeat(32) })]) {
    if (restored === null) fs.rmSync(stateFile(dir, 'scan.json'));
    else fs.writeFileSync(stateFile(dir, 'scan.json'), restored);
    await assert.rejects(makerOf(w, api).request({ listingDir: dir }), (e) => e.code === 'NEEDS_ACKNOWLEDGEMENT', String(restored));
    const again = await makerOf(w, api).request({ listingDir: dir, acknowledge: true });
    assert.deepEqual([again.scan, again.findings, readState(dir, 'scan.json').id, api.posts('/api/listings').length], ['saved', 1, id, 1], String(restored));
  }
  // A scan that failed is said as that, never as one that found nothing, in the server's forms: a document that
  // says so, one the site says came of a failed run, and an error with no document.
  const failures = [
    [(s) => ({ ...s, status: 'error' }), ['saved', 'error', null, 1], /it FAILED \(no code\); its 1 findings are from what ran/],
    [(s) => ({ ...s, status: 'error', scan: { ...s.scan, status: 'error', error: { code: 'TOOL_FAILED' }, findings: [] } }), ['saved', 'error', 'TOOL_FAILED', 0], /it FAILED \(TOOL_FAILED\); its 0 findings are from what ran/],
    [(s) => ({ ...s, status: 'error', scan: null, error: { code: 'SCAN_FAILED', detail: 'the baseline scan could not be run' } }), ['saved', 'error', 'SCAN_FAILED', null], /it FAILED \(SCAN_FAILED\), and left no document/],
  ];
  for (const [failing, want, text] of failures) {
    fs.rmSync(stateFile(dir, 'scan.json'));
    api.alterScan = failing;
    const r = await makerOf(w, api).request({ listingDir: dir, acknowledge: true });
    assert.deepEqual([r.status, r.scan, r.scanStatus, r.scanError, r.findings], ['ready', ...want]);
    assert.match((await runCli(w, ['maker', 'request', dir], { extra: makerEnv(w, api) })).stdout, text);
  }
  // a scan written just before a stop, the state still at unread, is taken from the folder: no signature, no call
  const stopped = readState(dir);
  fs.writeFileSync(stateFile(dir), JSON.stringify({ ...stopped, request: { ...stopped.request, scan: 'unread' } }));
  api.listings.clear();
  const [asked, signed] = [api.calls.length, signer.signed.messages.length];
  const kept = await makerOf(w, api, { signer }).request({ listingDir: dir, acknowledge: true });
  assert.deepEqual([kept.scan, kept.scanError, api.calls.length, signer.signed.messages.length], ['saved', 'SCAN_FAILED', asked, signed]);
  // A stop between the answer's files and the state leaves a whole answer in the folder and the state at sent: the
  // run again takes it from the folder, also once the site has forgotten the request. Only the scan is lost with it.
  api.reset();
  const dir3 = await makeListingDir(w);
  await assert.rejects(makerOf(w, api, { onStep: stopAt('request:ready') }).request({ listingDir: dir3, acknowledge: true }), /stop/);
  const was = readState(dir3);
  const cid = readState(dir3, 'list.json').listingCid;
  api.listings.clear();
  // the same after a stop before the files made from the view were written: they are made again from it
  for (const unwritten of [[], ['list.json'], ['validation-report.json', 'list.json']]) {
    fs.writeFileSync(stateFile(dir3), JSON.stringify({ ...was, request: { digest: was.request.digest, site: was.request.site, stage: 'sent', id: was.request.id } }));
    for (const f of unwritten) fs.rmSync(stateFile(dir3, f));
    // a view that is there and cannot be read, at the open or after it, stops the run: nothing is taken for lost or removed
    for (const afterOpen of [false, true]) {
      const restore = failRead('/view.json', afterOpen); // not code_review.json, which ends the same
      await assert.rejects(makerOf(w, api).request({ listingDir: dir3, acknowledge: true }), (e) => e.code === 'FILE_ERROR', String(unwritten)).finally(restore);
    }
    // nor is the scan taken for lost on a 404 that is not the site's own word for a request it has forgotten
    api.notFound = 'NOT_FOUND';
    await assert.rejects(makerOf(w, api).request({ listingDir: dir3, acknowledge: true }), (e) => e.code === 'SITE_UNAVAILABLE', String(unwritten));
    assert.equal(readState(dir3).request.scan, 'unread');
    api.notFound = 'LISTING_NOT_FOUND';
    const found = await makerOf(w, api).request({ listingDir: dir3, acknowledge: true });
    assert.deepEqual([found.status, found.id, found.listingCid, found.scan], ['ready', was.request.id, cid, 'lost'], String(unwritten));
  }
  // A file that is there and is not what the whole view holds stops the run before anything is made or asked: here
  // the report was not written yet, and list.json names another CID. Nothing is written, removed or sent.
  fs.writeFileSync(stateFile(dir3), JSON.stringify({ ...was, request: { digest: was.request.digest, site: was.request.site, stage: 'sent', id: was.request.id } }));
  fs.rmSync(stateFile(dir3, 'validation-report.json'));
  fs.writeFileSync(stateFile(dir3, 'list.json'), JSON.stringify({ ...readState(dir3, 'list.json'), listingCid: readState(dir3, 'list.json').disputeCid }));
  const [calls3, files3] = [api.calls.length, saved(dir3)];
  await assert.rejects(makerOf(w, api).request({ listingDir: dir3, acknowledge: true }), (e) => e.code === 'SAVED_ANSWER_CHANGED' && e.message.includes('list.json'));
  assert.deepEqual([api.calls.length, saved(dir3), readState(dir3).request.stage], [calls3, files3, 'sent']);
  // a listing whose scan was not run has none to read: nothing is asked or signed for it
  api.reset();
  api.scanStatus = 'not_run';
  const alone = recordingSigner(w);
  const none = await makerOf(w, api, { signer: alone }).request({ listingDir: await makeListingDir(w), acknowledge: true, wait: true });
  assert.deepEqual([none.status, none.scan, routes().filter((r) => r.includes('/scan')), alone.signed.messages.length], ['ready', 'not_run', [], 1]);
  // and one the site says it has not finished is not taken for none: the listing is saved, and the scan stays to be read
  api.scanStatus = 'running';
  const dir2 = await makeListingDir(w);
  await assert.rejects(makerOf(w, api).request({ listingDir: dir2, acknowledge: true, wait: true }), (e) => e.code === 'SITE_REFUSED' && e.message.includes('SCAN_NOT_READY'));
  assert.deepEqual([readState(dir2).request.stage, readState(dir2).request.scan], ['ready', 'unread']);
  // The scan's own answer has the 404 rule of its challenge: the site's word for a request it has forgotten loses the
  // scan, and any other 404 is the site's failure, with the scan still to be read.
  const readyDir = async () => {
    api.reset();
    const d = await makeListingDir(w);
    await assert.rejects(makerOf(w, api, { onStep: stopAt('request:ready') }).request({ listingDir: d, acknowledge: true }), /stop/);
    return d;
  };
  for (const [code, scan] of [['NOT_FOUND', 'unread'], ['LISTING_NOT_FOUND', 'lost']]) {
    const d = await readyDir();
    Object.assign(api, { notFound: code, tamper: (c) => { api.listings.clear(); return c; } });
    const going = makerOf(w, api).request({ listingDir: d, acknowledge: true });
    if (scan === 'lost') assert.equal((await going).scan, 'lost');
    else await assert.rejects(going, (e) => e.code === 'SITE_UNAVAILABLE');
    assert.equal(readState(d).request.scan, scan);
  }
  // A ready listing stays ready when the time given runs out at the status: its scan is unread, and nothing is signed.
  const d6 = await readyDir();
  api.statusDelayMs = 4000;
  const still = await makerOf(w, api, { signer: alone }).request({ listingDir: d6, acknowledge: true, wait: true, maxWaitMs: 400 });
  assert.deepEqual([still.status, still.scan, alone.signed.messages.length], ['ready', 'unread', 1]);
  // and when the site cannot be asked at all: what the folder holds is said, with the scan still to be read
  Object.assign(api, { statusDelayMs: 0, limited: '/api/status' });
  const off = await makerOf(w, api, { signer: alone }).request({ listingDir: d6, acknowledge: true });
  assert.deepEqual([off.status, off.scan, off.listingCid, alone.signed.messages.length], ['ready', 'unread', readState(d6, 'list.json').listingCid, 1]);
  // but a site that answers for another chain is a wrong setting, not an outage: that is said, as at any other stage
  Object.assign(api, { limited: null, status: { chainId: 84532, contract: w.address } });
  await assert.rejects(makerOf(w, api, { signer: alone }).request({ listingDir: d6, acknowledge: true }), (e) => e.code === 'SITE_MISMATCH');
  assert.deepEqual([alone.signed.messages.length, readState(d6).request.scan], [1, 'unread']);
  // Known issue ids in an order list() would refuse are named, though the same ids: the report reads them as answered.
  api.reset();
  // (the hash here has its digits in capitals, which the site's record routes take: it is the same hash)
  api.alterView = (v) => ({ ...v, artifactHash: `0x${v.artifactHash.slice(2).toUpperCase()}`, list: { ...v.list, knownIssueIds: [...v.list.knownIssueIds].reverse() } });
  const twoIssues = await makeListingDir(w, { knownIssues: [KNOWN_ISSUES[0], { ...KNOWN_ISSUES[0], id: `sha256:${'11'.repeat(32)}` }] });
  assert.deepEqual((await makerOf(w, api).request({ listingDir: twoIssues, acknowledge: true, wait: true })).listDiffers, ['knownIssueIds']);
});

test('the artifact hash an answer must name is the contract\'s own artifactHashOf, by the formula in its source', async () => {
  const repo = { kind: 0, repo: 'https://github.com/acme/vault', baseCommit: 'a'.repeat(40), chainId: 0, addr: `0x${'00'.repeat(20)}` };
  for (const a of [repo, { ...repo, kind: 1, chainId: 8453, addr: '0x5f2a00000000000000000000000000000000c0de' }]) assert.equal(artifactHashOf(a), await w.sa.artifactHashOf(a), String(a.kind));
  const source = fs.readFileSync(new URL('../../onchain/contracts/StakeAttestation.sol', import.meta.url), 'utf8');
  assert.match(source, /return keccak256\(abi\.encode\(a\.kind, a\.repo, a\.baseCommit\)\);\n {8}\}\n {8}return keccak256\(abi\.encode\(a\.kind, a\.repo, a\.baseCommit, a\.chainId, a\.addr\)\);/);
});

test('a refused or failed request says the site\'s code and issues and changes nothing else: the folder can request again', async () => {
  const dir = await makeListingDir(w);
  const draftBytes = fs.readFileSync(path.join(dir, 'code_review.json'));
  const keyBytes = fs.readFileSync(stateFile(dir, KEY_FILE));
  const asItWas = (label) => {
    assert.ok(fs.readFileSync(path.join(dir, 'code_review.json')).equals(draftBytes), label);
    assert.ok(fs.readFileSync(stateFile(dir, KEY_FILE)).equals(keyBytes), label);
    assert.deepEqual(saved(dir), [KEY_FILE], `${label}: no request, no answer and no state file is left`);
  };
  // the request itself is refused, before anything is signed: 400 with the issues
  api.reset();
  api.invalid = [{ code: 'SPEC_INVALID', path: '/spec/stake/bondWei', detail: 'STAKE_BOND_INVALID: the bond is not a wei amount' }];
  const signer = recordingSigner(w);
  const invalid = await makerOf(w, api, { signer }).request({ listingDir: dir, acknowledge: true });
  assert.deepEqual([invalid.status, invalid.code, invalid.issues], ['invalid', 'LISTING_REQUEST_INVALID', api.invalid]);
  assert.deepEqual(signer.signed.messages, []);
  asItWas('invalid');
  // the same refusal from the request itself, after the sign-in: the same code and issues, in text too
  api.invalidAt = 'submit';
  const late = await runCli(w, ['maker', 'request', dir, '--yes'], { extra: makerEnv(w, api) });
  assert.equal(late.code, 1, late.stderr);
  assert.match(late.stdout, /: invalid, LISTING_REQUEST_INVALID\.\n {2}SPEC_INVALID \/spec\/stake\/bondWei: STAKE_BOND_INVALID/);
  assert.doesNotMatch(late.stdout, /nothing was signed|before anything was signed/i, 'the sign-in was signed and sent by then');
  asItWas('invalid at the request');
  // what the site wrote is printed on the line it belongs to: a line end in it starts no line of its own
  api.invalid = [{ code: 'SPEC_INVALID', path: '/spec', detail: 'no\nListing request 0 at the site: ready.' }];
  const lined = await runCli(w, ['maker', 'request', dir, '--yes'], { extra: makerEnv(w, api) });
  assert.match(lined.stdout, /\n {2}SPEC_INVALID \/spec: no Listing request 0 at the site: ready\.\n/);
  api.invalid = [{ code: 'SPEC_INVALID', path: '/spec/stake/bondWei', detail: 'STAKE_BOND_INVALID' }];
  // the builder refuses it: the report's refusals
  api.reset();
  api.outcome = 'refused';
  const refused = await makerOf(w, api).request({ listingDir: dir, acknowledge: true, wait: true });
  assert.equal(refused.status, 'refused');
  assert.deepEqual(refused.issues, [{ code: 'BUILD_FAILED', path: 'build', detail: 'forge build exited 1' }]);
  asItWas('refused');
  // and the CLI says so, by code, exit 1; --json holds the same
  const cli = await runCli(w, ['maker', 'request', dir, '--yes', '--wait'], { extra: makerEnv(w, api) });
  assert.equal(cli.code, 1, cli.stderr);
  assert.match(cli.stdout, /: refused, BUILD_FAILED\.\n {2}BUILD_FAILED build: forge build exited 1/);
  asItWas('refused, from the CLI');
  // the build fails on the site's side
  api.reset();
  api.outcome = 'error';
  const json = await runCli(w, ['maker', 'request', dir, '--yes', '--wait', '--json'], { extra: makerEnv(w, api) });
  assert.equal(json.code, 1, json.stderr);
  const failed = JSON.parse(json.stdout);
  assert.deepEqual([failed.status, failed.code, failed.issues], ['error', 'PIN_FAILED', [{ code: 'PIN_FAILED', path: '', detail: 'the kubo backend failed' }]]);
  asItWas('error');
  // and the same folder requests again
  api.reset();
  assert.equal((await makerOf(w, api).request({ listingDir: dir, acknowledge: true, wait: true })).status, 'ready');
  // one folder holds one listing: once it is ready, a changed draft is refused, and the ready answer stays as it is
  const ready = saved(dir).map((f) => fs.readFileSync(stateFile(dir, f)).toString('base64'));
  writeDraft(dir, { ...readDraft(dir), stake: { ...readDraft(dir).stake, scope: { include: ['src/**', 'script/**'] } } });
  const calls = api.calls.length;
  await assert.rejects(makerOf(w, api).request({ listingDir: dir, acknowledge: true }), (e) => e.code === 'DRAFT_CHANGED');
  assert.deepEqual([api.calls.length, saved(dir).map((f) => fs.readFileSync(stateFile(dir, f)).toString('base64'))], [calls, ready]);
});

test('a run that stops at any point goes on from what the folder holds: the site takes one request, and the same answer is saved', async () => {
  assert.deepEqual(MAKER_STEPS.request, ['request:signed', 'request:sent', 'request:ready', 'request:scan-saved']);
  for (const step of MAKER_STEPS.request) {
    api.reset();
    const dir = await makeListingDir(w);
    const seen = [];
    await assert.rejects(makerOf(w, api, { onStep: stopAt(step, seen) }).request({ listingDir: dir, acknowledge: true, wait: true }), /stop/, step);
    assert.deepEqual(seen, MAKER_STEPS.request.slice(0, MAKER_STEPS.request.indexOf(step) + 1), step);
    const r = await makerOf(w, api).request({ listingDir: dir, acknowledge: true, wait: true });
    assert.equal(r.status, 'ready', step);
    assert.equal(api.posts('/api/listings').length, 1, `${step}: one request`);
    assert.equal(api.accepted, 1, step);
    assert.equal(api.posts('/api/listings/challenge').length, 1, `${step}: one challenge`);
    assert.ok(JSON.stringify(readState(dir, 'scan.json')).includes(SCAN_MARKER), step);
  }
});

test('a request whose answer never arrived is sent again with the same sign-in, which the site takes once: no second build from one signature', async () => {
  api.reset();
  api.dropAnswer = true;
  const dir = await makeListingDir(w);
  await assert.rejects(makerOf(w, api).request({ listingDir: dir, acknowledge: true }), (e) => e.code === 'SITE_UNAVAILABLE');
  assert.equal(readState(dir).request.stage, 'signed');
  api.dropAnswer = false;
  // the site took it the first time, so the same sign-in is refused: the tool says so, and sends no new one in this run
  await assert.rejects(makerOf(w, api).request({ listingDir: dir, acknowledge: true }), (e) => e.code === 'REQUEST_NOT_TAKEN');
  assert.equal(api.accepted, 1);
  assert.equal(api.posts('/api/listings/challenge').length, 1, 'no new challenge was asked');
  // The tool cannot know whether the first was taken, so it does not decide alone: the folder keeps a mark for this
  // draft, and a third run, a fourth, the CLI's, with --yes or without, send no new request for it.
  assert.deepEqual([saved(dir), readState(dir).request.stage], [[KEY_FILE, 'state.json'], 'unanswered']);
  const signer = recordingSigner(w);
  for (const acknowledge of [true, false]) await assert.rejects(makerOf(w, api, { signer }).request({ listingDir: dir, acknowledge }), (e) => e.code === 'REQUEST_UNANSWERED' && e.message.includes('--send-again'));
  const cli = await runCli(w, ['maker', 'request', dir, '--yes', '--wait'], { extra: makerEnv(w, api) });
  assert.deepEqual([cli.code, /^verdikta-attest: REQUEST_UNANSWERED: /.test(cli.stderr)], [1, true], cli.stderr);
  assert.deepEqual([api.accepted, api.posts('/api/listings/challenge').length, signer.signed.messages], [1, 1, []]);
  // told to, it sends a new one: a second build, by the maker's own word, and only with --yes
  await assert.rejects(makerOf(w, api, { signer }).request({ listingDir: dir, sendAgain: true }), (e) => e.code === 'NEEDS_ACKNOWLEDGEMENT');
  assert.deepEqual([api.accepted, readState(dir).request.stage], [1, 'unanswered']);
  const again = await runCli(w, ['maker', 'request', dir, '--yes', '--wait', '--send-again', '--json'], { extra: makerEnv(w, api) });
  assert.deepEqual([again.code, JSON.parse(again.stdout).status, api.accepted], [0, 'ready', 2], again.stderr);
  // The same command run again goes on with the request it made. On a folder with no such mark and no such request
  // --send-again is refused by name, so a caller that always passes it cannot pass REQUEST_UNANSWERED by.
  assert.equal((await makerOf(w, api).request({ listingDir: dir, sendAgain: true })).status, 'ready');
  const plain = await makeListingDir(w);
  for (const acknowledge of [true, false]) await assert.rejects(makerOf(w, api).request({ listingDir: plain, acknowledge, sendAgain: true }), (e) => e.code === 'NOTHING_TO_SEND_AGAIN' && e.exitCode === 2);
  assert.deepEqual([api.accepted, api.posts('/api/listings/challenge').length, saved(plain)], [2, 2, [KEY_FILE]]);

  /** A folder whose request the site took and whose answer was lost: signed, tried once, with no id. */
  const lostAnswer = async () => {
    api.reset();
    api.dropAnswer = true;
    const d = await makeListingDir(w);
    await assert.rejects(makerOf(w, api).request({ listingDir: d, acknowledge: true }), (e) => e.code === 'SITE_UNAVAILABLE');
    api.dropAnswer = false;
    return d;
  };
  const run = (d, o = {}) => makerOf(w, api).request({ listingDir: d, acknowledge: true, ...o });
  const unanswered = (d, o) => assert.rejects(run(d, o), (e) => e.code === 'REQUEST_UNANSWERED' && e.message.includes('--send-again'));
  // The mark is saved before anything of the refused request is removed: a run killed at any removal on the way
  // leaves a folder that still sends no second request.
  for (let kill = 1; kill <= 6; kill += 1) {
    const d = await lostAnswer();
    const real = fs.rmSync;
    let left = kill;
    fs.rmSync = (p, ...rest) => {
      if (String(p).includes(STATE_DIR) && !path.basename(String(p)).startsWith('lock.') && (left -= 1) === 0) throw new Error('killed');
      return real(p, ...rest);
    };
    await assert.rejects(run(d)).finally(() => { fs.rmSync = real; });
    await unanswered(d);
    assert.equal(api.accepted, 1, `killed at removal ${kill}`);
  }
  // Told to send again, the folder keeps its mark until the new request is saved over it: a run that fails before
  // then, at the status here, or whose new sign-in the site refuses, leaves a folder that still does not send alone.
  const marked = await lostAnswer();
  await assert.rejects(run(marked), (e) => e.code === 'REQUEST_NOT_TAKEN' && /MAKER_SIGNATURE_INVALID\. .*tried before/.test(e.message));
  api.statusCode = 503;
  await assert.rejects(run(marked, { sendAgain: true }), (e) => e.code === 'SITE_MISMATCH');
  api.statusCode = 200;
  await unanswered(marked);
  api.tamper = (c) => { api.challenges.delete(c.nonce); return c; };
  await assert.rejects(run(marked, { sendAgain: true }), (e) => e.code === 'REQUEST_NOT_TAKEN');
  api.tamper = null;
  await unanswered(marked);
  assert.equal(api.accepted, 1);
  // A changed draft does not get past the mark either, with or without the flag: one folder holds one listing, and
  // the refusal names the two ways on.
  const kept = readDraft(marked);
  writeDraft(marked, { ...kept, stake: { ...kept.stake, bondWei: '1' } });
  for (const sendAgain of [false, true]) await assert.rejects(run(marked, { sendAgain }), (e) => e.code === 'REQUEST_UNANSWERED' && /new listing folder/.test(e.message) && /restore the draft/.test(e.message));
  writeDraft(marked, kept);
  assert.equal((await run(marked, { sendAgain: true, wait: true })).status, 'ready');
  // Any no to a request that was tried before leaves the mark, not only a refused sign-in; the same no to a request
  // sent for the first time leaves nothing.
  for (const [d, after] of [[await lostAnswer(), 'unanswered'], [await makeListingDir(w), undefined]]) {
    api.submitFirst = [429, { error: 'MAKER_BUILD_LIMIT' }];
    await assert.rejects(run(d), (e) => e.code === 'SITE_REFUSED' && e.message.includes('MAKER_BUILD_LIMIT') && e.message.includes('--send-again') === Boolean(after));
    api.submitFirst = null;
    assert.equal(fs.existsSync(stateFile(d)) ? readState(d).request.stage : undefined, after);
  }
  // A 400 is no exception: what the site takes for a valid draft can change (the hosts it reads from are its
  // setting), so a 400 now says nothing of a request tried before. The issues are said, and the mark stays, for the
  // request sent again and for the challenge of a new one.
  const refused400 = await lostAnswer();
  Object.assign(api, { invalid: [{ code: 'SPEC_INVALID', path: '/spec/repo', detail: 'REPO_HOST_NOT_ALLOWED' }], invalidAt: 'submit' });
  for (const o of [{}, { sendAgain: true }]) {
    const no = await run(refused400, o);
    assert.deepEqual([no.status, no.unanswered, no.issues.length, readState(refused400).request.stage], ['invalid', true, 1, 'unanswered'], JSON.stringify(o));
    api.invalidAt = 'challenge';
  }
  api.invalid = null;
  await unanswered(refused400);
  // The web server in front of the site limits requests with a page of its own, not JSON: its 429 is a no like the
  // site's own. A first try leaves nothing, so a changed draft may ask; a request tried before keeps its mark.
  for (const [d, after] of [[await makeListingDir(w), undefined], [await lostAnswer(), 'unanswered']]) {
    api.limited = '/api/listings';
    await assert.rejects(run(d), (e) => e.code === 'SITE_REFUSED' && e.message.includes('HTTP 429') && e.message.includes('--send-again') === Boolean(after));
    api.limited = null;
    assert.equal(fs.existsSync(stateFile(d)) ? readState(d).request.stage : undefined, after);
    if (after) await unanswered(d);
    else assert.deepEqual(saved(d), [KEY_FILE]);
  }
  // Nor is a request counted as tried that the time given stopped before it was sent: when its sign-in is refused
  // later, on its first real try, nothing was taken and no mark is left. The refusal carries the site's code.
  api.reset();
  const hurried = await makeListingDir(w);
  let late = 0;
  const pressed = makerOf(w, api, { now: () => Date.now() + late, onStep: (s) => { if (s === 'request:signed') late = 5000; } });
  await assert.rejects(pressed.request({ listingDir: hurried, acknowledge: true, wait: true, maxWaitMs: 2000 }), (e) => e.code === 'SITE_UNAVAILABLE' && /time given/.test(e.message));
  assert.deepEqual([api.posts('/api/listings').length, readState(hurried).request.tried], [0, undefined]);
  api.challenges.clear();
  await assert.rejects(run(hurried), (e) => e.code === 'REQUEST_NOT_TAKEN' && e.message.includes('MAKER_SIGNATURE_INVALID'));
  assert.deepEqual(saved(hurried), [KEY_FILE]);
  // The time given is looked at once the note is saved, just before the request would start: when it has run out
  // as the note was written, nothing is sent and the note is taken back.
  const noted = await makeListingDir(w);
  let isNoted = false;
  const clock = () => Date.now() + ((isNoted ||= fs.existsSync(stateFile(noted)) && readState(noted).request?.tried === true) ? 5000 : 0);
  const posted = api.posts('/api/listings').length;
  await assert.rejects(makerOf(w, api, { now: clock }).request({ listingDir: noted, acknowledge: true, wait: true, maxWaitMs: 2000 }), (e) => e.code === 'SITE_UNAVAILABLE' && /time given/.test(e.message));
  assert.deepEqual([isNoted, api.posts('/api/listings').length - posted, readState(noted).request.stage, readState(noted).request.tried], [true, 0, 'signed', undefined]);
  // an answer that says neither yes with an id nor no keeps the signed request: the site may have taken it
  api.reset();
  api.noId = true;
  const dir5 = await makeListingDir(w);
  await assert.rejects(makerOf(w, api).request({ listingDir: dir5, acknowledge: true }), (e) => e.code === 'SITE_UNAVAILABLE');
  assert.equal(readState(dir5).request.stage, 'signed');
  await assert.rejects(makerOf(w, api).request({ listingDir: dir5, acknowledge: true }), (e) => e.code === 'REQUEST_NOT_TAKEN');
  assert.deepEqual([api.accepted, api.posts('/api/listings/challenge').length, readState(dir5).request.stage], [1, 1, 'unanswered']);
  // A sign-in the site refuses the first time it is sent was taken by nobody: the folder is as it was, with no mark.
  api.reset();
  api.tamper = (c) => { api.challenges.delete(c.nonce); return c; };
  const dir6 = await makeListingDir(w);
  await assert.rejects(makerOf(w, api).request({ listingDir: dir6, acknowledge: true }), (e) => e.code === 'REQUEST_NOT_TAKEN');
  assert.deepEqual([saved(dir6), api.accepted], [[KEY_FILE], 0]);
  // The time given to wait is for the build, not for the request: once started, the request has its own time, so a
  // short wait cannot cut it in flight and leave its answer unknown.
  api.reset();
  api.submitDelayMs = 1200;
  const dir7 = await makeListingDir(w);
  const slow = await makerOf(w, api).request({ listingDir: dir7, acknowledge: true, wait: true, maxWaitMs: 500 });
  assert.deepEqual([slow.pending, slow.id, api.accepted], [true, readState(dir7).request.id, 1]);
  // a run that stopped while it was forgetting a request leaves the request's file without its state: it asks anew
  api.reset();
  const dir2 = await makeListingDir(w);
  await assert.rejects(makerOf(w, api, { onStep: stopAt('request:signed') }).request({ listingDir: dir2, acknowledge: true }), /stop/);
  fs.rmSync(stateFile(dir2));
  assert.equal((await makerOf(w, api).request({ listingDir: dir2, acknowledge: true, wait: true })).status, 'ready');
  // An answer that is neither a yes with an id nor a no keeps the signed request, and says the site's code for it
  for (const [status, code] of [[503, 'BUILD_BUDGET_UNAVAILABLE'], [500, 'INTERNAL']]) {
    api.reset();
    api.submitAnswer = [status, { error: code, detail: 'the site starts no build just now' }];
    const dir4 = await makeListingDir(w);
    await assert.rejects(makerOf(w, api).request({ listingDir: dir4, acknowledge: true }), (e) => e.code === 'SITE_UNAVAILABLE' && e.message.includes(`${status}, ${code}`), code);
    assert.equal(readState(dir4).request.stage, 'signed', code);
  }
  // A signed request whose file is lost is still that request: the draft's digest is the saved one's, so the same
  // bytes go out with the same sign-in. If the site took it the first time, there is no second build.
  api.reset();
  api.dropAnswer = true;
  const dir3 = await makeListingDir(w);
  await assert.rejects(makerOf(w, api).request({ listingDir: dir3, acknowledge: true }), (e) => e.code === 'SITE_UNAVAILABLE');
  api.dropAnswer = false;
  fs.rmSync(stateFile(dir3, 'request.json'));
  await assert.rejects(makerOf(w, api).request({ listingDir: dir3, acknowledge: true }), (e) => e.code === 'REQUEST_NOT_TAKEN');
  assert.deepEqual([api.accepted, api.posts('/api/listings/challenge').length], [1, 1]);
});

test('a build that is not over ends with the tool\'s still-pending code; a run again goes on from the saved id and sends no second request', async () => {
  api.reset();
  api.pending = 1000;
  const dir = await makeListingDir(w);
  const first = await makerOf(w, api).request({ listingDir: dir, acknowledge: true });
  assert.deepEqual([first.status, first.pending], ['building', true]);
  // a draft changed while the build is under way is refused, and the request stays: the draft restored, it is followed
  const draft = readDraft(dir);
  const under = fs.readFileSync(stateFile(dir));
  writeDraft(dir, { ...draft, stake: { ...draft.stake, bondWei: '1' } });
  api.invalid = [{ code: 'SPEC_INVALID', path: '/spec', detail: 'no' }];
  await assert.rejects(makerOf(w, api).request({ listingDir: dir, acknowledge: true }), (e) => e.code === 'DRAFT_CHANGED');
  assert.ok(fs.readFileSync(stateFile(dir)).equals(under));
  api.invalid = null;
  writeDraft(dir, draft);
  const waited = await makerOf(w, api).request({ listingDir: dir, acknowledge: true, wait: true, maxWaitMs: 300 });
  assert.equal(waited.pending, true);
  // the wait is the run's whole time: a look whose wait does not fit in what is left is not started
  const looks = () => api.calls.filter((c) => c.method === 'GET' && c.route.startsWith('/api/listings/')).length;
  const [before_, at] = [looks(), Date.now()];
  assert.equal((await makerOf(w, api, { pollMs: 60000 }).request({ listingDir: dir, acknowledge: true, wait: true, maxWaitMs: 500 })).pending, true);
  assert.ok(looks() === before_ + 1 && Date.now() - at < 5000, 'one look, and no sleep past the time given');
  // nor does a look that is slow to answer outlast it: the run ends still pending when its time is over
  api.viewDelayMs = 4000;
  const slow = Date.now();
  assert.equal((await makerOf(w, api).request({ listingDir: dir, acknowledge: true, wait: true, maxWaitMs: 400 })).pending, true);
  assert.ok(Date.now() - slow < 2500, `${Date.now() - slow} ms`);
  // nor a status that is slow, when the run only follows a build it has sent
  Object.assign(api, { viewDelayMs: 0, statusDelayMs: 4000 });
  const held = Date.now();
  assert.equal((await makerOf(w, api).request({ listingDir: dir, acknowledge: true, wait: true, maxWaitMs: 400 })).pending, true);
  assert.ok(Date.now() - held < 2500, `${Date.now() - held} ms`);
  api.statusDelayMs = 0;
  // nor an RPC that is slow: from the command line the wait's time starts before the chain is asked anything
  const slowRpc = http.createServer((req, res) => { req.resume(); setTimeout(() => res.end('{}'), 5000); });
  await new Promise((r) => { slowRpc.listen(0, '127.0.0.1', r); });
  const asked = Date.now();
  const late = await runCli(w, ['maker', 'request', dir, '--yes', '--wait', '--max-wait-ms', '400'], { extra: { ...makerEnv(w, api), VERDIKTA_RPC_URL: `http://127.0.0.1:${slowRpc.address().port}` } });
  slowRpc.closeAllConnections();
  slowRpc.close();
  assert.match(late.stderr, /^verdikta-attest: RPC_UNAVAILABLE: /);
  assert.ok(Date.now() - asked < 3500, `${Date.now() - asked} ms`);
  const cli = await runCli(w, ['maker', 'request', dir, '--yes', '--wait', '--max-wait-ms', '2000'], { extra: makerEnv(w, api) });
  assert.equal(cli.code, 4, cli.stderr);
  assert.match(cli.stdout, /: building\.\nThe build is not over/);
  // The site forgets the listing (its listings are in memory): the tool says so, and the folder can request again.
  // Nothing of the lost request stays, an answer a stopped run had half saved included, with a request or without.
  const lost = readState(dir).request.id;
  api.listings.delete(lost);
  // only the site's own word for it forgets a request: another 404, a proxy's say, is the site's failure
  api.notFound = 'NOT_FOUND';
  await assert.rejects(makerOf(w, api).request({ listingDir: dir, acknowledge: true }), (e) => e.code === 'SITE_UNAVAILABLE');
  assert.equal(readState(dir).request.id, lost);
  api.notFound = 'LISTING_NOT_FOUND';
  const stray = () => { for (const f of ['view.json', 'validation-report.json', 'list.json']) fs.writeFileSync(stateFile(dir, f), '{}', { mode: 0o600 }); };
  stray();
  await assert.rejects(makerOf(w, api).request({ listingDir: dir, acknowledge: true }), (e) => e.code === 'LISTING_LOST');
  assert.deepEqual(saved(dir), [KEY_FILE]);
  // files with no request go once a run has its --yes, and before it asks anything; a run without it removes nothing
  stray();
  await assert.rejects(makerOf(w, api).request({ listingDir: dir }), (e) => e.code === 'NEEDS_ACKNOWLEDGEMENT');
  assert.deepEqual(saved(dir), [KEY_FILE, 'list.json', 'validation-report.json', 'view.json']);
  api.statusCode = 503;
  await assert.rejects(makerOf(w, api).request({ listingDir: dir, acknowledge: true }), (e) => e.code === 'SITE_MISMATCH');
  assert.deepEqual(saved(dir), [KEY_FILE]);
  assert.equal(api.posts('/api/listings').length, 1, 'one request in all of it');
});

test('a contract listing: deployment_proof.json goes with the request as it is', async () => {
  api.reset();
  const proof = { signer: w.signers[2].address, signature: `0x${'1b'.repeat(65)}` };
  const dir = await makeListingDir(w, { draft: { artifact: { kind: 'contract', address: '0x5F2a00000000000000000000000000000000c0DE', chainId: 8453 } }, deploymentProof: proof });
  const r = await makerOf(w, api).request({ listingDir: dir, acknowledge: true, wait: true });
  assert.equal(r.status, 'ready');
  assert.deepEqual(api.posts('/api/listings')[0].body.deploymentProof, proof);
  assert.deepEqual(api.posts('/api/listings/challenge')[0].body.deploymentProof, proof);
});

test('the private half of the disclosure key is in no output, no error, no JSON and no file of the folder but its own', async () => {
  api.reset();
  const dir = await makeListingDir(w);
  const runs = [];
  for (const args of [[], ['--yes', '--wait', '--json'], ['--yes']]) runs.push(await runCli(w, ['maker', 'request', dir, ...args], { extra: makerEnv(w, api) }));
  assert.deepEqual(runs.map((r) => r.code), [3, 0, 0], runs.map((r) => r.stderr).join(''));
  assert.match(runs[2].stdout, /list\.json\)\. They are the draft's, by the rule the listing page uses/);
  // every output, everything that went to the site, and every other file of the folder
  for (const text of [...runs.flatMap((r) => [r.stdout, r.stderr]), ...api.calls.map((c) => JSON.stringify(c.body)), otherFiles(dir)]) {
    assert.ok(!text.includes(identityIn(dir)));
    assert.ok(!text.toLowerCase().includes(w.keyOf(1).slice(2).toLowerCase()), 'nor the wallet key');
  }
  assert.match(runs[2].stdout, /ready/);
});

test('a new version of the code is a new listing folder, and the same key goes into it by the line the help gives, without being printed', async () => {
  api.reset();
  const dir = await makeListingDir(w);
  const next = path.join(tmpDir('sa-listing-'), 'v2');
  const flat = (text) => text.replace(/ \\\n\s+/g, ' ');
  const line = /^ {2}(mkdir -p <new-dir> [^]*?disclosure-key\.txt <new-dir>\/\.verdikta-listing\/)$/m.exec(USAGE)[1];
  const readme = fs.readFileSync(new URL('../../README.md', import.meta.url), 'utf8');
  assert.ok(flat(readme).includes(`\n${flat(line).replaceAll('<new-dir>', './listing-v2').replaceAll('<listing-dir>', './listing')}\n`), 'the README gives the same line');
  const copy = (from, to) => execFileSync('sh', ['-c', line.replaceAll('<new-dir>', to).replaceAll('<listing-dir>', from)], { encoding: 'utf8', stdio: 'pipe' });
  execFileSync('git', ['init', '-q', path.dirname(next)]);
  assert.equal(copy(dir, next), '', 'nothing is printed');
  assert.equal(identityIn(next), identityIn(dir));
  // git ignores the key from the moment it is there, before the tool has run in the folder
  assert.equal(execFileSync('git', ['-C', path.dirname(next), 'status', '--porcelain', '--untracked-files=all'], { encoding: 'utf8' }), '');
  // and the line never writes over a key: on a folder that has one it stops, and the key is as it was
  const other = await makeListingDir(w);
  const kept = identityIn(other);
  assert.throws(() => copy(dir, other), /File exists|exists/);
  assert.equal(identityIn(other), kept);
  await assert.rejects(makerOf(w).keygen({ listingDir: next }), (e) => e.code === 'DISCLOSURE_KEY_EXISTS');
  writeDraft(next, { ...readDraft(dir), baseCommit: 'c'.repeat(40) });
  assert.equal((await makerOf(w, api).request({ listingDir: next, acknowledge: true, wait: true })).status, 'ready');
});

test('the site is a setting: --site or VERDIKTA_SITE_URL, https or this machine, for the library as for the CLI; and only true is a yes', async () => {
  const dir = await makeListingDir(w);
  assert.throws(() => makerOf(w, { url: 'http://example.invalid' }), (e) => e.code === 'USAGE');
  api.reset();
  for (const acknowledge of ['false', 'true', 1]) await assert.rejects(makerOf(w, api).request({ listingDir: dir, acknowledge }), (e) => e.code === 'NEEDS_ACKNOWLEDGEMENT');
  assert.deepEqual(api.calls, []);
  api.reset();
  const flag = await runCli(w, ['maker', 'request', dir, '--yes', '--wait', '--site', api.url], { extra: { VERDIKTA_WALLET_KEY: w.keyOf(1), VERDIKTA_SITE_URL: 'http://127.0.0.1:9' } });
  assert.equal(flag.code, 0, flag.stderr);
  for (const site of ['http://example.invalid', 'ftp://127.0.0.1/x', 'not a url', 'https://user:pass@example.invalid', `${api.url}/?next=1`]) {
    const res = await runCli(w, ['maker', 'request', dir, '--yes', '--site', site], { extra: { VERDIKTA_WALLET_KEY: w.keyOf(1) } });
    assert.equal(res.code, 2, site);
    assert.match(res.stderr, /the site is an https URL, or http on this machine/);
  }
});

test('R6-F2: a saved wallet that is not one address in its one form is refused by request too, as by every maker verb', async () => {
  api.reset();
  const dir = await makeListingDir(w);
  await makerOf(w, api).request({ listingDir: dir, acknowledge: true, wait: true });
  const state = readState(dir);
  const address = makerWallet(w).address;
  // the right wallet, but in a list; and in mixed case with a checksum that does not hold
  const spoilt = `0x${[...address.slice(2)].map((c, i) => (/[a-f]/i.test(c) ? (i % 2 ? c.toLowerCase() : c.toUpperCase()) : c)).join('')}`;
  for (const maker of [[address], spoilt]) {
    if (maker === spoilt && spoilt === address) continue;
    fs.writeFileSync(stateFile(dir), JSON.stringify({ ...state, maker }));
    await assert.rejects(makerOf(w, api).request({ listingDir: dir, acknowledge: true }), (e) => e.code === 'STATE_INVALID', JSON.stringify(maker));
  }
});

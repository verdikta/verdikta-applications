// Node P50: two things the maker's verbs rest on that no run on a chain shows.
//
// The site in the maker's tests is a stand-in (helpers/listingApi.js): the server package's dependencies are not
// installed where the tool's are. So the stand-in is held to the server here, from the server's source: each route the
// tool calls, the fields of each answer the tool reads, the rule for the digest the wallet signs for, and the codes.
// A field the server renames, or a route it moves, fails here.
//
// And the maker's verbs are one command word in the parser's table: each verb's own flags are held to its help line.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { ethers } from 'ethers';

import { MAKER_VERBS, TAKES } from '../src/cli.js';
import { SITE_ROUTES } from '../src/maker/site.js';
import { USAGE } from '../src/usage.js';
import { startListingApi } from './helpers/listingApi.js';
import { draftFor } from './helpers/maker.js';
import { codeReview } from './helpers/world.js';

const server = (file) => fs.readFileSync(new URL(`../../server/src/${file}`, import.meta.url), 'utf8');
/** The keys of an object literal in a source text, one per line at `indent` spaces. */
const keysAt = (block, indent) => [...block.matchAll(new RegExp(`^ {${indent}}([A-Za-z]+)[:,]`, 'gm'))].map((m) => m[1]);

test('the stand-in site answers what the server answers: its routes, the fields of each answer, the digest rule and the codes', async () => {
  const wallet = ethers.Wallet.createRandom();
  const api = await startListingApi({ address: wallet.address, builderKey: codeReview.createDevBuilderKey(), ipfs: { put: (bytes) => `bafkrei${crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 52)}` } });
  try {
    const call = async (method, route, body) => {
      const res = await fetch(`${api.url}${route}`, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: res.status, json: await res.json() };
    };
    // the routes: every one the tool calls is one of the server's, by method, and the stand-in answers each
    const routes = [...server('app.js').matchAll(/\bapp\.(get|post)\('([^']+)'/g), ...server('dispute/statement.js').matchAll(/\brouter\.(get|post)\('([^']+)'/g)].map((m) => `${m[1].toUpperCase()} ${m[2].replace(':claimId', ':id')}`);
    assert.deepEqual(Object.values(SITE_ROUTES).filter((r) => !routes.includes(r)), []);
    assert.equal(Object.keys(SITE_ROUTES).length, 8);
    // node P52: the statement's routes are the router's the app mounts, and its sign-in is the action and resource it names
    assert.match(server('app.js'), /disputeStatementRouter\(/);
    assert.match(server('dispute/statement.js'), /export const PIN_DISPUTE = 'pin-dispute';/);
    assert.match(server('dispute/statement.js'), /const resourceOf = \(claimId\) => `claim:\$\{claimId\}`;/);
    assert.match(server('dispute/statement.js'), /return res\.json\(\{ claimId, cid, bytes: bytes\.length, sha256: `0x\$\{crypto\.createHash\('sha256'\)\.update\(bytes\)\.digest\('hex'\)\}` \}\);/);

    // GET /api/status names the chain and the contract
    assert.match(server('site/index.js'), /function statusView\(\) \{[\s\S]{0,200}?return \{\n\s+chainId: chain\.chainId,\n\s+contract: chain\.address,/);
    assert.deepEqual(Object.keys((await call('GET', '/api/status')).json), ['chainId', 'contract', 'keeper']);
    // and the keeper's state, whose three fields a dispute reads (node P52)
    assert.match(server('site/index.js'), /keeper: \{\n\s+enabled: Boolean\(keeper\),\n\s+address: [^\n]+\n\s+error: [^\n]+\n\s+expire: [^\n]+\n\s+confirm: [^\n]+\n\s+rounds: config\.keeper\.rounds,/);

    // the challenge: the fields the sign-in holds, and the message shared builds from them
    const made = /const c = \{ ([^}]*) \};\n {6}c\.message = authMessage\(c\);/.exec(server('auth/walletAuth.js'));
    const body = { spec: draftFor(codeReview.generateDisclosureKeyPair().recipient), allowlist: [], maker: wallet.address };
    const challenge = (await call('POST', '/api/listings/challenge', body)).json;
    assert.deepEqual(Object.keys(challenge), [...made[1].split(', ').map((f) => f.split(':')[0]), 'message']);
    // the digest is of the request as it was sent, less its signature, and the resource names it
    assert.match(server('listing/request.js'), /const \{ auth, \.\.\.signed \} = body;[\s\S]{0,400}?const signedBody = JSON\.stringify\(signed\);\n.*digest: crypto\.createHash\('sha256'\)\.update\(signedBody\)\.digest\('hex'\)/);
    assert.match(server('listing/service.js'), /auth\.challenge\(\{ action: LIST_ACTION, resource: `list-request:\$\{request\.digest\}`, address: request\.maker \}\)/);
    assert.equal(challenge.resource, `list-request:${crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex')}`);

    // the view: the server's fields, in its order, at every status
    const view = /function view\(job\) \{[\s\S]*?return \{\n([\s\S]*?)\n {4}\};/.exec(server('listing/service.js'));
    const fields = keysAt(view[1], 6);
    assert.ok(fields.includes('validationReport') && fields.includes('list') && fields.length >= 15, fields.join(' '));
    const sent = await call('POST', '/api/listings', { ...body, auth: { nonce: challenge.nonce, signature: await wallet.signMessage(challenge.message) } });
    assert.equal(sent.status, 202);
    assert.deepEqual(Object.keys(sent.json), fields);
    const ready = (await call('GET', `/api/listings/${sent.json.id}`)).json;
    assert.deepEqual(Object.keys(ready), fields);
    assert.deepEqual(Object.keys(ready.list), ['params', 'listingCid', 'disputeCid', 'knownIssueIds']);
    assert.match(server('listing/service.js'), /list: \{ params: args\.params, listingCid: args\.listingCid, disputeCid: args\.disputeCid, knownIssueIds: args\.knownIssueIds \},/);
    for (const outcome of ['refused', 'error']) {
      api.outcome = outcome;
      const c = (await call('POST', '/api/listings/challenge', body)).json;
      const { json } = await call('POST', '/api/listings', { ...body, auth: { nonce: c.nonce, signature: await wallet.signMessage(c.message) } });
      assert.deepEqual(Object.keys((await call('GET', `/api/listings/${json.id}`)).json), fields, outcome);
    }
    assert.match(server('listing/service.js'), /const TERMINAL = Object\.freeze\(\['ready', 'refused', 'error'\]\);/);

    // the scan's answer, and the codes the tool reads
    const scan = /return res\.json\(\{ (id: access\.id, [^}]*) \}\);/.exec(server('app.js'));
    const sc = (await call('POST', `/api/listings/${ready.id}/scan/challenge`, {})).json;
    const doc = await call('POST', `/api/listings/${ready.id}/scan`, { nonce: sc.nonce, signature: await wallet.signMessage(sc.message) });
    assert.deepEqual(Object.keys(doc.json), scan[1].split(', ').map((p) => p.split(':')[0]));
    assert.deepEqual([(await call('GET', `/api/listings/${'0'.repeat(32)}`)).json.error, (await call('POST', '/api/listings', { ...body, auth: { nonce: sc.nonce, signature: '0x' } })).json.error], ['LISTING_NOT_FOUND', 'MAKER_SIGNATURE_INVALID']);
    for (const [file, code] of [['app.js', 'LISTING_NOT_FOUND'], ['listing/request.js', 'LISTING_REQUEST_INVALID'], ['listing/service.js', 'MAKER_SIGNATURE_INVALID'], ['app.js', 'SCAN_NOT_READY'], ['listing/buildBudget.js', 'BUILD_BUDGET_UNAVAILABLE']]) assert.ok(server(file).includes(`'${code}'`), code);
  } finally {
    await api.close();
  }
});

test('maker is one command word: its row in the table is its verbs\' flags together, and the help shows each verb with its own', () => {
  assert.deepEqual(Object.keys(MAKER_VERBS), ['keygen', 'request', 'open', 'status', 'renew', 'top-up', 'hold', 'roll-forward', 'close', 'withdraw', 'read', 'flag', 'release', 'dispute', 'due']);
  assert.deepEqual([...USAGE.matchAll(/^ +maker ([a-z-]+) <listing-dir>/gm)].map((m) => m[1]), Object.keys(MAKER_VERBS), 'the help names no verb the tool does not have');
  for (const kind of ['flags', 'values']) {
    assert.deepEqual([...new Set(Object.values(MAKER_VERBS).flatMap((row) => row[kind]))], TAKES.maker[kind], kind);
  }
  for (const [verb, row] of Object.entries(MAKER_VERBS)) {
    const own = USAGE.split('\n').filter((l) => l.trim().startsWith(`maker ${verb} <listing-dir>`));
    assert.equal(own.length, 1, `the help has one line for maker ${verb}`);
    const shown = { flags: [], values: [] };
    for (const m of own[0].matchAll(/(--[a-z][a-z-]*)( <[^>]+>)?/g)) shown[m[2] ? 'values' : 'flags'].push(m[1]);
    assert.deepEqual(shown, { flags: row.flags, values: row.values }, verb);
  }
  const help = USAGE.replace(/\s+/g, ' ');
  assert.match(help, /\.verdikta-listing/);
  assert.match(help, /back (it|that folder) up/i, 'the listing folder must be backed up');
  assert.match(help, /VERDIKTA_SITE_URL/);
  assert.doesNotMatch(USAGE, /^Hunter tool for/m, 'the help no longer calls the tool the hunter\'s alone');
});

test('every failure the maker\'s verbs raise has a name in the tool\'s table, and the four that are not refusals have the exits of their kind', async () => {
  const { ERROR_TEXTS, ToolError } = await import('../src/errors.js');
  const dir = new URL('../src/maker/', import.meta.url);
  const raised = new Set(fs.readdirSync(dir).flatMap((f) => [...fs.readFileSync(new URL(f, dir), 'utf8').matchAll(/\bfail\('([A-Z][A-Z0-9_]*)'/g)].map((m) => m[1])));
  assert.ok(raised.size >= 12, [...raised].join(' '));
  for (const code of raised) assert.ok(Object.hasOwn(ERROR_TEXTS, code), code);
  const exits = Object.fromEntries([...raised].map((code) => [code, new ToolError(code).exitCode]));
  // node P51: WALLET_BUSY, a transaction of the wallet not mined yet, is the tool's "still pending", as for appeal
  assert.deepEqual(Object.entries(exits).filter(([, exit]) => exit !== 1).sort(), [['NEEDS_ACKNOWLEDGEMENT', 3], ['NOTHING_TO_SEND_AGAIN', 2], ['USAGE', 2], ['WALLET_BUSY', 4]]);
});

test('the README\'s tool section describes the maker\'s verbs and the listing folder', () => {
  const readme = fs.readFileSync(new URL('../../README.md', import.meta.url), 'utf8');
  const start = readme.indexOf('\n## The hunter tool\n');
  const section = readme.slice(start, readme.indexOf('\n## ', start + 1));
  for (const line of ['verdikta-attest maker keygen ./listing', 'verdikta-attest maker request ./listing --yes --wait', 'verdikta-attest maker open ./listing --yes', 'verdikta-attest maker status ./listing', 'verdikta-attest maker renew ./listing --expect-paid-until <fundedUntil> --yes', 'verdikta-attest maker top-up ./listing --amount-wei <wei> --nth <n> --yes', 'verdikta-attest maker hold ./listing --yes', 'verdikta-attest maker roll-forward ./listing --successor ./fixed --yes', 'verdikta-attest maker close ./listing --yes', 'verdikta-attest maker withdraw ./listing --yes', 'verdikta-attest maker read ./listing --claim <id> --gateway <url>', 'verdikta-attest maker flag ./listing --claim <id> --yes', 'verdikta-attest maker release ./listing --claim <id> --expect-head <id> --yes', 'verdikta-attest maker dispute ./listing --claim <id> --statement s.txt --max-fee-wei <fee> --yes']) assert.ok(section.includes(line), line);
  assert.ok(section.includes('verdikta-attest maker due ./listings'), 'maker due');
  for (const said of ['CLAIM_NOT_ON_LISTING', 'WRONG_KEY', 'FLAG_NOT_FOUND_BAD', 'KEEPER_NOT_DRIVING', 'PIN_MISMATCH', 'dispute:<claimId>', 'claim-<id>-read.json']) assert.ok(section.replace(/\s+/g, ' ').includes(said), said);
  for (const said of ['renew:<listingId>:<fundedUntil>', 'top-up:<listingId>:<n>', 'TERMS_CHANGED', 'WALLET_BUSY', 'BAD_SUCCESSOR', 'NOT_LISTED']) assert.ok(section.replace(/\s+/g, ' ').includes(said), said);
  for (const said of ['payments.json', 'WALLET_NOT_FINAL', 'FINALIZED_UNAVAILABLE', 'LIST_MISMATCH', 'finalized block']) assert.ok(section.replace(/\s+/g, ' ').includes(said), said);
  const flat = section.replace(/\s+/g, ' ');
  for (const said of ['.verdikta-listing/', 'disclosure-key.txt', 'code_review.json', 'known_issues.json', 'allowlist.json', 'deployment_proof.json', 'jury_class.json', 'RESPONSE_MAX_BYTES', 'STATE_INVALID', 'VERDIKTA_SITE_URL', '/api/status', 'listMatches', 'listDiffers']) assert.ok(flat.includes(said), said);
  assert.match(flat, /Back that folder up: the private half of the disclosure key is in it and nowhere else/);
});

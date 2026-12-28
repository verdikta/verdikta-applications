// Node P52: a maker's claim verbs, on a listing folder whose listing is open: read a disclosed proof, flag a bad one,
// release a claim, dispute a valid verdict. The read is the site's check page's, in its order, and leaves the proof in
// the folder's own private folder alone, printing none of it. A flag, a release and a dispute are each sent once, and
// done only once final; a dispute is a payment on the send-once rule, and pins its statement only when it is about to
// pay.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { MAKER_STEPS, createMaker } from '../src/index.js';
import { createPinner } from '../src/ipfs.js';
import { LEDGER_FILE } from '../src/sendOnce.js';
import { claimFile, recipientsOf } from '../src/maker/claims.js';
import { zipStored } from '@verdikta/stake-attestation-shared/zip';
import { ethers } from 'ethers';
import { closeRpc, runCli } from './helpers/cli.js';
import { startListingApi } from './helpers/listingApi.js';
import { KEY_FILE, finality, makeListingDir, makerEnv, makerOf, makerWallet, recordingSigner, stateFile } from './helpers/maker.js';
import { JUSTIFICATION_CID, POC_MARKER, REPORT, REPORT_MARKER, codeReview, makeClaimDir, makeWorld, tmpDir, vectorOf } from './helpers/world.js';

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

/** Windows a flag and a release need: a day to fix, its first hours to flag in. */
const WINDOWS = { fixWindowDays: 1, disclosureGraceHours: 12 };
const m = (options = {}) => makerOf(w, api, { pollMs: 1, gateway: w.ipfs.url, ...options });
const sha = (b) => `0x${crypto.createHash('sha256').update(b).digest('hex')}`;
const notices = () => {
  const said = [];
  return { said, onNotice: (t) => said.push(t), text: () => said.join('\n') };
};
const eventsOf = async (name, claimId) => (await w.provider.getLogs({ address: w.address, fromBlock: 0, toBlock: 'latest' }))
  .map((l) => w.sa.interface.parseLog(l)).filter((e) => e?.name === name && e.args.claimId === BigInt(claimId));
const ledgerOf = (dir) => (fs.existsSync(stateFile(dir, LEDGER_FILE)) ? JSON.parse(fs.readFileSync(stateFile(dir, LEDGER_FILE), 'utf8')).records : []);
/** Every file under a folder, by path, with its bytes. */
const tree = (dir) => Object.fromEntries(fs.readdirSync(dir, { recursive: true }).filter((f) => fs.statSync(path.join(dir, f)).isFile()).sort().map((f) => [f, fs.readFileSync(path.join(dir, f), 'utf8')]));

/** A folder whose listing is open, with the draft's `stake` over the defaults. */
async function openDir(stake = {}) {
  api.reset();
  const dir = await makeListingDir(w, { draft: { stake } });
  assert.equal((await m().request({ listingDir: dir, acknowledge: true, wait: true })).status, 'ready');
  api.reset();
  const r = await m().open({ listingDir: dir, acknowledge: true });
  assert.equal(r.status, 'opened');
  return { dir, id: r.listingId };
}

/** A hunter's claim made with the hunter's tool: committed, pinned and disclosed. */
async function hunterClaim(id, n = 1) {
  const dir = makeClaimDir({ report: `${REPORT}\nFinding ${n} on listing ${id}.\n` });
  const { claimId } = await w.hunter().commit({ claimDir: dir, listingId: id, acknowledge: true });
  return { claimDir: dir, claimId };
}

/** A claim of the hunter's wallet with what the test commits to and discloses: any bytes, any hashes. */
async function rawClaim(id, { disclosed, ciphertextSha256 = sha(disclosed), archiveHash = sha(Buffer.from('archive')) }) {
  const sa = w.sa.connect(w.hunterWallet);
  const rc = await (await sa.commit(id, archiveHash, ciphertextSha256, { value: await w.sa.commitPrice(id) })).wait();
  const claimId = rc.logs.map((x) => w.sa.interface.parseLog(x)).find((e) => e?.name === 'Committed').args.claimId;
  await (await sa.disclose(claimId, w.ipfs.put(disclosed))).wait();
  return claimId;
}

/** A claim of the hunter's tool, revealed and judged `outcome`: inside its dispute window. */
async function judged(id, outcome) {
  const { claimDir, claimId } = await hunterClaim(id);
  await w.hunter().reveal({ claimDir, acknowledge: true });
  await (await w.scriptResult((await w.sa.getClaim(claimId)).requestId, vectorOf(outcome), JUSTIFICATION_CID)).wait();
  await (await w.sa.finalize(claimId)).wait();
  return claimId;
}

test('read: a match leaves the archive and its members in the folder\'s own private folder, prints none of the proof, and writes nothing elsewhere', async () => {
  const { dir, id } = await openDir();
  const { claimId } = await hunterClaim(id);
  const outside = Object.keys(tree(dir)).filter((f) => !f.startsWith('.verdikta-listing'));
  const r = await m({ signer: undefined }).read({ listingDir: dir, claimId });
  assert.equal(r.verdict, 'match');
  assert.equal(r.recipients, 1);
  assert.deepEqual(r.files.map((f) => f.name), [claimFile(claimId, 'archive.zip'), ...['finding.json', 'report.md', 'poc.patch'].map((n) => claimFile(claimId, n))]);
  for (const f of r.files) {
    assert.equal(fs.statSync(f.path).mode & 0o777, 0o600, f.name);
    assert.equal(path.dirname(f.path), path.join(dir, '.verdikta-listing'));
  }
  assert.ok(fs.readFileSync(stateFile(dir, claimFile(claimId, 'report.md')), 'utf8').includes(REPORT_MARKER), 'the report, decrypted, in the folder');
  assert.deepEqual(Object.keys(tree(dir)).filter((f) => !f.startsWith('.verdikta-listing')), outside, 'nothing written outside the tool\'s folder');
  assert.equal(JSON.parse(fs.readFileSync(stateFile(dir, claimFile(claimId, 'read.json')), 'utf8')).verdict, 'match');
  // the CLI: exit 0, the paths and sizes, and no byte of the proof on either stream
  const cli = await runCli(w, ['maker', 'read', dir, '--claim', String(claimId), '--gateway', w.ipfs.url], { extra: { VERDIKTA_WALLET_KEY: '' } });
  assert.equal(cli.code, 0, cli.stderr);
  assert.match(cli.stdout, /the disclosure matches/);
  assert.match(cli.stdout, new RegExp(`claim-${claimId}-report\\.md \\(\\d+ bytes\\)`));
  for (const marker of [REPORT_MARKER, POC_MARKER]) assert.doesNotMatch(`${cli.stdout}${cli.stderr}`, new RegExp(marker));
  const json = await runCli(w, ['maker', 'read', dir, '--claim', String(claimId), '--gateway', w.ipfs.url, '--json'], { extra: { VERDIKTA_WALLET_KEY: '' } });
  for (const marker of [REPORT_MARKER, POC_MARKER]) assert.doesNotMatch(`${json.stdout}${json.stderr}`, new RegExp(marker));
  assert.equal(JSON.parse(json.stdout).verdict, 'match');
});

test('read: each step of the check page\'s that fails is said by name, the read saved for flag, and the CLI ends with exit 1', async () => {
  const { dir, id } = await openDir(WINDOWS);
  const recipient = codeReview.disclosureRecipient(fs.readFileSync(stateFile(dir, KEY_FILE), 'utf8').match(/AGE-SECRET-KEY-1[0-9A-Z]+/)[0]);
  const sealed = (plain) => Buffer.from(codeReview.encryptForDisclosure(new Uint8Array(plain), recipient, codeReview.generateDisclosureSecrets()));
  const zip = Buffer.from('an archive, as bytes');
  const cases = [
    ['ciphertext', 'CIPHERTEXT_HASH_DIFFERS', { disclosed: Buffer.from('some bytes'), ciphertextSha256: sha(Buffer.from('other bytes')) }],
    ['binary', 'NOT_BINARY_AGE', { disclosed: Buffer.from('-----BEGIN AGE ENCRYPTED FILE-----\nYWdl\n-----END AGE ENCRYPTED FILE-----\n') }],
    ['decrypt', null, { disclosed: Buffer.from('age-encryption.org/v1\n-> X25519 aaaa\nbbbb\n--- cccc\nnot a payload') }],
    ['plaintext', 'ARCHIVE_HASH_DIFFERS', { disclosed: sealed(zip), archiveHash: sha(Buffer.from('another archive')) }],
  ];
  for (const [failedAt, reason, claim] of cases) {
    const claimId = await rawClaim(id, claim);
    const r = await m().read({ listingDir: dir, claimId });
    assert.deepEqual([r.verdict, r.failedAt], ['bad', failedAt], failedAt);
    if (reason) assert.equal(r.reason, reason, failedAt);
    assert.deepEqual(r.files, [], `${failedAt}: nothing decrypted is kept`);
    assert.equal(JSON.parse(fs.readFileSync(stateFile(dir, claimFile(claimId, 'read.json')), 'utf8')).verdict, 'bad');
  }
  // the one that decrypts and matches, sealed the same way: the cases above fail where they say
  const good = await rawClaim(id, { disclosed: sealed(zip), archiveHash: sha(zip) });
  const r = await m().read({ listingDir: dir, claimId: good });
  assert.deepEqual([r.verdict, r.reason], ['match', 'ARCHIVE_UNREADABLE'], 'it decrypts; its bytes are no ZIP');
  // unavailable: no gateway delivers it
  const gone = await rawClaim(id, { disclosed: Buffer.from('pinned, then dropped') });
  w.ipfs.drop((await w.sa.getClaim(gone)).ciphertextCid);
  assert.deepEqual([(await m().read({ listingDir: dir, claimId: gone })).verdict, (await m().read({ listingDir: dir, claimId: gone })).failedAt], ['unavailable', 'fetch']);
  const cli = await runCli(w, ['maker', 'read', dir, '--claim', String(gone), '--gateway', w.ipfs.url], { extra: { VERDIKTA_WALLET_KEY: '' } });
  assert.equal(cli.code, 1, cli.stderr);
  assert.match(cli.stdout, new RegExp(`maker flag \\S+ --claim ${gone} --yes flags it, before `));
});

test('read: a folder whose key is not the listing\'s fetches nothing; a claim on another listing, and one not disclosed, are refused', async () => {
  const { dir, id } = await openDir();
  const { claimId } = await hunterClaim(id);
  const reads = w.ipfs.reads.length;
  const keyFile = stateFile(dir, KEY_FILE);
  const kept = fs.readFileSync(keyFile);
  fs.writeFileSync(keyFile, `${codeReview.generateDisclosureKeyPair().identity}\n`);
  try {
    await assert.rejects(m().read({ listingDir: dir, claimId }), (e) => e.code === 'WRONG_KEY');
  } finally {
    fs.writeFileSync(keyFile, kept);
  }
  assert.equal(w.ipfs.reads.length, reads, 'nothing fetched');
  const other = await openDir();
  const { claimId: elsewhere } = await hunterClaim(other.id);
  await assert.rejects(m().read({ listingDir: dir, claimId: elsewhere }), (e) => e.code === 'CLAIM_NOT_ON_LISTING');
  const sa = w.sa.connect(w.hunterWallet);
  await (await sa.commit(id, sha(Buffer.from('a')), sha(Buffer.from('b')), { value: await w.sa.commitPrice(id) })).wait();
  await assert.rejects(m().read({ listingDir: dir, claimId: await w.sa.claimCount() }), (e) => e.code === 'CLAIM_NOT_DISCLOSED');
});

test('recipientsOf counts the stanzas of an age header: the lines before "---" that begin "-> "', () => {
  assert.equal(recipientsOf(Buffer.from('age-encryption.org/v1\n-> X25519 a\nb\n--- c\npayload')), 1);
  assert.equal(recipientsOf(Buffer.from('age-encryption.org/v1\n-> X25519 a\nb\n-> X25519 c\nd\n--- e\n-> not a stanza')), 2);
});

test('flag: only a disclosure this folder\'s read found bad or unavailable, inside the grace; once, done once final, and a run again sends nothing', async () => {
  const { dir, id } = await openDir(WINDOWS);
  const { claimId: good } = await hunterClaim(id);
  await assert.rejects(m().flag({ listingDir: dir, claimId: good, acknowledge: true }), (e) => e.code === 'FLAG_NOT_FOUND_BAD' && /no read/.test(e.message));
  await m().read({ listingDir: dir, claimId: good });
  await assert.rejects(m().flag({ listingDir: dir, claimId: good, acknowledge: true }), (e) => e.code === 'FLAG_NOT_FOUND_BAD' && /found it match/.test(e.message));
  const bad = await rawClaim(id, { disclosed: Buffer.from('not age at all') });
  assert.equal((await m().read({ listingDir: dir, claimId: bad })).verdict, 'bad');
  const n = notices();
  const signer = recordingSigner(w);
  await assert.rejects(m({ signer, onNotice: n.onNotice }).flag({ listingDir: dir, claimId: bad }), (e) => e.code === 'NEEDS_ACKNOWLEDGEMENT');
  assert.ok(n.text().includes(`flagBadDisclosure(${bad}) puts on the record`));
  assert.deepEqual(signer.signed.transactions, []);
  // a stop after the signature, before the send: a run again sends one flag
  assert.deepEqual(MAKER_STEPS.flag, ['flag:signed', 'flag:sent']);
  await assert.rejects(m({ onStep: (s) => { if (s === 'flag:signed') throw new Error('stop'); } }).flag({ listingDir: dir, claimId: bad, acknowledge: true }), /stop/);
  const r = await m().flag({ listingDir: dir, claimId: bad, acknowledge: true });
  assert.equal(r.status, 'flagged');
  assert.equal((await w.sa.getClaim(bad)).flaggedBadDisclosure, true);
  const again = await m({ signer }).flag({ listingDir: dir, claimId: bad, acknowledge: true });
  assert.deepEqual([again.status, again.tx], ['flagged', null]);
  assert.deepEqual(signer.signed.transactions, []);
  assert.equal((await eventsOf('Flagged', bad)).length, 1);
  // past the grace
  const late = await rawClaim(id, { disclosed: Buffer.from('also not age') });
  await m().read({ listingDir: dir, claimId: late });
  await w.increase(12n * 3600n + 1n);
  await assert.rejects(m().flag({ listingDir: dir, claimId: late, acknowledge: true }), (e) => e.code === 'GRACE_OVER');
});

test('release: the head its terms gave is named, a moved one refused; once, inside the fix window, and a run again sends nothing', async () => {
  const { dir, id } = await openDir(WINDOWS);
  const { claimId: first } = await hunterClaim(id, 1);
  const { claimId: second } = await hunterClaim(id, 2);
  const n = notices();
  await assert.rejects(m({ onNotice: n.onNotice }).release({ listingDir: dir, claimId: second, acknowledge: true }), (e) => e.code === 'NEEDS_ACKNOWLEDGEMENT' && /--expect-head/.test(e.message));
  assert.ok(n.text().includes(`Claim ${first} heads the listing's queue`));
  assert.ok(n.text().includes(`With --expect-head ${first} and --yes`));
  const signer = recordingSigner(w);
  await assert.rejects(m({ signer }).release({ listingDir: dir, claimId: second, expectHead: second, acknowledge: true }), (e) => e.code === 'TERMS_CHANGED');
  assert.deepEqual(signer.signed.transactions, []);
  await assert.rejects(m({ onStep: (s) => { if (s === 'release:sent') throw new Error('stop'); } }).release({ listingDir: dir, claimId: second, expectHead: first, acknowledge: true }), /stop/);
  const r = await m({ signer }).release({ listingDir: dir, claimId: second, expectHead: first, acknowledge: true });
  assert.deepEqual([r.status, r.tx], ['released', null], 'the stopped run\'s release was mined: nothing sent again');
  assert.deepEqual(signer.signed.transactions, []);
  assert.equal((await w.sa.getClaim(second)).released, true);
  assert.equal((await eventsOf('Released', second)).length, 1);
  // the first one's window, once over, takes no release
  await w.increase(86400n + 1n);
  await assert.rejects(m().release({ listingDir: dir, claimId: first, expectHead: first, acknowledge: true }), (e) => e.code === 'NOT_IN_FIX_WINDOW');
});

test('dispute: the fee bound, the keeper and the statement are checked before anything is pinned; the CID against its bytes; one payment, done once final', async () => {
  const { dir, id } = await openDir();
  const claimId = await judged(id, 'HIGH');
  const file = path.join(tmpDir('sa-statement-'), 'statement.txt');
  fs.writeFileSync(file, 'The finding is a known issue: see known_issues.json, the first entry.\n');
  const statement = fs.readFileSync(file);
  const fee = await w.sa.disputeFee(id);
  const pins = () => api.posts(`/api/claims/${claimId}/dispute-statement`).length;
  const n = notices();
  const signer = recordingSigner(w);
  await assert.rejects(m({ signer, onNotice: n.onNotice }).dispute({ listingDir: dir, claimId, statement, acknowledge: true }), (e) => e.code === 'NEEDS_ACKNOWLEDGEMENT' && /--max-fee-wei/.test(e.message));
  assert.ok(n.text().includes(`With --max-fee-wei ${fee} (or more) and --yes`));
  await assert.rejects(m({ signer }).dispute({ listingDir: dir, claimId, statement, maxFeeWei: fee - 1n, acknowledge: true }), (e) => e.code === 'FEE_ABOVE_AGREED');
  api.status = { ...api.status, keeper: { enabled: true, rounds: false, error: null } };
  await assert.rejects(m({ signer }).dispute({ listingDir: dir, claimId, statement, maxFeeWei: fee, acknowledge: true }), (e) => e.code === 'KEEPER_NOT_DRIVING');
  api.reset();
  api.alterPin = () => 'bafkreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  await assert.rejects(m({ signer }).dispute({ listingDir: dir, claimId, statement, maxFeeWei: fee, acknowledge: true }), (e) => e.code === 'PIN_MISMATCH');
  assert.deepEqual(signer.signed.transactions, [], 'nothing signed but the sign-in');
  assert.equal(signer.signed.messages.length, 1);
  assert.deepEqual(ledgerOf(dir).filter((x) => x.key.startsWith('dispute:')), []);
  api.reset();
  // a stop after the pin, after the signature, after the send: one dispute
  for (const step of ['dispute:pinned', 'dispute:signed']) {
    await assert.rejects(m({ onStep: (s) => { if (s === step) throw new Error('stop'); } }).dispute({ listingDir: dir, claimId, statement, maxFeeWei: fee, acknowledge: true }), /stop/, step);
  }
  const r = await m().dispute({ listingDir: dir, claimId, statement, maxFeeWei: fee, acknowledge: true });
  assert.equal(r.status, 'disputed');
  assert.equal(r.feeWei, fee);
  assert.equal(r.statementCid, (await eventsOf('Disputed', claimId))[0].args.statementCid);
  assert.equal(pins(), 1, 'pinned once: the saved pin is used again');
  const again = await m({ signer }).dispute({ listingDir: dir, claimId, statement, maxFeeWei: fee, acknowledge: true });
  assert.equal(again.tx, r.tx);
  assert.deepEqual(signer.signed.transactions, []);
  assert.equal((await eventsOf('Disputed', claimId)).length, 1);
  assert.deepEqual(ledgerOf(dir).filter((x) => x.key === `dispute:${claimId}`).map((x) => x.fate.kind), ['mined']);
  assert.equal(fs.readFileSync(stateFile(dir, claimFile(claimId, 'statement.txt')), 'utf8'), statement.toString('utf8'));
});

test('dispute --own-keeper (2026-12-28): the site is not asked at all; the statement is pinned with the tool\'s own pin target and read back; the round goes on by calls anyone may send', async () => {
  const { dir, id } = await openDir();
  const claimId = await judged(id, 'HIGH');
  const statement = Buffer.from('The finding is a known issue: see known_issues.json, the first entry. Sent with no site.\n');
  const fee = await w.sa.disputeFee(id);
  const pinner = createPinner({ backend: 'kubo', url: w.ipfs.url });
  // a site whose keeper is off, and a site that is not there, change nothing: neither is asked
  api.reset();
  api.status = { ...api.status, keeper: { enabled: false, rounds: false, error: null } };
  const own = (options = {}) => createMaker({ provider: w.provider, signer: makerWallet(w), contract: w.address, pollMs: 1, gateway: w.ipfs.url, pinner, onNotice: () => {}, ...options });
  // it needs the pin target and the gateway, and says so before anything else
  await assert.rejects(own({ pinner: null }).dispute({ listingDir: dir, claimId, statement, maxFeeWei: fee, ownKeeper: true, acknowledge: true }), (e) => e.code === 'USAGE' && /VERDIKTA_PIN_BACKEND/.test(e.message));
  await assert.rejects(own({ gateway: null }).dispute({ listingDir: dir, claimId, statement, maxFeeWei: fee, ownKeeper: true, acknowledge: true }), (e) => e.code === 'USAGE' && /VERDIKTA_IPFS_GATEWAY/.test(e.message));
  // the terms say whose the round's steps are, and nothing is pinned or paid without the fee bound
  const n = notices();
  await assert.rejects(own({ onNotice: n.onNotice }).dispute({ listingDir: dir, claimId, statement, ownKeeper: true, acknowledge: true }), (e) => e.code === 'NEEDS_ACKNOWLEDGEMENT');
  assert.match(n.text(), /The site's keeper is not asked \(--own-keeper\)/);
  assert.match(n.text(), /pinned with this tool's pin target/);
  assert.equal((await eventsOf('Disputed', claimId)).length, 0);
  // the command line: --site with it is a usage error, and so is no pin target; its terms come without the site
  const file = path.join(tmpDir('sa-statement-'), 'statement.txt');
  fs.writeFileSync(file, statement);
  const line = ['maker', 'dispute', dir, '--claim', String(claimId), '--statement', file, '--own-keeper'];
  const both = await runCli(w, [...line, '--site', api.url], { extra: makerEnv(w, api) });
  assert.equal(both.code, 2, both.stderr);
  assert.match(both.stderr, /--site or --own-keeper, not both/);
  const noPin = await runCli(w, [...line, '--gateway', w.ipfs.url], { extra: { ...makerEnv(w, api), VERDIKTA_PIN_BACKEND: '' } });
  assert.equal(noPin.code, 2, noPin.stderr);
  assert.match(noPin.stderr, /needs a pin target/);
  const terms = await runCli(w, [...line, '--gateway', w.ipfs.url], { extra: { ...makerEnv(w, api), VERDIKTA_SITE_URL: 'http://127.0.0.1:9', VERDIKTA_PIN_BACKEND: 'kubo', VERDIKTA_PIN_URL: w.ipfs.url } });
  assert.match(terms.stdout + terms.stderr, /The site's keeper is not asked \(--own-keeper\)/);
  assert.match(terms.stdout + terms.stderr, new RegExp(`With --max-fee-wei ${fee} \\(or more\\) and --yes`));
  assert.equal((await eventsOf('Disputed', claimId)).length, 0);
  assert.deepEqual(api.calls, [], 'the site was asked nothing');
  // a pin target that answers another CID is refused before anything is paid
  const lying = { backend: 'kubo', pin: async () => 'bafkreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' };
  await assert.rejects(own({ pinner: lying }).dispute({ listingDir: dir, claimId, statement, maxFeeWei: fee, ownKeeper: true, acknowledge: true }), (e) => e.code === 'PIN_CID_MISMATCH');
  assert.deepEqual(ledgerOf(dir).filter((x) => x.key.startsWith('dispute:')), []);

  const r = await own().dispute({ listingDir: dir, claimId, statement, maxFeeWei: fee, ownKeeper: true, acknowledge: true });
  assert.equal(r.status, 'disputed');
  assert.equal(r.feeWei, fee);
  const [event] = await eventsOf('Disputed', claimId);
  assert.equal(event.args.statementCid, r.statementCid);
  // the statement is what the gateway serves under that CID
  const served = await fetch(`${w.ipfs.url}/ipfs/${r.statementCid}`);
  assert.equal(Buffer.from(await served.arrayBuffer()).toString('utf8'), statement.toString('utf8'));
  assert.deepEqual(api.calls, [], 'the site was asked nothing');
  // once more: the same dispute, nothing pinned or paid again
  const again = await own().dispute({ listingDir: dir, claimId, statement, maxFeeWei: fee, ownKeeper: true, acknowledge: true });
  assert.equal(again.tx, r.tx);
  assert.equal((await eventsOf('Disputed', claimId)).length, 1);
  assert.deepEqual(api.calls, []);

  // the dispute panel's round goes on with no keeper of the site's: its draw, its result, and a finalize anyone sends
  const c = await w.sa.getClaim(claimId);
  assert.notEqual(c.disputeRequestId, ethers.ZeroHash);
  await (await w.scriptResult(c.disputeRequestId, vectorOf('INVALID'), JUSTIFICATION_CID)).wait();
  await (await w.sa.finalize(claimId)).wait();
  assert.notEqual(Number((await w.sa.getClaim(claimId)).dispute), 0);
  api.reset();
});

test('dispute: a claim not judged valid, and a statement that is blank, too long or not text, are refused with nothing pinned', async () => {
  const { dir, id } = await openDir();
  const invalid = await judged(id, 'INVALID');
  await assert.rejects(m().dispute({ listingDir: dir, claimId: invalid, statement: Buffer.from('no'), maxFeeWei: 10n ** 18n, acknowledge: true }), (e) => e.code === 'NOT_DISPUTABLE');
  assert.equal(api.posts(`/api/claims/${invalid}/dispute-statement/challenge`).length, 0);
  const folder = tmpDir('sa-statement-');
  for (const [name, bytes] of [['blank', Buffer.from('   \n')], ['long', Buffer.alloc(4097, 0x61)], ['binary', Buffer.from([0xff, 0xfe, 0x00])]]) {
    const file = path.join(folder, name);
    fs.writeFileSync(file, bytes);
    const cli = await runCli(w, ['maker', 'dispute', folder, '--claim', '1', '--statement', file], { extra: makerEnv(w, api) });
    assert.equal(cli.code, 1, name);
    assert.match(cli.stderr, /STATEMENT_INVALID/, name);
  }
});

test('the CLI: the claim verbs need --claim, and a malformed value is a usage error', async () => {
  const { dir } = await openDir();
  const env = { extra: makerEnv(w, api) };
  for (const bad of [['read'], ['flag', '--yes'], ['release', '--claim', '0'], ['release', '--claim', '1', '--expect-head', 'x'], ['dispute', '--claim', '1'], ['dispute', '--claim', '1', '--statement', 'x', '--max-fee-wei', '0'], ['flag', '--claim', '1', '--statement', 'x'], ['read', '--claim', '1', '--yes']]) {
    const r = await runCli(w, ['maker', bad[0], dir, ...bad.slice(1)], env);
    assert.equal(r.code, 2, bad.join(' '));
  }
});

/** A statement file of its own. */
function statementFile(text = 'The finding is a known issue: see known_issues.json, the first entry.\n') {
  const file = path.join(tmpDir('sa-statement-'), 'statement.txt');
  fs.writeFileSync(file, text);
  return file;
}

test('R1-F1: a saved dispute goes out again only within the command\'s fee bound and while the keeper drives rounds', async () => {
  const { dir, id } = await openDir();
  const claimId = await judged(id, 'HIGH');
  const statement = fs.readFileSync(statementFile());
  const fee = await w.sa.disputeFee(id);
  await assert.rejects(m({ onStep: (s) => { if (s === 'dispute:signed') throw new Error('stop'); } }).dispute({ listingDir: dir, claimId, statement, maxFeeWei: fee, acknowledge: true }), /stop/);
  const saved = ledgerOf(dir).find((x) => x.key === `dispute:${claimId}`);
  await assert.rejects(m().dispute({ listingDir: dir, claimId, statement, maxFeeWei: fee - 1n, acknowledge: true }), (e) => e.code === 'FEE_ABOVE_AGREED' && e.message.includes(saved.hash));
  api.status = { ...api.status, keeper: { enabled: true, rounds: true, error: 'KEEPER_STUCK' } };
  await assert.rejects(m().dispute({ listingDir: dir, claimId, statement, maxFeeWei: fee, acknowledge: true }), (e) => e.code === 'KEEPER_NOT_DRIVING');
  api.reset();
  assert.equal(await w.provider.getTransactionReceipt(saved.hash), null, 'not sent');
  const r = await m().dispute({ listingDir: dir, claimId, statement, maxFeeWei: fee, acknowledge: true });
  assert.equal(r.tx, saved.hash, 'its own bytes, once allowed');
});

test('R1-F2: a statement that holds a disclosure key\'s private half or the wallet\'s key is refused, and nothing is pinned', async () => {
  const { dir, id } = await openDir();
  const claimId = await judged(id, 'HIGH');
  const pins = () => api.posts(`/api/claims/${claimId}/dispute-statement`).length + api.posts(`/api/claims/${claimId}/dispute-statement/challenge`).length;
  const identity = codeReview.generateDisclosureKeyPair().identity;
  const wallet = makerWallet(w).privateKey;
  for (const text of [`My key, for the record: ${identity}\n`, `see ${identity.toLowerCase()}\n`, `oops ${wallet.slice(2)}\n`]) {
    await assert.rejects(m().dispute({ listingDir: dir, claimId, statement: Buffer.from(text), maxFeeWei: 10n ** 18n, acknowledge: true }), (e) => e.code === 'STATEMENT_HOLDS_SECRET');
  }
  // the folder's own key file named as the statement, through the CLI
  const cli = await runCli(w, ['maker', 'dispute', dir, '--claim', String(claimId), '--statement', stateFile(dir, KEY_FILE), '--max-fee-wei', '1000000000000000000', '--yes'], { extra: makerEnv(w, api) });
  assert.equal(cli.code, 1, cli.stderr);
  assert.match(cli.stderr, /STATEMENT_HOLDS_SECRET/);
  assert.equal(pins(), 0);
});

test('R1-F3: a waiting top-up whose split changes before its block is final signs nothing for the split it did not say', async () => {
  const { dir, id } = await openDir();
  const { provider, ctl } = finality(w);
  await ctl.freeze();
  await (await w.sa.connect(w.maker).fund(id, 0n, { value: 5n })).wait(); // above the finalized block
  let caught = false;
  const sleep = async () => { if (!caught) { caught = true; ctl.number = null; } };
  const signer = recordingSigner(w);
  await assert.rejects(m({ provider, sleep, signer }).topUp({ listingDir: dir, amountWei: 3n, nth: 1, acknowledge: true, wait: true, maxWaitMs: 5000 }), (e) => e.code === 'TERMS_CHANGED' && /escrow, debt or state/.test(e.message));
  assert.equal(caught, true);
  assert.deepEqual(signer.signed.transactions, []);
});

test('R1-F4 and R1-F5: a dispute window that ends during the pin signs nothing; time to wait that runs out before the pin pins nothing', async () => {
  const { dir, id } = await openDir();
  const claimId = await judged(id, 'HIGH');
  const statement = fs.readFileSync(statementFile());
  const fee = await w.sa.disputeFee(id);
  const { disputeWindow } = await w.sa.getListing(id);
  api.afterPin = async () => { await w.increase(disputeWindow); };
  const signer = recordingSigner(w);
  const n = notices();
  await assert.rejects(m({ signer, onNotice: n.onNotice }).dispute({ listingDir: dir, claimId, statement, maxFeeWei: fee, acknowledge: true }), (e) => e.code === 'NOT_DISPUTABLE' && /Nothing was paid\./.test(e.message) && !/pinned/.test(e.message));
  assert.ok(n.text().includes('The statement is pinned through the site, and is public from now on'), 'the run says it was pinned');
  assert.deepEqual(signer.signed.transactions, []);
  api.reset();
  // the time: a dry run that takes it all, and the pin is not made
  const other = await openDir();
  const second = await judged(other.id, 'HIGH');
  const clock = { t: 0 };
  const selector = w.sa.interface.getFunction('dispute').selector;
  const request = async (call) => {
    if (call.method === 'eth_call' && String(call.params?.[0]?.data ?? '').startsWith(selector)) clock.t += 5000;
    return w.hre.network.provider.request(call);
  };
  const provider = new ethers.BrowserProvider({ request }, 31337, { cacheTimeout: -1, staticNetwork: true });
  const r = await m({ provider, now: () => clock.t }).dispute({ listingDir: other.dir, claimId: second, statement, maxFeeWei: fee, acknowledge: true, wait: true, maxWaitMs: 1000 });
  assert.equal(r.pending, true);
  assert.equal(api.posts(`/api/claims/${second}/dispute-statement`).length, 0, 'nothing pinned');
});

test('R1-F7: an archive one of whose members cannot be read leaves none of its members, only the archive', async () => {
  const { dir, id } = await openDir();
  const recipient = codeReview.disclosureRecipient(fs.readFileSync(stateFile(dir, KEY_FILE), 'utf8').match(/AGE-SECRET-KEY-1[0-9A-Z]+/)[0]);
  const zip = zipStored([{ name: 'finding.json', bytes: Buffer.from('{"version":1}') }, { name: 'report.md', bytes: Buffer.from('REPORT-BYTES-TO-SPOIL') }]);
  const spoiled = Buffer.from(zip);
  spoiled[spoiled.indexOf('REPORT-BYTES-TO-SPOIL')] ^= 0xff; // its CRC no longer matches
  const sealed = Buffer.from(codeReview.encryptForDisclosure(new Uint8Array(spoiled), recipient, codeReview.generateDisclosureSecrets()));
  const claimId = await rawClaim(id, { disclosed: sealed, archiveHash: sha(spoiled) });
  const r = await m().read({ listingDir: dir, claimId });
  assert.deepEqual([r.verdict, r.reason, r.files.map((f) => f.name)], ['match', 'ARCHIVE_UNREADABLE', [claimFile(claimId, 'archive.zip')]]);
  assert.equal(fs.existsSync(stateFile(dir, claimFile(claimId, 'finding.json'))), false);
});

test('R1-F8: the library holds a statement to the CLI\'s rule: blank, malformed UTF-8 or too long is refused, nothing pinned', async () => {
  const { dir, id } = await openDir();
  const claimId = await judged(id, 'HIGH');
  for (const bytes of [Buffer.from('  \n'), Buffer.from([0x68, 0x69, 0xff]), Buffer.alloc(4097, 0x61)]) {
    await assert.rejects(m().dispute({ listingDir: dir, claimId, statement: bytes, maxFeeWei: 10n ** 18n, acknowledge: true }), (e) => e.code === 'STATEMENT_INVALID');
  }
  assert.equal(api.posts(`/api/claims/${claimId}/dispute-statement/challenge`).length, 0);
});

test('R1-F5 (round 2) and R2-F2: a slow challenge signs in and pins nothing past the time given; a dispute mined and not yet final is followed whatever the keeper says now', async () => {
  const { dir, id } = await openDir();
  const claimId = await judged(id, 'HIGH');
  const statement = fs.readFileSync(statementFile());
  const fee = await w.sa.disputeFee(id);
  // the challenge takes the time: no sign-in, no pin
  // the run's clock is this machine's, moved on by the challenge: a sign-in's times are held to it
  let late = 0;
  const signer = recordingSigner(w);
  const slowSite = (url, init) => { if (String(url).endsWith('/dispute-statement/challenge')) late += 5000; return fetch(url, init); };
  const r = await m({ signer, now: () => Date.now() + late, fetch: slowSite }).dispute({ listingDir: dir, claimId, statement, maxFeeWei: fee, acknowledge: true, wait: true, maxWaitMs: 1000 });
  assert.equal(r.pending, true);
  assert.deepEqual(signer.signed.messages, [], 'no sign-in signed');
  assert.equal(api.posts(`/api/claims/${claimId}/dispute-statement`).length, 0, 'nothing pinned');
  // mined above the finalized block, then the keeper stops: the run again follows it, and sends nothing
  const { provider, ctl } = finality(w);
  await ctl.freeze();
  const first = await m({ provider }).dispute({ listingDir: dir, claimId, statement, maxFeeWei: fee, acknowledge: true });
  assert.equal(first.pending, true);
  api.status = { ...api.status, keeper: { enabled: false, rounds: true, error: 'KEEPER_OFF' } };
  const again = await m({ provider }).dispute({ listingDir: dir, claimId, statement, maxFeeWei: fee, acknowledge: true });
  assert.equal(again.pending, true);
  ctl.number = null;
  assert.equal((await m({ provider }).dispute({ listingDir: dir, claimId, statement, maxFeeWei: fee, acknowledge: true })).status, 'disputed');
  api.reset();
});

test('R3: a judgement not final yet is waited for; a status of another deployment is no keeper; a fee above the ceiling pins nothing', async () => {
  const { dir, id } = await openDir();
  const statement = fs.readFileSync(statementFile());
  const fee = await w.sa.disputeFee(id);
  // judged above the frozen finalized block: pending, not refused
  const { claimDir, claimId } = await hunterClaim(id);
  await w.hunter().reveal({ claimDir, acknowledge: true });
  await (await w.scriptResult((await w.sa.getClaim(claimId)).requestId, vectorOf('HIGH'), JUSTIFICATION_CID)).wait();
  const { provider, ctl } = finality(w);
  await ctl.freeze();
  await (await w.sa.finalize(claimId)).wait();
  const r = await m({ provider }).dispute({ listingDir: dir, claimId, statement, maxFeeWei: fee, acknowledge: true });
  assert.equal(r.pending, true);
  assert.match(r.waitingFor, /judgement, which the newest block has/);
  ctl.number = null;
  // the site's status names another contract after the pin: no keeper of this one's
  api.afterPin = async () => { api.status = { ...api.status, contract: ethers.Wallet.createRandom().address }; };
  const signer = recordingSigner(w);
  await assert.rejects(m({ signer }).dispute({ listingDir: dir, claimId, statement, maxFeeWei: fee, acknowledge: true }), (e) => e.code === 'KEEPER_NOT_DRIVING' && /OTHER_DEPLOYMENT/.test(e.message));
  assert.deepEqual(signer.signed.transactions, []);
  api.reset();
  // a network fee above the ceiling: refused before the statement is pinned
  const other = await openDir();
  const second = await judged(other.id, 'HIGH');
  await assert.rejects(m({ maxFeePerGasWei: 1n }).dispute({ listingDir: other.dir, claimId: second, statement, maxFeeWei: fee, acknowledge: true }), (e) => e.code === 'FEE_ABOVE_CEILING');
  assert.equal(api.posts(`/api/claims/${second}/dispute-statement/challenge`).length, 0, 'nothing pinned');
});

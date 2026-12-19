// Node P50, issue #255: `maker keygen`. A maker's disclosure key was shown once by the listing page and stored nowhere;
// an agent needs it in a file it finds again weeks later, and nowhere else. So the private half goes to one file, made
// for its owner alone and never replaced, and no output, error, JSON or other file of the folder ever holds it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { DISCLOSURE_KEY_NOTE, disclosureBytes32Of } from '@verdikta/stake-attestation-shared/disclosure-key';

import { run } from '../src/cli.js';
import { openWorkspace } from '../src/workspace.js';
import { KEY_FILE, STATE_DIR, identityIn, otherFiles, stateFile } from './helpers/maker.js';
import { codeReview, tmpDir } from './helpers/world.js';

/** The CLI in this process, with every environment variable it asked for. */
async function cli(argv) {
  let stdout = '';
  let stderr = '';
  const asked = [];
  const env = new Proxy({}, { get: (_t, name) => { asked.push(name); return undefined; } });
  const code = await run(argv, { stdout: { write: (s) => { stdout += s; } }, stderr: { write: (s) => { stderr += s; } } }, env);
  return { code, stdout, stderr, asked };
}
const mode = (p) => fs.statSync(p).mode & 0o777;

test('maker keygen makes the pair: the private half in a file only its owner reads, the public half printed in both forms, the private half printed nowhere', async () => {
  const dir = tmpDir('sa-listing-');
  const res = await cli(['maker', 'keygen', dir]);
  assert.equal(res.code, 0, res.stderr);
  assert.equal(mode(stateFile(dir, KEY_FILE)), 0o600);
  assert.equal(mode(path.join(dir, STATE_DIR)), 0o700);
  const identity = identityIn(dir);
  // the pair is common's: the public half printed is the one the private half in the file gives
  const recipient = codeReview.disclosureRecipient(identity);
  assert.ok(res.stdout.includes(recipient), 'the age recipient');
  assert.ok(res.stdout.includes(disclosureBytes32Of(recipient)), 'the bytes32 list() stores');
  assert.ok(res.stdout.includes(DISCLOSURE_KEY_NOTE), 'the site\'s sentence on the two forms');
  assert.match(res.stdout, /stake\.disclosureKey/, 'it says where the age form goes');
  assert.match(res.stdout, /back/i, 'and that the folder must be backed up');
  for (const out of [res.stdout, res.stderr]) {
    assert.ok(!out.includes(identity));
    assert.doesNotMatch(out, /AGE-SECRET-KEY/i);
  }
  assert.ok(!otherFiles(dir).includes(identity), 'no other file of the folder holds it');
  // the file is age-keygen's, so a proof encrypted to the public half opens with it
  const secrets = codeReview.generateDisclosureSecrets();
  const sealed = codeReview.encryptForDisclosure(new Uint8Array(Buffer.from('a proof')), recipient, secrets);
  assert.equal(Buffer.from(codeReview.decryptDisclosure(sealed, identity)).toString(), 'a proof');
  for (const name of ['VERDIKTA_WALLET_KEY', 'VERDIKTA_RPC_URL', 'VERDIKTA_CONTRACT', 'VERDIKTA_SITE_URL']) assert.ok(!res.asked.includes(name), `${name} is not read: a key needs no wallet, chain or site`);
});

test('maker keygen --json prints the public half and the file\'s path, and nothing of the private half', async () => {
  const dir = tmpDir('sa-listing-');
  const res = await cli(['maker', 'keygen', dir, '--json']);
  assert.equal(res.code, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  const recipient = codeReview.disclosureRecipient(identityIn(dir));
  assert.deepEqual(out, { listingDir: dir, keyFile: stateFile(dir, KEY_FILE), recipient, bytes32: disclosureBytes32Of(recipient) });
  assert.ok(!res.stdout.includes(identityIn(dir)));
});

test('maker keygen refuses to replace a key that is there, and never widens or repairs its file', async () => {
  const dir = tmpDir('sa-listing-');
  assert.equal((await cli(['maker', 'keygen', dir])).code, 0);
  const before = fs.readFileSync(stateFile(dir, KEY_FILE));
  const again = await cli(['maker', 'keygen', dir]);
  assert.equal(again.code, 1);
  assert.match(again.stderr, /^verdikta-attest: DISCLOSURE_KEY_EXISTS: /);
  assert.equal(again.stdout, '');
  // it says the public half of the key that is there, in both forms, so that nobody has to open the file for it
  const recipient = /^# public key: (age1[0-9a-z]+)$/m.exec(before.toString())[1];
  assert.ok(again.stderr.includes(recipient) && again.stderr.includes(disclosureBytes32Of(recipient)) && !again.stderr.includes(identityIn(dir)), again.stderr.replace(identityIn(dir), '…'));
  assert.ok(fs.readFileSync(stateFile(dir, KEY_FILE)).equals(before), 'the key is the one that was there');
  assert.equal(mode(stateFile(dir, KEY_FILE)), 0o600);
  // a key file someone else can read is refused as it is: its mode is left alone, and no second key is made
  fs.chmodSync(stateFile(dir, KEY_FILE), 0o644);
  const widened = await cli(['maker', 'keygen', dir]);
  assert.equal(widened.code, 1);
  assert.equal(mode(stateFile(dir, KEY_FILE)), 0o644, 'refused, not repaired');
  assert.ok(fs.readFileSync(stateFile(dir, KEY_FILE)).equals(before));
  assert.ok(!`${again.stderr}${widened.stderr}`.includes(identityIn(dir)));
  // the write itself never replaces a file: two runs that both found no key cannot each write one
  const ws = openWorkspace(tmpDir('sa-listing-'), STATE_DIR);
  await ws.withLock(async () => {
    ws.write(KEY_FILE, Buffer.from('first'), { exclusive: true });
    assert.throws(() => ws.write(KEY_FILE, Buffer.from('second'), { exclusive: true }), (e) => e.code === 'FILE_EXISTS');
    assert.equal(ws.read(KEY_FILE).toString(), 'first');
  });
});

test('maker without a verb, with an unknown one, or with a flag its verb does not take is a usage error', async () => {
  const dir = tmpDir('sa-listing-');
  for (const [argv, said] of [
    [['maker'], /maker needs a verb: keygen, request, open, status, renew, top-up, hold, roll-forward, close, withdraw, read, flag, release, dispute or due/],
    [['maker', 'frobnicate', dir], /maker needs a verb: keygen, request, open, status, renew, top-up, hold, roll-forward, close, withdraw, read, flag, release, dispute or due/],
    [['maker', 'status', dir, '--yes'], /maker status takes no --yes/],
    [['maker', 'hold', dir, '--expect-paid-until', '1'], /maker hold takes no --expect-paid-until/],
    [['maker', 'renew', dir, '--nth', '1'], /maker renew takes no --nth/],
    [['maker', 'read', dir, '--yes'], /maker read takes no --yes/],
    [['maker', 'due', dir, '--claim', '1'], /maker due takes no --claim/],
    [['maker', 'flag', dir, '--statement', 'x'], /maker flag takes no --statement/],
    [['maker', 'open', dir, '--site', 'http://127.0.0.1:1'], /maker open takes no --site/],
    [['maker', 'request', dir, '--escrow-wei', '1'], /maker request takes no --escrow-wei/],
    [['maker', 'keygen'], /maker keygen needs a listing folder/],
    [['maker', 'keygen', dir, '--yes'], /maker keygen takes no --yes/],
    [['maker', 'keygen', dir, '--site', 'http://127.0.0.1:1'], /maker keygen takes no --site/],
    [['maker', 'keygen', dir, 'more'], /too many arguments/],
  ]) {
    const res = await cli(argv);
    assert.equal(res.code, 2, argv.join(' '));
    assert.match(res.stderr, said, argv.join(' '));
    assert.equal(res.stdout, '');
  }
  assert.equal(fs.existsSync(path.join(dir, STATE_DIR)), false, 'no folder was made');
});

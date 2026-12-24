// Acceptance 2 and 6: commit (erratum E5) builds the archive, hashes it, draws fresh keys, encrypts to the
// listing archive's key, refusing when the on-chain copy differs, writes keys and ciphertext beside the
// archive (0600), sends commit with bond + the live maxTotalFee, and only after it is mined pins the
// ciphertext and discloses within the window. It refuses a listing the builder did not sign, and prints
// P9's warning and the §8.6 diligence text before any commit.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { LISTING_WARNING } from '@verdikta/stake-attestation-shared/listing-warning';

import { closeRpc, runCli, statePath } from './helpers/cli.js';
import { FINDING, buildArchives, codeReview, makeClaimDir, makeWorld, sha256, specFor, tmpDir } from './helpers/world.js';

let w;
before(async () => { w = await makeWorld(); });
after(async () => {
  await closeRpc(w);
  await w.close();
});

const notAClaim = async (dir) => assert.equal(fs.existsSync(path.join(dir, '.verdikta-claim', 'keys.json')), false, 'no keys were drawn');

test('the happy path: everything the chain holds is what the disk holds, and the maker can read it', async () => {
  const l = await w.listing();
  const dir = makeClaimDir();
  const price = await w.sa.commitPrice(l.listingId);
  const before_ = await w.provider.getBalance(w.address);
  const r = await w.hunter().commit({ claimDir: dir, listingId: l.listingId, acknowledge: true });
  assert.equal(r.stage, 'disclosed');
  const claim = await w.sa.getClaim(r.claimId);
  assert.equal(claim.hunter, w.hunterWallet.address);
  assert.equal(claim.listingId, l.listingId);
  const archive = fs.readFileSync(statePath(dir, 'archive.zip'));
  const ciphertext = fs.readFileSync(statePath(dir, 'ciphertext.age'));
  assert.equal(claim.archiveHash, sha256(archive));
  assert.equal(claim.ciphertextSha256, sha256(ciphertext));
  assert.equal(claim.ciphertextCid, r.ciphertextCid);
  assert.ok(claim.disclosedAt > 0n);
  assert.equal(claim.bondWei + claim.prepayWei, price, 'exactly bond + the live fee');
  assert.equal(await w.provider.getBalance(w.address) - before_, price);
  assert.equal(r.valueWei, price);
  // the stock tool's view: the disclosed bytes open with the maker's identity and hash to the commitment
  const opened = codeReview.decryptDisclosure(new Uint8Array(w.ipfs.store.get(claim.ciphertextCid)), l.identity);
  assert.equal(sha256(opened), claim.archiveHash);
  const keys = JSON.parse(fs.readFileSync(statePath(dir, 'keys.json'), 'utf8'));
  assert.deepEqual(codeReview.verifyDisclosure({ plaintext: new Uint8Array(archive), ciphertext: new Uint8Array(ciphertext), archiveSha256: claim.archiveHash, ciphertextSha256: claim.ciphertextSha256, contentKey: keys.contentKey, ephemeralKey: keys.ephemeralKey, disclosureKey: l.params.disclosureKey.replace('0x', '') ? l.recipient : '' }).ok, true);
  for (const f of ['archive.zip', 'keys.json', 'ciphertext.age', 'state.json']) {
    assert.equal(fs.statSync(statePath(dir, f)).mode & 0o777, 0o600, f);
  }
  assert.equal(fs.statSync(path.join(dir, '.verdikta-claim')).mode & 0o777, 0o700);
  assert.match(fs.readFileSync(path.join(dir, '.verdikta-claim', '.gitignore'), 'utf8'), /\*/);
});

test('the archive is the claim contract: manifest, primary, finding, report, patches; common and the EA\'s checks accept it', async () => {
  const { buildClaimArchive } = await import('../src/index.js');
  const { zipDirectory, readZipMember } = await import('@verdikta/stake-attestation-shared/zip-read');
  const report = `# ${'long '.repeat(3000)}`;
  const built = buildClaimArchive({ finding: Buffer.from(JSON.stringify(FINDING)), report: Buffer.from(report), pocPatch: Buffer.from('diff --git a/t b/t\n'), fixPatch: Buffer.from('fix') });
  const entries = zipDirectory(built);
  assert.deepEqual([...entries.keys()], ['manifest.json', 'primary_query.json', 'finding.json', 'report.md', 'poc.patch', 'fix.patch']);
  const primary = JSON.parse(readZipMember(built, entries.get('primary_query.json'), 1e6).toString());
  assert.ok(primary.query.length >= 10 && primary.query.length <= 10000, 'a query the bCID rule takes (common: 10 to 10,000 characters)');
  assert.equal(report.startsWith(primary.query), true, 'the query is the report text');
  assert.equal(readZipMember(built, entries.get('report.md'), 1e6).toString(), report);
  assert.ok(buildClaimArchive({ finding: Buffer.from('{}'), report: Buffer.from(report), pocPatch: Buffer.from('p') }).length > 0);
  // common's own validators on it, as the EA's triage runs them (utils/bcidValidation.js)
  const { createRequire } = await import('node:module');
  const { validator } = createRequire(import.meta.url)('@verdikta/common');
  const extracted = tmpDir('sa-extract-');
  for (const [name, entry] of entries) fs.writeFileSync(path.join(extracted, name), readZipMember(built, entry, 1e6));
  const manifest = JSON.parse(fs.readFileSync(path.join(extracted, 'manifest.json'), 'utf8'));
  await validator.validateManifest(manifest, { extractedPath: extracted });
  await validator.validateCompleteWorkflow(manifest, fs.readFileSync(path.join(extracted, 'primary_query.json'), 'utf8'));
  assert.ok(built.equals(buildClaimArchive({ finding: Buffer.from(JSON.stringify(FINDING)), report: Buffer.from(report), pocPatch: Buffer.from('diff --git a/t b/t\n'), fixPatch: Buffer.from('fix') })), 'the same claim, the same bytes');
});

test('what would settle INVALID for a broken archive is refused before anything is drawn', async () => {
  const l = await w.listing();
  const cases = [
    [{ finding: 'not json' }, 'FINDING_INVALID'],
    [{ finding: { ...FINDING, affectedPaths: ['lib/x.sol'] } }, 'FINDING_INVALID'],
    [{ report: '   \n' }, 'REPORT_INVALID'],
    [{ report: 'short' }, 'REPORT_INVALID'],
    [{ report: Buffer.from([0xff, 0xfe, 0x00]) }, 'REPORT_INVALID'],
    [{ poc: 'this is prose, not a patch' }, 'POC_INVALID'],
    [{ poc: `diff --git a/t b/t\n${'x'.repeat(2000001)}` }, 'POC_INVALID'],
  ];
  for (const [input, code] of cases) {
    const dir = makeClaimDir(input);
    await assert.rejects(w.hunter().commit({ claimDir: dir, listingId: l.listingId, acknowledge: true }), (e) => e.code === code, code);
    await notAClaim(dir);
  }
  const noFile = tmpDir();
  await assert.rejects(w.hunter().commit({ claimDir: noFile, listingId: l.listingId, acknowledge: true }), (e) => e.code === 'FINDING_INVALID');
});

test('fresh keys for every commit, never all zero, and two claims of one archive share nothing but its hash', async () => {
  const l = await w.listing();
  const a = makeClaimDir();
  const b = makeClaimDir();
  await w.hunter().commit({ claimDir: a, listingId: l.listingId, acknowledge: true });
  await w.hunter().commit({ claimDir: b, listingId: l.listingId, acknowledge: true });
  const ka = JSON.parse(fs.readFileSync(statePath(a, 'keys.json'), 'utf8'));
  const kb = JSON.parse(fs.readFileSync(statePath(b, 'keys.json'), 'utf8'));
  assert.notEqual(ka.contentKey, kb.contentKey);
  assert.notEqual(ka.ephemeralKey, kb.ephemeralKey);
  assert.equal(fs.readFileSync(statePath(a, 'archive.zip')).equals(fs.readFileSync(statePath(b, 'archive.zip'))), true);
  assert.equal(fs.readFileSync(statePath(a, 'ciphertext.age')).equals(fs.readFileSync(statePath(b, 'ciphertext.age'))), false);
});

test('the warning and the diligence text come before any transaction, and nothing is sent without the acknowledgement', async () => {
  const l = await w.listing();
  const dir = makeClaimDir();
  const notices = [];
  const count = await w.claimCount();
  await assert.rejects(w.hunter({ onNotice: (t) => notices.push(t) }).commit({ claimDir: dir, listingId: l.listingId }), (e) => e.code === 'NEEDS_ACKNOWLEDGEMENT');
  assert.equal(await w.claimCount(), count);
  const text = notices.join('\n');
  assert.ok(text.includes(LISTING_WARNING.proofFirst));
  assert.ok(text.includes(LISTING_WARNING.elsewhere));
  for (const needle of [/scope/, /known issues/, /rubric/, /run .?check.? before/i, /prepay is spent whatever the verdict/, /bond is forfeited on INVALID/, /returned on DUPLICATE/, /committed hash/, /fixed version/]) assert.match(text, needle);
  assert.match(text, /date/);
  assert.match(text, /tamper flag/i);
  assert.match(text, /abstain/i);
  assert.match(text, /base fees/);

  const order = [];
  const r = await w.hunter({ onNotice: () => order.push('notice'), onStep: (s) => order.push(s) }).commit({ claimDir: dir, listingId: l.listingId, acknowledge: true });
  assert.equal(r.stage, 'disclosed');
  assert.ok(order.indexOf('notice') < order.indexOf('commit:signed'));
});

test('a listing the builder did not sign is refused: no keys, no transaction, no pin', async () => {
  const other = codeReview.createDevBuilderKey();
  const cases = [
    ['another builder', { signWith: other }, 'NOT_SIGNED_BY_BUILDER'],
    ['archives swapped', { listingBytes: (a) => a.dispute, disputeBytes: (a) => a.listing }, 'ARCHIVE_MISMATCH'],
    ['not a zip', { listingBytes: () => Buffer.from('nothing like a zip file at all, not one bit of it') }, 'ARCHIVE_INVALID'],
    ['repackaged around another panel', { listingBytes: (a, spec) => {
      const again = buildArchives(spec, w.builderKey);
      return Buffer.concat([again.listing, Buffer.from('trailing')]);
    } }, 'ARCHIVE_INVALID'],
    ['a dispute archive of other signed files', { disputeBytes: (a, spec) => buildArchives({ ...spec, limits: { ...spec.limits, buildSeconds: 14 } }, w.builderKey).dispute }, 'ARCHIVE_MISMATCH'],
  ];
  for (const [name, over, code] of cases) {
    const l = await w.listing(over);
    const dir = makeClaimDir();
    const count = await w.claimCount();
    const uploads = w.ipfs.uploads.length;
    await assert.rejects(w.hunter().commit({ claimDir: dir, listingId: l.listingId, acknowledge: true }), (e) => e.code === code, name);
    assert.equal(await w.claimCount(), count, name);
    assert.equal(w.ipfs.uploads.length, uploads, name);
    await notAClaim(dir);
  }
});

test('dev keys count only on a testnet chain and only when given', async () => {
  const l = await w.listing();
  const dir = makeClaimDir();
  await assert.rejects(w.hunter({ devKeys: null }).commit({ claimDir: dir, listingId: l.listingId, acknowledge: true }), (e) => e.code === 'NOT_SIGNED_BY_BUILDER');
  await notAClaim(dir);
});

test('the on-chain disclosure key differs from the archive\'s: refused, nothing encrypted to it (Q36)', async () => {
  const replay = codeReview.generateDisclosureKeyPair();
  const key = `0x${Buffer.from(codeReview.parseDisclosureKey(replay.recipient)).toString('hex')}`;
  const l = await w.listing({ paramsOver: { disclosureKey: key } });
  const dir = makeClaimDir();
  const uploads = w.ipfs.uploads.length;
  await assert.rejects(w.hunter().commit({ claimDir: dir, listingId: l.listingId, acknowledge: true }), (e) => e.code === 'ARCHIVE_MISMATCH');
  assert.equal(w.ipfs.uploads.length, uploads);
  await notAClaim(dir);
});

test('on-chain terms other than the signed ones are refused too: another bond, award or window', async () => {
  for (const paramsOver of [{ bondWei: 1n }, { revealWindow: 90 * 86400 }, { awards: [0n, 1n, 2n, 3n] }, { artifact: { kind: 0, repo: 'https://github.com/other/vault', baseCommit: 'a'.repeat(40), chainId: 0n, addr: '0x0000000000000000000000000000000000000000' } }]) {
    const l = await w.listing({ paramsOver });
    const dir = makeClaimDir();
    await assert.rejects(w.hunter().commit({ claimDir: dir, listingId: l.listingId, acknowledge: true }), (e) => e.code === 'ARCHIVE_MISMATCH', Object.keys(paramsOver)[0]);
    await notAClaim(dir);
  }
});

test('a library caller with nowhere to put the warning is refused: it cannot be skipped by accident', async () => {
  const l = await w.listing();
  const dir = makeClaimDir();
  const count = await w.claimCount();
  await assert.rejects(w.hunter({ onNotice: null }).commit({ claimDir: dir, listingId: l.listingId, acknowledge: true }), (e) => e.code === 'USAGE');
  assert.equal(await w.claimCount(), count);
});

test('a listing that takes no commits, or does not allow this hunter, is refused with the contract\'s reason', async () => {
  const unfunded = await w.listing({ fund: false });
  await assert.rejects(w.hunter().commit({ claimDir: makeClaimDir(), listingId: unfunded.listingId, acknowledge: true }), (e) => e.code === 'LISTING_NOT_ACCEPTING');
  const invited = await w.listing({ allowlist: [w.signers[7].address] });
  await assert.rejects(w.hunter().commit({ claimDir: makeClaimDir(), listingId: invited.listingId, acknowledge: true }), (e) => e.code === 'NOT_ALLOWED');
  await assert.rejects(w.hunter().commit({ claimDir: makeClaimDir(), listingId: 99999n, acknowledge: true }), (e) => e.code === 'LISTING_NOT_FOUND');
});

test('a listing whose jury the aggregator refuses is refused before anything is signed (review #19)', async () => {
  const { ORACLE } = await import('./helpers/world.js');
  const l = await w.listing({ oracle: { ...ORACLE, jury: { ...ORACLE.jury, timeout: 155n } } });   // at T+
  const count = await w.claimCount();
  await assert.rejects(w.hunter().commit({ claimDir: makeClaimDir(), listingId: l.listingId, acknowledge: true }),
    (e) => e.code === 'JURY_NOT_RUNNABLE' && /timeout at or below tPlus/.test(e.message + (e.detail || '')));
  assert.equal(await w.claimCount(), count);
});

test('keys and ciphertext are on disk at 0600 at the moment the commit is broadcast, and no pin has happened', async () => {
  const l = await w.listing();
  const dir = makeClaimDir();
  const seen = [];
  const uploads = w.ipfs.uploads.length;
  const onStep = (step) => {
    if (step !== 'commit:signed') return;
    for (const f of ['archive.zip', 'keys.json', 'ciphertext.age', 'state.json']) {
      const st = fs.statSync(statePath(dir, f));
      seen.push([f, st.mode & 0o777]);
    }
    const saved = JSON.parse(fs.readFileSync(statePath(dir), 'utf8'));
    assert.match(saved.commitTx.raw, /^0x/, 'the signed transaction is saved before it is broadcast');
    assert.equal(w.ipfs.uploads.length, uploads);
  };
  await w.hunter({ onStep }).commit({ claimDir: dir, listingId: l.listingId, acknowledge: true });
  assert.deepEqual(seen, [['archive.zip', 0o600], ['keys.json', 0o600], ['ciphertext.age', 0o600], ['state.json', 0o600]]);
});

test('umask 0 still writes 0600', async () => {
  const l = await w.listing();
  const dir = makeClaimDir();
  const old = process.umask(0);
  try {
    await w.hunter().commit({ claimDir: dir, listingId: l.listingId, acknowledge: true });
  } finally {
    process.umask(old);
  }
  assert.equal(fs.statSync(statePath(dir, 'keys.json')).mode & 0o777, 0o600);
});

test('a key file with wider modes on resume is a refusal, not a silent chmod; a symlink too', async () => {
  const l = await w.listing();
  for (const attack of ['chmod', 'symlink']) {
    const dir = makeClaimDir();
    const onStep = (step) => {
      if (step === 'prepare:saved') throw new Error('crash');
    };
    await w.hunter({ onStep }).commit({ claimDir: dir, listingId: l.listingId, acknowledge: true }).catch(() => {});
    const file = statePath(dir, 'keys.json');
    if (attack === 'chmod') {
      fs.chmodSync(file, 0o644);
    } else {
      const copy = `${file}.elsewhere`;
      fs.renameSync(file, copy);
      fs.symlinkSync(copy, file);
    }
    const count = await w.claimCount();
    await assert.rejects(w.hunter().commit({ claimDir: dir, listingId: l.listingId, acknowledge: true }), (e) => e.code === 'FILE_NOT_PRIVATE', attack);
    assert.equal(await w.claimCount(), count, attack);
  }
});

test('the state folder itself must be private: a wider folder, or a link, is refused', async () => {
  const l = await w.listing();
  const dir = makeClaimDir();
  fs.mkdirSync(path.join(dir, '.verdikta-claim'), { mode: 0o755 });
  fs.chmodSync(path.join(dir, '.verdikta-claim'), 0o755);
  await assert.rejects(w.hunter().commit({ claimDir: dir, listingId: l.listingId, acknowledge: true }), (e) => e.code === 'FILE_NOT_PRIVATE');
  const other = makeClaimDir();
  fs.symlinkSync(tmpDir(), path.join(other, '.verdikta-claim'));
  await assert.rejects(w.hunter().commit({ claimDir: other, listingId: l.listingId, acknowledge: true }), (e) => e.code === 'FILE_NOT_PRIVATE');
});

test('the commit must be at the required depth before the ciphertext is pinned', async () => {
  const l = await w.listing();
  const dir = makeClaimDir();
  const uploads = w.ipfs.uploads.length;
  let atMined = null;
  let polls = 0;
  const r = await w.hunter({
    confirmations: 3,
    sleep: async () => { polls += 1; assert.equal(w.ipfs.uploads.length, uploads, 'no pin while it waits'); await w.mine(); },
    onStep: async (s) => { if (s === 'commit:mined') atMined = await w.provider.getBlockNumber(); },
  }).commit({ claimDir: dir, listingId: l.listingId, acknowledge: true });
  const receipt = await w.provider.getTransactionReceipt(r.commitTx);
  assert.ok(polls >= 2);
  assert.ok(atMined - receipt.blockNumber + 1 >= 3);
});

test('--json: stdout is the result alone, whatever notices were said', async () => {
  const l = await w.listing();
  const r = await runCli(w, ['commit', makeClaimDir(), '--listing', String(l.listingId), '--yes', '--json']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).stage, 'disclosed');
  assert.ok(r.stderr.includes(LISTING_WARNING.proofFirst));
});

test('the live fee: a rise before the read is paid, and the prepay goes up with it', async () => {
  const l = await w.listing();
  await (await w.aggregator.setBonusFactor(20n)).wait();
  try {
    const dir = makeClaimDir();
    const price = await w.sa.commitPrice(l.listingId);
    const r = await w.hunter().commit({ claimDir: dir, listingId: l.listingId, acknowledge: true });
    const claim = await w.sa.getClaim(r.claimId);
    assert.equal(claim.bondWei + claim.prepayWei, price);
    assert.equal(claim.prepayWei, 21n * 120000000000000n); // bonusFactor 20 (2.0): 6 + 6 x 2 + 3
  } finally {
    await (await w.aggregator.setBonusFactor(10n)).wait();
  }
});

test('a fee that rises after the read: the commit reverts, nothing is pinned, a re-run prices again', async () => {
  const l = await w.listing();
  const dir = makeClaimDir();
  const uploads = w.ipfs.uploads.length;
  const count = await w.claimCount();
  const onStep = async (step) => {
    if (step === 'commit:signed') await (await w.aggregator.setBonusFactor(25n)).wait();
  };
  try {
    await assert.rejects(w.hunter({ onStep }).commit({ claimDir: dir, listingId: l.listingId, acknowledge: true }), (e) => e.code === 'COMMIT_REVERTED' && /payment below bond/.test(e.message));
    assert.equal(w.ipfs.uploads.length, uploads);
    assert.equal(await w.claimCount(), count);
    const r = await w.hunter().commit({ claimDir: dir, listingId: l.listingId, acknowledge: true });
    assert.equal(r.stage, 'disclosed');
    assert.equal(await w.claimCount(), count + 1n);
  } finally {
    await (await w.aggregator.setBonusFactor(10n)).wait();
  }
});

test('a maker who closes first (a pending commit front-run): the commit reverts and the ciphertext is never published', async () => {
  const l = await w.listing();
  const dir = makeClaimDir();
  const uploads = w.ipfs.uploads.length;
  const onStep = async (step) => {
    if (step === 'commit:signed') await (await w.sa.connect(w.maker).close(l.listingId)).wait();
  };
  await assert.rejects(w.hunter({ onStep }).commit({ claimDir: dir, listingId: l.listingId, acknowledge: true }), (e) => e.code === 'COMMIT_REVERTED' && /not accepting commits/.test(e.message));
  assert.equal(w.ipfs.uploads.length, uploads, 'the maker learns nothing');
});

test('roll forward between commit and disclose: the claim still discloses and gets a fix window of its own', async () => {
  const l = await w.listing({ stake: { fixWindowDays: 14, disclosureGraceHours: 48 } });
  const successor = await w.listing({ stake: { fixWindowDays: 14, disclosureGraceHours: 48 } });
  const dir = makeClaimDir();
  const onStep = async (step) => {
    if (step === 'commit:saved') await (await w.sa.connect(w.maker).rollForward(l.listingId, successor.listingId)).wait();
  };
  const r = await w.hunter({ onStep }).commit({ claimDir: dir, listingId: l.listingId, acknowledge: true });
  const claim = await w.sa.getClaim(r.claimId);
  assert.equal(claim.disclosedAfterRoll, true);
  assert.equal(claim.fixWindowEnd - claim.disclosedAt, 14n * 86400n);
});

test('the hour runs out: no pin, because publishing would buy nothing; the tool says who can expire it and what happens', async () => {
  const l = await w.listing();
  const dir = makeClaimDir();
  await w.hunter({ onStep: (s) => { if (s === 'commit:saved') throw new Error('crash'); } }).commit({ claimDir: dir, listingId: l.listingId, acknowledge: true }).catch(() => {});
  const uploads = w.ipfs.uploads.length;
  await w.increase(await w.sa.DISCLOSE_WINDOW());
  await assert.rejects(w.hunter().commit({ claimDir: dir, listingId: l.listingId }), (e) => e.code === 'DISCLOSE_WINDOW_OVER' && /bond/.test(e.message) && /prepay/.test(e.message));
  assert.equal(w.ipfs.uploads.length, uploads);
});

test('the last second of the hour still discloses, on the chain\'s clock and not the laptop\'s', async () => {
  const l = await w.listing();
  const dir = makeClaimDir();
  await w.hunter({ onStep: (s) => { if (s === 'commit:saved') throw new Error('crash'); } }).commit({ claimDir: dir, listingId: l.listingId, acknowledge: true }).catch(() => {});
  const saved = JSON.parse(fs.readFileSync(statePath(dir), 'utf8'));
  const claim = await w.sa.getClaim(saved.claimId);
  await w.rpc('evm_setNextBlockTimestamp', [Number(claim.committedAt) + 3598]);
  await w.mine();
  const r = await w.hunter({ now: () => 0 }).commit({ claimDir: dir, listingId: l.listingId });
  assert.equal(r.stage, 'disclosed');
});

test('a wallet that cannot pay for commit and disclose is refused before signing', async () => {
  const l = await w.listing();
  const dir = makeClaimDir();
  const { ethers } = await import('ethers');
  const poor = ethers.Wallet.createRandom().connect(w.provider);
  await (await w.signers[8].sendTransaction({ to: poor.address, value: await w.sa.commitPrice(l.listingId) })).wait();
  const count = await w.claimCount();
  await assert.rejects(w.hunter({ signer: poor }).commit({ claimDir: dir, listingId: l.listingId, acknowledge: true }), (e) => e.code === 'INSUFFICIENT_FUNDS');
  assert.equal(await w.claimCount(), count);
});

test('a claim folder is bound to its wallet, listing, chain and contract', async () => {
  const l = await w.listing();
  const other = await w.listing();
  const dir = makeClaimDir();
  await w.hunter().commit({ claimDir: dir, listingId: l.listingId, acknowledge: true });
  await assert.rejects(w.hunter().commit({ claimDir: dir, listingId: other.listingId, acknowledge: true }), (e) => e.code === 'STATE_MISMATCH');
  const { ethers } = await import('ethers');
  await assert.rejects(w.hunter({ signer: new ethers.Wallet(w.keyOf(7), w.provider) }).commit({ claimDir: dir, listingId: l.listingId, acknowledge: true }), (e) => e.code === 'STATE_MISMATCH');
  await assert.rejects(w.hunter({ contract: w.signers[9].address }).commit({ claimDir: dir, listingId: l.listingId, acknowledge: true }), (e) => e.code === 'STATE_MISMATCH' || e.code === 'NOT_THE_CONTRACT');
});

test('inputs changed after a prepared commit: refused unless --restart, and --restart only before any signature', async () => {
  const l = await w.listing();
  const dir = makeClaimDir();
  await w.hunter({ onStep: (s) => { if (s === 'prepare:saved') throw new Error('crash'); } }).commit({ claimDir: dir, listingId: l.listingId, acknowledge: true }).catch(() => {});
  const firstKeys = fs.readFileSync(statePath(dir, 'keys.json'), 'utf8');
  fs.appendFileSync(path.join(dir, 'report.md'), 'one more line\n');
  await assert.rejects(w.hunter().commit({ claimDir: dir, listingId: l.listingId, acknowledge: true }), (e) => e.code === 'INPUTS_CHANGED');
  assert.equal(fs.readFileSync(statePath(dir, 'keys.json'), 'utf8'), firstKeys, 'the keys are not redrawn');
  const r = await w.hunter().commit({ claimDir: dir, listingId: l.listingId, acknowledge: true, restart: true });
  assert.equal(r.stage, 'disclosed');
  assert.notEqual(fs.readFileSync(statePath(dir, 'keys.json'), 'utf8'), firstKeys);
  await assert.rejects(w.hunter().commit({ claimDir: dir, listingId: l.listingId, acknowledge: true, restart: true }), (e) => e.code === 'RESTART_REFUSED');
  assert.ok(fs.existsSync(statePath(dir, 'keys.json')), 'the keys of a sent commit are never removed');
});

test('a second run after success changes nothing', async () => {
  const l = await w.listing();
  const dir = makeClaimDir();
  const first = await w.hunter().commit({ claimDir: dir, listingId: l.listingId, acknowledge: true });
  const count = await w.claimCount();
  const uploads = w.ipfs.uploads.length;
  const again = await w.hunter().commit({ claimDir: dir, listingId: l.listingId });
  assert.equal(again.claimId, first.claimId);
  assert.equal(await w.claimCount(), count);
  assert.equal(w.ipfs.uploads.length, uploads);
});

test('a live holder\'s lock refuses a second run, and a dead holder\'s lock does not block a resume', async () => {
  const l = await w.listing();
  const dir = makeClaimDir();
  const folder = path.join(dir, '.verdikta-claim');
  fs.mkdirSync(folder, { mode: 0o700 });
  const live = path.join(folder, `lock.${process.ppid}.aaaa`);
  fs.writeFileSync(live, '', { mode: 0o600 });
  await assert.rejects(w.hunter().commit({ claimDir: dir, listingId: l.listingId, acknowledge: true }), (e) => e.code === 'FOLDER_BUSY');
  assert.ok(fs.existsSync(live), 'nobody removes a live holder\'s lock');
  fs.rmSync(live);
  fs.writeFileSync(path.join(folder, 'lock.999999.aaaa'), '', { mode: 0o600 });
  const r = await w.hunter().commit({ claimDir: dir, listingId: l.listingId, acknowledge: true });
  assert.equal(r.stage, 'disclosed');
  assert.deepEqual(fs.readdirSync(folder).filter((n) => n.startsWith('lock')), []);
});

test('many runs started at once on one folder: never two claims, and a re-run finishes it', async () => {
  const l = await w.listing();
  const dir = makeClaimDir();
  const count = await w.claimCount();
  const runs = await Promise.all(Array.from({ length: 6 }, () => runCli(w, ['commit', dir, '--listing', String(l.listingId), '--yes'])));
  const codes = runs.map((r) => r.code);
  assert.ok(codes.every((c) => c === 0 || c === 1), codes.join());
  for (const r of runs) if (r.code === 1) assert.match(r.stderr, /FOLDER_BUSY/);
  assert.ok(await w.claimCount() <= count + 1n, 'the lock let two through');
  const after = await runCli(w, ['commit', dir, '--listing', String(l.listingId), '--yes']);
  assert.equal(after.code, 0, after.stderr);
  assert.equal(await w.claimCount(), count + 1n);
});

test('a write that takes only part of what it is given still saves all of it', async () => {
  const { openWorkspace } = await import('../src/workspace.js');
  const dir = makeClaimDir();
  const ws = openWorkspace(dir);
  const real = fs.writeSync;
  fs.writeSync = (fd, bytes, at = 0, length = bytes.length) => real(fd, bytes, at, Math.min(3, length));
  try {
    await ws.withLock(async () => ws.write('state.json', Buffer.from('{"version":1,"long":"enough to take several writes"}')));
  } finally {
    fs.writeSync = real;
  }
  assert.equal(ws.loadState().long, 'enough to take several writes');
});

test('a write the disk cuts short saves nothing: the old file stays, and the error says so', async () => {
  const { openWorkspace } = await import('../src/workspace.js');
  const dir = makeClaimDir();
  const ws = openWorkspace(dir);
  await ws.withLock(async () => ws.write('state.json', Buffer.from('{"version":1,"first":true}')));
  const real = fs.writeSync;
  fs.writeSync = () => { throw Object.assign(new Error('no space'), { code: 'ENOSPC' }); };
  try {
    await assert.rejects(ws.withLock(async () => ws.write('state.json', Buffer.from('{"version":1,"second":true}'))), (e) => e.code === 'FILE_ERROR');
  } finally {
    fs.writeSync = real;
  }
  assert.equal(ws.loadState().first, true);
});

test('a refusal names codes and places, not what the finding says', async () => {
  const l = await w.listing();
  const err = await w.hunter().commit({ claimDir: makeClaimDir({ finding: { ...FINDING, affectedPaths: ['lib/SECRET-PATH-MARKER.sol'] } }), listingId: l.listingId, acknowledge: true }).catch((e) => e);
  assert.equal(err.code, 'FINDING_INVALID');
  assert.match(err.message, /PATH_OUT_OF_SCOPE/);
  assert.doesNotMatch(err.message, /SECRET-PATH-MARKER/);
});

test('commit\'s notices name nothing of the patch', async () => {
  const l = await w.listing();
  const notices = [];
  const dir = makeClaimDir({ finding: { ...FINDING, poc: { command: 'forge test', observable: 'the vault is drained by anyone at all' } } });
  await w.hunter({ onNotice: (t) => notices.push(t) }).commit({ claimDir: dir, listingId: l.listingId, acknowledge: true });
  const text = notices.join('\n');
  assert.match(text, /NO_ADDED_TEST_NAMED/);
  assert.doesNotMatch(text, /test_drain/);
});

test('specFor is what common accepts', () => {
  assert.equal(codeReview.validateCodeReviewSpec(specFor({ baseCommit: 'a'.repeat(40), recipient: codeReview.generateDisclosureKeyPair().recipient })).ok, true);
});

// Node P19 (owner, 2026-11-10, Q73 #2 and #4): the notice commit prints before it pays carries the consequence
// sentence, and commit repeats check's warning of a report.md with no "## Requirement" section, refusing nothing.
test('before it pays, commit says to make the PoC demonstrate the consequence, and warns of a report.md with no requirement section without refusing', async () => {
  const l = await w.listing();
  const notices = [];
  const dir = makeClaimDir();
  await assert.rejects(w.hunter({ onNotice: (t) => notices.push(t) }).commit({ claimDir: dir, listingId: l.listingId }), (e) => e.code === 'NEEDS_ACKNOWLEDGEMENT');
  const text = notices.join('\n');
  assert.ok(text.includes('Make the PoC demonstrate the consequence you claim; the jury classes by what it shows.'));
  assert.match(text, /NO_REQUIREMENT_SECTION: .*## Requirement/);
  const r = await w.hunter().commit({ claimDir: dir, listingId: l.listingId, acknowledge: true });
  assert.equal(r.stage, 'disclosed', 'committed all the same');
  const quiet = [];
  await w.hunter({ onNotice: (t) => quiet.push(t) }).commit({ claimDir: makeClaimDir({ report: '# Title\n\nThe vault is drained.\n\n## Requirement\n\nNothing in the code or the listing states it.\n' }), listingId: l.listingId, acknowledge: true });
  assert.doesNotMatch(quiet.join('\n'), /REQUIREMENT_SECTION/);
});

// node P32: commit prints the reveal deadline and records what it printed, while that deadline is still to come.
test('P32: commit records the reveal deadline it prints, the earliest one behind an earlier claim, and none once revealed', async () => {
  const { readJson: rj, statePath: sp } = await import('./helpers/cli.js');
  const l = await w.listing({ stake: { fixWindowDays: 14, disclosureGraceHours: 48 } });
  const first = makeClaimDir();
  const second = makeClaimDir();
  const a = await w.hunter().commit({ claimDir: first, listingId: l.listingId, acknowledge: true });
  const b = await w.hunter().commit({ claimDir: second, listingId: l.listingId, acknowledge: true });
  assert.equal(a.revealDeadlineEarliest, false);
  assert.equal(a.revealDeadline, (await w.sa.claimTimes(a.claimId)).revealDeadline);
  assert.equal(rj(sp(first)).told.revealDeadline, String(a.revealDeadline));
  // behind the first claim the lens has no deadline yet: the earliest it can be, said as that
  assert.equal((await w.sa.claimTimes(b.claimId)).revealDeadline, 0n);
  assert.equal(b.revealDeadlineEarliest, true);
  // and the result names the claim it is behind; the one at the head names none
  assert.equal(b.waitsFor, a.claimId);
  assert.equal(a.waitsFor, null);
  assert.equal(b.revealDeadline, b.revealableAt + BigInt((await w.sa.getListing(l.listingId)).revealWindow));
  assert.deepEqual(rj(sp(second)).told, { revealableAt: String(b.revealableAt), revealDeadline: String(b.revealDeadline), earliest: true });
  // a re-run once the claim has revealed says no deadline and keeps the record it had
  await (await w.sa.connect(w.maker).release(a.claimId)).wait();
  await w.hunter().reveal({ claimDir: first, acknowledge: true });
  const told = rj(sp(first)).told;
  const again = await w.hunter().commit({ claimDir: first, listingId: l.listingId });
  assert.equal(again.revealDeadline, null);
  assert.deepEqual(rj(sp(first)).told, told);
});

// Tester bounty 400: a hunter picked a listing that already had an open claim and learned only at reveal that theirs
// waits behind it. The terms a commit prints before anything is paid say it, from the listing's own queue.
test('before it pays, commit says how many claims on the listing are open ahead, and names the claim it is behind afterwards', async () => {
  const l = await w.listing({ stake: { fixWindowDays: 14, disclosureGraceHours: 48 } });
  const first = makeClaimDir();
  const second = makeClaimDir();
  const said = async (dir) => {
    const notices = [];
    await assert.rejects(w.hunter({ onNotice: (t) => notices.push(t) }).commit({ claimDir: dir, listingId: l.listingId }), (e) => e.code === 'NEEDS_ACKNOWLEDGEMENT');
    return notices.join('\n');
  };
  assert.match(await said(first), /No other claim on this listing is open now, so a commit sent now would be first in commit order\./);
  const a = await w.hunter().commit({ claimDir: first, listingId: l.listingId, acknowledge: true });
  const text = await said(second);
  assert.match(text, new RegExp(`Open claims on this listing now: 1, the earliest claim ${a.claimId}\\.`));
  assert.match(text, /yours can be revealed only once every claim committed before it is settled or expired/);
  assert.match(text, /even if the maker releases it/);
  assert.doesNotMatch(text, /No other claim/);
  // the CLI: the same line in the dry run, and after the commit the claim it is behind, with where to read the deadline
  const dry = await runCli(w, ['commit', second, '--listing', String(l.listingId)]);
  assert.equal(dry.code, 3);
  assert.match(dry.stdout, new RegExp(`Open claims on this listing now: 1, the earliest claim ${a.claimId}\\.`));
  const sent = await runCli(w, ['commit', second, '--listing', String(l.listingId), '--yes']);
  assert.equal(sent.code, 0, sent.stderr);
  assert.match(sent.stdout, new RegExp(`at the earliest: claim ${a.claimId} is ahead of yours in commit order\\.`));
  assert.match(sent.stdout, /read it from status, not from this line/);
  // a claim at the head of the queue gets the plain line
  const alone = await w.listing();
  const solo = await runCli(w, ['commit', makeClaimDir(), '--listing', String(alone.listingId), '--yes']);
  assert.equal(solo.code, 0, solo.stderr);
  assert.doesNotMatch(solo.stdout, /at the earliest/);
  assert.doesNotMatch(solo.stdout, /ahead of yours/);
});

// The verified-source check builds the listed commit from objects the builder fetched by id, the
// superproject's and each submodule's (by the commit its gitlink records), never from the env
// image's checkout or objects. Real git, local mirrors standing in for the https remotes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { MAX_SUBMODULES, commitTree, isTreePath, submoduleHttpsUrl } from '../../src/commitFiles.js';
import { fetchListedCommit } from '../../src/git.js';

const ENV = { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_DATE: '1700000000 +0000', GIT_COMMITTER_DATE: '1700000000 +0000' };
function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=maker', '-c', 'user.email=m@example.invalid', ...args], { cwd, encoding: 'utf8', env: { ...ENV, HOME: cwd } }).trim();
}

function repos() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vab-files-'));
  const sub = path.join(root, 'dep');
  fs.mkdirSync(path.join(sub, 'src'), { recursive: true });
  git(sub, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(sub, 'src', 'Lib.sol'), 'library Lib {}\n');
  git(sub, 'add', '-A');
  git(sub, 'commit', '-q', '-m', 'dep');
  const subCommit = git(sub, 'rev-parse', 'HEAD');
  git(root, 'clone', '-q', '--bare', sub, path.join(root, 'dep.git'));

  const work = path.join(root, 'vault');
  fs.mkdirSync(path.join(work, 'src'), { recursive: true });
  git(work, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(work, 'src', 'Vault.sol'), 'contract Vault {}\n');
  fs.writeFileSync(path.join(work, 'run.sh'), '#!/bin/sh\n');
  fs.chmodSync(path.join(work, 'run.sh'), 0o755);
  fs.symlinkSync('Vault.sol', path.join(work, 'src', 'link.sol'));
  fs.writeFileSync(path.join(work, '.gitmodules'), [
    '[submodule "dep"]', '\tpath = lib/dep', '\turl = ../dep.git',
    '[submodule "gone"]', '\tpath = lib/gone', '\turl = https://github.com/acme/gone.git',
    '[submodule "ssh"]', '\tpath = lib/ssh', '\turl = git@github.com:acme/ssh.git',
    '[submodule "local"]', '\tpath = lib/local', '\turl = file:///nonexistent/local.git', '',
  ].join('\n'));
  git(work, 'add', '-A');
  git(work, 'update-index', '--add', '--cacheinfo', `160000,${subCommit},lib/dep`);
  git(work, 'update-index', '--add', '--cacheinfo', `160000,${'e'.repeat(40)},lib/gone`);
  git(work, 'update-index', '--add', '--cacheinfo', `160000,${subCommit},lib/ssh`);
  git(work, 'update-index', '--add', '--cacheinfo', `160000,${subCommit},lib/local`);
  git(work, 'commit', '-q', '-m', 'listed');
  const baseCommit = git(work, 'rev-parse', 'HEAD');
  git(root, 'clone', '-q', '--bare', work, path.join(root, 'vault.git'));
  const mirrors = {
    'https://github.com/acme/vault': path.join(root, 'vault.git'),
    'https://github.com/acme/dep.git': path.join(root, 'dep.git'),
    'https://github.com/acme/gone.git': path.join(root, 'dep.git'),
    'https://github.com/acme/ssh.git': path.join(root, 'dep.git'),
  };
  return { root, work, baseCommit, mirrors };
}

async function fetched(r) {
  const gitDir = path.join(r.root, 'fetched.git');
  await fetchListedCommit({ repo: 'https://github.com/acme/vault', baseCommit: r.baseCommit, mirror: r.mirrors['https://github.com/acme/vault'], dir: gitDir, timeoutMs: 60000 });
  return gitDir;
}

test('every file of the commit with its mode, submodules fetched by their gitlinks and laid out under them', async () => {
  const r = repos();
  const { entries, skipped } = await commitTree({ gitDir: await fetched(r), repo: 'https://github.com/acme/vault', baseCommit: r.baseCommit, mirrorFor: (u) => r.mirrors[u] ?? null, workDir: r.root, timeoutMs: 60000 });
  const byPath = Object.fromEntries(entries.map((e) => [e.path, { mode: e.mode, text: e.bytes.toString() }]));
  assert.deepEqual(byPath['src/Vault.sol'], { mode: '100644', text: 'contract Vault {}\n' });
  assert.deepEqual(byPath['run.sh'], { mode: '100755', text: '#!/bin/sh\n' });
  assert.deepEqual(byPath['src/link.sol'], { mode: '120000', text: 'Vault.sol' }, 'a symbolic link is its target');
  assert.deepEqual(byPath['lib/dep/src/Lib.sol'], { mode: '100644', text: 'library Lib {}\n' }, 'relative URL ../dep.git resolved against the listed repository');
  assert.deepEqual(byPath['lib/ssh/src/Lib.sol'], { mode: '100644', text: 'library Lib {}\n' }, 'an ssh URL is fetched over https: the gitlink\'s id authenticates it');
  assert.deepEqual(skipped.map((s) => s.path).sort(), ['lib/gone', 'lib/local'], 'a missing submodule commit, and a submodule with no https form, are left out');
  assert.match(skipped.find((s) => s.path === 'lib/gone').detail, /has no commit e{40}/);
  fs.rmSync(r.root, { recursive: true, force: true });
});

test('the maker\'s work tree plays no part: only the fetched objects are read', async () => {
  const r = repos();
  const gitDir = await fetched(r);
  fs.writeFileSync(path.join(r.work, 'src', 'Vault.sol'), 'contract Forged {}\n');
  const { entries } = await commitTree({ gitDir, repo: 'https://github.com/acme/vault', baseCommit: r.baseCommit, mirrorFor: (u) => r.mirrors[u] ?? null, workDir: r.root, timeoutMs: 60000 });
  assert.equal(entries.find((e) => e.path === 'src/Vault.sol').bytes.toString(), 'contract Vault {}\n');
  fs.rmSync(r.root, { recursive: true, force: true });
});

test('submodule URLs: relative, ssh and git:// forms become the host\'s https URL; nothing else is fetched', () => {
  const up = 'https://github.com/acme/vault';
  assert.equal(submoduleHttpsUrl('../dep.git', up), 'https://github.com/acme/dep.git');
  assert.equal(submoduleHttpsUrl('./sub', up), 'https://github.com/acme/vault/sub');
  assert.equal(submoduleHttpsUrl('git@github.com:foundry-rs/forge-std.git', up), 'https://github.com/foundry-rs/forge-std.git');
  assert.equal(submoduleHttpsUrl('ssh://git@github.com/foundry-rs/forge-std', up), 'https://github.com/foundry-rs/forge-std');
  assert.equal(submoduleHttpsUrl('git://github.com/foundry-rs/forge-std', up), 'https://github.com/foundry-rs/forge-std');
  assert.equal(submoduleHttpsUrl('https://github.com/OpenZeppelin/openzeppelin-contracts', up), 'https://github.com/OpenZeppelin/openzeppelin-contracts');
  for (const raw of ['file:///etc', 'http://example.com/x', '/srv/x.git', 'https://user:pw@github.com/x', 'ext::sh -c id']) {
    assert.equal(submoduleHttpsUrl(raw, up), null, raw);
  }
});

test('paths git could not check out are refused', () => {
  for (const p of ['src/Vault.sol', 'a b/c.sol', 'lib/dep/x']) assert.equal(isTreePath(p), true, p);
  for (const p of ['', '../x', 'a/../b', './a', 'a//b', '.git/config', 'a/.GIT/hooks', 'a\nb', 'a\0b']) assert.equal(isTreePath(p), false, JSON.stringify(p));
});

// ------------------------------------------------------------------------------------- review 2026-12-09

// A submodule's URL is a line of .gitmodules in the listed commit: the maker writes it, and the builder fetched it
// from its own network with nothing but "https" asked of it (verified by the reviewer: https://localhost:5005/api
// was accepted). It is now held to the rule the listing's own repository is held to.
test('review 2026-12-09: a submodule URL off the git hosts this builder reads is no URL: loopback, private, metadata, a port, another host', () => {
  const up = 'https://github.com/maker/repo';
  for (const raw of [
    'https://10.0.0.5:8443/internal/admin', 'https://localhost:5005/api', 'https://169.254.169.254/latest', 'git@intranet.corp:team/x.git',
    'ssh://git@vault.internal:22/a/b', 'https://user:pw@h/x', 'https://[::1]:9443/x', 'https://localhost/a/b', 'https://127.0.0.1/a/b',
    'https://github.com:8443/a/b', 'https://github.com/a/b?x=1', 'https://github.com/a/b#x', 'https://github.com/a/%2e%2e/b', 'https://github.com/onlyowner',
    'https://github.com.evil.example/a/b', 'https://evil.example/github.com/a', 'git://10.0.0.1/a/b', `https://github.com/a/${'b'.repeat(300)}`,
  ]) assert.equal(submoduleHttpsUrl(raw, up), null, raw);
  // a relative URL cannot leave the superproject's host, and one that climbs is still that host's
  assert.equal(submoduleHttpsUrl('../../../other/owner', up), 'https://github.com/other/owner');
  // the hosts are the operator's list (control.gitHosts), the same one the listing's repository is held to
  assert.equal(submoduleHttpsUrl('https://git.example.org/a/b', up, ['git.example.org']), 'https://git.example.org/a/b');
  assert.equal(submoduleHttpsUrl('https://github.com/a/b', up, ['git.example.org']), null);
  assert.equal(submoduleHttpsUrl('../dep.git', 'https://git.example.org/acme/vault', ['github.com']), null, 'a relative URL of a superproject off the list');
  assert.equal(submoduleHttpsUrl(42, up), null);
});

test('review 2026-12-09: a submodule on a host off the list is skipped and never fetched, whatever mirror is offered for it', async () => {
  const r = repos();
  const asked = [];
  // github.com is off this builder's list: every submodule of the fixture is on it
  const { entries, skipped } = await commitTree({ gitDir: await fetched(r), repo: 'https://github.com/acme/vault', baseCommit: r.baseCommit,
    mirrorFor: (u) => { asked.push(u); return r.mirrors[u] ?? null; }, workDir: r.root, timeoutMs: 60000, gitHosts: ['git.example.org'] });
  assert.deepEqual(asked, [], 'no fetch was set up');
  assert.deepEqual(skipped.map((s) => s.path).sort(), ['lib/dep', 'lib/gone', 'lib/local', 'lib/ssh']);
  assert.ok(skipped.every((s) => /on a host this builder reads/.test(s.detail)));
  assert.ok(entries.some((e) => e.path === 'src/Vault.sol'));
  assert.ok(!entries.some((e) => e.path.startsWith('lib/')));
});

test('review 2026-12-09: submodules are fetched up to a count and a byte budget; the rest are left out and named', async () => {
  const r = repos();
  const gitDir = await fetched(r);
  const args = { gitDir, repo: 'https://github.com/acme/vault', baseCommit: r.baseCommit, mirrorFor: (u) => r.mirrors[u] ?? null, timeoutMs: 60000 };
  const one = await commitTree({ ...args, workDir: fs.mkdtempSync(path.join(r.root, 'one-')), maxSubmodules: 1 });
  assert.equal(one.skipped.filter((s) => /more than 1 submodules/.test(s.detail)).length, 2, JSON.stringify(one.skipped));
  assert.equal(one.entries.filter((e) => e.path.endsWith('/src/Lib.sol')).length, 1);
  assert.ok(MAX_SUBMODULES >= 16 && MAX_SUBMODULES <= 256);
  // a budget one fetch uses up: the first submodule passes it, and nothing more is fetched
  const tiny = await commitTree({ ...args, workDir: fs.mkdtempSync(path.join(r.root, 'tiny-')), maxSubmoduleFetchBytes: 64 });
  assert.ok(!tiny.entries.some((e) => e.path.startsWith('lib/')), 'nothing of a submodule over the budget is used');
  assert.ok(tiny.skipped.some((s) => /passed the size the builder reads/.test(s.detail)), JSON.stringify(tiny.skipped));
  assert.ok(tiny.skipped.some((s) => /fetches passed 64 bytes/.test(s.detail)), JSON.stringify(tiny.skipped));
});

// Second review 2026-12-09: with redirects no longer followed, a submodule whose URL is an old name of a renamed
// repository failed its fetch, and that ended the whole build with an error "to be retried", on every try.
test('a submodule whose fetch fails is left out with its reason; the build goes on, and the listed repository\'s own fetch stays strict', async () => {
  const r = repos();
  // the mirror stands in for a remote that refuses the fetch, as a host's 301 for a renamed repository does: a path with no repository
  const nowhere = path.join(r.root, 'no-such-repo.git');
  const mirrors = { ...r.mirrors, 'https://github.com/acme/ssh.git': nowhere };
  const { entries, skipped } = await commitTree({ gitDir: await fetched(r), repo: 'https://github.com/acme/vault', baseCommit: r.baseCommit, mirrorFor: (u) => mirrors[u] ?? null, workDir: r.root, timeoutMs: 60000 });
  assert.ok(entries.some((e) => e.path === 'src/Vault.sol'));
  assert.ok(entries.some((e) => e.path === 'lib/dep/src/Lib.sol'), 'the other submodules are fetched');
  assert.ok(!entries.some((e) => e.path.startsWith('lib/ssh/')), 'the unfetchable one is an empty directory');
  assert.deepEqual(skipped.map((s) => s.path).sort(), ['lib/gone', 'lib/local', 'lib/ssh']);
  const detail = skipped.find((s) => s.path === 'lib/ssh').detail;
  assert.match(detail, /^https:\/\/github\.com\/acme\/ssh\.git could not be fetched/);
  assert.match(detail, /follows no redirect, so a URL that is an old name of a renamed or moved repository is not fetched/);
  assert.ok(!/\n/.test(detail));
  // the top-level repository: still an error, not a tree with nothing in it
  await assert.rejects(
    fetchListedCommit({ repo: 'https://github.com/acme/vault', baseCommit: r.baseCommit, mirror: nowhere, dir: path.join(r.root, 'top.git'), timeoutMs: 60000 }),
    (err) => err.name === 'BuilderError' && err.code === 'REPO_FETCH_FAILED',
  );
  fs.rmSync(r.root, { recursive: true, force: true });
});

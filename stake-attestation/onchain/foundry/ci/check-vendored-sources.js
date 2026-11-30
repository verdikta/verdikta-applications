#!/usr/bin/env node
// Are the vendored files byte for byte what vendored.json says they came from? (issue #252; after
// verdikta-arbiter's arbiter-operator/foundry.)
//
// Offline: every file under stake-attestation/onchain/foundry/lib is listed in vendored.json with its SHA-256,
// and nothing else is there (VendoredFiles.t.sol checks that much too); each source is one this script names,
// each file is listed under its folder's source with the `from` its path gives, and a folder with files has
// its licence files; and each npm source is the version, tarball and integrity
// stake-attestation/onchain/package-lock.json locks, so Hardhat and Foundry read one release.
// With --installed, after `npm ci` there: each file of an npm source is the file Hardhat reads from node_modules.
// With --upstream, against each source:
//   - an npm source: the registry's integrity for that version is the one recorded, the tarball downloaded
//     from the recorded URL has it, and each file is the tarball's entry, byte for byte;
//   - a git source: the repository's tag of that name (refs/tags/<tag>, never a branch) names the recorded
//     commit, and each file is that commit's blob, byte for byte.
//
//   node stake-attestation/onchain/foundry/ci/check-vendored-sources.js [--installed] [--upstream] [--lib <dir>] [--git-from <url>]
//
// --upstream needs node 20 (fetch), tar and git on PATH, and https to registry.npmjs.org and github.com.
// --lib checks another copy of the folder, and --git-from reads each git source from <url>/<its repository's
// name>.git (both for the seeded-failure step). Exit 0 when everything matches, 1 otherwise.
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ONCHAIN = path.resolve(__dirname, '../..');
const MANIFEST = 'vendored.json';
const argv = process.argv.slice(2);
const valueOf = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : null);
const LIB = valueOf('--lib') ? path.resolve(valueOf('--lib')) : path.join(ONCHAIN, 'foundry/lib');

// What vendored.json may not choose. Each source is one named here; a vendored path's folder names its source
// and the file there (`from`): never another source, and never a path that climbs out of the package.
const SOURCES = {
  openzeppelin: { kind: 'npm', package: '@openzeppelin/contracts' },
  'openzeppelin-license': { kind: 'git', repository: 'https://github.com/OpenZeppelin/openzeppelin-contracts' },
  'forge-std': { kind: 'git', repository: 'https://github.com/foundry-rs/forge-std' },
};
const FOLDERS = { '@openzeppelin/contracts/': ['openzeppelin', 'package/'], 'forge-std/': ['forge-std', 'src/'] };
const LICENSES = { '@openzeppelin/contracts/LICENSE': ['openzeppelin-license', 'LICENSE'], 'forge-std/LICENSE-MIT': ['forge-std', 'LICENSE-MIT'], 'forge-std/LICENSE-APACHE': ['forge-std', 'LICENSE-APACHE'] };
/** [source, from] of a vendored path, or null for a path under no vendored folder. */
function origin(file) {
  const folder = Object.keys(FOLDERS).find((f) => file.startsWith(f));
  return Object.hasOwn(LICENSES, file) ? LICENSES[file] : folder ? [FOLDERS[folder][0], FOLDERS[folder][1] + file.slice(folder.length)] : null;
}
/** dir/rel, or null when rel leaves dir. */
const inside = (dir, rel) => (path.resolve(dir, rel).startsWith(path.resolve(dir) + path.sep) ? path.resolve(dir, rel) : null);

const problems = [];
const sha256 = (bytes) => '0x' + crypto.createHash('sha256').update(bytes).digest('hex');

function listFiles(dir, rel = '') {
  const out = [];
  for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const p = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink()) problems.push(`${p} is a symbolic link`);
    else if (entry.isDirectory()) out.push(...listFiles(dir, p));
    else out.push(p);
  }
  return out;
}

function offline(manifest) {
  const listed = manifest.files.map((f) => f.path);
  const sorted = [...listed].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  if (new Set(listed).size !== listed.length || listed.some((p, i) => p !== sorted[i])) problems.push('vendored.json paths are not unique and sorted');
  const present = new Set(listFiles(LIB));
  present.delete(MANIFEST);
  for (const f of manifest.files) {
    if (!present.has(f.path)) { problems.push(`${f.path} is listed but missing`); continue; }
    present.delete(f.path);
    const got = sha256(fs.readFileSync(path.join(LIB, f.path)));
    if (got !== f.sha256) problems.push(`${f.path}: sha256 ${got}, vendored.json has ${f.sha256}`);
    if (!manifest.sources.some((s) => s.id === f.source)) problems.push(`${f.path}: unknown source ${f.source}`);
    const from = origin(f.path);
    if (!from || f.source !== from[0] || f.from !== from[1]) problems.push(`${f.path}: source ${f.source}, from ${f.from}; a file there comes from ${from ? `${from[0]}, ${from[1]}` : 'no source this script names'}`);
  }
  // A folder is vendored with its licence: a refresh that drops the notice, its entry and its source is refused.
  for (const notice of Object.keys(LICENSES)) {
    const folder = Object.keys(FOLDERS).find((f) => notice.startsWith(f));
    if (listed.some((p) => p.startsWith(folder)) && !listed.includes(notice)) problems.push(`${notice}: files under ${folder} are listed, and this licence of theirs is not`);
  }
  const ids = manifest.sources.map((s) => s.id);
  if (new Set(ids).size !== ids.length) problems.push('vendored.json names a source twice');
  for (const s of manifest.sources) {
    const named = Object.hasOwn(SOURCES, s.id) ? SOURCES[s.id] : null;
    if (!named || Object.entries(named).some(([key, value]) => s[key] !== value)) problems.push(`${s.id}: not a source this script names (${JSON.stringify(named)})`);
  }
  for (const p of present) problems.push(`${p} is vendored but not listed in vendored.json`);
  // The release Hardhat installs: package-lock.json's.
  const locked = JSON.parse(fs.readFileSync(path.join(ONCHAIN, 'package-lock.json'), 'utf8')).packages;
  for (const s of manifest.sources.filter((x) => x.kind === 'npm')) {
    const lock = locked[`node_modules/${s.package}`];
    if (!lock) problems.push(`${s.id}: package-lock.json does not lock ${s.package}`);
    else if (lock.version !== s.version || lock.resolved !== s.tarball || lock.integrity !== s.integrity) {
      problems.push(`${s.id}: package-lock.json locks ${s.package} ${lock.version} (${lock.resolved}, ${lock.integrity}); vendored.json has ${s.version} (${s.tarball}, ${s.integrity})`);
    }
    // The licence vendored beside the package is that release's: its source's tag is v and the locked version.
    const notice = manifest.sources.find((x) => x.id === `${s.id}-license`);
    if (lock && notice && notice.tag !== `v${lock.version}`) problems.push(`${notice.id}: tag ${notice.tag}, and package-lock.json locks ${s.package} ${lock.version}, whose licence is at v${lock.version}`);
  }
}

function compare(file, upstream, where) {
  const local = fs.readFileSync(path.join(LIB, file.path));
  if (!local.equals(upstream)) problems.push(`${file.path} differs from ${where}`);
  else if (sha256(upstream) !== file.sha256) problems.push(`${file.path}: ${where} has sha256 ${sha256(upstream)}`);
}

/** Each file of an npm source against the package npm ci installed, which is what Hardhat compiles. */
function installed(manifest) {
  for (const source of manifest.sources.filter((s) => s.kind === 'npm')) {
    const dir = path.join(ONCHAIN, 'node_modules', source.package);
    const pkg = path.join(dir, 'package.json');
    const version = fs.existsSync(pkg) ? JSON.parse(fs.readFileSync(pkg, 'utf8')).version : '(not installed)';
    if (version !== source.version) { problems.push(`${source.id}: ${source.package} ${version} is installed, vendored.json has ${source.version}`); continue; }
    const files = manifest.files.filter((f) => f.source === source.id);
    for (const f of files) {
      const entry = inside(dir, f.from.replace(/^package\//, ''));
      if (!entry || !fs.existsSync(entry)) problems.push(`${f.path}: ${f.from} is not in the installed ${source.package}`);
      else compare(f, fs.readFileSync(entry), `the installed ${source.package}@${version}`);
    }
    console.log(`${source.id}: ${files.length} files against node_modules/${source.package} ${version}`);
  }
}

async function npmSource(source, files, tmp) {
  const meta = await (await fetch(`https://registry.npmjs.org/${source.package.replace('/', '%2f')}/${source.version}`)).json();
  // Nothing is downloaded, and so nothing unpacked, from a record the registry does not confirm.
  if (meta.dist.integrity !== source.integrity || meta.dist.tarball !== source.tarball) {
    problems.push(`${source.id}: the registry has ${meta.dist.tarball} (${meta.dist.integrity}) for ${source.package}@${source.version}`);
    return;
  }
  const response = await fetch(source.tarball);
  if (!response.ok) throw new Error(`${source.tarball}: HTTP ${response.status}`);
  const tarball = Buffer.from(await response.arrayBuffer());
  const integrity = 'sha512-' + crypto.createHash('sha512').update(tarball).digest('base64');
  // A tarball that is not the recorded one is not unpacked.
  if (integrity !== source.integrity) { problems.push(`${source.id}: the tarball's integrity is ${integrity}; it was not unpacked`); return; }
  const dir = fs.mkdtempSync(path.join(tmp, `${source.id}-`));
  fs.writeFileSync(path.join(dir, 'package.tgz'), tarball);
  fs.mkdirSync(path.join(dir, 'x'));
  execFileSync('tar', ['-xzf', path.join(dir, 'package.tgz'), '-C', path.join(dir, 'x')]);
  for (const f of files) {
    const entry = inside(path.join(dir, 'x'), f.from);
    if (!entry || !fs.existsSync(entry)) problems.push(`${f.path}: ${f.from} is not in ${source.tarball}`);
    else compare(f, fs.readFileSync(entry), `${f.from} in ${source.package}@${source.version}`);
  }
  console.log(`${source.id}: ${source.package}@${source.version}, ${files.length} files`);
}

function gitSource(source, files, tmp) {
  const dir = fs.mkdtempSync(path.join(tmp, `${source.id}-`));
  const git = (...a) => execFileSync('git', ['-C', dir, '-c', 'init.defaultBranch=main', ...a], { maxBuffer: 64 << 20 });
  // --git-from: the repository of that name under another URL (a local one, for the seeded-failure step).
  const url = `${valueOf('--git-from') ? `${valueOf('--git-from')}/${path.basename(source.repository)}` : source.repository}.git`;
  const ref = `refs/tags/${source.tag}`;
  // The tag by its full ref: a branch of that name is not the release.
  if (!git('ls-remote', url, ref).toString().split('\n').some((line) => line.split('\t')[1] === ref)) {
    problems.push(`${source.id}: ${url} has no tag ${source.tag}`);
    return;
  }
  // That ref alone, at depth 1; the commit it names, through the tag object if it has one.
  git('init', '--quiet');
  git('fetch', '--quiet', '--depth', '1', url, `+${ref}:${ref}`);
  const commit = git('rev-parse', `${ref}^{commit}`).toString().trim();
  // No blob is compared for a tag that names another commit.
  if (commit !== source.commit) { problems.push(`${source.id}: tag ${source.tag} names ${commit}, vendored.json has ${source.commit}`); return; }
  for (const f of files) compare(f, git('cat-file', 'blob', `${commit}:${f.from}`), `${f.from} at ${source.repository} ${source.tag}`);
  console.log(`${source.id}: ${url} ${source.tag} (${commit}), ${files.length} files`);
}

async function main() {
  const manifest = JSON.parse(fs.readFileSync(path.join(LIB, MANIFEST), 'utf8'));
  offline(manifest);
  console.log(`offline: ${manifest.files.length} files listed`);
  if (argv.includes('--installed')) installed(manifest);
  // Upstream is read only for a record that already holds: the files' own hashes, and the release the lock locks.
  if (argv.includes('--upstream') && problems.length) console.log('upstream: not read, the checks above failed');
  else if (argv.includes('--upstream')) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vendored-'));
    try {
      for (const source of manifest.sources) {
        const files = manifest.files.filter((f) => f.source === source.id);
        if (files.length === 0) problems.push(`${source.id}: no file comes from it`);
        else if (source.kind === 'npm') await npmSource(source, files, tmp);
        else if (source.kind === 'git') gitSource(source, files, tmp);
        else problems.push(`${source.id}: unknown kind ${source.kind}`);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
  for (const p of problems) console.log(`PROBLEM: ${p}`);
  console.log(problems.length ? `FAIL: ${problems.length} problem(s)` : 'OK: the vendored files are the recorded bytes');
  process.exit(problems.length ? 1 : 0);
}

main().catch((err) => {
  console.error(`ERROR: ${err.message}`);
  process.exit(1);
});

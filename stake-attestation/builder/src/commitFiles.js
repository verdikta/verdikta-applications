// The listed commit's tree, for the verified-source check, from objects the builder fetched
// itself: the commit by its id (git's index-pack computed every object id from its bytes, so a
// fetched object is what its id says), and each submodule the same way, by the commit its gitlink
// records. Never the env image's checkout or objects: a maker's setup ran as root there and could
// have rewritten either. A submodule that cannot be fetched (its host refused the fetch or answered a
// redirect, which is not followed; its commit is not there; it is over a bound) is left out with its
// reason, as the code-runner leaves one whose objects the image lacks: an empty directory. Only the
// listed repository's own fetch failing ends the build.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DEFAULT_GIT_HOSTS, repoUrlCheck } from '@verdikta/stake-attestation-shared/control-proof';

import { BuilderError, Refusal } from './errors.js';
import { DEFAULT_FETCH_MAX_BYTES, dirBytes, fetchListedCommit, gitEnv } from './git.js';
import { run, tail } from './proc.js';

const MAX_DEPTH = 8;
/** Submodules fetched for one listed commit, nested ones included: each is a fetch from a URL the maker wrote. */
export const MAX_SUBMODULES = 64;
/** What all of a commit's submodule fetches may write together. */
export const MAX_SUBMODULE_FETCH_BYTES = DEFAULT_FETCH_MAX_BYTES;
// The code-runner's bounds on a checkout (code-runner/README.md, "The forced checkout").
const MAX_ENTRIES = 200000;
const MAX_BYTES = 512 * 1024 * 1024;
const MODES = new Set(['100644', '100755', '120000']);

async function git(gitDir, args, { timeoutMs, maxBytes, stdin = null }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vab-git-home-'));
  try {
    return await run('git', ['--literal-pathspecs', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'protocol.allow=never', '--git-dir', gitDir, ...args],
      { env: gitEnv({ home }), timeoutMs, maxBytes, stdin });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

/** A path git could check out on Linux: no empty, `.`, `..` or `.git` component, no NUL or newline. */
export function isTreePath(p) {
  if (!p || p.length > 4000 || /[\0\n\r]/.test(p)) return false;
  return p.split('/').every((c) => c !== '' && c !== '.' && c !== '..' && c.toLowerCase() !== '.git');
}

/** A submodule's https URL from the commit's .gitmodules; relative URLs resolve against the superproject's. */
async function submoduleUrl(gitDir, commit, subPath, superUrl, timeoutMs, gitHosts) {
  const list = await git(gitDir, ['config', '--blob', `${commit}:.gitmodules`, '--no-includes', '-z', '--get-regexp', '^submodule\\..*\\.path$'], { timeoutMs });
  if (list.exitCode !== 0) return null;
  let name = null;
  for (const rec of list.stdout.toString('utf8').split('\0')) {
    const nl = rec.indexOf('\n');
    if (nl !== -1 && rec.slice(nl + 1) === subPath) name = rec.slice('submodule.'.length, nl - '.path'.length);
  }
  if (name === null) return null;
  const u = await git(gitDir, ['config', '--blob', `${commit}:.gitmodules`, '--no-includes', '--get', `submodule.${name}.url`], { timeoutMs });
  if (u.exitCode !== 0) return null;
  return submoduleHttpsUrl(u.stdout.toString('utf8').trim(), superUrl, gitHosts);
}

/**
 * The https form of a submodule URL: relative URLs against the superproject's, and the ssh and
 * git:// forms of a host's repository as that host's https URL. The transport does not matter
 * for integrity: the submodule is fetched by the commit id its gitlink records.
 *
 * The URL is the maker's to write (.gitmodules is a file of the listed commit), and the builder fetches it from
 * its own network: so it is held to the rule the listing's own repository is held to (repoUrlCheck): exactly
 * https://<host>/<owner>/<name>, no port, credentials, query or escape, on a host of `gitHosts`. Before
 * (review 2026-12-09) any https URL passed, https://localhost:5005/api and a private address among them.
 * @param {string} raw - the URL as .gitmodules has it
 * @param {string} superUrl - the superproject's URL
 * @param {string[]} [gitHosts] - the hosts this builder reads (config.control.gitHosts)
 * @returns {string|null} null for anything else (file://, plain http, a local path, another host)
 */
export function submoduleHttpsUrl(raw, superUrl, gitHosts = DEFAULT_GIT_HOSTS) {
  if (typeof raw !== 'string' || raw.length > 1024) return null;
  let s = raw;
  const scp = /^[A-Za-z0-9._-]+@([A-Za-z0-9.-]+):(?!\/)(.+)$/.exec(s);
  if (scp) s = `https://${scp[1]}/${scp[2]}`;
  else if (/^(?:ssh:\/\/(?:[A-Za-z0-9._-]+@)?|git:\/\/)/.test(s)) s = s.replace(/^(?:ssh:\/\/(?:[A-Za-z0-9._-]+@)?|git:\/\/)([^/:]+)(?::[0-9]+)?\//, 'https://$1/');
  let url;
  try {
    url = /^\.\.?\//.test(s) ? new URL(s, `${superUrl.replace(/\/+$/, '')}/`).href : new URL(s).href;
  } catch {
    return null;
  }
  if (!/^https:\/\/[^/\s]+\/\S+$/.test(url) || /^https:\/\/[^/]*@/.test(url)) return null;
  const plain = url.replace(/\/$/, '');
  return repoUrlCheck(plain, gitHosts).ok ? plain : null;
}

/** The blobs' bytes, by id, through one `git cat-file --batch`. */
export async function readBlobs(gitDir, ids, timeoutMs) {
  const out = new Map();
  if (ids.length === 0) return out;
  const r = await git(gitDir, ['cat-file', '--batch'], { timeoutMs, maxBytes: MAX_BYTES + 64 * ids.length + 1024, stdin: `${ids.join('\n')}\n` });
  if (r.exitCode !== 0 || r.stdoutTruncated) throw new BuilderError('SOURCE_READ_FAILED', `git cat-file --batch: ${tail(r.stderr, 500).trim() || 'the output was cut'}`);
  const buf = r.stdout;
  let at = 0;
  for (const id of ids) {
    const nl = buf.indexOf(0x0a, at);
    const [got, type, size] = buf.subarray(at, nl).toString('utf8').split(' ');
    if (got !== id || type !== 'blob' || !/^[0-9]+$/.test(size)) throw new BuilderError('SOURCE_READ_FAILED', `git cat-file --batch did not return the blob ${id}`);
    const n = Number(size);
    out.set(id, buf.subarray(nl + 1, nl + 1 + n));
    at = nl + 1 + n + 1;
  }
  return out;
}

/**
 * The listed commit's own entries, as `git ls-tree -r` lists them at it: each file and symbolic link with its mode,
 * object and size, and each submodule as one entry (a gitlink, never what is inside it), in git's order, from the
 * objects in `gitDir` and never from a work tree. A path is its bytes as git keeps them; `path` is that text when it
 * is UTF-8 in its one spelling, else null (the runner takes no other path as a document candidate either).
 * @param {{ gitDir: string, commit: string, timeoutMs?: number }} o
 * @returns {Promise<{ path: string|null, mode: string, type: string, id: string, size: number|null }[]>}
 * @throws {BuilderError} SOURCE_READ_FAILED
 */
export async function listedEntries({ gitDir, commit, timeoutMs = 600000 }) {
  const r = await git(gitDir, ['ls-tree', '-r', '-z', '-l', '--full-tree', commit], { timeoutMs, maxBytes: 256 * 1024 * 1024 });
  if (r.exitCode !== 0 || r.stdoutTruncated) throw new BuilderError('SOURCE_READ_FAILED', `git ls-tree ${commit}: ${tail(r.stderr, 500).trim() || 'the output was cut'}`);
  const out = [];
  const buf = r.stdout;
  let at = 0;
  while (at < buf.length) {
    let end = buf.indexOf(0, at);
    if (end === -1) end = buf.length;
    const rec = buf.subarray(at, end);
    at = end + 1;
    if (rec.length === 0) continue;
    const tab = rec.indexOf(0x09);
    const [mode, type, id, size] = rec.subarray(0, tab).toString('latin1').split(/ +/);
    const bytes = rec.subarray(tab + 1);
    const text = bytes.toString('utf8');
    out.push({ path: Buffer.from(text, 'utf8').equals(bytes) ? text : null, mode, type, id, size: /^[0-9]+$/.test(size) ? Number(size) : null });
  }
  return out;
}

/**
 * Every file of the listed commit, submodules included, with its mode and bytes.
 * @param {object} o
 * @param {string} o.gitDir - the bare repository fetchListedCommit made
 * @param {string} o.repo - code_review.json's repo (relative submodule URLs resolve against it)
 * @param {string} o.baseCommit
 * @param {(url: string) => string|null} [o.mirrorFor]
 * @param {string} o.workDir - where submodules are fetched
 * @param {boolean} [o.submodules] - false: list each submodule as skipped instead of fetching it (the baseline scan)
 * @param {string[]} [o.gitHosts] - the hosts a submodule may be fetched from (config.control.gitHosts)
 * @param {number} [o.maxSubmodules] - submodules fetched at most, nested ones included; the rest are skipped
 * @param {number} [o.maxSubmoduleFetchBytes] - what their fetches may write together
 * @returns {Promise<{ entries: { path: string, mode: string, bytes: Buffer }[], skipped: { path: string, detail: string }[] }>}
 * @throws {Refusal} SOURCE_TREE_INVALID (a path git could not check out, a tree over the runner's bounds)
 * @throws {BuilderError} SOURCE_READ_FAILED
 */
export async function commitTree({ gitDir, repo, baseCommit, mirrorFor = () => null, workDir, timeoutMs = 600000, submodules = true,
  gitHosts = DEFAULT_GIT_HOSTS, maxSubmodules = MAX_SUBMODULES, maxSubmoduleFetchBytes = MAX_SUBMODULE_FETCH_BYTES }) {
  const entries = [];
  const skipped = [];
  let bytes = 0;
  let fetched = 0;
  let fetchRoom = maxSubmoduleFetchBytes;

  async function walk(dir, commit, url, prefix, depth) {
    const r = await git(dir, ['ls-tree', '-r', '-z', '--full-tree', commit], { timeoutMs, maxBytes: 256 * 1024 * 1024 });
    if (r.exitCode !== 0 || r.stdoutTruncated) throw new BuilderError('SOURCE_READ_FAILED', `git ls-tree ${commit}: ${tail(r.stderr, 500).trim()}`);
    const blobs = [];
    for (const rec of r.stdout.toString('utf8').split('\0')) {
      if (!rec) continue;
      const tab = rec.indexOf('\t');
      const [mode, type, id] = rec.slice(0, tab).split(' ');
      const p = rec.slice(tab + 1);
      const full = `${prefix}${p}`;
      if (!isTreePath(full)) throw new Refusal('SOURCE_TREE_INVALID', `the listed commit has a path git cannot check out: ${JSON.stringify(full.slice(0, 200))}`);
      if (type === 'commit') {
        if (!submodules) {
          skipped.push({ path: full, detail: 'a submodule: not fetched' });
          continue;
        }
        if (depth >= MAX_DEPTH) {
          skipped.push({ path: full, detail: `submodules nest deeper than ${MAX_DEPTH}` });
          continue;
        }
        const subUrl = await submoduleUrl(dir, commit, p, url, timeoutMs, gitHosts);
        if (!subUrl) {
          skipped.push({ path: full, detail: 'no https URL for it in .gitmodules on a host this builder reads' });
          continue;
        }
        if (fetched >= maxSubmodules) {
          skipped.push({ path: full, detail: `more than ${maxSubmodules} submodules` });
          continue;
        }
        if (fetchRoom <= 0) {
          skipped.push({ path: full, detail: `the submodules' fetches passed ${maxSubmoduleFetchBytes} bytes` });
          continue;
        }
        const target = path.join(workDir, `submodule-${fetched}.git`);
        fetched += 1;
        try {
          await fetchListedCommit({ repo: subUrl, baseCommit: id, mirror: mirrorFor(subUrl), dir: target, timeoutMs, maxBytes: fetchRoom });
        } catch (err) {
          // A submodule that cannot be fetched is left out with its reason, never the end of the build (second review
          // 2026-12-09): since redirects are not followed, a URL that is an old name of a renamed repository fails
          // here on every try, though the image's own `git submodule update` followed it. The listed repository's
          // own fetch stays strict (the caller's). A contract whose verified sources sit under a submodule left out
          // is refused by the source check (SOURCE_SUBMODULE_UNVERIFIABLE), so leaving one out accepts nothing.
          const unfetchable = err instanceof BuilderError && err.code === 'REPO_FETCH_FAILED';
          if (!(err instanceof Refusal) && !unfetchable) throw err;
          fetchRoom -= dirBytes(target);
          let detail = `${subUrl} has no commit ${id}`;
          if (err.code === 'REPO_TOO_LARGE') detail = `fetching ${subUrl} passed the size the builder reads`;
          else if (unfetchable) detail = `${subUrl} could not be fetched; the builder follows no redirect, so a URL that is an old name of a renamed or moved repository is not fetched: name the repository's present URL in .gitmodules (${tail(String(err.detail ?? ''), 300).trim().replace(/\s+/g, ' ')})`;
          skipped.push({ path: full, detail });
          continue;
        }
        fetchRoom -= dirBytes(target);
        await walk(target, id, subUrl, `${full}/`, depth + 1);
      } else if (type === 'blob' && MODES.has(mode)) {
        blobs.push({ path: full, mode, id });
      } else {
        throw new Refusal('SOURCE_TREE_INVALID', `the listed commit has an entry git cannot check out: ${JSON.stringify(full.slice(0, 200))} (${mode} ${type})`);
      }
    }
    if (entries.length + blobs.length > MAX_ENTRIES) throw new Refusal('SOURCE_TREE_INVALID', `the listed commit has more than ${MAX_ENTRIES} files`);
    const contents = await readBlobs(dir, [...new Set(blobs.map((b) => b.id))], timeoutMs);
    for (const b of blobs) {
      const content = contents.get(b.id);
      bytes += content.length;
      if (bytes > MAX_BYTES) throw new Refusal('SOURCE_TREE_INVALID', `the listed commit's files exceed ${MAX_BYTES} bytes`);
      entries.push({ path: b.path, mode: b.mode, bytes: content });
    }
  }

  await walk(gitDir, baseCommit, repo, '', 0);
  return { entries, skipped };
}

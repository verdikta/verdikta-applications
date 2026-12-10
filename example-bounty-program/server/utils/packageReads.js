/**
 * A record, on disk, of the evaluation packages the sync is reading right now.
 *
 * The sync reads the package of every BountyCreated on its own, and anyone can send one for a few
 * wei naming any CID. If reading a package ever kills or hangs the process (review 2026-12-09, H4:
 * an archive that was only a central directory did), the job is never stored, so the restarted
 * sync meets the same event and reads the same package: a crash loop, with the round keeper in the
 * same process. So the CID is written here BEFORE its bytes are opened and removed when the read
 * returns, however it returns. A CID found here at the start of a read was being read when the
 * process last died; after MAX_UNFINISHED such reads the package is not opened again and the job is
 * recorded without its metadata. The entry stays as the tombstone, for TOMBSTONE_TTL_MS: a process
 * also dies for other reasons (a deploy, the OOM killer over another request) while a package is
 * open, and a package wrongly blamed twice should not stay unread for good.
 *
 * File: { [cid]: { n: unfinishedReads, at: msOfLastBegin } } (a bare number, the first format, is
 * read as a mark made now).
 */
const fs = require('fs');
const path = require('path');

const MAX_UNFINISHED = 2;
const MAX_TRACKED = 500;
const TOMBSTONE_TTL_MS = Number(process.env.PACKAGE_READ_TOMBSTONE_TTL_MS) || 3 * 24 * 60 * 60 * 1000;

function defaultFile() {
  // No file under test: suites run in parallel and must not write into a live data directory.
  if (process.env.NODE_ENV === 'test') return null;
  const network = require('../config').network || 'base-sepolia';
  return path.join(__dirname, `../data/${network}/package-reads.json`);
}

function createPackageReads(file = defaultFile(), { ttlMs = TOMBSTONE_TTL_MS, now = Date.now } = {}) {
  let state = null;   // { [cid]: { n, at } }
  const load = () => {
    if (state) return state;
    state = {};
    if (file) {
      try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          for (const [cid, v] of Object.entries(parsed)) {
            const n = v && typeof v === 'object' ? v.n : v;
            const at = v && typeof v === 'object' && Number.isFinite(v.at) ? v.at : now();
            if (Number.isInteger(n) && n > 0) state[cid] = { n, at };
          }
        }
      } catch { /* no file yet, or unreadable: start empty */ }
    }
    return state;
  };
  /** Drop marks older than the TTL (a mark from the future counts as made now). True if any went. */
  const expire = (s) => {
    const t = now();
    let dropped = false;
    for (const [cid, v] of Object.entries(s)) {
      if (v.at > t) v.at = t;
      if (t - v.at >= ttlMs) { delete s[cid]; dropped = true; }
    }
    return dropped;
  };
  const count = (s, key) => (Object.prototype.hasOwnProperty.call(s, key) ? s[key].n : 0);
  const save = () => {
    if (!file) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(state));
      fs.renameSync(tmp, file);
    } catch { /* best effort: without the file the guard is only as good as the directory check */ }
  };
  return {
    /** False when this CID's read was left unfinished MAX_UNFINISHED times: do not open it. */
    begin(cid) {
      const s = load();
      const key = String(cid || '').slice(0, 200);
      if (!key) return true;
      const dropped = expire(s);
      if (count(s, key) >= MAX_UNFINISHED) { if (dropped) save(); return false; }
      if (!count(s, key) && Object.keys(s).length >= MAX_TRACKED) {
        // Drop a read that is not a tombstone yet; tombstones are what this file is for.
        const victim = Object.keys(s).find((k) => s[k].n < MAX_UNFINISHED) || Object.keys(s)[0];
        delete s[victim];
      }
      s[key] = { n: count(s, key) + 1, at: now() };
      save();
      return true;
    },
    /** The read returned (with a result or an error): forget it. */
    end(cid) {
      const s = load();
      const key = String(cid || '').slice(0, 200);
      if (count(s, key)) { delete s[key]; save(); }
    },
    unfinished(cid) {
      const s = load();
      expire(s);
      return count(s, String(cid || '').slice(0, 200));
    },
  };
}

module.exports = { createPackageReads, packageReads: createPackageReads(), MAX_UNFINISHED, TOMBSTONE_TTL_MS };

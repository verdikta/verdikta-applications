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
 * recorded without its metadata. The entry stays as the tombstone.
 */
const fs = require('fs');
const path = require('path');

const MAX_UNFINISHED = 2;
const MAX_TRACKED = 500;

function defaultFile() {
  // No file under test: suites run in parallel and must not write into a live data directory.
  if (process.env.NODE_ENV === 'test') return null;
  const network = require('../config').network || 'base-sepolia';
  return path.join(__dirname, `../data/${network}/package-reads.json`);
}

function createPackageReads(file = defaultFile()) {
  let state = null;   // { [cid]: unfinishedReads }
  const load = () => {
    if (state) return state;
    state = {};
    if (file) {
      try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          for (const [cid, n] of Object.entries(parsed)) if (Number.isInteger(n) && n > 0) state[cid] = n;
        }
      } catch { /* no file yet, or unreadable: start empty */ }
    }
    return state;
  };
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
      if ((s[key] || 0) >= MAX_UNFINISHED) return false;
      if (!(key in s) && Object.keys(s).length >= MAX_TRACKED) {
        // Drop a read that is not a tombstone yet; tombstones are what this file is for.
        const victim = Object.keys(s).find((k) => s[k] < MAX_UNFINISHED) || Object.keys(s)[0];
        delete s[victim];
      }
      s[key] = (s[key] || 0) + 1;
      save();
      return true;
    },
    /** The read returned (with a result or an error): forget it. */
    end(cid) {
      const s = load();
      const key = String(cid || '').slice(0, 200);
      if (key in s) { delete s[key]; save(); }
    },
    unfinished(cid) { return load()[String(cid || '').slice(0, 200)] || 0; },
  };
}

module.exports = { createPackageReads, packageReads: createPackageReads(), MAX_UNFINISHED };

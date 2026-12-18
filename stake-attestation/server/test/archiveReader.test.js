// Security review 2026-12-09, M16: junk listings must not starve the archive reader. refreshArchives used
// to walk the opened listings in chain order, eight a run, and retry every failed one for ever, the closed
// ones included: about 130 junk listings kept an honest listing opened after them unread indefinitely.
// And "one wrong gateway answer stored as final": bytes nobody can check against the CID say nothing.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { ENDED_MAX_ATTEMPTS, FINAL_RETRY_MS, MAX_ATTEMPTS, RETRY_RESERVED, refreshArchives } from '../src/site/archives.js';
import { buildListingArchives } from '../src/listing/archives.js';
import { rawCid } from '../src/pinning/cid.js';
import { draftSpec, fakeBuilder } from './helpers/fixtures.js';

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const HOUR = 3600_000;
const newStore = (archives = {}) => ({ state: { archives }, locked: true, transact(fn) { fn(this.state); } });
const raw = (text) => rawCid(Buffer.from(text));

describe('the archive reader under junk listings (M16)', () => {
  /** The reviewer's simulation: N junk listings whose fetches each time out after D ms; an honest one opens after 48 h. */
  async function simulate(N, D, horizonH) {
    let t = 0;
    const store = newStore();
    const junk = Array.from({ length: N }, (_, i) => ({ listingCid: `junkL${i}`, disputeCid: `junkD${i}` }));
    const honest = { listingCid: 'HONESTL', disputeCid: 'HONESTD' };
    let honestAt = null;
    let junkFetches = 0;
    const fetchArchive = async (cid) => {
      if (cid.startsWith('HONEST')) { if (honestAt === null) honestAt = t; return Buffer.from('not a zip'); }
      junkFetches += 1; t += D; throw new Error('timed out');
    };
    const T0 = 48 * HOUR;
    while (t < T0 + horizonH * HOUR && honestAt === null) {
      const before = t;
      await refreshArchives({ fetchArchive, store, listings: t >= T0 ? [...junk, honest] : junk, now: () => t, maxBytes: 8 << 20, retryMs: 30000, logger: quiet });
      if (t === before) t += 15000; // the next sync
    }
    return { firstReadAfterMs: honestAt === null ? null : honestAt - T0, junkFetches };
  }

  for (const [N, D] of [[10, 90000], [130, 90000], [400, 90000], [130, 120000]]) {
    test(`${N} junk listings at ${D / 1000} s a fetch: an honest listing is read in the next run`, async () => {
      const r = await simulate(N, D, 24 * 30);
      assert.notEqual(r.firstReadAfterMs, null, 'never read within 30 days');
      // at most the run that was under way when it was listed (eight fetches), then it goes first
      assert.ok(r.firstReadAfterMs <= 8 * D + 15000, `first read after ${(r.firstReadAfterMs / HOUR).toFixed(2)} h`);
    });
  }

  test('never-tried CIDs go first (staked before ended), then the retries, the one waiting longest first', async () => {
    const order = [];
    const fetchArchive = async (cid) => { order.push(cid); throw new Error('down'); };
    const store = newStore({
      oldA: { ok: false, error: 'ARCHIVE_UNAVAILABLE', attempts: 2, retryAt: 500 },
      oldB: { ok: false, error: 'ARCHIVE_UNAVAILABLE', attempts: 2, retryAt: 100 },
      notYet: { ok: false, error: 'ARCHIVE_UNAVAILABLE', attempts: 1, retryAt: 5000 },
    });
    const listings = [
      { listingCid: 'oldA', disputeCid: 'oldB' },
      { listingCid: 'notYet', disputeCid: 'notYet' },
      { listingCid: 'endedNew', disputeCid: 'endedNew', closed: true },
      { listingCid: 'liveNew', disputeCid: 'liveNew2' },
    ];
    await refreshArchives({ fetchArchive, store, listings, now: () => 1000, maxBytes: 1 << 20, retryMs: 1000, logger: quiet });
    assert.deepEqual(order, ['liveNew', 'liveNew2', 'endedNew', 'oldB', 'oldA']);
  });

  test('a run takes eight, and a ninth never-tried CID is not pushed out by retries', async () => {
    const order = [];
    const fetchArchive = async (cid) => { order.push(cid); throw new Error('down'); };
    const archives = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`retry${i}`, { ok: false, error: 'ARCHIVE_UNAVAILABLE', attempts: 1, retryAt: i }]));
    const listings = [...Object.keys(archives).map((c) => ({ listingCid: c, disputeCid: c })), { listingCid: 'fresh', disputeCid: 'fresh' }];
    await refreshArchives({ fetchArchive, store: newStore(archives), listings, now: () => 1000, maxBytes: 1 << 20, retryMs: 1000, logger: quiet });
    assert.equal(order.length, 8);
    assert.equal(order[0], 'fresh');
    assert.deepEqual(order.slice(1), ['retry0', 'retry1', 'retry2', 'retry3', 'retry4', 'retry5', 'retry6']);
  });

  test('a staked listing\'s failures back off, then drop to one attempt a day; an ended listing\'s are given up', async () => {
    let t = 0;
    let fetches = 0;
    const fetchArchive = async () => { fetches += 1; throw new Error('down'); };
    const store = newStore();
    const run = (listings) => refreshArchives({ fetchArchive, store, listings, now: () => t, maxBytes: 1 << 20, retryMs: 1000, logger: quiet });
    const liveL = [{ listingCid: 'live', disputeCid: 'live' }];
    for (let i = 0; i < MAX_ATTEMPTS; i += 1) { await run(liveL); t = store.state.archives.live.retryAt; }
    assert.equal(store.state.archives.live.attempts, MAX_ATTEMPTS);
    assert.equal(fetches, MAX_ATTEMPTS);
    await run(liveL);
    assert.equal(store.state.archives.live.attempts, MAX_ATTEMPTS + 1);
    assert.equal(store.state.archives.live.retryAt - t, FINAL_RETRY_MS, 'the long final backoff');
    await run(liveL);
    assert.equal(fetches, MAX_ATTEMPTS + 1, 'not before its time');

    // the same CID once its listing has closed: no more retries
    t = store.state.archives.live.retryAt;
    await run([{ listingCid: 'live', disputeCid: 'live', closed: true }]);
    assert.equal(store.state.archives.live.gaveUp, true);
    assert.equal(store.state.archives.live.error, 'ARCHIVE_UNAVAILABLE');
    const after = fetches;
    t += 365 * 24 * HOUR;
    await run([{ listingCid: 'live', disputeCid: 'live', closed: true }]);
    assert.equal(fetches, after, 'a given-up CID is never fetched again');

    // a listing that ended before it was ever read gets a bounded number of reads
    fetches = 0;
    const ended = [{ listingCid: 'gone', disputeCid: 'gone', rolled: true }];
    for (let i = 0; i < ENDED_MAX_ATTEMPTS + 5; i += 1) { await run(ended); t += 7 * 24 * HOUR; }
    assert.equal(fetches, ENDED_MAX_ATTEMPTS);
    assert.equal(store.state.archives.gone.gaveUp, true);
    // while a CID that an ended listing shares with a staked one is still read
    fetches = 0;
    for (let i = 0; i < ENDED_MAX_ATTEMPTS + 2; i += 1) { await run([{ listingCid: 'both', disputeCid: 'both', closed: true }, { listingCid: 'both', disputeCid: 'both' }]); t += 7 * 24 * HOUR; }
    assert.equal(fetches, ENDED_MAX_ATTEMPTS + 2);
    assert.equal(store.state.archives.both.gaveUp, undefined);
  });
});

// Second review 2026-12-09: "given up" was honoured for good, and never-tried CIDs took every read of every run.
describe('a given-up CID that a live listing names again, and retries under a stream of new listings', () => {
  const cidOf = (n) => `bafkrei${String(n).padStart(52, 'a')}`;

  test('a listing closed while its gateway failed, then listed again with the same CIDs, is read', async () => {
    let t = 0;
    let up = false;
    let fetches = 0;
    const store = newStore();
    const fetchArchive = async () => { fetches += 1; if (!up) throw new Error('gateway 504'); return Buffer.from('not a zip'); };
    const [X, D] = [cidOf(1), cidOf(2)];
    const run = (listings) => refreshArchives({ fetchArchive, store, listings, now: () => t, maxBytes: 1 << 23, retryMs: 30000, logger: quiet });
    const closed = [{ listingCid: X, disputeCid: D, closed: true }];
    for (let i = 0; i < 10; i += 1) { await run(closed); t += 15 * 60_000; }
    assert.equal(store.state.archives[X].gaveUp, true);
    assert.equal(store.state.archives[D].gaveUp, true);
    assert.equal(fetches, 2 * ENDED_MAX_ATTEMPTS);

    // still down when the same CIDs are listed again: the count starts again, with a retry time, not given up
    await run([...closed, { listingCid: X, disputeCid: D }]);
    assert.equal(fetches, 2 * ENDED_MAX_ATTEMPTS + 2, 'both are read in the next run');
    assert.deepEqual(store.state.archives[X], { ok: false, error: 'ARCHIVE_UNAVAILABLE', attempts: 1, retryAt: t + 30000 });
    // the gateway recovers: the bytes are read and, hashing to nothing checkable here, answered for what they are
    up = true;
    t = store.state.archives[X].retryAt;
    await run([...closed, { listingCid: X, disputeCid: D }]);
    assert.notEqual(store.state.archives[X].error, 'ARCHIVE_UNAVAILABLE');
    assert.equal(store.state.archives[X].gaveUp, undefined);
  });

  test('a stranger\'s closed listing naming a maker\'s CIDs during gateway trouble does not keep the maker\'s unread', async () => {
    let t = 0;
    let up = false;
    const read = [];
    const store = newStore();
    const fetchArchive = async (cid) => { if (!up) throw new Error('timed out'); read.push(cid); return Buffer.from('zip'); };
    const [X, D] = [cidOf(3), cidOf(4)];
    const run = (listings) => refreshArchives({ fetchArchive, store, listings, now: () => t, maxBytes: 1 << 23, retryMs: 30000, logger: quiet });
    const strangers = [{ listingCid: X, disputeCid: D, closed: true }];
    for (let i = 0; i < 40 && !store.state.archives[X]?.gaveUp; i += 1) { await run(strangers); t += 15_000; }
    assert.equal(store.state.archives[X].gaveUp, true);
    up = true;
    await run(strangers);
    assert.deepEqual(read, [], 'given up while no live listing names it');
    // the maker funds: its listing is live and names the same CIDs
    await run([...strangers, { listingCid: X, disputeCid: D }]);
    assert.deepEqual(read, [X, D]);
    assert.equal(store.state.archives[X].gaveUp, undefined);
  });

  test('a given-up CID named again goes with the never-tried ones, ahead of retries', async () => {
    const order = [];
    const store = newStore({
      back: { ok: false, error: 'ARCHIVE_UNAVAILABLE', attempts: 3, gaveUp: true },
      retry: { ok: false, error: 'ARCHIVE_UNAVAILABLE', attempts: 1, retryAt: 0 },
    });
    await refreshArchives({ fetchArchive: async (cid) => { order.push(cid); throw new Error('down'); }, store, listings: [{ listingCid: 'retry', disputeCid: 'retry' }, { listingCid: 'back', disputeCid: 'back' }], now: () => 1000, maxBytes: 1 << 20, retryMs: 1000, logger: quiet });
    assert.deepEqual(order, ['back', 'retry']);
    assert.equal(store.state.archives.back.attempts, 1);
  });

  test('new listings every run do not starve a retry: part of each run is the retries\'', async () => {
    let t = 0;
    let n = 100;
    let honestTries = 0;
    const store = newStore();
    const [H, HD] = [cidOf(9), cidOf(8)];
    const fetchArchive = async (c) => {
      if (c === H || c === HD) { honestTries += 1; if (t < 60_000) throw new Error('not propagated yet'); return Buffer.from('zip'); }
      throw new Error('timed out');
    };
    const listings = [{ listingCid: H, disputeCid: HD }];
    const run = () => refreshArchives({ fetchArchive, store, listings, now: () => t, maxBytes: 1 << 23, retryMs: 30000, logger: quiet });
    await run(); // its first read fails: the pin has not spread yet
    assert.equal(store.state.archives[H].error, 'ARCHIVE_UNAVAILABLE');
    // four junk listings (eight new CIDs) opened and closed before every poll, for five minutes
    for (let i = 0; i < 20; i += 1) {
      for (let k = 0; k < 4; k += 1) listings.push({ listingCid: cidOf(n++), disputeCid: cidOf(n++), closed: true });
      await run();
      t += 15_000;
    }
    assert.notEqual(store.state.archives[H].error, 'ARCHIVE_UNAVAILABLE', 'the honest listing was read again under the stream');
    assert.notEqual(store.state.archives[HD].error, 'ARCHIVE_UNAVAILABLE');
    assert.ok(honestTries >= 4 && honestTries <= 8, `honest fetches: ${honestTries}`);
  });

  test('a run of eight: RETRY_RESERVED retries with never-tried CIDs waiting, and either side takes what the other leaves', async () => {
    const mk = (retries, fresh) => {
      const archives = Object.fromEntries(Array.from({ length: retries }, (_, i) => [`retry${i}`, { ok: false, error: 'ARCHIVE_UNAVAILABLE', attempts: 1, retryAt: i }]));
      const names = [...Object.keys(archives), ...Array.from({ length: fresh }, (_, i) => `fresh${i}`)];
      return { store: newStore(archives), listings: names.map((c) => ({ listingCid: c, disputeCid: c })) };
    };
    const orderOf = async ({ store, listings }) => {
      const order = [];
      await refreshArchives({ fetchArchive: async (cid) => { order.push(cid); throw new Error('down'); }, store, listings, now: () => 1000, maxBytes: 1 << 20, retryMs: 1000, logger: quiet });
      return order;
    };
    assert.equal(RETRY_RESERVED, 4);
    assert.deepEqual(await orderOf(mk(20, 20)), ['fresh0', 'fresh1', 'fresh2', 'fresh3', 'retry0', 'retry1', 'retry2', 'retry3']);
    assert.deepEqual(await orderOf(mk(2, 20)), ['fresh0', 'fresh1', 'fresh2', 'fresh3', 'fresh4', 'fresh5', 'retry0', 'retry1']);
    assert.deepEqual(await orderOf(mk(0, 20)), Array.from({ length: 8 }, (_, i) => `fresh${i}`));
  });
});

describe('a negative answer nobody could check is not final (7i)', () => {
  async function archive() {
    const draft = draftSpec();
    delete draft.stake.knownIssues;
    const made = await fakeBuilder().build({ draft, knownIssues: null });
    return { bytes: buildListingArchives(made.files).listing.bytes, devKeys: made.devTrust.keys };
  }

  test('a CID that is not raw sha2-256: an error page stored once is read again, and the archive then counts', async () => {
    const { bytes, devKeys } = await archive();
    const cid = 'QmNotARawCidSoNoHashCheckXXXXXXXXXXXXXXXXXXXXXX';
    let t = 0;
    let answer = Buffer.from('<html>504 Gateway Time-out</html>');
    const store = newStore();
    const run = () => refreshArchives({ fetchArchive: async () => answer, store, listings: [{ listingCid: cid, disputeCid: cid }], now: () => t, maxBytes: 1 << 24, retryMs: 1000, logger: quiet, devKeys: () => devKeys });
    await run();
    const first = store.state.archives[cid];
    assert.equal(first.ok, false);
    assert.notEqual(first.error, 'ARCHIVE_UNAVAILABLE', 'the reason read is kept');
    assert.equal(first.retryAt, 1000, 'with a time to read it again');
    answer = bytes;
    await run();
    assert.equal(store.state.archives[cid].ok, false, 'not before the backoff');
    t = 1000;
    await run();
    assert.equal(store.state.archives[cid].ok, true);
  });

  test('an answer stored as final by an earlier version is read again when its CID could not be checked', async () => {
    const { bytes, devKeys } = await archive();
    const cid = 'QmNotARawCidSoNoHashCheckXXXXXXXXXXXXXXXXXXXXXX';
    const store = newStore({ [cid]: { ok: false, error: 'ARCHIVE_INVALID' } });
    await refreshArchives({ fetchArchive: async () => bytes, store, listings: [{ listingCid: cid, disputeCid: cid }], now: () => 0, maxBytes: 1 << 24, retryMs: 1000, logger: quiet, devKeys: () => devKeys });
    assert.equal(store.state.archives[cid].ok, true);
  });

  test('a raw sha2-256 CID: bytes that hash to it and are not an archive are final; bytes that do not are not', async () => {
    const junk = Buffer.from('not a zip, and exactly these bytes');
    const cid = raw('not a zip, and exactly these bytes');
    let fetches = 0;
    const store = newStore();
    const run = (answer, t) => refreshArchives({ fetchArchive: async () => { fetches += 1; return answer; }, store, listings: [{ listingCid: cid, disputeCid: cid }], now: () => t, maxBytes: 1 << 24, retryMs: 1000, logger: quiet });
    await run(Buffer.from('some other bytes'), 0);
    assert.equal(store.state.archives[cid].error, 'ARCHIVE_NOT_CID');
    assert.equal(store.state.archives[cid].retryAt, 1000, 'what came was not the archive: read again');
    await run(junk, 1000);
    assert.equal(store.state.archives[cid].ok, false);
    assert.equal(store.state.archives[cid].retryAt, undefined);
    await run(junk, 10 * 24 * HOUR);
    assert.equal(fetches, 2, 'final: the checked bytes are what the archive is');
  });
});

// Security review 2026-12-09, "one wrong gateway answer stored as final": a justification under a CID that is
// not raw sha2-256 is answered by a gateway whose bytes nothing here can check. An `other` read from it is
// read again, with a backoff and a bound, before it is final; under a raw sha2-256 CID it is final at once.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { integrityByListing } from '../src/record/integrity.js';
import { UNCHECKED_CONFIRMATIONS, UNCHECKED_MAX_REREADS, refreshEvidence } from '../src/site/evidence.js';
import { integrityUpload, juryUpload } from './helpers/evidence.js';

const UNCHECKED = `Qm${'u'.repeat(44)}`;
const CHECKED = `bafkrei${'c'.repeat(52)}`;
const claimOf = (justificationCid) => ({ claimId: '1', listingId: '1', state: 'Settled', outcome: 'DUPLICATE', justificationCid });
const wrong = Buffer.from(JSON.stringify({ justification: 'some other upload a gateway answered with' }));

function setup(cid, evidence = {}) {
  const store = { locked: true, state: { evidence }, transact(fn) { return fn(this.state); } };
  const clock = { t: 0 };
  const asked = [];
  let answer = wrong;
  const run = () => refreshEvidence({ store, claims: [claimOf(cid)], now: () => clock.t, retryMs: 1000, logger: { warn() {} },
    fetchJustification: async (c) => { asked.push(c); if (answer instanceof Error) throw answer; return answer; } });
  const failed = () => integrityByListing({ claims: [claimOf(cid)], readings: store.state.evidence, listingIds: ['1'] })['1'].failed;
  return { store, clock, asked, run, failed, set: (a) => { answer = a; } };
}

test('an unchecked `other` is used at once, read again after a backoff, and replaced when the upload then reads as an integrity failure', async () => {
  const s = setup(UNCHECKED);
  await s.run();
  const first = s.store.state.evidence[UNCHECKED];
  assert.equal(first.says, 'other');
  assert.equal(first.confirmations, 1);
  assert.equal(first.nextAt, 1000);
  assert.equal(s.failed(), 0);
  await s.run();
  assert.equal(s.asked.length, 1, 'not before its time');
  s.set(integrityUpload());
  s.clock.t = 1000;
  await s.run();
  assert.equal(s.store.state.evidence[UNCHECKED].says, 'integrity');
  assert.equal(s.failed(), 1, 'the failure a wrong gateway answer hid is counted');
  // second review 2026-12-09: it is confirmed as an `other` is, by the same number of reads, and then final
  assert.equal(s.store.state.evidence[UNCHECKED].confirmations, 1);
  assert.notEqual(s.store.state.evidence[UNCHECKED].nextAt, undefined, 'an unchecked integrity reading is read again too');
  for (let i = 0; i < UNCHECKED_CONFIRMATIONS + 3; i += 1) { s.clock.t += 10 ** 9; await s.run(); }
  assert.equal(s.asked.length, 1 + UNCHECKED_CONFIRMATIONS);
  assert.equal(s.store.state.evidence[UNCHECKED].confirmations, UNCHECKED_CONFIRMATIONS);
  assert.equal(s.store.state.evidence[UNCHECKED].nextAt, undefined);
  assert.equal(s.failed(), 1);
});

// Second review 2026-12-09: an `integrity` reading under an unverifiable CID was final at once, so one wrong gateway
// answer marked a plain DUPLICATE as a failed integrity check for good.
test('an unchecked `integrity` is used at once, read again, and replaced when the upload then reads as a plain duplicate', async () => {
  const s = setup(UNCHECKED);
  s.set(integrityUpload()); // the wrong answer: some other claim's upload
  await s.run();
  const first = s.store.state.evidence[UNCHECKED];
  assert.equal(first.says, 'integrity');
  assert.equal(first.confirmations, 1);
  assert.equal(first.nextAt, 1000);
  assert.equal(s.failed(), 1);
  s.set(juryUpload());
  s.clock.t = 1000;
  await s.run();
  assert.equal(s.store.state.evidence[UNCHECKED].says, 'other');
  assert.equal(s.failed(), 0, 'the wrong answer does not stand');
  for (let i = 0; i < UNCHECKED_CONFIRMATIONS + 3; i += 1) { s.clock.t += 10 ** 9; await s.run(); }
  assert.equal(s.store.state.evidence[UNCHECKED].says, 'other');
  assert.equal(s.store.state.evidence[UNCHECKED].nextAt, undefined);
  assert.equal(s.asked.length, 1 + UNCHECKED_CONFIRMATIONS);

  // an integrity reading stored as final by the earlier code is read again; under a raw sha2-256 CID it is final at once
  const old = setup(UNCHECKED, { [UNCHECKED]: { says: 'integrity', checks: ['x'] } });
  old.set(juryUpload());
  await old.run();
  assert.equal(old.store.state.evidence[UNCHECKED].says, 'other');
  const c = setup(CHECKED);
  c.set(integrityUpload());
  await c.run();
  c.clock.t += 10 ** 9;
  await c.run();
  assert.equal(c.asked.length, 1);
  assert.equal(c.store.state.evidence[CHECKED].says, 'integrity');
  assert.equal(c.store.state.evidence[CHECKED].nextAt, undefined);
});

test('the same unchecked answer read the set number of times is final; reads that fail keep it and are bounded', async () => {
  const s = setup(UNCHECKED);
  s.set(juryUpload());
  for (let i = 0; i < UNCHECKED_CONFIRMATIONS + 3; i += 1) { await s.run(); s.clock.t += 10 ** 8; }
  assert.equal(s.asked.length, UNCHECKED_CONFIRMATIONS);
  assert.equal(s.store.state.evidence[UNCHECKED].confirmations, UNCHECKED_CONFIRMATIONS);
  assert.equal(s.store.state.evidence[UNCHECKED].nextAt, undefined);

  const f = setup(UNCHECKED);
  f.set(juryUpload());
  await f.run();
  const kept = { ...f.store.state.evidence[UNCHECKED] };
  f.set(new Error('down'));
  for (let i = 0; i < UNCHECKED_MAX_REREADS + 4; i += 1) { f.clock.t += 10 ** 8; await f.run(); }
  assert.equal(f.asked.length, 1 + UNCHECKED_MAX_REREADS);
  const now = f.store.state.evidence[UNCHECKED];
  assert.equal(now.says, kept.says, 'a read that fails never replaces an answer');
  assert.equal(now.unread, undefined);
  assert.equal(now.nextAt, undefined);
});

test('an answer under a raw sha2-256 CID is final at once, and one stored as final before under an unchecked CID is read again', async () => {
  const c = setup(CHECKED);
  await c.run();
  c.clock.t += 10 ** 9;
  await c.run();
  assert.equal(c.asked.length, 1);
  assert.equal(c.store.state.evidence[CHECKED].nextAt, undefined);

  const old = setup(UNCHECKED, { [UNCHECKED]: { says: 'other', settlement: null, checks: null } });
  old.set(integrityUpload());
  await old.run();
  assert.equal(old.store.state.evidence[UNCHECKED].says, 'integrity');
});

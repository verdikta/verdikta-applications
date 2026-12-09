// Security review 2026-12-09, H5 (a creator narrows the jury by excluding classes) and H6 (M = K):
// no contract change, so the client must show both terms wherever a hunter decides.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  JURY_NARROWED, JURY_ALL_SEATS, API_FIELDS, NOTICE_CODES, unpackExcludedClasses, apiJuryFacts, juryTerms, isLinkedOnChain,
} from '../../src/utils/juryTerms.js';

const read = (rel) => fs.readFileSync(new URL(`../../src/${rel}`, import.meta.url), 'utf8');

test('excludedClasses unpacks as the escrow packs it: 64 bits per class, first class highest', () => {
  assert.deepEqual(unpackExcludedClasses(0n), []);
  assert.deepEqual(unpackExcludedClasses((555n << 64n) | 777n), ['555', '777']);   // onchain/test/BountyEscrow.v2.test.js
  assert.deepEqual(unpackExcludedClasses(128n), ['128']);
  assert.deepEqual(unpackExcludedClasses(((1n << 192n) | (2n << 128n) | (3n << 64n) | 4n).toString()), ['1', '2', '3', '4']);
  assert.deepEqual(unpackExcludedClasses('not a number'), []);
  assert.deepEqual(unpackExcludedClasses(undefined), []);
});

test('a chain read with excluded classes gives the narrowed notice, naming the classes', () => {
  const t = juryTerms({ job: { jobId: 3 }, chain: { excludedPacked: (128n << 64n) | 129n, K: 6, M: 5 } });
  assert.equal(t.narrowed.code, 'JURY_NARROWED_BY_CREATOR');
  assert.deepEqual(t.narrowed.classes, ['128', '129']);
  assert.match(t.narrowed.text, /excluded classes 128, 129 from its juries/);
  assert.match(t.narrowed.text, /bond to the creator/);
  assert.equal(t.allSeats, null);
  assert.equal(t.source, 'chain');
  assert.deepEqual(t.checked, { excluded: true, seats: true });
  assert.equal(t.mismatch, null);
});

test('M = K gives the all-seats notice from the chain or from the job record; M < K gives none', () => {
  const chain = juryTerms({ job: {}, chain: { excludedPacked: 0n, K: 6, M: 6 } });
  assert.equal(chain.allSeats.code, 'JURY_NEEDS_EVERY_COMMIT');
  assert.match(chain.allSeats.text, /promotes all 6 of the 6 arbiters it draws \(M = K\)/);
  assert.equal(chain.narrowed, null);
  const api = juryTerms({ job: { decisionSettings: { jury: { K: 4, M: 4, N: 3, P: 2, timeout: 900 } } } });
  assert.equal(api.allSeats.K, 4);
  assert.equal(api.source, 'api');
  assert.equal(api.checked.excluded, false, 'the job record alone does not establish that the jury is not narrowed');
  assert.equal(juryTerms({ job: { decisionSettings: { jury: { K: 6, M: 5 } } }, chain: { excludedPacked: 0n, K: 6, M: 5 } }).allSeats, null);
});

test('nothing read is not "nothing found"', () => {
  const t = juryTerms({ job: { jobId: 1 } });
  assert.equal(t.narrowed, null);
  assert.equal(t.allSeats, null);
  assert.equal(t.source, 'none');
  assert.deepEqual(t.checked, { excluded: false, seats: false });
});

test('the API fields confirm the chain, and the stricter reading wins when they differ (M14: the record may be the creator\'s claim)', () => {
  // the record says an ordinary jury; the chain says narrowed and M = K
  const lied = juryTerms({
    job: { excludedClasses: [], decisionSettings: { jury: { K: 6, M: 5 } } },
    chain: { excludedPacked: 128n, K: 3, M: 3 },
  });
  assert.deepEqual(lied.narrowed.classes, ['128']);
  assert.equal(lied.allSeats.K, 3);
  assert.equal(lied.source, 'chain+api');
  assert.match(lied.mismatch, /excluded classes and the jury \(K, M\)/);
  // agreement: no mismatch
  const same = juryTerms({ job: { excludedClasses: ['128'], decisionSettings: { jury: { K: 6, M: 5 } } }, chain: { excludedPacked: 128n, K: 6, M: 5 } });
  assert.equal(same.mismatch, null);
  assert.deepEqual(same.narrowed.classes, ['128']);
  // the API alone (chain unreadable) is enough to show the notice, in each way it says it
  const serverNotice = { code: 'JURY_NARROWED_BY_CREATOR', label: 'The creator narrowed the jury pool', text: 'server text with the pool' };
  for (const job of [{ excludedClasses: [128, 129] }, { juryNarrowed: true }, { noticeCodes: ['CREATOR_TRUST_REQUIRED', 'JURY_NARROWED_BY_CREATOR'] },
    { juryNarrowedNotice: serverNotice, excludedClasses: [7] }, { juryNarrowedNotice: serverNotice }]) {
    const t = juryTerms({ job });
    assert.ok(t.narrowed, JSON.stringify(job));
    assert.equal(t.checked.excluded, true);
  }
  assert.equal(juryTerms({ job: { juryNarrowedNotice: serverNotice, excludedClasses: [7] } }).narrowed.text, 'server text with the pool');
  assert.deepEqual(apiJuryFacts({}).excluded, null);
});

test('the API fields are the server\'s: null means "not read yet", and the server\'s notices are shown as given', () => {
  assert.deepEqual({ ...API_FIELDS }, {
    excluded: 'excludedClasses', narrowed: 'juryNarrowed', allSeats: 'juryNeedsEveryCommit', noticeCodes: 'noticeCodes',
    narrowedNotice: 'juryNarrowedNotice', allSeatsNotice: 'juryNotice', presetNotice: 'juryPresetNotice', termsNotice: 'termsNotice',
    pool: 'juryPool', termsSource: 'termsSource',
  });
  // not read yet: nothing is established, so the page keeps its direct read (and its "not checked" notice)
  const unread = juryTerms({ job: { excludedClasses: null, juryNarrowed: null, juryNeedsEveryCommit: false, noticeCodes: [], termsSource: 'unverified' } });
  assert.equal(unread.narrowed, null);
  assert.equal(unread.checked.excluded, false);
  assert.equal(unread.termsUnverified.code, 'TERMS_NOT_READ_FROM_CHAIN');
  // read by the server, not narrowed: established
  const plain = juryTerms({ job: { excludedClasses: [], juryNarrowed: false, juryNeedsEveryCommit: false, noticeCodes: [], termsSource: 'chain' } });
  assert.equal(plain.narrowed, null);
  assert.equal(plain.checked.excluded, true);
  assert.equal(plain.termsUnverified, null);
  assert.equal(plain.preset, null);
  // `juryNotice` is the M = K notice, not the narrowed one
  const mk = juryTerms({ job: { juryNeedsEveryCommit: true, juryNotice: { code: 'JURY_NEEDS_EVERY_COMMIT', label: 'Every drawn arbiter must commit', text: 'server M = K text' }, excludedClasses: [], juryNarrowed: false } });
  assert.equal(mk.narrowed, null);
  assert.equal(mk.allSeats.code, NOTICE_CODES.allSeats);
  assert.equal(mk.allSeats.text, 'server M = K text');
  // list records carry codes only
  const list = juryTerms({ job: { noticeCodes: ['JURY_NEEDS_EVERY_COMMIT', 'JURY_NOT_A_SIZE_CLASS', 'TERMS_NOT_READ_FROM_CHAIN'] } });
  assert.ok(list.allSeats && list.preset && list.termsUnverified);
  assert.equal(list.preset.code, 'JURY_NOT_A_SIZE_CLASS');
  // the detail's preset notice is the server's text; a notice with another code in that field is not shown
  assert.equal(juryTerms({ job: { juryPresetNotice: { code: 'JURY_NOT_A_SIZE_CLASS', label: 'L', text: 'T' } } }).preset.text, 'T');
  assert.equal(juryTerms({ job: { juryPresetNotice: { code: 'OTHER', label: 'L', text: 'T' } } }).preset, null);
  assert.equal(juryTerms({ job: { juryNarrowedNotice: { code: 'JURY_NEEDS_EVERY_COMMIT', label: 'L', text: 'T' } } }).narrowed, null);
  // the pool the server counted goes into the fallback sentence when the server's own notice is absent
  const pooled = juryTerms({ job: { classId: 128, excludedClasses: [129], juryNarrowed: true, juryPool: { eligibleCount: 2, beforeExclusion: 9, distinctOwners: 1, creatorOperatedCount: 2, K: 6 } } });
  assert.match(pooled.narrowed.text, /Right now 2 arbiters can be drawn \(9 are registered in class 128 before the exclusion\), run by 1 operator; 2 of them are operated by this bounty's creator; the jury draws 6/);
  // the chain names a class the server's notice does not: the server's sentence is not reused
  const differs = juryTerms({ job: { excludedClasses: [129], juryNarrowedNotice: { code: 'JURY_NARROWED_BY_CREATOR', label: 'L', text: 'only 129' } }, chain: { excludedPacked: (129n << 64n) | 130n, K: 6, M: 5 } });
  assert.deepEqual(differs.narrowed.classes.sort(), ['129', '130']);
  assert.match(differs.narrowed.text, /129, 130|130, 129/);
  assert.ok(differs.mismatch);
});

test('a bounty is read from the chain only once it is linked', () => {
  assert.equal(isLinkedOnChain({ jobId: 0, onChain: true }), true);
  assert.equal(isLinkedOnChain({ jobId: 4, syncedFromBlockchain: true }), true);
  assert.equal(isLinkedOnChain({ jobId: 4 }), false);
  assert.equal(isLinkedOnChain(null), false);
});

test('the list, the bounty page, the submit page and the create form show the notices; the service reads the escrow', () => {
  const component = read('components/JuryTermsNotice.jsx');
  for (const cls of ['jury-narrowed-notice', 'jury-all-seats-notice', 'jury-preset-notice', 'terms-unverified-notice', 'jury-terms-unread-notice', 'jury-narrowed-badge', 'jury-all-seats-badge']) {
    assert.ok(component.includes(cls), `the component has no ${cls}`);
  }
  assert.ok(component.includes('getJuryTerms('), 'the component does not read the chain');
  assert.ok(read('pages/Home.jsx').includes('<JuryTermsBadges job={job}'), 'the list shows no badge');
  const details = read('pages/BountyDetails.jsx');
  assert.ok(details.includes('<JuryTermsNotices job={job} variant="section"') && details.includes('<JuryTermsBadges job={job}'));
  assert.ok(read('pages/SubmitWork.jsx').includes('<JuryTermsNotices job={job} variant="alert"'), 'the submit page shows no notice');
  const create = read('pages/CreateBounty.jsx');
  assert.ok(create.includes('JURY_ALL_SEATS.creator') && create.includes('jury-all-seats-notice'), 'the create form does not warn about M = K');
  const service = read('services/contractService.js');
  assert.ok(/c\.excludedClasses\(bountyId\)/.test(service) && /juryM/.test(service), 'getJuryTerms does not read excludedClasses and the jury');
  assert.ok(JURY_NARROWED.label.length > 0 && JURY_ALL_SEATS.label.length > 0);
  // the oracle-check counts say they are over the narrowed pool
  assert.ok(read('pages/Home.jsx').includes('oracle-check-after-exclusion') && read('components/ClassTrustNote.jsx').includes("' after exclusion'"));
  // the ABI the client ships has the view
  const abi = JSON.parse(fs.readFileSync(new URL('../../../onchain/abi/BountyEscrow.json', import.meta.url), 'utf8'));
  assert.ok(abi.some((e) => e.type === 'function' && e.name === 'excludedClasses'));
});

test('gateway content never opens with a handle on this page', () => {
  for (const page of fs.readdirSync(new URL('../../src/pages/', import.meta.url)).filter((f) => f.endsWith('.jsx'))) {
    for (const line of read(`pages/${page}`).split('\n')) {
      if (line.includes('window.open(')) assert.ok(line.includes("'noopener,noreferrer'"), `${page}: ${line.trim()}`);
    }
  }
});

// The server's other changes of 2026-12-09 the client follows (utils/signedActions.js).
import { bindingLines, publicSubmissionsMessage, retrievalMessageProblem, downloadSubmission } from '../../src/utils/signedActions.js';

const ESCROW = '0x' + 'ab'.repeat(20);

test('the public-submissions message is bound to the chain and the escrow, in the server\'s line order', () => {
  assert.equal(
    publicSubmissionsMessage({ bountyId: 148, value: true, chainId: 8453, escrow: ESCROW, timestamp: '2026-12-09T10:00:00.000Z' }),
    `Verdikta Bounty: set public submissions\nBounty ID: 148\nPublic: true\nChain ID: 8453\nEscrow: ${ESCROW}\nTimestamp: 2026-12-09T10:00:00.000Z`,
  );
  // a build that does not know its escrow sends the unbound form the server still takes, never half a binding
  assert.deepEqual(bindingLines({ chainId: 8453, escrow: null }), []);
  assert.deepEqual(bindingLines({ chainId: 8453, escrow: '0xPLACEHOLDER' }), []);
  assert.ok(read('pages/BountyDetails.jsx').includes('publicSubmissionsMessage({'));
});

test('the wallet signs a retrieval message only when it is this submission\'s, on this deployment, and fresh', () => {
  const now = Date.parse('2026-12-09T10:00:30.000Z');
  const msg = (over = {}) => ['Verdikta Bounty: mark submission retrieved', `Bounty ID: ${over.b ?? 7}`, `Submission ID: ${over.s ?? 2}`, `Chain ID: ${over.c ?? 8453}`, `Escrow: ${over.e ?? ESCROW}`, `Timestamp: ${over.t ?? '2026-12-09T10:00:00.000Z'}`].join('\n');
  const want = { bountyId: 7, submissionId: 2, chainId: 8453, escrow: ESCROW, now };
  assert.equal(retrievalMessageProblem(msg(), want), null);
  assert.equal(retrievalMessageProblem(msg({ e: ESCROW.toUpperCase().replace('0X', '0x') }), want), null);
  for (const bad of [msg({ b: 8 }), msg({ s: 3 }), msg({ c: 84532 }), msg({ e: '0x' + 'cd'.repeat(20) }), msg({ t: '2026-12-08T10:00:00.000Z' }),
    `${msg()}\nI also approve everything`, msg().replace('mark submission retrieved', 'set public submissions'), 'Sign in to example.com', '', null]) {
    assert.notEqual(retrievalMessageProblem(bad, want), null, String(bad).slice(0, 60));
  }
});

test('a creator\'s first download signs once and is recorded; a declined signature still downloads, unrecorded', async () => {
  const now = new Date().toISOString();
  const message = ['Verdikta Bounty: mark submission retrieved', 'Bounty ID: 7', 'Submission ID: 2', 'Chain ID: 8453', `Escrow: ${ESCROW}`, `Timestamp: ${now}`].join('\n');
  const creator = '0x' + '11'.repeat(20);
  const mkApi = ({ retrieved = false, accessMode = 'creator', payloadMessage = message } = {}) => {
    const calls = [];
    return {
      calls,
      async getSubmissionDownload(j, s, a, proof) {
        calls.push(proof ? 'signed' : 'unsigned');
        return { accessMode, retrievalRecorded: Boolean(proof), downloadUrls: { primary: 'https://gw/ipfs/x' }, submission: { retrievedByPoster: retrieved || Boolean(proof) } };
      },
      async getRetrievalSignPayload() { calls.push('payload'); return { creator, message: payloadMessage }; },
    };
  };
  const deployment = { chainId: 8453, escrow: ESCROW };
  let signed = [];
  const signMessage = async (m) => { signed.push(m); return '0xsig'; };

  let api = mkApi();
  let r = await downloadSubmission({ api, jobId: 7, submissionId: 2, address: creator.toUpperCase().replace('0X', '0x'), signMessage, deployment });
  assert.deepEqual(api.calls, ['unsigned', 'payload', 'signed']);
  assert.deepEqual(signed, [message]);
  assert.equal(r.retrievalRecorded, true);
  assert.match(r.retrievalNote, /expires 7 days from now/);

  // already on record: no prompt
  signed = []; api = mkApi({ retrieved: true });
  r = await downloadSubmission({ api, jobId: 7, submissionId: 2, address: creator, signMessage, deployment });
  assert.deepEqual([api.calls, signed, r.retrievalNote], [['unsigned'], [], null]);
  // a public viewer: no prompt
  api = mkApi({ accessMode: 'public' });
  r = await downloadSubmission({ api, jobId: 7, submissionId: 2, address: '0x' + '22'.repeat(20), signMessage, deployment });
  assert.deepEqual([api.calls, signed], [['unsigned'], []]);
  // declined: the URLs are still returned, and the page says the retrieval was not recorded
  api = mkApi();
  r = await downloadSubmission({ api, jobId: 7, submissionId: 2, address: creator, signMessage: async () => { throw new Error('User rejected'); }, deployment });
  assert.equal(r.downloadUrls.primary, 'https://gw/ipfs/x');
  assert.equal(r.retrievalRecorded, false);
  assert.match(r.retrievalNote, /not recorded \(the signature was declined\)/);
  // a message that is not this submission's is never put to the wallet
  api = mkApi({ payloadMessage: message.replace('Bounty ID: 7', 'Bounty ID: 8') });
  r = await downloadSubmission({ api, jobId: 7, submissionId: 2, address: creator, signMessage, deployment });
  assert.deepEqual(signed, []);
  assert.match(r.retrievalNote, /not the expected one/);
  // every page goes through it
  assert.ok(!read('pages/BountyDetails.jsx').includes('apiService.getSubmissionDownload(') && !read('pages/MyBounties.jsx').includes('apiService.getSubmissionDownload('));
});

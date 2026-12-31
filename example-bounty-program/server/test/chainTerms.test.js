/**
 * Review 2026-12-09: the terms a hunter is shown are the chain's, and the ones a creator can use
 * against a hunter are said.
 *
 *  M14  a linked bounty's bond, Q, R, jury and outcomes were whatever the creator told
 *       POST /jobs/create (applyChainBountyFields never set decisionSettings; the heal dropped
 *       minOracleFee and withBeacons; a stale non-null targetHunter was never corrected). Reviewer
 *       PoCs: decision_drift.js and poc_notice_stale.js.
 *  H5   createBountyExcluding narrows a bounty's jury to the arbiters in none of up to three classes,
 *       and nothing read excludedClasses; coverage counted the whole class.
 *  H6   an M = K jury fails a round on one missing commit.
 *
 * Owner decision: no contract change; the terms are public, so the API makes them easy to see.
 */
jest.mock('../config', () => ({
  config: { network: 'base-sepolia', bountyEscrowAddress: '0xabc123', chainId: 84532, explorer: 'https://sepolia.basescan.org', ipfsReadGateways: [] },
}));

const {
  applyChainBountyFields, needsChainFieldHeal, readChainBounty, chainDecisionSettings, CHAIN_TERMS_VERSION,
} = require('../utils/syncService');
const { unpackExcludedClasses } = require('../utils/contractService');
const { VerdiktaService } = require('../utils/verdiktaService');
const { jobTermsFields, jobNotices, CHAIN_TERMS_VERSION: NOTICES_VERSION } = require('../utils/hunterNotices');
const {
  requiresCreatorTrust, juryNarrowedNotice, juryNoSlackNotice, unusualJuryNotice, matchingPresets,
} = require('../../shared/creatorTrust');
const { CLASS_PRESETS } = require('../../shared/classPresets');

const CONTRACT = '0xabc123';
const CREATOR = '0x' + 'aa'.repeat(20);
const ORACLE = { maxOracleFee: '300000000000000', alpha: 500, estimatedBaseCost: '100000000000000', maxFeeBasedScaling: 3, minOracleFee: '0', withBeacons: false };
const SMALL_JURY = { K: 6, M: 5, N: 4, P: 3, timeout: 900 };

/** What POST /jobs/create stored for { bountyClass: 'bondless-small' }, then linked. */
function apiJob(overrides = {}) {
  return {
    jobId: 7, creator: CREATOR, evaluationCid: 'QmPkg', targetHunter: null, creatorAssessmentWindowSize: 0,
    contractAddress: CONTRACT, onChain: true, syncedFromBlockchain: true, status: 'OPEN', classId: 4242, threshold: 80,
    creatorDeterminationPayment: '0.0', arbiterDeterminationPayment: '0.0', bountyAmount: 0.1, bountyAmountWei: '100000000000000000',
    oracleSettings: { ...ORACLE },
    decisionSettings: { bountyClass: 'bondless-small', jury: { ...SMALL_JURY }, quota: 3, forfeitLine: 1, bond: '0', outcomes: 2 },
    ...overrides,
  };
}

/** What contractService.getBounty() returns for the createBounty the creator actually signed. */
function chainBounty(overrides = {}) {
  return {
    creator: CREATOR, evaluationCid: 'QmPkg', classId: 4242, threshold: 80, targetHunter: null,
    creatorDeterminationPayment: '0.0', arbiterDeterminationPayment: '0.0', creatorAssessmentWindowSize: 0,
    bountyAmount: '0.1', bountyAmountWei: '100000000000000000',
    oracleSettings: { ...ORACLE },
    decisionSettings: { jury: { ...SMALL_JURY }, quota: 3, forfeitLine: 1, bondWei: '0', outcomes: 2 },
    excludedClasses: [],
    status: 'OPEN',
    ...overrides,
  };
}

describe('M14: a linked record takes its terms from getBounty', () => {
  test('decision_drift.js: bond 0 told to the API, 1 ETH bond and a K = 1 jury on chain', () => {
    const job = apiJob();
    expect(jobTermsFields(job, { full: true }).bondNotice).toBeNull();       // what the site served
    const changed = applyChainBountyFields(job, chainBounty({
      decisionSettings: { jury: { K: 1, M: 1, N: 1, P: 1, timeout: 900 }, quota: 1, forfeitLine: 1, bondWei: '1000000000000000000', outcomes: 2 },
    }));
    expect(changed).toBe(true);
    // the chain's values, and the 'bondless-small' label is gone with the preset it no longer is
    expect(job.decisionSettings).toEqual({ jury: { K: 1, M: 1, N: 1, P: 1, timeout: 900 }, quota: 1, forfeitLine: 1, bond: '1000000000000000000', outcomes: 2 });
    expect(job._chainTerms).toBe(CHAIN_TERMS_VERSION);
    const terms = jobTermsFields(job, { full: true });
    expect(terms.bondNotice.code).toBe('BOND_FORFEIT_TO_CREATOR');
    expect(terms.bondNotice.text).toMatch(/fewer than 1 of the 1 arbiters/);
    expect(terms).toMatchObject({ bondWei: '1000000000000000000', bondForfeitToCreator: true, termsSource: 'chain', juryNeedsEveryCommit: true, juryPresets: [] });
    expect(terms.noticeCodes).toEqual(['BOND_FORFEIT_TO_CREATOR', 'JURY_NEEDS_EVERY_COMMIT', 'JURY_NOT_A_SIZE_CLASS']);
  });

  test('poc_notice_stale.js: a target and R = 1 told to the API; open, windowed, bonded, R = Q on chain', () => {
    const job = apiJob({
      targetHunter: '0x00000000000000000000000000000000000000AA', creatorAssessmentWindowSize: 3600,
      creatorDeterminationPayment: '0.1', arbiterDeterminationPayment: '0.1', _chainFieldsHealed: true,
      decisionSettings: { jury: { ...SMALL_JURY }, quota: 3, forfeitLine: 1, bond: '0', outcomes: 2 },
    });
    expect(requiresCreatorTrust(job)).toBe(false);                             // served: targeted, no trust label
    // the periodic heal now picks the record up (it did not: every field was non-null)
    expect(needsChainFieldHeal(job, CONTRACT, 100)).toBe(true);
    applyChainBountyFields(job, chainBounty({
      targetHunter: null, creatorAssessmentWindowSize: 3600, creatorDeterminationPayment: '0.1', arbiterDeterminationPayment: '0.1',
      decisionSettings: { jury: { ...SMALL_JURY }, quota: 4, forfeitLine: 4, bondWei: '1000000000000000000', outcomes: 2 },
    }));
    expect(job.targetHunter).toBeNull();
    const terms = jobTermsFields(job, { full: true });
    expect(terms.creatorTrustRequired).toBe(true);
    expect(terms.trustNotice.code).toBe('CREATOR_TRUST_REQUIRED');
    expect(terms.bondNotice.text).toMatch(/fewer than 4 of the 4 arbiters/);
    expect(job.decisionSettings).toMatchObject({ quota: 4, forfeitLine: 4, bond: '1000000000000000000' });
    expect(needsChainFieldHeal(job, CONTRACT, 100)).toBe(false);               // read once, not every cycle
  });

  test('the whole oracle struct is written: the heal no longer drops minOracleFee and withBeacons', () => {
    const job = apiJob({ oracleSettings: { ...ORACLE, minOracleFee: '0', withBeacons: false } });
    applyChainBountyFields(job, chainBounty({ oracleSettings: { ...ORACLE, minOracleFee: '110000000000000', withBeacons: true } }));
    expect(job.oracleSettings).toEqual({ ...ORACLE, minOracleFee: '110000000000000', withBeacons: true });
    // and an identical struct is not a change
    const same = apiJob({ _chainTerms: CHAIN_TERMS_VERSION, excludedClasses: [], decisionSettings: { bountyClass: 'bondless-small', jury: { ...SMALL_JURY }, quota: 3, forfeitLine: 1, bond: '0', outcomes: 2 } });
    expect(applyChainBountyFields(same, chainBounty())).toBe(false);
    expect(same.decisionSettings.bountyClass).toBe('bondless-small');           // the label survives while it is true
  });

  test('a size-class label survives only while the chain still has that class', () => {
    const jury = { ...SMALL_JURY };
    expect(chainDecisionSettings({ jury, quota: 3, forfeitLine: 1, bondWei: '0', outcomes: 2 }, 'bondless-small').bountyClass).toBe('bondless-small');
    expect(chainDecisionSettings({ jury, quota: 3, forfeitLine: 1, bondWei: '5', outcomes: 2 }, 'bondless-small').bountyClass).toBeUndefined();
    expect(chainDecisionSettings({ jury, quota: 3, forfeitLine: 1, bondWei: '5', outcomes: 2 }, 'small').bountyClass).toBe('small');
    expect(chainDecisionSettings({ jury, quota: 2, forfeitLine: 1, bondWei: '5', outcomes: 2 }, 'small').bountyClass).toBeUndefined();
    expect(chainDecisionSettings(null, 'small')).toBeNull();
  });

  test('terms are "from the chain" only once the excluded classes were read too; until then the API says so', () => {
    const job = apiJob();
    const { excludedClasses: _none, ...withoutExclusions } = chainBounty();
    applyChainBountyFields(job, withoutExclusions);
    expect(job._chainTerms).toBeUndefined();
    expect(needsChainFieldHeal(job, CONTRACT, 100)).toBe(true);
    let terms = jobTermsFields(job, { full: true });
    expect(terms).toMatchObject({ termsSource: 'unverified', excludedClasses: null, juryNarrowed: null });
    expect(terms.termsNotice.code).toBe('TERMS_NOT_READ_FROM_CHAIN');
    expect(terms.noticeCodes[0]).toBe('TERMS_NOT_READ_FROM_CHAIN');
    // a record that cannot be verified is not re-read every cycle for good
    expect(needsChainFieldHeal({ ...job, _chainFieldsHealed: true, _chainTermsAttempts: 5 }, CONTRACT, 100)).toBe(false);

    applyChainBountyFields(job, chainBounty({ excludedClasses: [128] }));
    terms = jobTermsFields(job, { full: true });
    expect(terms).toMatchObject({ termsSource: 'chain', excludedClasses: [128], juryNarrowed: true, termsNotice: null });
    // an unlinked draft has no chain terms and no "not read" notice: there is nothing to read yet
    expect(jobTermsFields(apiJob({ onChain: false, syncedFromBlockchain: false }), { full: true }).termsNotice).toBeNull();
    expect(NOTICES_VERSION).toBe(CHAIN_TERMS_VERSION);
  });

  test('readChainBounty: getBounty plus the escrow\'s excludedClasses; a failed exclusion read leaves the field absent', async () => {
    const cs = { getBounty: jest.fn(async () => chainBounty({ excludedClasses: undefined })), getExcludedClasses: jest.fn(async () => [128, 130]) };
    expect((await readChainBounty(cs, 7)).excludedClasses).toEqual([128, 130]);
    expect(cs.getExcludedClasses).toHaveBeenCalledWith(7);
    cs.getExcludedClasses = jest.fn(async () => { throw new Error('rpc down'); });
    expect('excludedClasses' in (await readChainBounty(cs, 7)) && (await readChainBounty(cs, 7)).excludedClasses).toBeUndefined();
    // a contract service without the view (older test doubles) still links
    expect((await readChainBounty({ getBounty: async () => ({ creator: CREATOR }) }, 7)).creator).toBe(CREATOR);
  });

  test('every link path reads the chain through readChainBounty and applies it', () => {
    const fs = require('fs');
    const path = require('path');
    const sync = fs.readFileSync(path.join(__dirname, '../utils/syncService.js'), 'utf8');
    // the stale check, the heal, the event's "existing" branch, the event's link, the event's new
    // job and the two gap fills; getBounty directly only inside readChainBounty and the CID dedup check
    expect((sync.match(/await readChainBounty\(contractService, /g) || []).length).toBe(7);
    expect((sync.match(/await contractService\.getBounty\(/g) || []).length).toBe(2);
    // the "existing" branch no longer heals only a null target
    expect(sync).toMatch(/existing\._chainTerms !== CHAIN_TERMS_VERSION/);
    // addJobFromBlockchain's link by evaluationCid applies the chain bounty it was given
    expect(sync).toMatch(/applyChainBountyFields\(pendingJob, bounty\);\s+storage\.nextId/);
    const routes = fs.readFileSync(path.join(__dirname, '../routes/jobRoutes.js'), 'utf8');
    expect((routes.match(/readChainBounty\(cs, /g) || []).length).toBe(2);       // PATCH /bountyId and /bountyId/resolve
  });
});

describe('H5: the classes a creator excluded', () => {
  test('the escrow\'s packed word unpacks to the class ids in the order given', () => {
    expect(unpackExcludedClasses(0n)).toEqual([]);
    expect(unpackExcludedClasses(128n)).toEqual([128]);
    expect(unpackExcludedClasses((128n << 64n) | 4242n)).toEqual([128, 4242]);
    expect(unpackExcludedClasses((((1n << 64n | 2n) << 64n | 3n) << 64n) | 4n)).toEqual([1, 2, 3, 4]);
    expect(unpackExcludedClasses(((1n << 64n) - 1n))).toEqual(['18446744073709551615']);   // past 2^53: a string
  });

  /** A VerdiktaService over a fixed registry, no chain. */
  function serviceOver(oracles, owners = {}) {
    const svc = Object.create(VerdiktaService.prototype);
    svc.getAllOracles = async () => oracles;
    svc._startScore = async () => 500;
    svc.getOwnerMap = async (addrs) => Object.fromEntries(addrs.map((a) => [String(a).toLowerCase(), owners[String(a).toLowerCase()] || null]));
    svc.getReputationKeeper = async () => { throw new Error('no keeper in this test'); };
    svc._withRetry = async (fn) => fn();
    svc.aggregator = {};
    return svc;
  }
  const arbiter = (n, classes, operator) => ({
    oracle: operator, key: `0x${String(n).padStart(64, '0')}`, classes, flags: 1, blockedUntil: 0, frozen: false,
    fee: '0.0001', qualityScore: 700, timelinessScore: 700, offenses: 0,
  });
  const HONEST_OP = '0x' + '01'.repeat(20);
  const HONEST_OP_2 = '0x' + '02'.repeat(20);
  const CREATOR_OP = '0x' + 'c0'.repeat(20);
  // The scenario: class 4242 holds six honest arbiters (two operators), all also in class 128,
  // and two keys of the creator's registered in 4242 only. The creator excludes 128.
  const registry = [
    ...[1, 2, 3].map((n) => arbiter(n, [128, 4242], HONEST_OP)),
    ...[4, 5, 6].map((n) => arbiter(n, [128, 130, 4242], HONEST_OP_2)),
    ...[7, 8].map((n) => arbiter(n, [4242], CREATOR_OP)),
    arbiter(9, [128], HONEST_OP),
  ];
  const owners = { [HONEST_OP]: '0x' + 'e1'.repeat(20), [HONEST_OP_2]: '0x' + 'e2'.repeat(20), [CREATOR_OP]: CREATOR };

  test('coverage is counted over the pool that is LEFT, with who runs it', async () => {
    const svc = serviceOver(registry, owners);
    const whole = await svc.getClassOracleEligibility(4242, ORACLE, { jury: SMALL_JURY, creator: CREATOR });
    expect(whole).toMatchObject({ juryNarrowed: false, excludedClasses: [], totalInClass: 8, eligibleCount: 8, distinctOwnersEligible: 3, creatorOperatedCount: 2, juryDistinct: true });

    const narrowed = await svc.getClassOracleEligibility(4242, ORACLE, { jury: SMALL_JURY, excludedClasses: [128], creator: CREATOR });
    expect(narrowed).toMatchObject({
      juryNarrowed: true, excludedClasses: [128], classMemberCount: 8, excludedArbiterCount: 6,
      totalInClass: 2, activeInClass: 2, eligibleCount: 2, juryServable: true, juryDistinct: false,
      distinctOwnersEligible: 1, dominantOwnerCount: 2, creatorOperatedCount: 2,
    });
    expect(narrowed.dominantOwner.toLowerCase()).toBe(CREATOR);
    expect(narrowed.eligibleArbiters.map((a) => a.oracle)).toEqual([CREATOR_OP, CREATOR_OP]);
    expect(narrowed.warnings[0]).toMatch(/excluded class 128: 6 of the 8 arbiter\(s\) registered in class 4242/);
    expect(narrowed.warnings.join('\n')).toMatch(/creator operates 2 of the 2 arbiter\(s\) that can be drawn/);
    expect(narrowed.warnings.join('\n')).toMatch(/Only 2 distinct arbiter\(s\) in class 4242 less the arbiters also in class 128/);

    // excluding a class nobody in 4242 holds changes nothing; excluding one everybody holds leaves no jury
    expect((await svc.getClassOracleEligibility(4242, ORACLE, { jury: SMALL_JURY, excludedClasses: [999] })).eligibleCount).toBe(8);
    const none = await svc.getClassOracleEligibility(4242, ORACLE, { jury: SMALL_JURY, excludedClasses: [4242] });
    expect(none).toMatchObject({ eligibleCount: 0, juryServable: false });
    expect(none.warnings.join('\n')).toMatch(/no jury can be drawn for this bounty/);
  });

  test('beacon candidates pass the fee ceiling, as jurors do, over the whole class', async () => {
    // pickBeacons applies the juror's test with the round's ceiling (0.0003 ETH here); an exclusion narrows jurors only
    const dear = (n) => ({ ...arbiter(n, [4242], HONEST_OP), fee: '0.001' });
    const svc = serviceOver([...registry, dear(10), dear(11), dear(12)], owners);
    const beacons = { ...ORACLE, withBeacons: true };
    const whole = await svc.getClassOracleEligibility(4242, beacons, { jury: SMALL_JURY });
    expect(whole).toMatchObject({ classMemberCount: 11, activeInClass: 11, eligibleCount: 8, pricedOutCount: 3, beaconSelectableCount: 8 });
    const narrowed = await svc.getClassOracleEligibility(4242, beacons, { jury: SMALL_JURY, excludedClasses: [128] });
    expect(narrowed).toMatchObject({ eligibleCount: 2, beaconSelectableCount: 8 });
    expect(narrowed.warnings.join('\n')).toMatch(/beacon quorum could not be read; the beacon stage needs that many selectable arbiters in class 4242 priced at or below its fee ceiling/);
  });

  test('the notice states the fact and what it means for a hunter', () => {
    expect(juryNarrowedNotice({ excludedClasses: [] })).toBeNull();
    expect(juryNarrowedNotice({})).toBeNull();
    const bare = juryNarrowedNotice({ excludedClasses: [128, 130], classId: 4242 });
    expect(bare).toMatchObject({ code: 'JURY_NARROWED_BY_CREATOR', label: 'The creator narrowed the jury pool' });
    expect(bare.text).toMatch(/excluded classes 128, 130 from its juries/);
    expect(bare.text).toMatch(/smaller pool than class 4242/);
    expect(bare.text).toMatch(/only arbiters the creator runs/);
    expect(bare.text).toMatch(/hard fail pays your bond to the creator/);
    const withPool = juryNarrowedNotice({ excludedClasses: [128], classId: 4242, pool: { eligibleCount: 2, beforeExclusion: 8, distinctOwners: 1, creatorOperatedCount: 2, K: 6 } });
    expect(withPool.text).toMatch(/Right now 2 arbiters can be drawn \(8 are registered in class 4242 before the exclusion\), run by 1 operator; 2 of them are operated by this bounty's creator; the jury draws 6, so arbiters are repeated/);

    const job = apiJob({ _chainTerms: CHAIN_TERMS_VERSION, excludedClasses: [128] });
    expect(jobTermsFields(job)).toMatchObject({ excludedClasses: [128], juryNarrowed: true, noticeCodes: ['JURY_NARROWED_BY_CREATOR'] });
    expect(jobTermsFields(job).notices).toBeUndefined();                        // list form: codes, no text
    expect(jobTermsFields(job, { full: true }).juryNarrowedNotice.code).toBe('JURY_NARROWED_BY_CREATOR');
  });
});

describe('H6: an M = K jury, and a jury that is no size class', () => {
  test('M = K: every seat must commit', () => {
    expect(juryNoSlackNotice({ K: 6, M: 5 })).toBeNull();
    expect(juryNoSlackNotice(null)).toBeNull();
    const n = juryNoSlackNotice({ K: 50, M: 50 });
    expect(n).toMatchObject({ code: 'JURY_NEEDS_EVERY_COMMIT', label: 'Every drawn arbiter must commit' });
    expect(n.text).toMatch(/promotes all 50 of the 50 arbiters it draws \(M = K\)/);
    expect(n.text).toMatch(/one missing commit .* fails the round/);
    expect(n.text).toMatch(/failed-round penalty/);
    // no size class has it
    for (const c of CLASS_PRESETS) expect(juryNoSlackNotice(c.jury)).toBeNull();
  });

  test('a jury that differs from every size class is said to be the creator\'s own', () => {
    for (const c of CLASS_PRESETS) {
      expect(unusualJuryNotice({ jury: c.jury, quota: c.quota, forfeitLine: c.forfeitLine, outcomes: c.outcomes }, CLASS_PRESETS)).toBeNull();
      expect(matchingPresets({ jury: c.jury, quota: c.quota, forfeitLine: c.forfeitLine, outcomes: c.outcomes }, CLASS_PRESETS)).toContain(c.key);
    }
    const n = unusualJuryNotice({ jury: { K: 4, M: 4, N: 3, P: 2, timeout: 900 }, quota: 2, forfeitLine: 1, outcomes: 2 }, CLASS_PRESETS);
    expect(n.code).toBe('JURY_NOT_A_SIZE_CLASS');
    expect(n.text).toMatch(/draws 4 arbiters, promotes 4, counts 3/);
    expect(n.text).toMatch(/passes at 2 of 3/);
    // the Small jury with another forfeit line is not the Small class either
    expect(unusualJuryNotice({ jury: SMALL_JURY, quota: 3, forfeitLine: 3, outcomes: 2 }, CLASS_PRESETS).code).toBe('JURY_NOT_A_SIZE_CLASS');
    expect(unusualJuryNotice({}, CLASS_PRESETS)).toBeNull();
  });

  test('all the notices of one bounty, in reading order', () => {
    const job = apiJob({
      _chainTerms: CHAIN_TERMS_VERSION, creatorAssessmentWindowSize: 3600, excludedClasses: [128],
      decisionSettings: { jury: { K: 4, M: 4, N: 3, P: 2, timeout: 900 }, quota: 2, forfeitLine: 2, bond: '5000000000000000', outcomes: 2 },
    });
    expect(jobNotices(job).map((n) => n.code)).toEqual([
      'CREATOR_TRUST_REQUIRED', 'BOND_FORFEIT_TO_CREATOR', 'JURY_NARROWED_BY_CREATOR', 'JURY_NEEDS_EVERY_COMMIT', 'JURY_NOT_A_SIZE_CLASS',
    ]);
    for (const n of jobNotices(job)) expect(typeof n.label === 'string' && n.text.length > 40).toBe(true);
    // a plain Small bounty read from the chain has none
    expect(jobTermsFields(apiJob({ _chainTerms: CHAIN_TERMS_VERSION, excludedClasses: [], decisionSettings: { jury: { ...SMALL_JURY }, quota: 3, forfeitLine: 1, bond: '0', outcomes: 2 } })))
      .toEqual({ creatorTrustRequired: false, bondWei: '0', bondForfeitToCreator: false, excludedClasses: [], juryNarrowed: false,
        juryNeedsEveryCommit: false, juryPresets: ['bondless-small', 'small'], termsSource: 'chain', noticeCodes: [] });
  });
});

/**
 * shared/creatorTrust.js: which bounties a hunter can only take on trust in the creator (an open
 * bounty with a creator approval window), and that the API and the agent documentation say so.
 */
const fs = require('fs');
const path = require('path');
const { CREATOR_TRUST, requiresCreatorTrust, creatorTrustNotice, bondForfeitNotice } = require('../../shared/creatorTrust');

const HUNTER = `0x${'1'.repeat(40)}`;
const ZERO = `0x${'0'.repeat(40)}`;

describe('creator trust (open bounty with a creator approval window)', () => {
  test('only an open bounty with a window requires trust', () => {
    expect(requiresCreatorTrust({ creatorAssessmentWindowSize: 3600 })).toBe(true);
    expect(requiresCreatorTrust({ creatorAssessmentWindowSize: '3600', targetHunter: null })).toBe(true);
    expect(requiresCreatorTrust({ creatorAssessmentWindowSize: 3600, targetHunter: ZERO })).toBe(true);   // address(0) = open
    expect(requiresCreatorTrust({ creatorAssessmentWindowSize: 3600, targetHunter: '' })).toBe(true);
    expect(requiresCreatorTrust({ creatorAssessmentWindowSize: 3600, targetHunter: HUNTER })).toBe(false); // targeted
    expect(requiresCreatorTrust({ creatorAssessmentWindowSize: 0 })).toBe(false);                          // no window
    expect(requiresCreatorTrust({ targetHunter: HUNTER })).toBe(false);
    expect(requiresCreatorTrust({})).toBe(false);
    expect(requiresCreatorTrust(null)).toBe(false);
  });

  test('the notice names the trust plainly, to the hunter and to the creator', () => {
    const notice = creatorTrustNotice({ creatorAssessmentWindowSize: 600 });
    expect(notice).toEqual({ code: 'CREATOR_TRUST_REQUIRED', label: 'Requires trust in the creator', text: CREATOR_TRUST.hunter });
    expect(creatorTrustNotice({ creatorAssessmentWindowSize: 600, targetHunter: HUNTER })).toBeNull();
    expect(CREATOR_TRUST.hunter).toMatch(/does not protect the hunter/);
    expect(CREATOR_TRUST.hunter).toMatch(/only if you trust this creator/);
    expect(CREATOR_TRUST.hunter).toMatch(/after your work is submitted/);
    expect(CREATOR_TRUST.creator).toMatch(/trust you/);
  });

  test('the API routes and the agent documentation carry it', () => {
    const routes = fs.readFileSync(path.join(__dirname, '../routes/jobRoutes.js'), 'utf8');
    // the list, the details, the submit flow, both prepare responses and create
    // the list and the details take every terms field from utils/hunterNotices.js (jobTermsFields:
    // creatorTrustRequired, trustNotice, bondNotice and the jury notices; test/chainTerms.test.js)
    expect((routes.match(/\.\.\.jobTermsFields\(job[,)]/g) || []).length).toBe(2);
    expect((routes.match(/trustNotice: creatorTrustNotice\(job\)/g) || []).length).toBe(3);
    expect(routes).toMatch(/text: CREATOR_TRUST\.creator/);
    const agents = fs.readFileSync(path.join(__dirname, '../routes/agentRoutes.js'), 'utf8');
    expect(agents).toMatch(/REQUIRES TRUST IN THE CREATOR/);
    expect(agents).toMatch(/creatorTrustRequired === true/);
    expect(agents).toMatch(/CREATOR_TRUST_REQUIRED/);
  });
});

describe('the hunter bond: a hard fail pays it to the creator', () => {
  test('a bounty with a bond says where it goes and on what line; one without says nothing', () => {
    const n = bondForfeitNotice({ bondWei: '2000000000000000', forfeitLine: 8, N: 13 });
    expect(n.code).toBe('BOND_FORFEIT_TO_CREATOR');
    expect(n.text).toMatch(/fewer than 8 of the 13 arbiters/);
    expect(n.text).toMatch(/goes to this bounty's creator/);
    expect(n.text).toMatch(/read them before you submit/);
    expect(bondForfeitNotice({ bondWei: 5, forfeitLine: null }).text).toMatch(/the jury hard-fails your work/);
    expect(bondForfeitNotice({ bondWei: '0', forfeitLine: 1, N: 4 })).toBeNull();
    expect(bondForfeitNotice({})).toBeNull();
    expect(bondForfeitNotice({ bondWei: 'not a number' })).toBeNull();
  });

  test('the API and the agent documentation carry it', () => {
    const routes = fs.readFileSync(path.join(__dirname, '../routes/jobRoutes.js'), 'utf8');
    expect((routes.match(/bondNotice: jobBondNotice\(job\)/g) || []).length).toBe(6);   // submit flow, both prepares, each with and without a window, and /start (the details: jobTermsFields)
    const agents = fs.readFileSync(path.join(__dirname, '../routes/agentRoutes.js'), 'utf8');
    expect(agents).toMatch(/BOND_FORFEIT_TO_CREATOR/);
    expect(agents).toMatch(/The creator gains when you hard-fail/);
  });
});

const { rerunNotice } = require('../utils/rerunNotice');

describe('rerunNotice', () => {
  const at = { jobId: 23, submissionId: 0, rerunDeadline: 1797371332 };

  it('says nothing re-runs by itself and names the call and the deadline while the window is open', () => {
    const n = rerunNotice({ ...at, nowSeconds: 1797371332 - 600 });
    expect(n.automatic).toBe(false);
    expect(n.windowOpen).toBe(true);
    expect(n.secondsRemaining).toBe(600);
    expect(n.rerunDeadlineISO).toBe('2026-12-15T21:48:52.000Z');
    expect(n.nextStep).toContain('none starts by itself');
    expect(n.nextStep).toContain('POST /api/jobs/23/submissions/0/rerun');
    expect(n.nextStep).toContain('by 2026-12-15T21:48:52.000Z');
    expect(n.nextStep).toContain('RERUN_EXPIRED');
  });

  it('the deadline itself is still inside the window (the escrow accepts block.timestamp <= rerunDeadline)', () => {
    expect(rerunNotice({ ...at, nowSeconds: 1797371332 }).windowOpen).toBe(true);
    expect(rerunNotice({ ...at, nowSeconds: 1797371333 }).windowOpen).toBe(false);
  });

  it('points at expire-rerun once the window has closed', () => {
    const n = rerunNotice({ ...at, nowSeconds: 1797371332 + 10 });
    expect(n.windowOpen).toBe(false);
    expect(n.secondsRemaining).toBe(0);
    expect(n.nextStep).toContain('POST /api/jobs/23/submissions/0/expire-rerun');
    expect(n.nextStep).not.toContain('/rerun and send');
  });

  it('still says what to do when the deadline is not known', () => {
    const n = rerunNotice({ jobId: 1, submissionId: 2, rerunDeadline: null, nowSeconds: 5 });
    expect(n.rerunDeadline).toBeNull();
    expect(n.rerunDeadlineISO).toBeNull();
    expect(n.secondsRemaining).toBeNull();
    expect(n.nextStep).toContain('before rerunDeadline');
  });
});

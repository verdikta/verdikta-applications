// The cancel message is written twice: by the page (the wallet signs it) and by the server (which
// compares and verifies it). These must be the same text, or no hunter can cancel.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { cancelSubmissionMessage } from '../../src/utils/cancelSubmissionMessage.js';

const { buildCancelSubmissionMessage } = createRequire(import.meta.url)('../../../server/utils/messageAuth.js');

test('the page and the server write the same cancel message', () => {
  const o = { bountyId: 0, submissionId: 3, chainId: 84532, escrow: '0x1111111111111111111111111111111111111111', timestamp: '2027-01-01T00:00:00.000Z' };
  assert.equal(cancelSubmissionMessage(o), buildCancelSubmissionMessage(o));
  assert.equal(cancelSubmissionMessage(o).split('\n').length, 6);
});

/**
 * Review 2026-12-02: the aggregator let a juror put any bytes in its justification CID, and the escrow
 * copies the joined CIDs into SubmissionFinalized. ethers decodes a log lazily, so a string that is
 * not UTF-8 parsed and then threw when the handler read it, outside any try. The sync loop failed on
 * that log on every cycle and the cursor never passed it: no later bounty, submission or result was
 * processed, and a restart or a reset replayed the same log. The aggregator now refuses such a CID;
 * here the servers must not stop on one either (an older aggregator, or any other undecodable log).
 */

const { ethers } = require('ethers');
const { BOUNTY_ESCROW_ABI } = require('../utils/contractService');
const { SyncService, isUndecodableLogError, logString } = require('../utils/syncService');

const CONTRACT = '0x' + '11'.repeat(20);
const iface = new ethers.Interface(BOUNTY_ESCROW_ABI);
const finalized = iface.getEvent('SubmissionFinalized');

/** A parsed SubmissionFinalized whose last argument (the string) is the given raw bytes. */
function finalizedEvent(bountyId, submissionId, cidBytes) {
  const plain = finalized.inputs.filter((i) => !i.indexed);
  expect(plain[plain.length - 1].type).toBe('string');
  const values = plain.map((i) => (i.type === 'bool' ? i.name === 'passed' : i.type === 'string' ? cidBytes : 70));
  const data = ethers.AbiCoder.defaultAbiCoder().encode(plain.map((i) => (i.type === 'string' ? 'bytes' : i.type)), values);
  const topics = [finalized.topicHash, ethers.zeroPadValue(ethers.toBeHex(bountyId), 32), ethers.zeroPadValue(ethers.toBeHex(submissionId), 32)];
  const parsed = iface.parseLog({ topics, data });
  return { name: parsed.name, args: parsed.args, blockNumber: 100, transactionHash: '0x' + 'ab'.repeat(32) };
}

function storageWith(submissionId) {
  return { jobs: [{ jobId: 7, contractAddress: CONTRACT, syncedFromBlockchain: true, submissions: [{ submissionId, status: 'PENDING_EVALUATION' }] }] };
}

describe('a log whose string is not valid UTF-8', () => {
  const poisoned = () => finalizedEvent(7, 0, new Uint8Array([0x51, 0x6d, 0xff, 0xfe]));

  it('parses, and throws only when the string is read: what stopped the sync', () => {
    const event = poisoned();
    expect(Number(event.args.bountyId)).toBe(7);
    let thrown;
    try { void event.args.justificationCids; } catch (error) { thrown = error; }
    expect(isUndecodableLogError(thrown)).toBe(true);
    expect(isUndecodableLogError(new Error('socket hang up'))).toBe(false);
    expect(logString(event.args, 'justificationCids')).toBe('');
    expect(logString(finalizedEvent(7, 0, ethers.toUtf8Bytes('QmA,QmB')).args, 'justificationCids')).toBe('QmA,QmB');
  });

  it('SubmissionFinalized is still recorded, without the justification list', async () => {
    const sync = new SyncService();
    const storage = storageWith(0);
    await sync._processEvent(poisoned(), storage, CONTRACT, {});
    const sub = storage.jobs[0].submissions[0];
    expect(sub.onChainStatus).toBe('PassedUnpaid');
    expect(sub.acceptance).toBe(70);
    expect(sub.justificationCids).toBeUndefined();
  });

  it('a handler that throws on an undecodable argument is skipped; any other failure still stops the cycle', async () => {
    const sync = new SyncService();
    const event = poisoned();
    sync._processEvent = async (e) => { void e.args.justificationCids; };
    await expect(sync._processEventSafely(event, storageWith(0), CONTRACT, {})).resolves.toBeUndefined();
    sync._processEvent = async () => { throw new Error('RPC timeout'); };
    await expect(sync._processEventSafely(event, storageWith(0), CONTRACT, {})).rejects.toThrow('RPC timeout');
  });
});

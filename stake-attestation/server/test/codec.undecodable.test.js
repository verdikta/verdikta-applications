// Review 2026-12-02: the aggregator let a juror put any bytes in its justification CID, and the
// contract copies the joined CIDs into Judged and DisputeJudged. ethers decodes a log lazily, so a
// string that is not UTF-8 parsed and then threw when the indexer read every argument: readChunk
// failed on that log on every pass and the cursor never moved. The aggregator now refuses such a
// CID; the indexer must not stop on one either.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AbiCoder, Interface, toUtf8Bytes } from 'ethers';

import { STAKE_ATTESTATION_ABI } from '../src/chain/abi.js';
import { eventArgsJson } from '../src/chain/codec.js';

const iface = new Interface(STAKE_ATTESTATION_ABI);

/** A parsed log of `name` whose string arguments are all the given raw bytes. */
function logWith(name, stringBytes) {
  const event = iface.getEvent(name);
  const sample = (input) => {
    if (input.baseType === 'array') return Array.from({ length: Math.max(input.arrayLength, 0) }, () => sample(input.arrayChildren));
    if (input.baseType === 'tuple') return input.components.map(sample);
    if (input.type === 'string') return stringBytes;
    if (input.type === 'address') return '0x' + '22'.repeat(20);
    if (input.type === 'bool') return true;
    if (input.type.startsWith('bytes')) return '0x' + '00'.repeat(Number(input.type.slice(5)) || 0);
    return 1;
  };
  const indexed = event.inputs.filter((i) => i.indexed);
  const plain = event.inputs.filter((i) => !i.indexed);
  const coder = AbiCoder.defaultAbiCoder();
  const topics = [event.topicHash, ...indexed.map((i) => coder.encode([i.type], [sample(i)]))];
  const data = coder.encode(plain.map((i) => (i.type === 'string' ? 'bytes' : i.type)), plain.map(sample));
  return iface.parseLog({ topics, data });
}

for (const name of ['Judged', 'DisputeJudged']) {
  test(`${name}: a justification CID that is not UTF-8 is read as empty, and the other fields as they are`, () => {
    const strings = iface.getEvent(name).inputs.filter((i) => i.type === 'string').map((i) => i.name);
    assert.ok(strings.length > 0, `${name} carries a string`);

    const poisoned = logWith(name, new Uint8Array([0x51, 0x6d, 0xff, 0xfe]));
    assert.throws(() => poisoned.args[strings[0]], /deferred error during ABI decoding/);   // what stopped the indexer
    const json = eventArgsJson(poisoned);
    for (const key of strings) assert.equal(json[key], '');

    const clean = eventArgsJson(logWith(name, toUtf8Bytes('QmA,QmB')));
    for (const key of strings) assert.equal(clean[key], 'QmA,QmB');
    const { ...restPoisoned } = json; const { ...restClean } = clean;
    for (const key of strings) { delete restPoisoned[key]; delete restClean[key]; }
    assert.deepEqual(restPoisoned, restClean);
  });
}

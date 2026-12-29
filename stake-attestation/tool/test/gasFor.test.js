// gasFor(selector): the contract's own answer to "what gas do I send this call with", for a caller with neither the
// site nor this tool (dispatcher TODO, next iteration, item 15). Its figures are this tool's: held equal here, so a
// change to either is a change to both.
import fs from 'node:fs';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

import { closeRpc } from './helpers/cli.js';
import { makeWorld } from './helpers/world.js';
import { MAX_ESTIMATED_GAS_LIMIT, MAX_GAS_LIMIT } from '../src/context.js';

let w;
before(async () => { w = await makeWorld(); });
after(async () => {
  await closeRpc(w);
  await w.close();
});

const src = (file) => fs.readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8');
const constant = (file, name) => {
  const m = new RegExp(`const ${name} = ([0-9_]+)n;`).exec(src(file));
  assert.ok(m, `${file}: ${name}`);
  return BigInt(m[1].replace(/_/g, ''));
};
const of = async (name) => { const r = await w.sa.gasFor(w.sa.interface.getFunction(name).selector); return { floor: r.floor, headroom: r.headroom, cap: r.cap }; };

test('a call that starts a round: the contract\'s floor is what the tool signs it with', async () => {
  const needed = await w.sa.SUBMISSION_GAS_NEEDED();
  const reveal = needed + constant('reveal.js', 'REVEAL_OWN_GAS');
  for (const name of ['reveal', 'retrigger']) assert.equal((await of(name)).floor, reveal, name);
  assert.equal((await of('appeal')).floor, needed + constant('appeal.js', 'APPEAL_OWN_GAS'));
  assert.equal((await of('dispute')).floor, needed + constant('maker/claims.js', 'DISPUTE_OWN_GAS'));
  // the tool signs each with exactly that: SUBMISSION_GAS_NEEDED as the RPC reads it, and its own
  for (const [file, own] of [['reveal.js', 'REVEAL_OWN_GAS'], ['appeal.js', 'APPEAL_OWN_GAS'], ['maker/claims.js', 'DISPUTE_OWN_GAS']]) {
    assert.match(src(file), new RegExp(`const gasLimit = \\(await ctx\\.read\\('SUBMISSION_GAS_NEEDED'\\)\\) \\+ ${own};`), file);
  }
  for (const name of ['reveal', 'retrigger', 'appeal', 'dispute', 'confirm']) assert.equal((await of(name)).cap, MAX_GAS_LIMIT, name);
});

test('an estimated call: the estimate and a quarter more and the headroom, under the tool\'s two bounds', async () => {
  for (const name of ['commit', 'lateClaim', 'disclose', 'finalize', 'settle', 'expire', 'recoverLeftoverEth']) {
    assert.deepEqual(await of(name), { floor: 0n, headroom: 10000n, cap: MAX_ESTIMATED_GAS_LIMIT }, name);
  }
  // the draw is the one estimated call with the larger bound (claim.js)
  assert.deepEqual(await of('drawJury'), { floor: 0n, headroom: 10000n, cap: MAX_GAS_LIMIT });
  // ctx.gasLimitFor is that rule: estimate * 5 / 4 + the headroom, refused above the bound
  assert.match(src('context.js'), /const gasLimit = \(BigInt\(estimate\) \* 5n\) \/ 4n \+ 10000n;/);
  const { headroom } = await of('commit');
  assert.equal((1_000_000n * 5n) / 4n + headroom, 1_260_000n);
});

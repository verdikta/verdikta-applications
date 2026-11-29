// The contracts' Foundry build (node P48) puts three files outside stake-attestation/: foundry.toml at the root,
// where a stake listing runs forge, its workflow, and rules in .gitattributes. This holds each to what it may
// say: the build reaches nothing but its own folders, the rules name its paths only, and the workflow reads no
// secret, pins what it runs and grants nothing beyond the dry run's call.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { parse } from 'yaml';

import { REPO_ROOT } from './helpers.js';

const read = (file) => fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
const ONCHAIN = 'stake-attestation/onchain';

/** Every `key = value` of foundry.toml, by table, the value as written (an array on several lines as one). */
function toml(text) {
  const out = {};
  let table = '';
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith('#')) continue;
    const header = /^\[([^\]]+)\]$/.exec(line);
    if (header) { table = header[1]; continue; }
    const m = /^([A-Za-z0-9_]+)\s*=\s*(.*)$/.exec(line);
    assert.ok(m, `foundry.toml: a line that is neither a table nor a key: ${line}`);
    let value = m[2];
    while (value.startsWith('[') && !value.includes(']')) value += ` ${lines[++i].trim()}`;
    (out[table] ??= {})[m[1]] = value;
  }
  return out;
}

test('foundry.toml builds the stake-attestation contracts and reaches nothing else', () => {
  const config = toml(read('foundry.toml'));
  assert.deepEqual(Object.keys(config).sort(), ['lint', 'profile.default'], 'one profile, and the linter switch');
  const p = config['profile.default'];
  // Every folder forge reads or writes is under the app's onchain folder.
  assert.equal(p.src, `"${ONCHAIN}/contracts"`);
  for (const key of ['test', 'script', 'out', 'cache_path']) assert.match(p[key], new RegExp(`^"${ONCHAIN}/foundry/[a-z]+"$`), key);
  assert.equal(p.libs, `["${ONCHAIN}/foundry/lib"]`);
  for (const mapping of p.remappings.match(/"[^"]+"/g)) assert.match(mapping, new RegExp(`^"[^"=]+=${ONCHAIN}/foundry/lib/[^"]+"$`), mapping);
  assert.equal(p.auto_detect_remappings, 'false');
  assert.equal(p.auto_detect_solc, 'false');
  // No FFI, no RPC endpoint, and one file permission: reading the vendored files, for the hash test.
  assert.equal(p.ffi, 'false');
  assert.equal(p.fs_permissions, `[{ access = "read", path = "./${ONCHAIN}/foundry/lib" }]`);
  assert.deepEqual(Object.keys(p).filter((k) => /rpc|etherscan|fork|ffi|fs_permissions/.test(k)).sort(), ['ffi', 'fs_permissions']);
  // What it does not compile: Hardhat's harness, and nothing else.
  assert.equal(p.skip, `["${ONCHAIN}/contracts/test/StakeAttestationHarness.sol"]`);
});

test('foundry.toml holds Hardhat\'s compiler settings (onchain/solidity.settings.cjs)', () => {
  const p = toml(read('foundry.toml'))['profile.default'];
  const hardhat = createRequire(import.meta.url)(path.join(REPO_ROOT, ONCHAIN, 'solidity.settings.cjs'));
  assert.equal(p.solc_version, `"${hardhat.version}"`);
  assert.equal(p.optimizer, String(hardhat.settings.optimizer.enabled));
  assert.equal(p.optimizer_runs, String(hardhat.settings.optimizer.runs));
  assert.equal(p.via_ir, String(Boolean(hardhat.settings.viaIR)));
  // Hardhat's file names no EVM version; its build info records the one it picks, and foundry/ci/compare-bytecode.js
  // holds what forge built with to that. Here: foundry.toml names one, so forge picks none.
  assert.equal(hardhat.settings.evmVersion, undefined, 'the settings file names an EVM version now: hold foundry.toml to it here');
  assert.match(p.evm_version, /^"[a-z]+"$/);
});

test('.gitattributes: the rules this build adds name its own paths, and none is repository-wide', () => {
  const rules = read('.gitattributes').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map((l) => l.split(/\s+/));
  const ours = rules.filter(([pattern]) => pattern === 'foundry.toml' || pattern.startsWith(`${ONCHAIN}/`));
  assert.deepEqual(ours.map((r) => r.join(' ')), [
    `${ONCHAIN}/foundry/lib/** -text`,
    'foundry.toml text eol=lf',
    `${ONCHAIN}/contracts/** text eol=lf`,
    `${ONCHAIN}/foundry/test/** text eol=lf`,
  ]);
  // Line endings are set for those paths and no other: no rule for `*`, and none elsewhere that converts.
  for (const [pattern, ...attributes] of rules) {
    assert.notEqual(pattern, '*', 'a repository-wide rule');
    if (!ours.some(([p]) => p === pattern)) assert.ok(!attributes.some((a) => /^-?(?:text|eol)\b/.test(a)), `${pattern} ${attributes.join(' ')}`);
  }
});

test('the Foundry workflow reads no secret, pins what it runs and grants only the dry run\'s call', () => {
  const text = read('.github/workflows/stake-attestation-foundry.yml');
  const wf = parse(text);
  assert.equal(/secrets\./.test(text), false, 'the workflow references a secret');
  assert.deepEqual(wf.permissions, { contents: 'read' });
  assert.deepEqual([...wf.on.pull_request.branches].sort(), ['claude/stake-attestation', 'main']);
  assert.ok('workflow_dispatch' in wf.on);
  for (const required of ['foundry.toml', `${ONCHAIN}/**`, '.github/workflows/stake-attestation-foundry.yml']) assert.ok(wf.on.pull_request.paths.includes(required), required);
  for (const [name, job] of Object.entries(wf.jobs)) {
    if (name === 'dry-run') {
      // As stake-attestation.yml's call for the seed listing: GitHub checks publish's packages: write before anything
      // runs, and build-only skips publish. Nothing is published, and the image stays on the runner.
      assert.equal(job.uses, './.github/workflows/stake-attestation-builder.yml');
      assert.deepEqual(job.permissions, { contents: 'read', packages: 'write' });
      assert.equal(job.with['build-only'], true);
      assert.equal(job.with.runtime, 'runsc');
      assert.equal(job.with.spec, `${ONCHAIN}/foundry/listing/code_review.json`);
    } else {
      assert.equal(job.permissions, undefined, name);
      assert.equal(job.uses, undefined, name);
    }
    for (const step of job.steps ?? []) {
      if (step.uses) assert.match(step.uses, /@[0-9a-f]{40}\b/, step.uses);
    }
  }
  // forge is the release the class pins, taken by checksum.
  assert.match(wf.env.FOUNDRY_VERSION, /^v\d+\.\d+\.\d+$/);
  assert.match(wf.env.FOUNDRY_SHA256, /^[0-9a-f]{64}$/);
  const install = wf.jobs.foundry.steps.find((s) => /Install forge/.test(s.name ?? ''));
  assert.match(install.run, /sha256sum -c/);
  // The seed listing's dry run and this one use one maker and one registry namespace.
  const seed = parse(read('.github/workflows/stake-attestation.yml')).jobs['builder-dry-run'].with;
  for (const key of ['maker', 'publish-repository', 'signing', 'runtime', 'build-only', 'builder-ref']) assert.equal(wf.jobs['dry-run'].with[key], seed[key], key);
});

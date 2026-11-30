// The contracts' Foundry build (node P48) puts three files outside stake-attestation/: foundry.toml at the root,
// where a stake listing runs forge, its workflow, and rules in .gitattributes. This holds each to what it may
// say: every folder foundry.toml names is the build's own and nothing at the root adds to it, the rules name its
// paths only, and the workflow reads no secret, pins what it runs, grants nothing and calls no other workflow.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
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

test('foundry.toml names the stake-attestation contracts and folders under them, and no file at the root adds to it', () => {
  const config = toml(read('foundry.toml'));
  assert.deepEqual(Object.keys(config).sort(), ['lint', 'profile.default'], 'one profile, and the linter switch');
  const p = config['profile.default'];
  // The keys, each read below or held to Hardhat's settings in the next test: no other, so none (`extends`,
  // say, which takes settings from another file) changes the build unseen.
  assert.deepEqual(Object.keys(p).sort(), ['auto_detect_remappings', 'auto_detect_solc', 'cache_path', 'dynamic_test_linking', 'evm_version', 'ffi', 'fs_permissions', 'include_paths', 'libs', 'optimizer', 'optimizer_runs', 'out', 'remappings', 'script', 'skip', 'solc_version', 'src', 'test', 'via_ir']);
  assert.deepEqual(config.lint, { lint_on_build: 'false' });
  assert.equal(p.dynamic_test_linking, 'false');
  // Every folder it names is under the app's onchain folder. (Not named, and at the root by forge's defaults:
  // its files of failed tests and failing inputs under cache/, broadcast/ and snapshots/; README, "The Foundry
  // build".)
  assert.equal(p.src, `"${ONCHAIN}/contracts"`);
  for (const key of ['test', 'script', 'out', 'cache_path']) assert.match(p[key], new RegExp(`^"${ONCHAIN}/foundry/[a-z]+"$`), key);
  // forge compiles what is in its script folder too. Nothing is: the timing check and the listing draft's step
  // read the contracts, the libraries and the tests. A script added there is added to both.
  const scripts = path.join(REPO_ROOT, JSON.parse(p.script));
  assert.deepEqual(fs.existsSync(scripts) ? fs.readdirSync(scripts, { recursive: true }).filter((f) => fs.statSync(path.join(scripts, String(f))).isFile()) : [], [], 'the script folder holds files (forge reads .sol and .yul there)');
  assert.equal(p.libs, `["${ONCHAIN}/foundry/lib"]`);
  // No remapping: forge keeps remappings in its cache as absolute paths, and a listing is built in one folder
  // and run in another. None in foundry.toml, none detected, and no remappings.txt at the root, which forge
  // reads besides foundry.toml whatever those two say. Nor a tracked .env there: forge loads it, and a FOUNDRY_
  // variable in it changes the build (both seen with `forge config --json`, forge 1.6.0). The vendored files
  // are found through the one include path.
  assert.equal(p.auto_detect_remappings, 'false');
  assert.equal(p.remappings, '[]');
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'remappings.txt')), false, 'a remappings.txt at the root');
  assert.equal(execFileSync('git', ['-C', REPO_ROOT, 'ls-files', '--', 'remappings.txt', '.env'], { encoding: 'utf8' }), '', 'a tracked remappings.txt or .env at the root');
  assert.equal(p.include_paths, `["${ONCHAIN}/foundry/lib"]`);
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
  // /foundry.toml: the root's file only. Without the slash the rule takes a file of that name in any folder.
  const ours = rules.filter(([pattern]) => /^\/?foundry\.toml$/.test(pattern) || pattern.startsWith(`${ONCHAIN}/`));
  assert.deepEqual(ours.map((r) => r.join(' ')), [
    `${ONCHAIN}/foundry/lib/** -text`,
    '/foundry.toml text eol=lf',
    `${ONCHAIN}/contracts/** text eol=lf`,
    `${ONCHAIN}/foundry/test/** text eol=lf`,
    `${ONCHAIN}/foundry/ci/probe/** text eol=lf`,
  ]);
  // Line endings are set for those paths and no other: no rule for `*`, and none elsewhere that converts.
  for (const [pattern, ...attributes] of rules) {
    assert.ok(pattern !== '*' && (ours.every(([p]) => p !== pattern) || pattern.includes('/')), `${pattern}: a rule for more than this build's paths`);
    if (!ours.some(([p]) => p === pattern)) assert.ok(!attributes.some((a) => /^-?(?:text|eol)\b/.test(a)), `${pattern} ${attributes.join(' ')}`);
  }
});

test('seeded-failures.sh removes nothing but a folder mktemp just made: it stops before its cleanup exists', () => {
  // The script removes its temporary folder when it exits. With a mktemp that fails, that prints nothing, or
  // that prints a folder already in use, it must stop before the trap, and never take a folder for its own.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-seeded-'));
  try {
    for (const name of ['bin', 'work', 'other']) fs.mkdirSync(path.join(dir, name));
    const sentinels = ['work', 'other'].map((name) => path.join(dir, name, 'sentinel'));
    for (const stub of ['exit 1', 'exit 0', `echo '${path.join(dir, 'other')}'`]) {
      for (const file of sentinels) fs.writeFileSync(file, 'kept\n');
      fs.writeFileSync(path.join(dir, 'bin', 'mktemp'), `#!/bin/sh\n${stub}\n`, { mode: 0o755 });
      const r = spawnSync('bash', [path.join(REPO_ROOT, ONCHAIN, 'foundry/ci/seeded-failures.sh')], { cwd: path.join(dir, 'work'), encoding: 'utf8', env: { ...process.env, PATH: `${path.join(dir, 'bin')}${path.delimiter}${process.env.PATH}` } });
      assert.notEqual(r.status, 0, `mktemp: ${stub}\n${r.stdout}${r.stderr}`);
      for (const file of sentinels) assert.equal(fs.existsSync(file), true, `mktemp: ${stub}: ${file} was removed`);
      assert.doesNotMatch(r.stdout, /^ok /m, `mktemp: ${stub}: a seed ran without a temporary folder of the script's own`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('time-builds.js counts a test declared in code, not one in a comment or a string', () => {
  const { declaredIn } = createRequire(import.meta.url)(path.join(REPO_ROOT, ONCHAIN, 'foundry/ci/time-builds.js'));
  const source = 'contract T {\n  // function test_previous() {}\n  /* function test_old() public {} */\n  string s = "function test_text() {}";\n  function test_real() public {}\n}\n';
  assert.deepEqual(declaredIn(source), ['test_real']);
});

test('the Foundry workflow reads no secret, pins what it runs, grants nothing and calls no other workflow', () => {
  const text = read('.github/workflows/stake-attestation-foundry.yml');
  const wf = parse(text);
  assert.equal(/secrets\./.test(text), false, 'the workflow references a secret');
  assert.deepEqual(wf.permissions, { contents: 'read' });
  assert.deepEqual([...wf.on.pull_request.branches].sort(), ['claude/stake-attestation', 'main']);
  assert.ok('workflow_dispatch' in wf.on);
  for (const required of ['foundry.toml', 'remappings.txt', '.env', `${ONCHAIN}/**`, '.github/workflows/stake-attestation-foundry.yml']) assert.ok(wf.on.pull_request.paths.includes(required), required);
  // The step that ties the draft to the head compares each of them.
  const draft = wf.jobs.foundry.steps.find((s) => /listing draft/.test(s.name ?? ''));
  assert.match(draft.run, new RegExp(`git diff --exit-code --stat "\\$commit" HEAD -- foundry\\.toml remappings\\.txt \\.env ${ONCHAIN}/contracts ${ONCHAIN}/foundry/lib ${ONCHAIN}/foundry/test ${ONCHAIN}/foundry/script\n?$`));
  for (const [name, job] of Object.entries(wf.jobs)) {
    // The reusable builder workflow has one caller in this repository, the seed listing's dry run (owner gate G1).
    assert.equal(job.permissions, undefined, name);
    assert.equal(job.uses, undefined, name);
    for (const step of job.steps ?? []) {
      if (step.uses) assert.match(step.uses, /@[0-9a-f]{40}\b/, step.uses);
    }
  }
  // forge is the release the class pins, taken by checksum.
  assert.match(wf.env.FOUNDRY_VERSION, /^v\d+\.\d+\.\d+$/);
  assert.match(wf.env.FOUNDRY_SHA256, /^[0-9a-f]{64}$/);
  const install = wf.jobs.foundry.steps.find((s) => /Install forge/.test(s.name ?? ''));
  assert.match(install.run, /sha256sum -c/);
});

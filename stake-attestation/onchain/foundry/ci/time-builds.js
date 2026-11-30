#!/usr/bin/env node
// What a listing of this repository runs, in a scratch copy of the committed files, with a clock. (issue #252)
//
// The copy holds foundry.toml, stake-attestation/onchain/contracts and stake-attestation/onchain/foundry/lib and
// test as the head commit has them (git archive: no untracked file, no uncommitted change), and nothing else:
// no node_modules, no build output. It is built in one folder and then moved to another, as a listing is: its
// image's setup builds in one place, and the arbiters' runner runs every check and claim in another. In order:
//
//   cold build     forge build, from nothing: what a listing's setup does once, when its image is built
//   moved build    forge build after the whole tree, output and cache with it, is moved to another folder. It
//                  must write no artifact again, of a contract or a test: forge v1.8.5 discards a cache whose
//                  remappings, which it keeps as absolute paths, are not the project's, so this layout has none
//   proof build    forge build after adding one test file that uses the base (ci/probe/ProofProbe.t.sol), as a
//                  claim's build does. It must write the probe's artifact and no artifact that was there: one
//                  written again means forge took the listing's own build as stale. That is all it shows:
//                  forge writes no artifact again for an unchanged file a new file imports, though solc
//                  compiles it. check-test-imports.js holds that rule; here its cost is the time printed
//   warm build     forge build with nothing changed; it must write no artifact again
//   suite          forge test, then twice more, with --fuzz-seed: on each run, exactly the test functions the
//                  test files declare (the probe's with them) must run, and each must pass; and the files must
//                  declare the tests SUITE counts, file by file
//   fix build      forge build after a change to StakeAttestation.sol, as a claim that carries a fix does. It
//                  must rewrite StakeAttestation's artifact (or nothing was measured)
//
// The times are printed, never judged. What is judged is which artifacts a build wrote and which tests ran.
//
//   node stake-attestation/onchain/foundry/ci/time-builds.js [--fuzz-seed <seed>]
//
// Needs git, and forge on PATH with foundry.toml's solc installed (a first `forge build` installs it). Exit 0
// when every build and test passed and the artifacts are as described, 1 otherwise.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const ONCHAIN = path.resolve(__dirname, '../..');
const ROOT = path.resolve(ONCHAIN, '../..');
const TESTS = 'stake-attestation/onchain/foundry/test';
const PROBES = 'stake-attestation/onchain/foundry/ci/probe';
const COPIED = ['foundry.toml', 'stake-attestation/onchain/contracts', 'stake-attestation/onchain/foundry/lib', TESTS, PROBES];
const OUT = 'stake-attestation/onchain/foundry/out';
const BUILT = ['StakeAttestation', 'ClaimLogic', 'RecordLogic', 'StakeAttestationLens', 'EvaluationWallet', 'MockVerdiktaAggregator'];
const PROBE = 'ProofProbe.t.sol';
// The suite, by test file and number of tests: a test renamed out of forge's sight, or a file gone, is a change
// made here on purpose, never a smaller suite that still passes.
const SUITE = { 'Claim.t.sol': 4, 'ClaimFails.t.sol': 3, 'CloseWithdraw.t.sol': 3, 'Deployment.t.sol': 4, 'Hold.t.sol': 3, 'Listing.t.sol': 2, 'Record.t.sol': 3, 'VendoredFiles.t.sol': 2, [PROBE]: 1 };
const FIXED = 'stake-attestation/onchain/contracts/StakeAttestation.sol';

// A string literal or a comment of Solidity source, as check-test-imports.js reads them: a signature in either is no test.
const NOT_CODE = /"(?:[^"\\\n]|\\[\s\S])*"|'(?:[^'\\\n]|\\[\s\S])*'|\/\/[^\n]*|\/\*[\s\S]*?\*\//g;
/** The tests a Solidity file declares: `function test...()` with no parameter (one with a parameter is a fuzz test). */
const declaredIn = (text) => [...text.replace(NOT_CODE, ' ').matchAll(/\bfunction\s+(test\w*)\s*\(\s*\)/g)].map((m) => m[1]);

function options(argv) {
  if (argv.length && (argv.length !== 2 || argv[0] !== '--fuzz-seed')) throw new Error(`usage: time-builds.js [--fuzz-seed <seed>] (got ${argv.join(' ')})`);
  return { fuzzSeed: argv[1] || null };
}

function main() {
  const o = options(process.argv.slice(2));
  const problems = [];
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-foundry-'));
  let dir = path.join(top, 'image', 'repo');
  try {
    // The head commit's own bytes: a file git does not track, or a change not committed, is not in the copy.
    fs.mkdirSync(dir, { recursive: true });
    execFileSync('tar', ['-x', '-C', dir], { input: execFileSync('git', ['-C', ROOT, 'archive', 'HEAD', '--', ...COPIED], { maxBuffer: 256 << 20 }) });
    console.log(`commit ${execFileSync('git', ['-C', ROOT, 'rev-parse', 'HEAD']).toString().trim()} in a scratch folder; forge: ${execFileSync('forge', ['--version']).toString().split('\n')[0]}`);

    /** One forge run in the copy, timed; its output is shown only when it fails. */
    const forge = (name, args) => {
      const t0 = process.hrtime.bigint();
      const r = spawnSync('forge', args, { cwd: dir, encoding: 'utf8', maxBuffer: 256 << 20 });
      const ms = Number((process.hrtime.bigint() - t0) / 1000000n);
      if (name) console.log(`${name}: ${ms} ms`);
      if (r.status !== 0) {
        console.log(`${r.stdout}\n${r.stderr}`.split('\n').slice(-60).join('\n'));
        throw new Error(`forge ${args.join(' ')} exited ${r.status}`);
      }
      return r.stdout;
    };
    // Artifacts by their path under forge's out folder, with the time each was last written.
    const out = () => path.join(dir, OUT);
    const artifact = (name, file = `${name}.sol`) => path.join(file, `${name}.json`);
    const every = (d = out()) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (e.name === 'build-info' ? [] : every(path.join(d, e.name))) : [path.relative(out(), path.join(d, e.name))]));
    const stamp = (file) => String(fs.statSync(path.join(out(), file), { bigint: true }).mtimeNs);
    const stamps = (files) => Object.fromEntries(files.map((file) => [file, stamp(file)]));
    const rewritten = (before) => Object.keys(before).filter((file) => stamp(file) !== before[file]).map((file) => path.basename(file, '.json'));
    const contracts = BUILT.map((name) => artifact(name));

    forge('cold build', ['build']);
    let before = stamps(every());

    // The move: fs.renameSync keeps every file's modification time, so a rewritten artifact is forge's doing.
    fs.mkdirSync(path.join(top, 'sandbox'));
    fs.renameSync(dir, path.join(top, 'sandbox', 'work'));
    dir = path.join(top, 'sandbox', 'work');
    forge('moved build', ['build']);
    if (rewritten(before).length) problems.push(`the build in another folder wrote ${rewritten(before).length} of ${Object.keys(before).length} artifacts again: ${rewritten(before).slice(0, 8).join(', ')}`);

    before = stamps(every());
    if (fs.existsSync(path.join(dir, TESTS, PROBE))) throw new Error(`the test folder already holds ${PROBE}: the proof build would add nothing`);
    fs.copyFileSync(path.join(dir, PROBES, PROBE), path.join(dir, TESTS, PROBE));
    forge('proof build', ['build']);
    if (!fs.existsSync(path.join(out(), artifact('ProofProbeTest', PROBE)))) problems.push('the proof build wrote no artifact for the probe');
    if (rewritten(before).length) problems.push(`the proof build wrote ${rewritten(before).length} artifacts again: ${rewritten(before).slice(0, 8).join(', ')}`);

    before = stamps(every());
    forge('warm build', ['build']);
    if (rewritten(before).length) problems.push(`the build with nothing changed wrote ${rewritten(before).length} artifacts again: ${rewritten(before).slice(0, 8).join(', ')}`);

    // The suite, three times. What must run is read from the test files, the probe's now with them: a run
    // that lost a suite or a test is not a passing run, however often it repeats. A test is `test...()` with
    // no parameter: one given a parameter is a fuzz test, which this suite has none of, and is not counted.
    const declared = (d = path.join(dir, TESTS)) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? declared(path.join(d, e.name))
      : e.name.endsWith('.t.sol') ? declaredIn(fs.readFileSync(path.join(d, e.name), 'utf8')).map((name) => `${path.relative(dir, path.join(d, e.name))} ${name}()`) : []));
    const tests = declared().sort();
    const counted = Object.fromEntries(Object.keys(SUITE).map((file) => [file, tests.filter((t) => path.basename(t.split(' ')[0]) === file).length]));
    if (JSON.stringify(counted) !== JSON.stringify(SUITE) || tests.length !== Object.values(SUITE).reduce((a, b) => a + b, 0)) problems.push(`the test files declare ${JSON.stringify(counted)} (${tests.length} tests); SUITE has ${JSON.stringify(SUITE)}`);
    const seed = o.fuzzSeed ? ['--fuzz-seed', o.fuzzSeed] : [];
    for (let run = 1; run <= 3; run++) {
      const results = JSON.parse(forge(run === 1 ? 'suite' : null, ['test', '--json', ...seed]));
      const ran = Object.entries(results).flatMap(([suite, r]) => Object.entries(r.test_results).map(([test, t]) => [`${suite.split(':')[0]} ${test}`, t.status]));
      for (const [test, status] of ran) if (status !== 'Success') problems.push(`run ${run}: ${test} is ${status}`);
      const names = ran.map(([test]) => test).sort();
      if (names.join('\n') !== tests.join('\n')) problems.push(`run ${run} ran ${names.length} tests, the test files declare ${tests.length}: ${[...names.filter((t) => !tests.includes(t)), ...tests.filter((t) => !names.includes(t))].slice(0, 6).join(', ')}`);
    }
    console.log(`suite: ${tests.length} tests (the probe's included), each on three runs${seed.length ? ` with --fuzz-seed ${o.fuzzSeed}` : ''}`);

    before = stamps(contracts);
    fs.appendFileSync(path.join(dir, FIXED), '\n// a change, as a fix makes one\n');
    forge('fix build', ['build']);
    const again = rewritten(before);
    if (!again.includes('StakeAttestation')) problems.push('the fix build did not compile StakeAttestation again');
    console.log(`fix build compiled again: ${again.join(', ')}`);
  } finally {
    fs.rmSync(top, { recursive: true, force: true });
  }
  for (const p of problems) console.log(`PROBLEM: ${p}`);
  console.log(problems.length ? `FAIL: ${problems.length} problem(s)` : 'OK: neither the move nor a proof makes forge write an artifact again, and every declared test passed on three runs');
  return problems.length ? 1 : 0;
}

module.exports = { declaredIn }; // for shared/test/repo/foundry.test.js
if (require.main === module) {
  try {
    process.exit(main());
  } catch (err) {
    console.error(`ERROR: ${err.message}`);
    process.exit(1);
  }
}

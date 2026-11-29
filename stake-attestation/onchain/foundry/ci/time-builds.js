#!/usr/bin/env node
// What a listing of this repository runs, in a scratch copy of the committed files, with a clock. (issue #252)
//
// The copy holds foundry.toml, stake-attestation/onchain/contracts and stake-attestation/onchain/foundry/lib and
// test as git lists them, and nothing else: no node_modules, no build output. It is built in one folder and
// then moved to another, as a listing is: its image's setup builds in one place, and the arbiters' runner runs
// every check and claim in another. In this order:
//
//   cold build     forge build, from nothing: what a listing's setup does once, when its image is built
//   moved build    forge build after the whole tree, output and cache with it, is moved to another folder. It
//                  must write no artifact again, of a contract or a test: forge v1.8.5 discards a cache whose
//                  remappings, which it keeps as absolute paths, are not the project's, so this layout has none
//   proof build    forge build after adding one test file that uses the base (ci/probe/ProofProbe.t.sol), as a
//                  claim's build does. It must write the probe's artifact and must not rewrite the artifact of
//                  StakeAttestation, ClaimLogic, RecordLogic, StakeAttestationLens, EvaluationWallet or
//                  MockVerdiktaAggregator: a rewritten one means the proof made forge compile a contract again
//   warm build     forge build with nothing changed; it must write no artifact again
//   suite          forge test, then twice more: every test must pass on all three runs, with --fuzz-seed
//   fix build      forge build after a change to StakeAttestation.sol, as a claim that carries a fix does. It
//                  must rewrite StakeAttestation's artifact (or nothing was measured)
//
// The times are printed, never judged: a slow machine fails nothing here. What is judged is which artifacts a
// build wrote, which no clock decides. check-test-imports.js holds the rule that keeps the proof build small.
//
//   node stake-attestation/onchain/foundry/ci/time-builds.js [--fuzz-seed <seed>] [--json <file>]
//
// Needs forge on PATH with solc for foundry.toml's version installed (a first `forge build` installs it), and
// git. Exit 0 when every build and test passed and the artifacts are as described, 1 otherwise.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const ONCHAIN = path.resolve(__dirname, '../..');
const ROOT = path.resolve(ONCHAIN, '../..');
const COPIED = ['foundry.toml', 'stake-attestation/onchain/contracts', 'stake-attestation/onchain/foundry/lib', 'stake-attestation/onchain/foundry/test'];
const OUT = 'stake-attestation/onchain/foundry/out';
const BUILT = ['StakeAttestation', 'ClaimLogic', 'RecordLogic', 'StakeAttestationLens', 'EvaluationWallet', 'MockVerdiktaAggregator'];
const PROBE = 'ProofProbe.t.sol';
const FIXED = 'stake-attestation/onchain/contracts/StakeAttestation.sol';

function options(argv) {
  const o = { fuzzSeed: null, json: null };
  const keys = { '--fuzz-seed': 'fuzzSeed', '--json': 'json' };
  for (let i = 0; i < argv.length; i += 2) {
    if (!keys[argv[i]] || argv[i + 1] === undefined) throw new Error(`usage: time-builds.js [--fuzz-seed <seed>] [--json <file>] (got ${argv[i]})`);
    o[keys[argv[i]]] = argv[i + 1];
  }
  return o;
}

function main() {
  const o = options(process.argv.slice(2));
  const problems = [];
  const times = {};
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-foundry-'));
  let dir = path.join(top, 'image', 'repo');
  try {
    const listed = execFileSync('git', ['-C', ROOT, 'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...COPIED], { maxBuffer: 64 << 20 }).toString().split('\0').filter(Boolean);
    for (const file of listed) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.copyFileSync(path.join(ROOT, file), path.join(dir, file));
    }
    console.log(`${listed.length} files copied to a scratch folder; forge: ${execFileSync('forge', ['--version']).toString().split('\n')[0]}`);

    /** One forge run in the copy, timed; its output is shown only when it fails. */
    const forge = (name, args) => {
      const t0 = process.hrtime.bigint();
      const r = spawnSync('forge', args, { cwd: dir, encoding: 'utf8', maxBuffer: 256 << 20 });
      const ms = Number((process.hrtime.bigint() - t0) / 1000000n);
      if (name) { times[name] = ms; console.log(`${name}: ${ms} ms`); }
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

    before = stamps(contracts);
    fs.copyFileSync(path.join(__dirname, 'probe', PROBE), path.join(dir, 'stake-attestation/onchain/foundry/test', PROBE));
    forge('proof build', ['build']);
    if (!fs.existsSync(path.join(out(), artifact('ProofProbeTest', PROBE)))) problems.push('the proof build wrote no artifact for the probe');
    if (rewritten(before).length) problems.push(`the proof build compiled again: ${rewritten(before).join(', ')}`);

    before = stamps(every());
    forge('warm build', ['build']);
    if (rewritten(before).length) problems.push(`the build with nothing changed wrote ${rewritten(before).length} artifacts again: ${rewritten(before).slice(0, 8).join(', ')}`);

    // The suite, the probe's test with it, three times.
    const seed = o.fuzzSeed ? ['--fuzz-seed', o.fuzzSeed] : [];
    const runs = [];
    for (let run = 1; run <= 3; run++) {
      const results = JSON.parse(forge(run === 1 ? 'suite' : null, ['test', '--json', ...seed]));
      const statuses = {};
      for (const [suite, s] of Object.entries(results)) for (const [test, t] of Object.entries(s.test_results)) statuses[`${suite} ${test}`] = t.status;
      runs.push(statuses);
    }
    const tests = Object.keys(runs[0]).sort();
    for (const t of tests) if (!runs.every((r) => r[t] === 'Success')) problems.push(`${t}: ${runs.map((r) => r[t]).join(', ')} on the three runs`);
    for (const r of runs) if (Object.keys(r).length !== tests.length) problems.push('the three runs did not run the same tests');
    console.log(`suite: ${tests.length} tests (the probe's included), each on three runs${seed.length ? ` with --fuzz-seed ${o.fuzzSeed}` : ''}`);

    before = stamps(contracts);
    fs.appendFileSync(path.join(dir, FIXED), '\n// a change, as a fix makes one\n');
    forge('fix build', ['build']);
    const again = rewritten(before);
    if (!again.includes('StakeAttestation')) problems.push('the fix build did not compile StakeAttestation again');
    console.log(`fix build compiled again: ${again.join(', ')}`);

    if (o.json) fs.writeFileSync(path.resolve(o.json), `${JSON.stringify({ times, tests: tests.length, rebuiltByFix: again }, null, 2)}\n`);
  } finally {
    fs.rmSync(top, { recursive: true, force: true });
  }
  for (const p of problems) console.log(`PROBLEM: ${p}`);
  console.log(problems.length ? `FAIL: ${problems.length} problem(s)` : 'OK: a moved tree builds nothing again, a proof compiles no contract again, and every test passed three times');
  return problems.length ? 1 : 0;
}

try {
  process.exit(main());
} catch (err) {
  console.error(`ERROR: ${err.message}`);
  process.exit(1);
}

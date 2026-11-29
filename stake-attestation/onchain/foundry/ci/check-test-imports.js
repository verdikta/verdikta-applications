#!/usr/bin/env node
// Do the Foundry tests reach the contracts only through interfaces and artifacts? (issue #252)
//
// These contracts compile with viaIR. A test file that imports the source of StakeAttestation, its lens, its
// wallet or a library makes forge compile that source again whenever the file is new, which is what a claim's
// test file is, and a claim's build has 90 s on an arbiter. So the rule, held here without a clock:
//
//   1. No file under stake-attestation/onchain/foundry/test imports, directly or through any chain of imports,
//      a file under stake-attestation/onchain/contracts other than contracts/interfaces/. Every import is
//      resolved as forge resolves it (a relative path, or a path under an include path of foundry.toml) and
//      must exist under the test folder, the vendored libraries or contracts/interfaces/.
//   2. No file there etches code, writes storage or mocks a call: a test starts from what a deployment has.
//      A cheatcode is allowed by name (VM_ALLOWED: pranks, time, expectations, reads, and vm.deal, which gives
//      an account ETH), so a new one is refused until it is read; the calls that write are refused on any
//      receiver; forge-std's helpers that write are refused by name, and its deal when it is given a token.
//
// The proof probe (foundry/ci/probe), which time-builds.js copies into the test folder, is walked as if it
// stood there; a test file of its name would stand in its place, and is refused.
//
//   node stake-attestation/onchain/foundry/ci/check-test-imports.js [--with <file>]
//
// --with also walks <file> that way (the seeded-failure step). Exit 0 when both hold, 1 otherwise.
'use strict';

const fs = require('fs');
const path = require('path');

const ONCHAIN = path.resolve(__dirname, '../..');
const ROOT = path.resolve(ONCHAIN, '../..');
const CONTRACTS = path.join(ONCHAIN, 'contracts') + path.sep;
const ALLOWED = [path.join(ONCHAIN, 'contracts/interfaces') + path.sep, path.join(ONCHAIN, 'foundry/lib') + path.sep];
const VM_ALLOWED = new Set(['computeCreateAddress', 'deal', 'expectCall', 'expectEmit', 'expectRevert', 'getBlockTimestamp', 'getCode', 'getDeployedCode', 'getNonce', 'label', 'load', 'parseJsonTypeArray', 'prank', 'readDir', 'readFile', 'readFileBinary', 'startPrank', 'stopPrank', 'toString', 'warp']);
// From the vendored Vm.sol and StdCheats.sol: what puts code or storage where no transaction did, or answers for a contract.
const WRITERS = /\.\s*(?:etch|store|setArbitraryStorage|copyStorage|loadAllocs|cloneAccount|mockCall\w*|mockFunction|resetNonce|setNonce\w*)\s*\(|\b(?:deployCodeTo|destroyAccount|dealERC721|dealERC1155|expectAndMockCall|stdstore|stdStorage|StdStorage)\b/;

// A Solidity string literal, for both readers below: an escape takes the next character whatever it is, a
// line's end included (a string may go on after a backslash and a newline).
const STRING = String.raw`"(?:[^"\\\n]|\\[\s\S])*"|'(?:[^'\\\n]|\\[\s\S])*'`;

/** What Solidity source (comments gone) does that a test may not, by the three rules above. */
function stateWrites(source) {
  // String literals emptied first: a parenthesis, a brace or a comma inside one is not the call's.
  const text = source.replace(new RegExp(STRING, 'g'), '""');
  const out = [...text.matchAll(/\bvm\s*\.\s*(\w+)/g)].filter((m) => !VM_ALLOWED.has(m[1])).map((m) => `vm.${m[1]}`);
  if (WRITERS.test(text)) out.push(WRITERS.exec(text)[0].trim());
  // deal(to, give) gives ETH, with vm. in front or not; deal(token, to, give) writes the token's storage. The
  // arguments are counted, positional or named ({to: ..., give: ...}).
  for (const m of text.matchAll(/\bdeal\s*\(/g)) {
    let end = m.index + m[0].length;
    for (let depth = 1; end < text.length && depth > 0; end++) depth += '([{'.includes(text[end]) ? 1 : ')]}'.includes(text[end]) ? -1 : 0;
    const args = text.slice(m.index + m[0].length, end - 1).trim().replace(/^\{([\s\S]*)\}$/, '$1');
    let depth = 0;
    const commas = [...args].filter((c) => { depth += '([{'.includes(c) ? 1 : ')]}'.includes(c) ? -1 : 0; return c === ',' && depth === 0; }).length;
    if (commas > 1) out.push('deal with a token');
  }
  return [...new Set(out)];
}

const TEST = path.join(ONCHAIN, 'foundry/test') + path.sep;
const argv = process.argv.slice(2);
if (argv.length && (argv.length !== 2 || argv[0] !== '--with')) {
  console.error(`usage: check-test-imports.js [--with <file>] (got ${argv.join(' ')})`);
  process.exit(1);
}
// Files walked as if they stood in the test folder: where each would be, and where its text is.
const PROBES = path.join(ONCHAIN, 'foundry/ci/probe');
const EXTRA = new Map([...fs.readdirSync(PROBES).filter((f) => f.endsWith('.sol')).map((f) => path.join(PROBES, f)), ...(argv.length ? [path.resolve(argv[1])] : [])].map((from) => [path.join(TEST, path.basename(from)), from]));

const shown = (file) => (path.relative(ROOT, file).startsWith('..') ? file : path.relative(ROOT, file));

/** Solidity source without comments; string literals are kept whole. */
function withoutComments(text) {
  return text.replace(new RegExp(String.raw`${STRING}|\/\/[^\n]*|\/\*[\s\S]*?\*\/`, 'g'), (m) => (m[0] === '/' ? ' ' : m));
}

/** foundry.toml's include paths: where an import that is not relative is looked for. It has no remapping. */
function includePaths() {
  const text = fs.readFileSync(path.join(ROOT, 'foundry.toml'), 'utf8');
  if (!/^\s*remappings\s*=\s*\[\s*\]\s*$/m.test(text)) throw new Error('foundry.toml has remappings: this check resolves imports through include_paths only');
  const list = /^\s*include_paths\s*=\s*\[([^\]]*)\]/m.exec(text);
  if (!list) throw new Error('foundry.toml has no include_paths');
  return [...list[1].matchAll(/"([^"]+)"/g)].map((m) => path.join(ROOT, m[1]));
}

function sources(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sources(p));
    else if (entry.name.endsWith('.sol')) out.push(p);
  }
  return out.sort();
}

function main() {
  const includes = includePaths();
  const problems = [];
  const tests = [...sources(TEST), ...EXTRA.keys()];
  for (const [as, from] of EXTRA) if (fs.existsSync(as)) problems.push(`${shown(as)} would stand in place of ${shown(from)}: a test file may not have the probe's name`);
  const seen = new Map(); // file -> the chain of imports that reached it
  const queue = tests.map((file) => [file, [file]]);
  while (queue.length) {
    const [file, chain] = queue.shift();
    if (seen.has(file)) continue;
    seen.set(file, chain);
    const text = withoutComments(fs.readFileSync(EXTRA.get(file) || file, 'utf8'));
    if (file.startsWith(TEST)) for (const what of stateWrites(text)) problems.push(`${shown(file)} etches code, writes storage, mocks a call or uses a cheatcode this check has not allowed: ${what}`);
    // import "x"; import "x" as y; import * as y from "x"; import {a, b as c} from "x";
    for (const m of text.matchAll(/\bimport\b[^;"']*["']([^"']+)["'][^;]*;/g)) {
      const spec = m[1];
      const target = spec.startsWith('.') ? path.resolve(path.dirname(file), spec) : includes.map((dir) => path.join(dir, spec)).find((f) => fs.existsSync(f)) || null;
      const via = [...chain, target || spec].map((f) => (path.isAbsolute(f) ? shown(f) : f)).join(' -> ');
      if (!target) problems.push(`an import that is neither relative nor under an include path: ${via}`);
      else if (target.startsWith(CONTRACTS) && !target.startsWith(ALLOWED[0])) problems.push(`a contract's source is imported: ${via}`);
      else if (!target.startsWith(TEST) && !ALLOWED.some((dir) => target.startsWith(dir))) problems.push(`an import from outside the test folder, the vendored libraries and contracts/interfaces: ${via}`);
      else if (!fs.existsSync(target)) problems.push(`an import that does not exist: ${via}`);
      else queue.push([target, [...chain, target]]);
    }
  }
  console.log(`${tests.length} files under ${shown(TEST)}, ${seen.size} files with everything they import`);
  for (const p of problems) console.log(`PROBLEM: ${p}`);
  console.log(problems.length ? `FAIL: ${problems.length} problem(s)` : "OK: no test imports a contract's source, etches code, writes storage or mocks a call");
  return problems.length ? 1 : 0;
}

try {
  process.exit(main());
} catch (err) {
  console.error(`ERROR: ${err.message}`);
  process.exit(1);
}

#!/usr/bin/env node
// Do the Foundry tests reach the contracts only through interfaces and artifacts? (issue #252)
//
// These contracts compile with viaIR. A test file that imports the source of StakeAttestation, its lens, its
// wallet or a library makes forge compile that source again whenever the file is new, which is what a claim's
// test file is, and a claim's build has 90 s on an arbiter. So the rule, held here without a clock:
//
//   1. No file under stake-attestation/onchain/foundry/test imports, directly or through any chain of imports,
//      a file under stake-attestation/onchain/contracts other than contracts/interfaces/. Every import is
//      resolved as a relative path (./ or ../) or under an include path of foundry.toml, and must exist under
//      the test folder, the vendored libraries or contracts/interfaces/. Symbolic links are refused at three
//      points, and nothing is listed or read through one. First, before anything is listed or read: the test
//      folder, the probe's and foundry.toml, each path taken from the repository's root down; if one is a link
//      or under one, the check ends there. Then, where it is met: a link under the test folder, in the probe's
//      folder, or anywhere on the path of the file given with --with (which has no `..`). Last, when an
//      import is resolved: a path that is not its file's real path is refused, and that file is not read. An
//      import path has no backslash: solc decodes the escapes of that string, and this check reads it as
//      written. No file read has a line end other than LF: solc ends a line, and a // comment with it, at CR,
//      VT, FF, NEL, LS and PS as well, and what follows on that line is code.
//      The rule is about imports. A copy of a contract's source placed in the test folder is a file of the
//      test folder to this check: a reviewer reads for that.
//   2. In the text of those files (the test folder and the probe, not the vendored libraries) three kinds of
//      spelling are refused:
//      - the cheatcode contract reached other than as `vm.<name>(` with a name on VM_ALLOWED (pranks, time,
//        expectations, reads, and vm.deal, which gives an account ETH): another cheatcode; vm as a value
//        (address(vm), `= vm`, an argument); the types Vm and VmSafe, but for the struct VmSafe.DirEntry;
//        forge-std's other names for it (vmSafe, StdConstants, VM_ADDRESS, a constant named VM); its address
//        as a literal, in any letter case; the string that address is derived from;
//      - a call that etches code, writes storage or mocks a call, on any receiver (WRITERS);
//      - forge-std's helpers that do one of those or move the test to a fork, by name, and its deal when it is
//        given a token.
//      The aim is tests that start from what a deployment has. The check itself reads spellings, in this
//      repository's own test files, and is not a statement of what a test can do. It does not follow an address
//      that is computed (from a number, a hash, pieces of a string), assembly or a low-level call, and it does
//      not read what forge-std's other helpers do with the cheatcode contract (makeAddr, skip, hoax). A
//      reviewer reads a test for those.
//
// The proof probe (foundry/ci/probe), which time-builds.js copies into the test folder, is walked as if it
// stood there; a test file of its name would stand in its place, and is refused.
//
//   node stake-attestation/onchain/foundry/ci/check-test-imports.js [--with <file>] [--root <dir>]
//
// --with also walks <file> that way, and --root reads a copy of the repository in place of this one (both for
// the seeded-failure step). Exit 0 when both hold, 1 otherwise.
'use strict';

const fs = require('fs');
const path = require('path');

// --with <file> and --root <dir>, each once at most, in any order.
const argv = process.argv.slice(2);
const option = (name) => (argv.includes(name) ? argv.splice(argv.indexOf(name), 2)[1] : null);
const [WITH, ROOT_OPTION] = [option('--with'), option('--root')];
if (argv.length || WITH === undefined || ROOT_OPTION === undefined) {
  console.error('usage: check-test-imports.js [--with <file>] [--root <dir>]');
  process.exit(1);
}
// A real path, so that a path under it differs from its own real path only when a symbolic link is on the way.
const ROOT = fs.realpathSync(ROOT_OPTION || path.resolve(__dirname, '../../../..'));
const ONCHAIN = path.join(ROOT, 'stake-attestation/onchain');
const CONTRACTS = path.join(ONCHAIN, 'contracts') + path.sep;
const ALLOWED = [path.join(ONCHAIN, 'contracts/interfaces') + path.sep, path.join(ONCHAIN, 'foundry/lib') + path.sep];
const VM_ALLOWED = new Set(['computeCreateAddress', 'deal', 'expectCall', 'expectEmit', 'expectRevert', 'getBlockNumber', 'getBlockTimestamp', 'getCode', 'getDeployedCode', 'getNonce', 'label', 'load', 'parseJsonTypeArray', 'prank', 'readDir', 'readFile', 'readFileBinary', 'roll', 'startPrank', 'stopPrank', 'toString', 'warp']);
// From the vendored Vm.sol, StdCheats.sol and Config.sol: what puts code or storage where no transaction did, answers
// for a contract, or moves the test to a fork.
const WRITERS = /\.\s*(?:etch|store|setArbitraryStorage|copyStorage|loadAllocs|cloneAccount|mockCall\w*|mockFunction|resetNonce|setNonce\w*)\s*\(|\b(?:deployCodeTo|destroyAccount|dealERC721|dealERC1155|expectAndMockCall|stdstore|stdStorage|StdStorage|_loadConfigAndForks)\b/;

// A Solidity string literal, for both readers below: an escape takes the next character whatever it is, a
// line's end included (a string may go on after a backslash and a newline).
const STRING = String.raw`"(?:[^"\\\n]|\\[\s\S])*"|'(?:[^'\\\n]|\\[\s\S])*'`;

// The one use of forge-std's cheatcode types in the suite: VendoredFiles.t.sol lists a folder, and vm.readDir
// returns VmSafe.DirEntry[]. A struct type and the import of its name reach nothing.
const VM_TYPE_ALLOWED = /\bimport\s*\{\s*VmSafe\s*\}\s*from\s*""\s*;|\bVmSafe\s*\.\s*DirEntry\b/g;
const OTHERWISE = 'the cheatcode contract other than as vm.<an allowed name>(: ';

/** The spellings in Solidity source (comments gone) that rule 2 refuses. */
function stateWrites(source) {
  // String literals emptied first: a parenthesis, a brace or a comma inside one is not the call's.
  const text = source.replace(new RegExp(STRING, 'g'), '""');
  const out = [];
  // vm is followed by a dot, an allowed name and a parenthesis; anything else is another cheatcode or vm as a value.
  for (const m of text.matchAll(/\bvm\b(?:\s*\.\s*(\w+)\s*\()?/g)) {
    if (!m[1]) out.push(`${OTHERWISE}vm as a value`);
    else if (!VM_ALLOWED.has(m[1])) out.push(`vm.${m[1]}`);
  }
  for (const m of text.replace(VM_TYPE_ALLOWED, ' ').matchAll(/\b(?:Vm|VmSafe|vmSafe|StdConstants|VM_ADDRESS|VM)\b/g)) out.push(OTHERWISE + m[0]);
  // The address and the string it is the hash of, read in the source as written, string literals included.
  if (/7109709ECfa91a80626fF3989D68f67F5b1DD12D/i.test(source.replace(/_/g, ''))) out.push(`${OTHERWISE}its address`);
  if (source.includes('hevm cheat code')) out.push(`${OTHERWISE}the string its address is derived from`);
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
// The probes' folder: its files are walked as if they stood in the test folder.
const PROBES = path.join(ONCHAIN, 'foundry/ci/probe');

/** The first symbolic link on the way from `from` down to p, p included, or null. lstat only: nothing is resolved. */
function linkOn(p, from = ROOT) {
  let at = from;
  for (const part of path.relative(from, p).split(path.sep)) {
    at = path.join(at, part);
    if (fs.lstatSync(at).isSymbolicLink()) return at;
  }
  return null;
}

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

/**
 * The path of each import directive of Solidity source (comments gone): import "x"; import "x" as y;
 * import * as y from "x"; import {a, b as c} from "x". `import` is the keyword only: the word inside a string
 * literal (an assertion's message) is skipped with its literal. null stands for a directive that could not be read.
 */
function imports(text) {
  const out = [];
  const token = new RegExp(`${STRING}|\\bimport\\b`, 'g');
  for (let m; (m = token.exec(text));) {
    if (m[0] !== 'import') continue;
    const directive = /^import\b[^;"']*["']([^"']+)["'][^;"']*;/.exec(text.slice(m.index));
    out.push(directive ? directive[1] : null);
    if (directive) token.lastIndex = m.index + directive[0].length;
  }
  return out;
}

/** The .sol files under dir. A symbolic link is never followed: it goes to `links`. */
function sources(dir, links) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) links.push(p);
    else if (entry.isDirectory()) out.push(...sources(p, links));
    else if (entry.name.endsWith('.sol')) out.push(p);
  }
  return out.sort();
}

function main() {
  const problems = [];
  const report = () => {
    for (const p of problems) console.log(`PROBLEM: ${p}`);
    console.log(problems.length ? `FAIL: ${problems.length} problem(s)` : "OK: no test imports a contract's source, and none has a spelling this check refuses");
    return problems.length ? 1 : 0;
  };
  const linked = (link) => problems.push(`${shown(link)} is a symbolic link: this check lists and reads nothing through one`);
  // First the two folders' own paths, and foundry.toml's. Where one is a link, or under one, nothing is listed
  // or read and the check ends.
  [TEST, PROBES, path.join(ROOT, 'foundry.toml')].map((p) => linkOn(p)).filter(Boolean).forEach(linked);
  if (problems.length) return report();
  const includes = includePaths();
  // Then what is in them, and the file given with --with, its whole path from the file system's root: a link
  // is refused where it is met, and is neither listed nor read.
  const links = [];
  const beside = [];
  // Its path as given has no `..`: resolving one away would take a link before it out of sight.
  const given = WITH && path.resolve(WITH);
  if (given && WITH.split(/[\\/]/).includes('..')) problems.push(`--with ${WITH}: a path with .. is not read`);
  else if (given && linkOn(given, path.parse(given).root)) links.push(linkOn(given, path.parse(given).root));
  else if (given) beside.push(given);
  for (const entry of fs.readdirSync(PROBES, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) links.push(path.join(PROBES, entry.name));
    else if (entry.name.endsWith('.sol')) beside.push(path.join(PROBES, entry.name));
  }
  // EXTRA: the files walked as if they stood in the test folder, where each would be -> where it is. One file to a
  // place: a --with file of a probe's name would be read for it, or it for the file.
  const EXTRA = new Map();
  for (const from of beside) {
    const as = path.join(TEST, path.basename(from));
    if (EXTRA.has(as)) problems.push(`${shown(EXTRA.get(as))} and ${shown(from)} would both stand at ${shown(as)}`);
    else EXTRA.set(as, from);
  }
  const tests = [...sources(TEST, links), ...EXTRA.keys()];
  links.forEach(linked);
  for (const [as, from] of EXTRA) if (fs.existsSync(as)) problems.push(`${shown(as)} would stand in place of ${shown(from)}: a test file may not have the probe's name`);
  const seen = new Map(); // file -> the chain of imports that reached it
  const queue = tests.map((file) => [file, [file]]);
  while (queue.length) {
    const [file, chain] = queue.shift();
    if (seen.has(file)) continue;
    seen.set(file, chain);
    const raw = fs.readFileSync(EXTRA.get(file) || file, 'utf8');
    // solc ends a line, and with it a // comment, at CR, VT, FF, NEL, LS and PS as at LF, and takes a backslash
    // before CR LF as one escape. This check reads lines that end at LF, so a file has none of the others.
    if (/[\v\f\r\u0085\u2028\u2029]/.test(raw)) problems.push(`${shown(file)} has a line end that is not LF (CR, VT, FF, NEL, LS or PS): solc ends a comment there, and this check does not`);
    const text = withoutComments(raw);
    if (file.startsWith(TEST)) for (const what of stateWrites(text)) problems.push(`${shown(file)} has a spelling this check refuses: ${what}`);
    for (const spec of imports(text)) {
      if (spec === null) { problems.push(`an import this check cannot read, in ${shown(file)}`); continue; }
      // solc decodes the escapes of an import's string; this check takes the path as written, so it has none.
      if (spec.includes('\\')) { problems.push(`an import path with a backslash, in ${shown(file)}: ${spec}`); continue; }
      const target = /^\.\.?\//.test(spec) ? path.resolve(path.dirname(file), spec) : includes.map((dir) => path.join(dir, spec)).find((f) => fs.existsSync(f)) || null;
      const via = [...chain, target || spec].map((f) => (path.isAbsolute(f) ? shown(f) : f)).join(' -> ');
      if (!target) problems.push(`an import that is neither relative nor under an include path: ${via}`);
      else if (target.startsWith(CONTRACTS) && !target.startsWith(ALLOWED[0])) problems.push(`a contract's source is imported: ${via}`);
      else if (!target.startsWith(TEST) && !ALLOWED.some((dir) => target.startsWith(dir))) problems.push(`an import from outside the test folder, the vendored libraries and contracts/interfaces: ${via}`);
      else if (!fs.existsSync(target)) problems.push(`an import that does not exist: ${via}`);
      // Not read: solc resolves a linked file's own imports from the link's folder, the file's real folder is
      // another, and a check that walked on from either would be reading one of two programs.
      else if (fs.realpathSync(target) !== target) problems.push(`an import through a symbolic link: ${via}`);
      else queue.push([target, [...chain, target]]);
    }
  }
  console.log(`${tests.length} files under ${shown(TEST)}, ${seen.size} files with everything they import`);
  return report();
}

try {
  process.exit(main());
} catch (err) {
  console.error(`ERROR: ${err.message}`);
  process.exit(1);
}

#!/usr/bin/env node
// Is the Foundry build of the stake-attestation contracts the code Hardhat builds and deploys? (issue #252)
//
// For each of StakeAttestation, ClaimLogic, RecordLogic, StakeAttestationLens and EvaluationWallet, and for
// MockVerdiktaAggregator, which the Foundry test base deploys: the runtime bytecode of Hardhat's artifact
// against forge's. Only what the compiler says differs by deployment or by build tool is set aside:
//   - immutables: each side's own immutableReferences are zeroed in its own code, and the two sides must
//     name the same positions, grouped the same way;
//   - library links: each side's own link references are zeroed in its own code (an unlinked artifact holds
//     a placeholder there, made from the library's path, which differs by tool), and the two sides must name
//     the same positions for the same libraries;
//   - solc's metadata trailer: the CBOR map whose length is the code's last two bytes. It holds the hash of
//     the metadata, which records source paths. It is cut off each side and reported.
// Every other byte must be equal. Then where each build came from: solc and settings as
// stake-attestation/onchain/solidity.settings.cjs names them on both sides, the EVM version Hardhat's build
// info records on both, the same source files by content hash, Hardhat's sources byte for byte the
// repository's contracts and the vendored OpenZeppelin files, and no OpenZeppelin file vendored that these
// contracts do not use.
//
//   node stake-attestation/onchain/foundry/ci/compare-bytecode.js [--hardhat <artifacts dir>] [--forge-out <dir>]
//
// Run after `npx hardhat compile` in stake-attestation/onchain and `forge build` at the repository root.
// Exit 0: equal, and both builds are what they should be. Exit 1: some runtime bytecode differs. Exit 2:
// anything else (an artifact missing, a malformed trailer, a build from other sources or settings).
'use strict';

const fs = require('fs');
const path = require('path');

const ONCHAIN = path.resolve(__dirname, '../..');
const ROOT = path.resolve(ONCHAIN, '../..');
const ONCHAIN_REL = 'stake-attestation/onchain/';
const LIB = path.join(ONCHAIN, 'foundry/lib');
const OZ_PACKAGE = '@openzeppelin/contracts/';
const OZ_VENDORED = '@openzeppelin/contracts/';
const SETTINGS = require(path.join(ONCHAIN, 'solidity.settings.cjs'));
const CONTRACTS = [
  ['contracts/StakeAttestation.sol', 'StakeAttestation'],
  ['contracts/libraries/ClaimLogic.sol', 'ClaimLogic'],
  ['contracts/libraries/RecordLogic.sol', 'RecordLogic'],
  ['contracts/StakeAttestationLens.sol', 'StakeAttestationLens'],
  ['contracts/EvaluationWallet.sol', 'EvaluationWallet'],
  ['contracts/mocks/MockVerdiktaAggregator.sol', 'MockVerdiktaAggregator'],
];

function options(argv) {
  const o = { hardhat: path.join(ONCHAIN, 'artifacts'), forgeOut: path.join(ONCHAIN, 'foundry/out') };
  const keys = { '--hardhat': 'hardhat', '--forge-out': 'forgeOut' };
  for (let i = 0; i < argv.length; i += 2) {
    if (!keys[argv[i]] || argv[i + 1] === undefined) throw new Error(`usage: compare-bytecode.js [--hardhat <dir>] [--forge-out <dir>] (got ${argv[i]})`);
    o[keys[argv[i]]] = path.resolve(argv[i + 1]);
  }
  return o;
}

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

/**
 * Runtime bytecode as bytes. An unlinked library's 20-byte placeholder (__$...$__) reads as zeros, and must
 * stand exactly where the artifact's link references say: `links`, the references' positions.
 */
function codeBytes(hex, links, what) {
  const text = String(hex).replace(/^0x/, '');
  const placeholders = [...text.matchAll(/__\$[0-9a-f]{34}\$__/g)].map((m) => m.index / 2).join(' ');
  if (placeholders !== links.filter((r) => r.length === 20).map((r) => r.start).sort((a, b) => a - b).join(' ') || links.some((r) => r.length !== 20)) {
    throw new Error(`${what}: the link placeholders are at [${placeholders}], the link references name [${links.map((r) => `${r.start}+${r.length}`).join(' ')}]`);
  }
  const plain = text.replace(/__\$[0-9a-f]{34}\$__/g, '0'.repeat(40));
  if (plain.length === 0 || !/^([0-9a-fA-F]{2})+$/.test(plain)) throw new Error(`${what}: not runtime bytecode`);
  return Buffer.from(plain, 'hex');
}

// A CBOR head: major type and argument (RFC 8949 section 3), for the small items solc writes.
function head(buf, at) {
  const major = buf[at] >> 5;
  const info = buf[at] & 0x1f;
  if (info < 24) return { major, arg: info, next: at + 1 };
  if (info === 24) return { major, arg: buf[at + 1], next: at + 2 };
  if (info === 25) return { major, arg: buf.readUInt16BE(at + 1), next: at + 3 };
  throw new Error(`unexpected CBOR head 0x${buf[at].toString(16)}`);
}

/** The code before solc's metadata trailer, and the trailer's entries (a map of text keys to byte or text strings). */
function splitTrailer(code, what) {
  if (code.length < 2) throw new Error(`${what}: too short for a metadata trailer`);
  const length = code.readUInt16BE(code.length - 2);
  const start = code.length - 2 - length;
  if (length === 0 || start < 0) throw new Error(`${what}: no metadata trailer (length ${length} of ${code.length} bytes)`);
  const cbor = code.subarray(start, code.length - 2);
  const map = head(cbor, 0);
  if (map.major !== 5) throw new Error(`${what}: the trailer is not a CBOR map`);
  const entries = {};
  let at = map.next;
  for (let i = 0; i < map.arg; i++) {
    const key = head(cbor, at);
    if (key.major !== 3) throw new Error(`${what}: a trailer key is not text`);
    const name = cbor.subarray(key.next, key.next + key.arg).toString('utf8');
    const value = head(cbor, key.next + key.arg);
    if (value.major !== 2 && value.major !== 3) throw new Error(`${what}: trailer entry ${name} is not a string`);
    entries[name] = cbor.subarray(value.next, value.next + value.arg);
    at = value.next + value.arg;
  }
  if (at !== cbor.length) throw new Error(`${what}: ${cbor.length - at} bytes after the trailer's map`);
  return { code: code.subarray(0, start), start, trailerBytes: length + 2, entries };
}

/** The compiler's references as positions: immutables grouped by variable, links by library name. */
function references(immutable, link) {
  const text = (list) => [...list].sort((a, b) => a.start - b.start).map((r) => `${r.start}+${r.length}`);
  const groups = Object.values(immutable || {});
  const byLibrary = {};
  for (const libraries of Object.values(link || {})) {
    for (const [library, list] of Object.entries(libraries)) (byLibrary[library] ||= []).push(...list);
  }
  const linked = Object.values(byLibrary).flat();
  return {
    immutables: groups.map((g) => text(g).join(' ')).sort(),
    links: Object.entries(byLibrary).sort(([a], [b]) => (a < b ? -1 : 1)).map(([library, list]) => `${library}: ${text(list).join(' ')}`),
    linked,
    all: [...groups.flat(), ...linked],
  };
}

/** `code` with each of its build's own references zeroed; a reference outside the code before the trailer is an error. */
function masked(code, refs, limit, what) {
  const out = Buffer.from(code);
  for (const { start, length } of refs.all) {
    if (!Number.isInteger(start) || !Number.isInteger(length) || start < 0 || start + length > limit) throw new Error(`${what}: a reference at ${start}+${length} is outside the ${limit} bytes of code`);
    out.fill(0, start, start + length);
  }
  return out;
}

function side(hex, immutable, link, what) {
  const refs = references(immutable, link);
  const raw = codeBytes(hex, refs.linked, what);
  const trailer = splitTrailer(raw, what);
  return { code: masked(raw, refs, trailer.start, what).subarray(0, trailer.start), refs, trailer };
}

const solcOfTrailer = (entries) => (entries.solc && entries.solc.length === 3 ? `${entries.solc[0]}.${entries.solc[1]}.${entries.solc[2]}` : null);
const sameOptimizer = (o) => Boolean(o) && o.enabled === SETTINGS.settings.optimizer.enabled && o.runs === SETTINGS.settings.optimizer.runs;
const shown = (file) => (path.relative(ROOT, file).startsWith('..') ? file : path.relative(ROOT, file));

function main() {
  const o = options(process.argv.slice(2));
  const problems = [];
  const vendored = readJson(path.join(LIB, 'vendored.json')).files.map((f) => f.path).filter((p) => p.startsWith(OZ_VENDORED) && p.endsWith('.sol'));
  const used = new Set();
  let info = null;
  let different = 0;

  for (const [source, name] of CONTRACTS) {
    const hhFile = path.join(o.hardhat, source, `${name}.json`);
    const hh = readJson(hhFile);
    const dbg = readJson(hhFile.replace(/\.json$/, '.dbg.json'));
    // Each artifact's own build info: after an incremental Hardhat build they are not all one compilation's.
    const built = readJson(path.resolve(path.dirname(hhFile), dbg.buildInfo));
    info = info || built;
    if (built.solcVersion !== SETTINGS.version) problems.push(`${name}: Hardhat compiled with solc ${built.solcVersion}, not ${SETTINGS.version}`);
    if (!sameOptimizer(built.input.settings.optimizer)) problems.push(`${name}: Hardhat's optimizer is ${JSON.stringify(built.input.settings.optimizer)}`);
    if (Boolean(built.input.settings.viaIR) !== Boolean(SETTINGS.settings.viaIR)) problems.push(`${name}: Hardhat's viaIR is ${Boolean(built.input.settings.viaIR)}`);
    const hhOut = built.output.contracts[source][name];
    const fg = readJson(path.join(o.forgeOut, `${path.basename(source)}`, `${name}.json`));

    // The runtime code.
    const h = side(hh.deployedBytecode, hhOut.evm.deployedBytecode.immutableReferences, hh.deployedLinkReferences, `hardhat ${name}`);
    const f = side(fg.deployedBytecode && fg.deployedBytecode.object, fg.deployedBytecode.immutableReferences, fg.deployedBytecode.linkReferences, `forge ${name}`);
    const samePositions = h.refs.immutables.join('\n') === f.refs.immutables.join('\n') && h.refs.links.join('\n') === f.refs.links.join('\n');
    const sameCode = h.code.equals(f.code);
    const counts = `${h.refs.all.length} immutable and link references zeroed`;
    const trailers = `trailer ${h.trailer.trailerBytes}/${f.trailer.trailerBytes} bytes, ${Buffer.compare(h.trailer.entries.ipfs || Buffer.alloc(0), f.trailer.entries.ipfs || Buffer.alloc(1)) === 0 ? 'the same metadata hash' : 'metadata hashes differ'}`;
    if (sameCode && samePositions) console.log(`SAME      ${name}: ${h.code.length} bytes of runtime code, ${counts}; ${trailers}`);
    else {
      different += 1;
      let at = 0;
      while (at < Math.min(h.code.length, f.code.length) && h.code[at] === f.code[at]) at++;
      console.log(`DIFFERENT ${name}: hardhat ${h.code.length} bytes, forge ${f.code.length}; ${sameCode ? 'the code is equal' : `the code differs from byte ${at}`}; the immutable and link positions are ${samePositions ? 'the same' : 'not the same'}; ${trailers}`);
    }
    for (const [tool, t] of [['hardhat', h.trailer], ['forge', f.trailer]]) {
      if (solcOfTrailer(t.entries) !== SETTINGS.version) problems.push(`${name}: ${tool}'s trailer names solc ${solcOfTrailer(t.entries)}`);
    }

    // forge's settings for this contract, against the settings file and Hardhat's build info.
    const meta = typeof fg.metadata === 'string' ? JSON.parse(fg.metadata) : fg.metadata;
    if (!meta) { problems.push(`${name}: forge's artifact has no metadata`); continue; }
    if (!String(meta.compiler && meta.compiler.version).startsWith(`${SETTINGS.version}+`)) problems.push(`${name}: forge compiled with solc ${meta.compiler && meta.compiler.version}`);
    if (!sameOptimizer(meta.settings.optimizer)) problems.push(`${name}: forge's optimizer is ${JSON.stringify(meta.settings.optimizer)}`);
    if (Boolean(meta.settings.viaIR) !== Boolean(SETTINGS.settings.viaIR)) problems.push(`${name}: forge's viaIR is ${Boolean(meta.settings.viaIR)}`);
    if (meta.settings.evmVersion !== built.input.settings.evmVersion) problems.push(`${name}: forge's evmVersion is ${meta.settings.evmVersion}, Hardhat's ${built.input.settings.evmVersion}`);

    // The sources: the same files by content hash on both sides, and Hardhat's are the repository's bytes.
    const hhSources = JSON.parse(hhOut.metadata).sources;
    const expected = new Map();
    for (const [sourceName, entry] of Object.entries(hhSources)) {
      let local;
      if (sourceName.startsWith(OZ_PACKAGE)) {
        const file = OZ_VENDORED + sourceName.slice(OZ_PACKAGE.length);
        used.add(file);
        local = path.join(LIB, file);
        // forge names a file it finds through the include path by its import path, as Hardhat does.
        expected.set(sourceName, entry.keccak256);
      } else if (sourceName.startsWith('contracts/')) {
        local = path.join(ONCHAIN, sourceName);
        expected.set(ONCHAIN_REL + sourceName, entry.keccak256);
      } else { problems.push(`${name}: Hardhat compiled ${sourceName}, which is neither a contract here nor vendored`); continue; }
      if (!fs.existsSync(local)) problems.push(`${name}: Hardhat compiled ${sourceName}; ${shown(local)} does not exist`);
      else if (!fs.readFileSync(local).equals(Buffer.from(built.input.sources[sourceName].content, 'utf8'))) problems.push(`${name}: Hardhat's ${sourceName} differs from ${shown(local)}`);
    }
    const got = new Map(Object.entries(meta.sources).map(([k, v]) => [k, v.keccak256]));
    for (const [file, hash] of expected) {
      if (!got.has(file)) problems.push(`${name}: forge did not compile ${file}`);
      else if (got.get(file) !== hash) problems.push(`${name}: ${file} has content hash ${got.get(file)} in forge's build, ${hash} in Hardhat's`);
    }
    for (const file of got.keys()) if (!expected.has(file)) problems.push(`${name}: forge compiled ${file}, which Hardhat did not`);
  }

  // The vendored set.
  for (const file of vendored) if (!used.has(file)) problems.push(`${file} is vendored, and none of these contracts uses it`);

  console.log(`settings: solc ${info.solcVersion}, optimizer ${JSON.stringify(info.input.settings.optimizer)}, viaIR ${Boolean(info.input.settings.viaIR)}, evmVersion ${info.input.settings.evmVersion} (Hardhat's build info of ${CONTRACTS[0][1]})`);
  for (const p of problems) console.log(`PROBLEM: ${p}`);
  if (different) console.log(`FAIL: ${different} of ${CONTRACTS.length} contracts differ`);
  else console.log(problems.length ? `FAIL: the runtime code is equal, with ${problems.length} problem(s)` : `OK: ${CONTRACTS.length} contracts, the same runtime code outside immutables, library links and the metadata trailer`);
  return different ? 1 : problems.length ? 2 : 0;
}

try {
  process.exit(main());
} catch (err) {
  console.error(`ERROR: ${err.message}`);
  process.exit(2);
}

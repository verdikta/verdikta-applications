#!/usr/bin/env node
// The interfaces the Foundry tests reach the contracts through (issue #252): made from the ABIs, and held to them.
//
// Tests reach the contracts through artifacts and the interfaces in foundry/test/base/interfaces/, never their
// sources (README, "The Foundry build"). This script writes those files:
//
//   IStakeAttestation.sol        from StakeAttestation's ABI
//   IStakeAttestationLens.sol    from StakeAttestationLens's ABI (its views also answer at StakeAttestation's address)
//   IMockVerdiktaAggregator.sol  from MockVerdiktaAggregator's ABI
//   Enums.sol                    from the enums of contracts/StakeAttestation.sol: an ABI carries an enum as uint8
//                                and has no member names, so each enum is a library of uint8 constants
//
//   node stake-attestation/onchain/foundry/ci/interfaces.js           check (CI)
//   node stake-attestation/onchain/foundry/ci/interfaces.js --write   write the four files
//
// Run after `forge build` at the root; the check also needs `npx hardhat compile` in stake-attestation/onchain.
// It fails (exit 1) when a file is not, byte for byte, what this script makes, when the folder holds anything
// else, or when a compiled interface's ABI differs from its contract's, in forge's artifact or in Hardhat's, in
// a function, an event or an error: names, types, struct fields and their order, indexed, mutability.
// Options: --forge-out <dir>, --hardhat <artifacts dir>, --dir <interfaces dir> (the seeded-failure steps use them).
'use strict';

const fs = require('fs');
const path = require('path');

const ONCHAIN = path.resolve(__dirname, '../..');
const ROOT = path.resolve(ONCHAIN, '../..');
const SELF = 'stake-attestation/onchain/foundry/ci/interfaces.js';
const ENUM_SOURCE = 'contracts/StakeAttestation.sol';
const INTERFACES = [
  { name: 'IStakeAttestation', contract: 'StakeAttestation', source: 'contracts/StakeAttestation.sol' },
  { name: 'IStakeAttestationLens', contract: 'StakeAttestationLens', source: 'contracts/StakeAttestationLens.sol' },
  { name: 'IMockVerdiktaAggregator', contract: 'MockVerdiktaAggregator', source: 'contracts/mocks/MockVerdiktaAggregator.sol' },
];
const KINDS = ['error', 'event', 'function'];

function options(argv) {
  const o = { write: false, forgeOut: path.join(ONCHAIN, 'foundry/out'), hardhat: path.join(ONCHAIN, 'artifacts'), dir: path.join(ONCHAIN, 'foundry/test/base/interfaces') };
  const keys = { '--forge-out': 'forgeOut', '--hardhat': 'hardhat', '--dir': 'dir' };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--write') o.write = true;
    else if (keys[argv[i]] && argv[i + 1] !== undefined) o[keys[argv[i]]] = path.resolve(argv[++i]);
    else throw new Error(`usage: interfaces.js [--write] [--forge-out <dir>] [--hardhat <dir>] [--dir <dir>] (got ${argv[i]})`);
  }
  return o;
}

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const forgeAbi = (o, name) => readJson(path.join(o.forgeOut, `${name}.sol`, `${name}.json`)).abi;

// ---------------------------------------------------------------- making

/** A parameter's Solidity type; a struct is declared in `structs` under the name the compiler gave it. */
function typeOf(p, structs) {
  if (!p.type.startsWith('tuple')) return p.type;
  const m = /^struct (?:\w+\.)?(\w+)((?:\[\d*\])*)$/.exec(p.internalType || '');
  if (!m || m[2] !== p.type.slice('tuple'.length)) throw new Error(`a tuple without a struct name: ${JSON.stringify(p.internalType)}`);
  const fields = p.components.map((c) => `        ${typeOf(c, structs)} ${c.name};`).join('\n');
  if (structs.has(m[1]) && structs.get(m[1]) !== fields) throw new Error(`two structs named ${m[1]}`);
  structs.set(m[1], fields);
  return m[1] + m[2];
}

function params(list, structs, where) {
  return list.map((p) => {
    const type = typeOf(p, structs);
    const location = where && /^(string|bytes)$|\[|^tuple/.test(p.type) ? ` ${where}` : '';
    return `${type}${location}${p.indexed ? ' indexed' : ''}${p.name ? ` ${p.name}` : ''}`;
  }).join(', ');
}

function interfaceSource({ name, contract }, abi) {
  const structs = new Map();
  const lines = { error: [], event: [], function: [] };
  for (const e of abi) {
    if (e.type === 'error') lines.error.push(`    error ${e.name}(${params(e.inputs, structs)});`);
    else if (e.type === 'event') lines.event.push(`    event ${e.name}(${params(e.inputs, structs)})${e.anonymous ? ' anonymous' : ''};`);
    else if (e.type === 'function') {
      const mutability = e.stateMutability === 'nonpayable' ? '' : ` ${e.stateMutability}`;
      const returns = e.outputs.length ? ` returns (${params(e.outputs, structs, 'memory')})` : '';
      lines.function.push(`    function ${e.name}(${params(e.inputs, structs, 'calldata')}) external${mutability}${returns};`);
    }
  }
  const body = [
    ...[...structs].map(([struct, fields]) => `    struct ${struct} {\n${fields}\n    }`),
    ...KINDS.map((k) => lines[k].join('\n')).filter(Boolean),
  ].join('\n\n');
  return [
    '// SPDX-License-Identifier: MIT',
    `// Made from the ABI of ${contract} by`,
    `// ${SELF}. Do not edit: CI fails when this file is not what`,
    '// that script makes, and when its ABI differs from the contract\'s in a function, an event or an error.',
    '// An enum is uint8 here, as in the ABI: Enums.sol names the values.',
    'pragma solidity 0.8.23;',
    '',
    `interface ${name} {`,
    body,
    '}',
    '',
  ].join('\n');
}

/** Solidity source without comments; string literals are kept whole. */
function withoutComments(text) {
  return text.replace(/"(?:[^"\\\n]|\\[\s\S])*"|'(?:[^'\\\n]|\\[\s\S])*'|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m) => (m[0] === '/' ? ' ' : m));
}

function enumsOf(sourceText) {
  const out = [];
  for (const m of withoutComments(sourceText).matchAll(/\benum\s+(\w+)\s*\{([^}]*)\}/g)) {
    out.push({ name: m[1], members: m[2].split(',').map((s) => s.trim()).filter(Boolean) });
  }
  return out;
}

function enumsSource(enums) {
  return [
    '// SPDX-License-Identifier: MIT',
    `// Made from the enums of stake-attestation/onchain/${ENUM_SOURCE}, in their order, by`,
    `// ${SELF}. Do not edit: CI fails when this file is not what`,
    '// that script makes. The ABI carries an enum as uint8, so each enum is a library of its values.',
    'pragma solidity 0.8.23;',
    '',
    enums.map((e) => `library ${e.name} {\n${e.members.map((m, i) => `    uint8 internal constant ${m} = ${i};`).join('\n')}\n}`).join('\n\n'),
    '',
  ].join('\n');
}

function made(o) {
  const files = new Map(INTERFACES.map((i) => [`${i.name}.sol`, interfaceSource(i, forgeAbi(o, i.contract))]));
  const enums = enumsOf(fs.readFileSync(path.join(ONCHAIN, ENUM_SOURCE), 'utf8'));
  if (enums.length === 0) throw new Error(`${ENUM_SOURCE} declares no enum`);
  files.set('Enums.sol', enumsSource(enums));
  return files;
}

// -------------------------------------------------------------- checking

/** What a test relies on of a parameter: its name, type and, for a struct, its fields in order. */
function shape(p) {
  return { name: p.name, type: p.type, ...(p.indexed === undefined ? {} : { indexed: p.indexed }), ...(p.components ? { components: p.components.map(shape) } : {}) };
}

function canonical(p) {
  return p.type.startsWith('tuple') ? `(${p.components.map(canonical).join(',')})${p.type.slice('tuple'.length)}` : p.type;
}

/** signature -> shape, for every function, event and error of an ABI. */
function surface(abi) {
  const out = new Map();
  for (const e of abi) {
    if (!KINDS.includes(e.type)) continue;
    const key = `${e.type} ${e.name}(${e.inputs.map(canonical).join(',')})`;
    if (out.has(key)) throw new Error(`${key} appears twice in an ABI`);
    out.set(key, JSON.stringify({
      inputs: e.inputs.map(shape),
      ...(e.type === 'function' ? { outputs: e.outputs.map(shape), stateMutability: e.stateMutability } : {}),
      ...(e.type === 'event' ? { anonymous: e.anonymous } : {}),
    }));
  }
  return out;
}

function compare(problems, what, mine, theirs, against) {
  for (const [key, value] of theirs) {
    if (!mine.has(key)) problems.push(`${what} lacks ${key}, which ${against} has`);
    else if (mine.get(key) !== value) problems.push(`${what} declares ${key} as ${mine.get(key)}; ${against} has ${value}`);
  }
  for (const key of mine.keys()) if (!theirs.has(key)) problems.push(`${what} declares ${key}, which ${against} lacks`);
}

function check(o) {
  const problems = [];
  const files = [...made(o)];
  for (const [file, text] of files) {
    const at = path.join(o.dir, file);
    if (!fs.existsSync(at)) problems.push(`${file} is missing`);
    else if (fs.readFileSync(at, 'utf8') !== text) problems.push(`${file} is not what this script makes: run it with --write, or undo the edit`);
  }
  // Nothing else in the folder, a subfolder included: an interface written by hand is held to no ABI.
  for (const entry of fs.readdirSync(o.dir)) if (!files.some(([file]) => file === entry)) problems.push(`${entry} is in the interfaces folder and this script does not make it`);
  for (const i of INTERFACES) {
    const mine = surface(forgeAbi(o, i.name));
    compare(problems, `${i.name}.sol`, mine, surface(forgeAbi(o, i.contract)), `${i.contract}'s ABI (forge)`);
    const hardhat = readJson(path.join(o.hardhat, i.source, `${i.contract}.json`)).abi;
    compare(problems, `${i.name}.sol`, mine, surface(hardhat), `${i.contract}'s ABI (Hardhat)`);
    console.log(`${i.name}: ${mine.size} functions, events and errors`);
  }
  for (const p of problems) console.log(`PROBLEM: ${p}`);
  console.log(problems.length ? `FAIL: ${problems.length} problem(s)` : 'OK: the interfaces are made from the ABIs and equal to them');
  return problems.length ? 1 : 0;
}

function main() {
  const o = options(process.argv.slice(2));
  if (!o.write) return check(o);
  fs.mkdirSync(o.dir, { recursive: true });
  for (const [file, text] of made(o)) {
    fs.writeFileSync(path.join(o.dir, file), text);
    console.log(`wrote ${path.relative(ROOT, path.join(o.dir, file))}`);
  }
  return 0;
}

try {
  process.exit(main());
} catch (err) {
  console.error(`ERROR: ${err.message}`);
  process.exit(2);
}

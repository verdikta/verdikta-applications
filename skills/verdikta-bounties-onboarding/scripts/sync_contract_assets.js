#!/usr/bin/env node
// Repository-only packaging step; first compile via hardhat.local.cjs (no secrets). Writes bounty-escrow.abi.json,
// rubric.cjs, _class-presets.cjs, _evaluation-package.cjs, _submission-package.cjs, _task-description.cjs and
// _class-models.json.
import { readFile, writeFile } from 'node:fs/promises';
import { Interface } from 'ethers';
const contracts = new URL('../../../example-bounty-program/onchain/artifacts/contracts/', import.meta.url);
const escrow = JSON.parse(await readFile(new URL('BountyEscrow.sol/BountyEscrow.json', contracts))).abi;
const lens = JSON.parse(await readFile(new URL('BountyEscrowLens.sol/BountyEscrowLens.json', contracts))).abi;
const merged = new Interface([...escrow, ...lens.filter(f => f.type === 'function' && !escrow.some(e => e.type === f.type && e.name === f.name))]);
await writeFile(new URL('bounty-escrow.abi.json', import.meta.url), JSON.stringify(JSON.parse(merged.formatJson()), null, 2) + '\n');
const source = await readFile(new URL('../../../example-bounty-program/server/utils/validation.js', import.meta.url), 'utf8');
const fn = source.slice(source.indexOf('function validateRubric('), source.indexOf('\n/**', source.indexOf('function validateRubric('))).trim();
await writeFile(new URL('rubric.cjs', import.meta.url), '// Generated from server/utils/validation.js by sync_contract_assets.js; do not edit.\n' + fn + '\nmodule.exports = { validateRubric };\n');
// The size-class presets (shared/classPresets.js, the create page's and the API's): vendored byte for byte under a
// header; test/class-presets.test.js fails when they differ.
const presets = await readFile(new URL('../../../example-bounty-program/shared/classPresets.js', import.meta.url), 'utf8');
await writeFile(new URL('_class-presets.cjs', import.meta.url), [
  '// VENDORED from example-bounty-program/shared/classPresets.js (the create page and /api/jobs/create presets).',
  '// Every line below this header is that file, byte for byte: test/class-presets.test.js fails when they differ.',
  '// Change the shared module first, then copy it here with: node sync_contract_assets.js',
  '// ---- end of vendored header ----',
  '',
].join('\n') + presets);
// The evaluation package builder (shared/evaluationPackage.js, the server's own): vendored byte for byte under a header,
// so a bounty created with the website unreachable gets the package the website would build. test/direct-create.test.js
// fails when they differ.
const builder = await readFile(new URL('../../../example-bounty-program/shared/evaluationPackage.js', import.meta.url), 'utf8');
await writeFile(new URL('_evaluation-package.cjs', import.meta.url), [
  '// VENDORED from example-bounty-program/shared/evaluationPackage.js (the package /api/jobs/create builds and pins).',
  '// Every line below this header is that file, byte for byte: test/direct-create.test.js fails when they differ.',
  '// Change the shared module first, then copy it here with: node sync_contract_assets.js',
  '// ---- end of vendored header ----',
  '',
].join('\n') + builder);
// The class map (@verdikta/common, as the server's GET /api/classes/:classId/models answers from it): each class's
// models, and the longest evaluation query an arbiter takes. A snapshot: a direct creation checks its jury against it,
// and against the library itself when that is installed beside the scripts.
const { createRequire } = await import('node:module');
const common = createRequire(new URL('../../../example-bounty-program/server/package.json', import.meta.url))('@verdikta/common');
const commonVersion = createRequire(new URL('../../../example-bounty-program/server/package.json', import.meta.url))('@verdikta/common/package.json').version;
const classes = {};
for (const { id } of common.classMap.listClasses()) {
  const c = common.classMap.getClass(Number(id));
  classes[String(id)] = { name: c.name, status: c.status, models: (c.models ?? []).map(m => ({ provider: String(m.provider), model: String(m.model) })) };
}
await writeFile(new URL('_class-models.json', import.meta.url), JSON.stringify({
  source: '@verdikta/common', packageVersion: commonVersion, mapVersion: common.classMap.getMapVersion(),
  primaryQueryMaxChars: common.PRIMARY_QUERY_MAX_CHARS, classes,
}, null, 2) + '\n');
// The submission package and work-file rules (shared/submissionPackage.js) and the reader of a description out of a
// package's query (server/utils/taskDescription.js): vendored byte for byte, for a submission made with the website
// unreachable. test/direct-submit.test.js fails when they differ.
for (const [from, to, what] of [
  ['shared/submissionPackage.js', '_submission-package.cjs', 'the work-file rules and the archive /api/jobs/:id/submit builds'],
  ['server/utils/taskDescription.js', '_task-description.cjs', 'how the site reads a description out of an evaluation query'],
]) {
  const text = await readFile(new URL(`../../../example-bounty-program/${from}`, import.meta.url), 'utf8');
  await writeFile(new URL(to, import.meta.url), [
    `// VENDORED from example-bounty-program/${from} (${what}).`,
    '// Every line below this header is that file, byte for byte: test/direct-submit.test.js fails when they differ.',
    '// Change that file first, then copy it here with: node sync_contract_assets.js',
    '// ---- end of vendored header ----',
    '',
  ].join('\n') + text);
}

// Direct mode's creation: what /api/jobs/create does for create_bounty.js, done here with the website unreachable
// (VERDIKTA_DIRECT=1). The jury's models are checked against the class map, the evaluation package is built by the
// server's own builder (a vendored copy), the rubric and the package are pinned to the owner's pin target and read
// back, and the result is shaped as the API's answer, so the creation is bound, reviewed, signed and recovered by the
// code that handles an API creation. The website learns of the bounty from the escrow's events when it is back.
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { iface, escrowDeployment } from './_transaction-guards.js';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { storedZip, readZip } from './_zip.js';
import { pinVerified, rawCid, fetchFromGateway } from './_pin.js';
import rules from './_submission-package.cjs';
import taskDescription from './_task-description.cjs';
import packageBuilder from './_evaluation-package.cjs';
import wager from './_mutual-wager.cjs';

const require = createRequire(import.meta.url);
export const CLASS_MODELS = JSON.parse(readFileSync(new URL('_class-models.json', import.meta.url), 'utf8'));
const norm = (m) => `${String(m.provider).trim().toLowerCase()}/${String(m.model)}`;

/** @verdikta/common, when it is installed where the scripts can load it; null otherwise. Never required. */
export function loadClassLibrary() {
  try { return require('@verdikta/common'); } catch { return null; }
}

/**
 * The models a class supports: the snapshot shipped with the scripts, checked against the library when it is
 * installed. Where the two differ the library's list is used, since it is what arbiters run, and a note says so.
 * @returns {{ supported: { provider: string, model: string }[], maxQueryChars: number, notes: string[] }}
 */
export function supportedModels(classId, { library = loadClassLibrary(), snapshot = CLASS_MODELS } = {}) {
  const notes = [];
  const shipped = snapshot.classes[String(classId)] ?? null;
  let supported = shipped && shipped.status !== 'EMPTY' ? shipped.models : null;
  let maxQueryChars = snapshot.primaryQueryMaxChars;
  if (library?.classMap?.getClass) {
    const live = library.classMap.getClass(Number(classId));
    const liveModels = live && live.status !== 'EMPTY' ? (live.models ?? []).map((m) => ({ provider: String(m.provider), model: String(m.model) })) : null;
    const same = JSON.stringify((liveModels ?? []).map(norm).sort()) === JSON.stringify((supported ?? []).map(norm).sort());
    if (!same) notes.push(`The class map installed beside the scripts (@verdikta/common, map ${library.classMap.getMapVersion?.() ?? 'unversioned'}) lists other models for class ${classId} than the snapshot shipped with them (map ${snapshot.mapVersion}); the installed one is used.`);
    supported = liveModels;
    if (Number.isInteger(library.PRIMARY_QUERY_MAX_CHARS) && library.PRIMARY_QUERY_MAX_CHARS > 0) maxQueryChars = library.PRIMARY_QUERY_MAX_CHARS;
  } else {
    notes.push(`Jury models are checked against the class map shipped with the scripts (@verdikta/common ${snapshot.packageVersion}, map ${snapshot.mapVersion}), not a live list: a model added or retired since is not known here.`);
  }
  if (!supported) throw new Error(`Class ${classId} is not in the class map, or has no models: in direct mode a jury can be checked only for a listed class`);
  return { supported: supported.map((m) => ({ provider: String(m.provider).trim().toLowerCase(), model: m.model })), maxQueryChars, notes };
}

/** The rubric as it is pinned, and the package's two files, for a config: what the server builds from the same request. */
export function evaluationFiles(config, { juryNodes, outcomes, rubricCid, maxQueryChars }) {
  const rubric = config.rubricJson;
  if (wager.looksLikeMutualWager(config.description, rubric)) throw new Error('A mutual wager cannot be created in direct mode: its two bounties are checked against each other by the website (wager.js)');
  const common = {
    jobTitle: config.title, jobDescription: config.description, workProductType: config.workProductType || 'research',
    rubricCriteria: rubric.criteria || null, forbiddenContent: rubric.forbiddenContent || rubric.forbidden_content || null, outcomes,
  };
  const query = packageBuilder.buildEvaluationQuery(common);
  if (query.length > maxQueryChars) throw new Error(`The evaluation query built from this bounty is ${query.length} characters; arbiters reject a query over ${maxQueryChars}, so no submission could ever be evaluated. Shorten the description or the criteria by ${query.length - maxQueryChars} characters.`);
  const { manifest, primaryQuery } = packageBuilder.evaluationPackageFiles({ ...common, rubricCid, juryNodes, iterations: config.iterations ?? 1 });
  return [
    { name: 'manifest.json', bytes: Buffer.from(JSON.stringify(manifest, null, 2)) },
    { name: 'primary_query.json', bytes: Buffer.from(JSON.stringify(primaryQuery, null, 2)) },
  ];
}

/** The rubric's bytes as pinned: the creator's rubric with the fields the server adds. */
export function rubricBytes(config, { createdAt }) {
  const rubric = config.rubricJson;
  return Buffer.from(JSON.stringify({ ...rubric, version: rubric.version || '1.0', createdAt, classId: config.classId }, null, 2));
}

/**
 * Builds and pins the rubric and the evaluation package, and answers as /api/jobs/create does. With `pinner` null
 * nothing is pinned and the CIDs are the raw CIDs of the bytes (a dry run: the pin target may answer another form).
 * @returns {Promise<{ response: object, rubricCid: string, evaluationCid: string, pinned: boolean }>}
 */
export async function directCreation({ config, terms, network, juryNodes, maxQueryChars, now = Math.floor(Date.now() / 1000), pinner = null, gateway = null, fetch: fetchImpl = globalThis.fetch, pinOptions = {}, log = () => {} }) {
  const createdAt = new Date(now * 1000).toISOString();
  const rubric = rubricBytes(config, { createdAt });
  const outcomes = Number(terms.decision.outcomes);
  // the query's length is checked before anything is pinned
  evaluationFiles(config, { juryNodes, outcomes, rubricCid: rawCid(rubric), maxQueryChars });
  const pin = async (bytes, name) => (pinner ? pinVerified(pinner, bytes, name, { gateway, fetch: fetchImpl, ...pinOptions }) : rawCid(bytes));
  const rubricCid = await pin(rubric, 'rubric.json');
  if (pinner) log(`Rubric pinned and read back: ${rubricCid}`);
  const archive = storedZip(evaluationFiles(config, { juryNodes, outcomes, rubricCid, maxQueryChars }));
  const evaluationCid = await pin(archive, 'evaluation.zip');
  if (pinner) log(`Evaluation package pinned and read back: ${evaluationCid}`);
  const deadline = terms.submissionDeadline != null ? BigInt(terms.submissionDeadline) : BigInt(now) + BigInt(Number(config.submissionWindowHours) * 3600);
  const params = { ...terms.params, evaluationCid, submissionDeadline: deadline };
  const d = escrowDeployment(network);
  const response = {
    success: true, direct: true,
    job: { jobId: `direct:${evaluationCid}`, evaluationCid, rubricCid, submissionOpenTime: now, submissionCloseTime: Number(deadline), threshold: Number(config.threshold) },
    onChain: { transaction: { to: d.address, chainId: d.chainId, value: terms.value.toString(), data: iface.encodeFunctionData('createBounty', [params]) } },
  };
  return { response, rubricCid, evaluationCid, pinned: Boolean(pinner) };
}

// ---- Direct mode's submission: what /api/jobs/:id, /validate and /submit do for submit_to_bounty.js ----

/** The most a hunter's archive may be: what the site allows, and under what an arbiter downloads. */
export const MAX_ARCHIVE_BYTES = Math.min(11 * rules.MAX_FILE_SIZE, 64 * 1024 * 1024);

/**
 * A bounty's evaluation package, fetched by its CID and opened: it must be a ZIP whose manifest.json and
 * primary_query.json parse, with a query and at least one jury model, or no arbiter could evaluate against it.
 * @returns {Promise<{ description: string|null, title: string|null, juryNodes: object[] }>}
 */
export async function readEvaluationPackage({ cid, gateway, fetch: fetchImpl = globalThis.fetch }) {
  const bytes = await fetchFromGateway(cid, { gateway, fetch: fetchImpl });
  let files, manifest, query;
  try { files = readZip(bytes); } catch (error) { throw new Error(`The bounty's evaluation package (${cid}) cannot be read: ${error.message}. Do not submit: no arbiter could evaluate against it.`); }
  try { manifest = JSON.parse(files.get('manifest.json')); query = JSON.parse(files.get(manifest?.primary?.filename ?? 'primary_query.json')); }
  catch { throw new Error(`The bounty's evaluation package (${cid}) lacks a readable manifest.json or primary query. Do not submit: no arbiter could evaluate against it.`); }
  const juryNodes = manifest?.juryParameters?.AI_NODES;
  if (typeof query?.query !== 'string' || !query.query.trim() || !Array.isArray(juryNodes) || !juryNodes.length) throw new Error(`The bounty's evaluation package (${cid}) has no query or no jury models. Do not submit: no arbiter could evaluate against it.`);
  return { description: taskDescription.extractTaskDescription(query.query), title: typeof manifest.name === 'string' ? manifest.name : null, juryNodes };
}

/** Width and height from a PNG's or a JPEG's own header; null for another file; { unreadable: true } for a damaged one. */
export function imageSize(bytes) {
  const format = rules.detectImageFormat(bytes.subarray(0, 12));
  if (format === 'PNG') {
    if (bytes.length < 24 || bytes.toString('ascii', 12, 16) !== 'IHDR') return { format, unreadable: true };
    return { format, width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  }
  if (format === 'JPEG') {
    for (let at = 2; at + 9 < bytes.length;) {
      if (bytes[at] !== 0xff) return { format, unreadable: true };
      const marker = bytes[at + 1];
      if (marker === 0xff) { at += 1; continue; }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { at += 2; continue; }
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { format, width: bytes.readUInt16BE(at + 7), height: bytes.readUInt16BE(at + 5) };
      if (marker === 0xda || marker === 0xd9) break;
      at += 2 + bytes.readUInt16BE(at + 2);
    }
    return { format, unreadable: true };
  }
  return format ? { format } : null;
}

/**
 * A hunter's submission archive from work files, on the site's rules for them (the vendored shared module): 1 to 10
 * files, none empty or over the size limit, none of a type the site refuses, none an archive or a binary an arbiter
 * skips, no image too large for the models. Each file's type is application/octet-stream, as this script's own upload
 * through the site declares it: an arbiter then tells the type from the file's content.
 * @returns {Promise<Buffer>} the archive's bytes
 */
export async function submissionArchive({ files, narrative = null, read = readFile }) {
  if (!Array.isArray(files) || !files.length || files.length > rules.MAX_WORK_FILES) throw new Error(`A submission takes 1 to ${rules.MAX_WORK_FILES} files`);
  if (narrative != null) {
    if (typeof narrative !== 'string' || !narrative.trim()) throw new Error('The narrative must be text');
    const words = narrative.trim().split(/\s+/).length;
    if (words > rules.MAX_NARRATIVE_WORDS) throw new Error(`The narrative is ${words} words; the most is ${rules.MAX_NARRATIVE_WORDS}`);
  }
  const type = 'application/octet-stream', entries = [], problems = [], seen = new Set();
  for (const file of files) {
    const name = path.basename(file), ext = '.' + name.toLowerCase().split('.').pop();
    if (!/^[A-Za-z0-9._ -]{1,200}$/.test(name) || name.startsWith('.')) { problems.push(`${name}: rename it to letters, digits, dots, dashes, underscores and spaces, not starting with a dot`); continue; }
    if (seen.has(name.toLowerCase())) { problems.push(`${name}: two files have this name`); continue; }
    seen.add(name.toLowerCase());
    const bytes = await read(file);
    if (!bytes.length) { problems.push(`${name} is 0 bytes: the jury would see no content and score the submission 0`); continue; }
    if (bytes.length > rules.MAX_FILE_SIZE) { problems.push(`${name} is ${bytes.length} bytes; the most for one file is ${rules.MAX_FILE_SIZE}`); continue; }
    // the type here is generic, so the extension decides, as it does for an upload this script sends through the site
    if (!rules.ALLOWED_EXTENSIONS.includes(ext)) { problems.push(`${name}: files of type ${ext} are not taken (code and text files, .md, .pdf, .docx, .jpg, .png, .bmp are)`); continue; }
    const unreadable = rules.oracleUnreadableReason(type, name);
    if (unreadable) { problems.push(unreadable); continue; }
    const container = rules.detectBinaryContainer(bytes.subarray(0, 8));
    if (container && !(container === 'ZIP archive' && rules.ALLOWED_ZIP_BASED_EXTENSIONS.includes(ext))) { problems.push(`${name} is actually a ${container} (detected by content): the oracle skips it and evaluates no content (score 0)`); continue; }
    const image = imageSize(bytes);
    if (image?.unreadable) { problems.push(`${name} looks like a ${image.format} image but cannot be read: the AI models will reject it`); continue; }
    if (image?.width && image?.height) {
      const tooBig = rules.imageSizeProblem(name, image.width, image.height);
      if (tooBig) { problems.push(`${tooBig}. ${rules.OVERSIZED_IMAGE_FIX}`); continue; }
    }
    entries.push({ name, bytes });
  }
  if (problems.length) throw new Error(`Submission files refused, nothing pinned: ${problems.join('; ')}`);
  const { manifest, primaryQuery } = rules.hunterSubmissionFiles({ workProducts: entries.map((e) => ({ name: e.name, type })), ...(narrative != null ? { submissionNarrative: narrative } : {}) });
  const archive = storedZip([
    { name: 'manifest.json', bytes: Buffer.from(JSON.stringify(manifest, null, 2)) },
    { name: 'primary_query.json', bytes: Buffer.from(JSON.stringify(primaryQuery, null, 2)) },
    ...entries.map((e) => ({ name: `submission/${e.name}`, bytes: e.bytes })),
  ]);
  if (archive.length > MAX_ARCHIVE_BYTES) throw new Error(`The submission archive is ${archive.length} bytes; the most is ${MAX_ARCHIVE_BYTES}, which an arbiter downloads. Nothing was pinned.`);
  return archive;
}

// ---- Direct mode's class coverage: what the site's checkClassCoverage answers from its registry walk ----

const KEEPER_VIEWS = [
  'function eligibleCount(uint64 cls, uint256 maxFee) view returns (uint256)',
  'function classStats(uint64 cls) view returns (uint256 slots, uint256 listed, uint256 ghosts)',
  'function maxScan() view returns (uint16)',
  'function scansAll(uint64 cls) view returns (bool)',
  'function classKeys(uint64 cls, uint256 offset, uint256 limit) view returns (bytes32[])',
  'function isEligible(bytes32 key, uint256 maxFee) view returns (bool)',
  'function getArbiter(bytes32 key) view returns (tuple(address oracle, uint256 quality, uint256 timeliness, uint256 offenses, uint256 flags, uint256 blockedUntil, uint256 fee, uint256 callSentAt, uint256 callAnsweredAt, uint256 stake, uint256 checkpoints, uint256 exitAt))',
];
const KEYS_PAGE = 200;
/** The most arbiters of one class whose operators are read: past it the operators are not checked, and that is said. */
export const MAX_OPERATOR_READS = 600;
const short = (error) => String(error?.shortMessage ?? error?.message ?? error).slice(0, 120);
const inBatches = async (items, size, fn) => {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(...await Promise.all(items.slice(i, i + size).map(fn)));
  return out;
};

/**
 * A beacon bounty's beacon stage, as the site checks it: it needs the beacon contract's quorum of selectable arbiters
 * in the class, priced at or below the round's fee ceiling (the keeper's pickBeacons applies the juror's test, over
 * the whole class). That is the count classCoverage already read, passed in as `eligible`. A list longer than one selection
 * walk is said too: after a beacon stage a draw that finds no arbiter does not refund.
 */
async function beaconCoverage({ provider, aggregatorAddress, keeper, cls, eligible, contract }) {
  const out = { quorum: null, selectable: eligible ?? null, scansAll: null, warnings: [] };
  try {
    const beacons = await contract(aggregatorAddress, ['function beacons() view returns (address)'], provider).beacons();
    if (beacons && !/^0x0{40}$/i.test(beacons)) out.quorum = Number(await contract(beacons, ['function quorum() view returns (uint8)'], provider).quorum());
  } catch { /* unknown */ }
  try { out.scansAll = Boolean(await keeper.scansAll(cls)); } catch { /* unknown */ }
  if (out.quorum === null) out.warnings.push(`This bounty uses beacons, but the beacon quorum could not be read; the beacon stage needs that many selectable arbiters in class ${cls} priced at or below its fee ceiling.`);
  else if (out.selectable !== null && out.selectable < out.quorum) out.warnings.push(`This bounty uses beacons: the beacon stage needs ${out.quorum} selectable arbiter(s) in class ${cls} priced at or below its fee ceiling, but only ${out.selectable} are. A beacon contract with the thin-pool rule (in the source since 2026-12-29) repeats the ones there are to fill the stage, so the draw's seed rests on those alone; an earlier one fails the draw at the beacon stage (refunded).`);
  else if (out.selectable === null) out.warnings.push(`This bounty uses beacons: the beacon stage needs ${out.quorum} selectable arbiter(s) in class ${cls} priced at or below its fee ceiling, and how many there are could not be read.`);
  if (out.scansAll === false) out.warnings.push(`Class ${cls} is longer than one selection walk covers, so how many eligible arbiters a draw finds depends on the seed. After a beacon stage a draw that finds none sends the unspent prepay to the arbiter pool instead of refunding it.`);
  return out;
}

/**
 * Who operates the arbiters a jury could be drawn from: the class's arbiters from the keeper's classKeys, each one's
 * eligibility at the fee ceiling, and the owner of each eligible arbiter's operator contract. One operator with half
 * the pool or more is a warning, as on the site. A keeper without classKeys (one deployed before it) cannot list a
 * class without its logs, which the site reads and this does not: `checked` is false and that is said.
 */
async function operatorConcentration({ provider, keeper, cls, maxOracleFee, slots, creator, contract }) {
  const out = { checked: false, eligible: null, distinct: null, dominant: null, dominantCount: null, creatorOperated: null, warnings: [] };
  const notChecked = (why) => { out.warnings.push(`Not checked: whether one operator holds most of class ${cls}'s eligible arbiters (${why}).`); return out; };
  let keys = [];
  try {
    const size = slots ?? Number((await keeper.classStats(cls))[0]);
    for (let offset = 0; offset < size; offset += KEYS_PAGE) keys.push(...await keeper.classKeys(cls, BigInt(offset), BigInt(KEYS_PAGE)));
  } catch (error) { return notChecked(`this keeper does not list a class's arbiters: ${short(error)}`); }
  keys = [...new Set(keys.map(String))];
  if (keys.length > MAX_OPERATOR_READS) return notChecked(`the class lists ${keys.length} arbiters, more than the ${MAX_OPERATOR_READS} this reads`);
  try {
    const flags = await inBatches(keys, 8, (key) => keeper.isEligible(key, BigInt(maxOracleFee)));
    const eligible = keys.filter((_, i) => flags[i]);
    const operators = await inBatches(eligible, 8, async (key) => { const v = await keeper.getArbiter(key); return String(v.oracle ?? v[0]).toLowerCase(); });
    // an operator contract whose owner cannot be read counts as its own party, as on the site
    const distinctOperators = [...new Set(operators)];
    const owners = new Map(await inBatches(distinctOperators, 8, async (operator) => {
      try { return [operator, String(await contract(operator, ['function owner() view returns (address)'], provider).owner()).toLowerCase()]; } catch { return [operator, null]; }
    }));
    const counts = new Map();
    for (const operator of operators) { const who = owners.get(operator) ?? `unknown:${operator}`; counts.set(who, (counts.get(who) ?? 0) + 1); }
    const [dominant, dominantCount] = [...counts.entries()].reduce((best, entry) => (entry[1] > best[1] ? entry : best), [null, 0]);
    const mine = creator ? String(creator).toLowerCase() : null;
    Object.assign(out, {
      checked: true, eligible: eligible.length, distinct: counts.size,
      dominant: dominant && !dominant.startsWith('unknown:') ? dominant : null, dominantCount,
      creatorOperated: mine ? operators.filter((operator) => operator === mine || owners.get(operator) === mine).length : null,
    });
    if (eligible.length > 0 && dominantCount * 2 >= eligible.length) out.warnings.push(`${out.dominant ?? 'One operator'} controls ${dominantCount} of the ${eligible.length} eligible arbiter(s), at least half the pool. A single party could dominate the jury.`);
    if (out.creatorOperated > 0) out.warnings.push(`The bounty's creator operates ${out.creatorOperated} of the ${eligible.length} arbiter(s) that can be drawn.`);
  } catch (error) { return notChecked(`the keeper could not be read: ${short(error)}`); }
  return out;
}

/**
 * Whether any arbiter can serve a class at a fee ceiling, from the keeper itself: eligibleCount(cls, maxFee) is the
 * keeper's own rule in one call (registered, selectable, not frozen or blocked, posting a fee at or below the
 * ceiling). `refusal` is set only when none is eligible, as the site refuses: every draw would then fail. Fewer than
 * the jury's K is a warning (the keeper repeats arbiters), and so is a class list longer than one selection walk.
 * A keeper that cannot be read gives checked: false and a warning, and the caller goes on, as the site does. With
 * `withBeacons`, the beacon stage's quorum is checked (`beacons`); the operators of the eligible arbiters always are
 * (`operators`), `creator` being the bounty's creator. Both give warnings only, as on the site.
 * @param {{ provider: object, aggregatorAddress: string, classId: number|bigint, maxOracleFee: bigint, K: number|bigint, contract: Function, withBeacons?: boolean, creator?: string|null }} o
 * @returns {Promise<{ checked: boolean, eligible: number|null, slots: number|null, listed: number|null, maxScan: number|null, beacons: object|null, operators: object|null, refusal: string|null, warnings: string[] }>}
 */
export async function classCoverage({ provider, aggregatorAddress, classId, maxOracleFee, K, contract, withBeacons = false, creator = null }) {
  const cls = BigInt(classId), need = Number(K);
  const out = { checked: false, eligible: null, slots: null, listed: null, maxScan: null, beacons: null, operators: null, refusal: null, warnings: [] };
  let keeper;
  try {
    const keeperAddress = await contract(aggregatorAddress, ['function keeper() view returns (address)'], provider).keeper();
    keeper = contract(keeperAddress, KEEPER_VIEWS, provider);
    out.eligible = Number(await keeper.eligibleCount(cls, BigInt(maxOracleFee)));
    out.checked = true;
  } catch (error) {
    out.warnings.push(`Could not check that an arbiter can serve class ${cls} at this fee (${short(error)}). On a class no arbiter serves, no submission can be judged.`);
    return out;
  }
  if (out.eligible === 0) {
    out.refusal = `No arbiter registered for class ${cls} is selectable and priced at or below this bounty's fee ceiling (${maxOracleFee} wei). Every draw would fail, so no submission could be judged. Raise oracle.maxOracleFee, choose another class, or wait for arbiters to join.`;
    return out;
  }
  if (out.eligible < need) out.warnings.push(`Only ${out.eligible} arbiter(s) in class ${cls} are selectable and priced at or below the fee ceiling, but this jury draws ${need}: the draw repeats arbiters, so fewer independent jurors score each submission.`);
  // the list's health is extra: its failure leaves the count standing
  try {
    const [stats, maxScan] = await Promise.all([keeper.classStats(cls), keeper.maxScan()]);
    out.slots = Number(stats.slots ?? stats[0]); out.listed = Number(stats.listed ?? stats[1]); out.maxScan = Number(maxScan);
    if (out.slots > out.maxScan) out.warnings.push(`Class ${cls}'s list has ${out.slots} slots and a draw visits at most ${out.maxScan} of them: it finds only part of the class's eligible arbiters, and a jury larger than what it finds repeats arbiters.`);
  } catch { /* unknown */ }
  if (withBeacons) {
    out.beacons = await beaconCoverage({ provider, aggregatorAddress, keeper, cls, eligible: out.eligible, contract });
    out.warnings.push(...out.beacons.warnings); delete out.beacons.warnings;
  }
  out.operators = await operatorConcentration({ provider, keeper, cls, maxOracleFee, slots: out.slots, creator, contract });
  out.warnings.push(...out.operators.warnings); delete out.operators.warnings;
  return out;
}

/**
 * A bounty as preflight.js needs it, from the escrow and IPFS alone: the job fields the site's API would give, and
 * the evaluation package's problem if it cannot be evaluated against (null when it can).
 * @returns {Promise<{ job: object, packageProblem: string|null }>}
 */
export async function directJob({ escrow, jobId, gateway, fetch: fetchImpl = globalThis.fetch }) {
  const b = await escrow.getBounty(BigInt(jobId));
  const job = { jobId: String(jobId), status: 'OPEN', onChain: true, evaluationCid: b.evaluationCid, classId: Number(b.requestedClass), threshold: Number(b.threshold), submissionCloseTime: Number(b.submissionDeadline) };
  let packageProblem = null;
  try {
    const pkg = await readEvaluationPackage({ cid: b.evaluationCid, gateway, fetch: fetchImpl });
    job.title = pkg.title; job.description = pkg.description;
  } catch (error) { packageProblem = error.message; }
  return { job, packageProblem };
}

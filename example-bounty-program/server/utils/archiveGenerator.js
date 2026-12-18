/**
 * Archive Generator Utility
 * Creates Verdikta-compatible archive structures for Primary CID and Hunter Submission CID
 */

const fs = require('fs').promises;
const path = require('path');
const AdmZip = require('adm-zip');
const { openZip, readEntry, readEntryText } = require('./safeZip');
const logger = require('./logger');

/**
 * How FUND follows from the weighted criteria. Shared by both query templates.
 *
 * Before 2026-10-18 the rule said only "higher weighted averages -> higher FUND", so each
 * model invented its own mapping and, seeing a pass mark in the task description, scored
 * its confidence of clearing it: work the jurors called good recorded 17% and 26%
 * (mainnet bounties 242/243). FUND is now the weighted average itself, and the threshold
 * is left to the escrow contract, which compares FUND (rounded down to a whole percent)
 * to the bounty's threshold.
 */
const WEIGHTED_FUND_RULE = [
  'Compute the weighted average of the weighted criteria: the sum of (score x weight). The weights sum to 1.',
  'Set FUND to that weighted average, to one decimal place (for example 72.4). Do not round it to a whole number and do not adjust it for any other reason.',
  'Set DONT_FUND = 100 - FUND.',
  'FUND is a quality score on a 0-100 scale. It is NOT a probability, and NOT your confidence that the work will pass.',
  'Ignore any pass mark or threshold mentioned in the task description: the escrow contract compares FUND to the bounty threshold itself.',
];

/**
 * Build the evaluation query text for primary_query.json.
 *
 * When rubric criteria are provided, the query uses a two-phase protocol:
 *   Phase 1 - Must-pass criteria are inlined as hard gates (PASS/FAIL).
 *   Phase 2 - Weighted criteria are scored only if all must-pass criteria pass.
 *
 * When criteria are not available, falls back to a generic evaluation query.
 *
 * @param {Object} params
 * @param {string} params.workProductType
 * @param {string} params.jobTitle
 * @param {string} params.jobDescription
 * @param {Array}  [params.rubricCriteria] - Criteria array from the rubric
 * @param {Array}  [params.forbiddenContent] - Forbidden content list from the rubric
 * @returns {string} The query text
 */
function buildEvaluationQuery({ workProductType, jobTitle, jobDescription, rubricCriteria, forbiddenContent, outcomes = 2 }) {
  const text = buildTwoOutcomeQuery({ workProductType, jobTitle, jobDescription, rubricCriteria, forbiddenContent });
  return Number(outcomes) === 1 ? toOneOutcomeQuery(text) : text;
}

/**
 * The one-number form of an evaluation query (a bounty with outcomes = 1, the Jumbo class): the same
 * protocol, asking for the FUND score alone. Every mention of DONT_FUND in the fixed protocol text
 * is rewritten or removed; it throws if one is left in that text, so the two forms cannot drift apart
 * unnoticed (the creator's own title, description and criteria may say what they like).
 */
function toOneOutcomeQuery(text) {
  const out = text
    .replace(/Provide scores for two outcomes:\n- DONT_FUND: The work product should NOT receive payment\n- FUND: The work product SHOULD receive payment/g,
      'Provide ONE number, FUND: how fully the work product SHOULD receive payment. The rules below work FUND out on a 0-100 scale (0 = it should not, 100 = it fully should); the score you REPORT is FUND x 10,000, an integer from 0 to 1,000,000 (see THE SCORE YOU REPORT below). Give no other outcome.')
    .replace(/DONT_FUND\s*=\s*100,\s*FUND\s*=\s*0/g, 'FUND = 0')
    .replace(/FUND\s*=\s*100,\s*DONT_FUND\s*=\s*0/g, 'FUND = 100')
    .replace(/^[ \t]*Set DONT_FUND = 100 - FUND\.\n/gm, '')
    .replace(/FINAL SCORES: DONT_FUND=XX(\.X)?, FUND=(XX(?:\.X)?)/g, 'FINAL SCORE: FUND=$2, reported score = FUND x 10,000');
  // The answer's scale. An arbiter takes a one-number score as given, from 0 to 1,000,000, and never
  // rescales it ("what 0 and 1,000,000 mean is stated in the request"), and the escrow compares it to
  // threshold x 10,000. Until 2026-12-01 this text asked only for the 0-100 FUND, so a model that
  // followed it answered 72 for 72%, which the escrow read as 0.0072%: every submission hard-failed.
  const tail = 'The submitted work product will be provided in the next section.';
  if (!out.endsWith(tail)) throw new Error('one-number query: the template no longer ends as expected');
  return out.slice(0, -tail.length) + ONE_NUMBER_SCALE + '\n\n' + tail;
}

const ONE_NUMBER_SCALE = `=== THE SCORE YOU REPORT ===

Your answer is ONE integer from 0 to 1,000,000. It is FUND, worked out on the 0-100 scale as described above, multiplied by 10,000:
  0 means FUND = 0 (the work product should not receive payment); 1,000,000 means FUND = 100 (it fully should).
  For example FUND = 72.4 is reported as 724000, FUND = 100 as 1000000, and FUND = 0 as 0.
Do NOT report the 0-100 number itself: a reported 72 means 0.0072 out of 100, not 72 out of 100.`;

/** Whether the fixed protocol text of a one-number query still names DONT_FUND (a builder bug). */
function oneOutcomeTemplateIsClean() {
  const probe = { workProductType: 'W', jobTitle: 'T', jobDescription: 'D', outcomes: 1 };
  const variants = [
    undefined,
    [{ id: 'a', must: true, instructions: 'x' }],
    [{ id: 'b', must: false, weight: 1, instructions: 'y' }],
    [{ id: 'a', must: true, instructions: 'x' }, { id: 'b', must: false, weight: 1, instructions: 'y' }],
  ];
  return variants.every((rubricCriteria) => !/DONT_FUND/.test(buildEvaluationQuery({ ...probe, rubricCriteria, forbiddenContent: ['z'] })));
}

function buildTwoOutcomeQuery({ workProductType, jobTitle, jobDescription, rubricCriteria, forbiddenContent }) {
  const mustPass = (rubricCriteria || []).filter(c => c.must === true);
  const weighted = (rubricCriteria || []).filter(c => !c.must);
  const hasMustPass = mustPass.length > 0;
  const hasWeighted = weighted.length > 0;

  // If no criteria were provided, use a generic query (backward compatibility)
  if (!rubricCriteria || rubricCriteria.length === 0) {
    return buildFallbackQuery({ workProductType, jobTitle, jobDescription });
  }

  const sections = [];

  sections.push(`WORK PRODUCT EVALUATION REQUEST

You are an impartial evaluator determining whether a work product submission meets the required quality standards for payment release from escrow.

=== TASK DESCRIPTION ===
Work Product Type: ${workProductType}
Task Title: ${jobTitle}
Task Description: ${jobDescription}

=== EVALUATION PROTOCOL ===
${hasMustPass && hasWeighted
    ? 'You MUST follow this two-phase evaluation process strictly and IN ORDER.'
    : hasMustPass
      ? 'You MUST evaluate all mandatory requirements below.'
      : 'Evaluate the submission against the weighted criteria described below.'}`);

  // ---- Phase 1: Must-Pass ----
  if (hasMustPass) {
    const criteriaList = mustPass
      .map((c, i) => `  ${i + 1}. ${c.label || c.id}: ${c.instructions || c.description || ''}`)
      .join('\n');

    sections.push(`--- PHASE 1: MANDATORY REQUIREMENTS (Must-Pass) ---

The following criteria are MANDATORY pass/fail gates. Evaluate each one as PASS or FAIL.

CRITICAL RULE: If ANY mandatory criterion FAILS, you MUST immediately score:
  DONT_FUND = 100, FUND = 0
Do NOT proceed to Phase 2. Do NOT award any partial FUND score.

Mandatory criteria:
${criteriaList}`);

    if (forbiddenContent && forbiddenContent.length > 0) {
      const forbiddenList = forbiddenContent.map(item => `  - ${item}`).join('\n');
      sections.push(`Additionally, the following content is explicitly forbidden and must result in immediate failure:
${forbiddenList}`);
    }

    sections.push(`For each mandatory criterion above, you must explicitly state PASS or FAIL with a brief reason BEFORE proceeding.`);
  }

  // ---- Phase 2: Weighted ----
  if (hasWeighted) {
    const weightedList = weighted
      .map((c, i) => `  ${i + 1}. ${c.label || c.id} (weight: ${(c.weight || 0).toFixed(2)}): ${c.instructions || c.description || ''}`)
      .join('\n');

    const phaseHeader = hasMustPass
      ? `--- PHASE 2: QUALITY ASSESSMENT (Weighted Criteria) ---

You may ONLY reach this phase if ALL mandatory criteria in Phase 1 PASSED.
If any mandatory criterion failed, skip this phase entirely.`
      : `--- QUALITY ASSESSMENT (Weighted Criteria) ---`;

    sections.push(`${phaseHeader}

The detailed grading rubric is also provided as an attachment (gradingRubric). Evaluate the submission against each weighted criterion below. Each criterion has an assigned weight reflecting its relative importance.

Weighted criteria:
${weightedList}

For each weighted criterion, assess how well the submission meets the requirement on a 0-100 scale, noting specific strengths and weaknesses.`);
  }

  // ---- All must-pass, no weighted ----
  if (hasMustPass && !hasWeighted) {
    sections.push(`If ALL mandatory criteria PASS, score FUND = 100, DONT_FUND = 0.`);
  }

  // ---- Scoring Rules ----
  sections.push(`=== SCORING RULES ===

CRITICAL: These rules are absolute and must be followed exactly.

Provide scores for two outcomes:
- DONT_FUND: The work product should NOT receive payment
- FUND: The work product SHOULD receive payment`);

  if (hasMustPass) {
    sections.push(`Rule 1 - Must-Pass Override:
  If ANY mandatory criterion from Phase 1 FAILED:
    -> DONT_FUND = 100, FUND = 0
  This is absolute. No exceptions. Do not consider weighted criteria quality.`);
  }

  if (hasWeighted) {
    const ruleNum = hasMustPass ? '2' : '1';
    const condition = hasMustPass ? ' (only when ALL mandatory criteria pass)' : '';
    sections.push(`Rule ${ruleNum} - Weighted Scoring${condition}:
${WEIGHTED_FUND_RULE.map(line => `  ${line}`).join('\n')}`);
  }

  // ---- Justification Format ----
  const justificationParts = [];

  if (hasMustPass) {
    justificationParts.push(`PHASE 1 - MANDATORY REQUIREMENTS:
- [Criterion Name]: PASS or FAIL - [reason]
  (repeat for each mandatory criterion)

[If ANY criterion FAILED, state: "MANDATORY REQUIREMENT FAILED. Scoring DONT_FUND=100, FUND=0." and stop here.]`);
  }

  if (hasWeighted) {
    const phaseLabel = hasMustPass ? 'PHASE 2 - QUALITY ASSESSMENT (only if all Phase 1 passed):' : 'QUALITY ASSESSMENT:';
    justificationParts.push(`${phaseLabel}
- [Criterion Name] (weight X.XX): [score]/100 - [assessment]
  (repeat for each weighted criterion)
- Weighted Average: XX.X/100`);
  }

  justificationParts.push(hasWeighted ? `FINAL SCORES: DONT_FUND=XX.X, FUND=XX.X` : `FINAL SCORES: DONT_FUND=XX, FUND=XX`);

  sections.push(`=== JUSTIFICATION FORMAT ===

Structure your justification as follows:

${justificationParts.join('\n\n')}`);

  sections.push(`The submitted work product will be provided in the next section.`);

  return sections.join('\n\n');
}

/**
 * Fallback query when rubric criteria are not available at archive generation time.
 */
function buildFallbackQuery({ workProductType, jobTitle, jobDescription }) {
  return `WORK PRODUCT EVALUATION REQUEST

You are an impartial evaluator determining whether a work product submission meets the required quality standards for payment release from escrow.

=== TASK DESCRIPTION ===
Work Product Type: ${workProductType}
Task Title: ${jobTitle}
Task Description: ${jobDescription}

=== EVALUATION INSTRUCTIONS ===
A detailed grading rubric is provided as an attachment (gradingRubric). You must thoroughly evaluate the submitted work product against ALL criteria specified in the rubric.

IMPORTANT: The rubric contains two types of criteria:
- Criteria marked "must": true are MANDATORY pass/fail gates. If ANY of these fail, you MUST score DONT_FUND=100, FUND=0 with no exceptions.
- Criteria marked "must": false are weighted quality criteria. Only evaluate these if all mandatory criteria pass.

=== SCORING RULES ===
Provide scores for two outcomes:
- DONT_FUND: The work product should NOT receive payment
- FUND: The work product SHOULD receive payment

Rule 1: If ANY criterion with "must": true FAILS, score DONT_FUND=100, FUND=0 immediately.
Rule 2: Only if all "must": true criteria pass, score each weighted criterion ("must": false) from 0 to 100, using its "weight" from the rubric. If the rubric has no weighted criteria, score FUND=100, DONT_FUND=0. Otherwise:
${WEIGHTED_FUND_RULE.map(line => `  ${line}`).join('\n')}

In your justification, first explicitly state PASS or FAIL for each mandatory criterion, then evaluate weighted criteria only if all mandatory criteria passed, giving each criterion's score and the weighted average before the final scores.

The submitted work product will be provided in the next section.`;
}

/**
 * The two files of an evaluation package (manifest.json and primary_query.json) as plain objects.
 * createEvaluationCIDArchive writes them; utils/wagerPackage.js rebuilds them to verify a wager
 * bounty's package, so the builder and the verifier cannot drift apart.
 */
function evaluationPackageFiles({ rubricCid, jobTitle, jobDescription, workProductType = 'Work Product', juryNodes = [], iterations = 1, rubricCriteria, forbiddenContent, outcomes = 2 }) {
  if (Number(outcomes) !== 1 && Number(outcomes) !== 2) throw new Error('outcomes must be 1 or 2');
  const one = Number(outcomes) === 1;
  // Create manifest.json
  // NOTE: bCIDs contains DESCRIPTIONS of what each bCID represents.
  // The actual bCID values (e.g., hunter's work archive CID) are passed 
  // separately to the Verdikta contract as additional CIDs in the array.
  const manifest = {
    version: '1.0',
    name: `${jobTitle} - Evaluation for Payment Release`,
    primary: {
      filename: 'primary_query.json'
    },
    juryParameters: {
      NUMBER_OF_OUTCOMES: one ? 1 : 2,
      AI_NODES: juryNodes.map(node => ({
        AI_MODEL: node.model,
        AI_PROVIDER: node.provider,
        NO_COUNTS: node.runs,
        WEIGHT: node.weight
      })),
      ITERATIONS: iterations
    },
    additional: [
      {
        name: 'gradingRubric',
        type: 'ipfs/cid',
        hash: rubricCid,
        description: `${workProductType} grading rubric with evaluation criteria`
      }
    ],
    bCIDs: {
      submittedWork: 'The work submitted by a hunter.'
    }
  };

  // Create primary_query.json with two-phase protocol when criteria are available
  const queryText = buildEvaluationQuery({
    workProductType,
    jobTitle,
    jobDescription,
    rubricCriteria,
    forbiddenContent,
    outcomes
  });

  // What the bounty's `outcomes` (BountyEscrow.createBounty) must equal: the escrow reads a result of
  // any other length as no result.
  const primaryQuery = {
    query: queryText,
    references: ['gradingRubric'],
    outcomes: one ? ['FUND'] : ['DONT_FUND', 'FUND']
  };

  return { manifest, primaryQuery };
}

/**
 * Create Evaluation CID archive structure (also known as "Primary CID")
 * This archive contains: manifest.json + primary_query.json
 * 
 * The manifest references:
 * - The rubric CID (via `additional` array with type: "ipfs/cid")
 * - A description of the expected bCID (hunter's work) via `bCIDs` field
 * 
 * IMPORTANT: The `bCIDs` field contains DESCRIPTIONS of expected bCIDs, not the CIDs themselves.
 * The actual hunter CID is passed separately to the Verdikta contract as a second parameter.
 * 
 * @param {Object} options
 * @param {string} options.rubricCid - IPFS CID of the rubric
 * @param {string} options.jobTitle - Title of the job/bounty
 * @param {string} options.jobDescription - Description of the work required
 * @param {string} options.workProductType - Type of work (e.g., "Blog Post", "Code", "Design")
 * @param {number} options.classId - Verdikta class ID (default: 128)
 * @param {Array} options.juryNodes - AI jury configuration
 * @param {number} options.iterations - Number of iterations (default: 1)
 * @param {Array}  [options.rubricCriteria] - Criteria array from the rubric (enables two-phase query)
 * @param {Array}  [options.forbiddenContent] - Forbidden content list from the rubric
 * @returns {Promise<{archivePath: string, manifest: Object, primaryQuery: Object}>}
 */
async function createEvaluationCIDArchive(options) {
  const {
    rubricCid,
    jobTitle,
    jobDescription,
    workProductType = 'Work Product',
    classId = 128,
    juryNodes = [],
    iterations = 1,
    rubricCriteria,
    forbiddenContent,
    outcomes = 2
  } = options;

  try {
    const hasCriteria = Array.isArray(rubricCriteria) && rubricCriteria.length > 0;
    logger.info('Creating Evaluation CID archive', {
      rubricCid,
      jobTitle,
      twoPhaseQuery: hasCriteria,
      mustPassCount: hasCriteria ? rubricCriteria.filter(c => c.must).length : 0,
      weightedCount: hasCriteria ? rubricCriteria.filter(c => !c.must).length : 0
    });

    // Create temporary directory for archive files
    const tmpDir = path.join(__dirname, '../tmp');
    const archiveName = `evaluation-${Date.now()}`;
    const archiveDir = path.join(tmpDir, archiveName);
    
    await fs.mkdir(archiveDir, { recursive: true });

    const { manifest, primaryQuery } = evaluationPackageFiles({
      rubricCid, jobTitle, jobDescription, workProductType, juryNodes, iterations, rubricCriteria, forbiddenContent, outcomes
    });

    // Write files to archive directory
    await fs.writeFile(
      path.join(archiveDir, 'manifest.json'),
      JSON.stringify(manifest, null, 2)
    );
    await fs.writeFile(
      path.join(archiveDir, 'primary_query.json'),
      JSON.stringify(primaryQuery, null, 2)
    );

    // Create ZIP archive
    const zip = new AdmZip();
    zip.addLocalFile(path.join(archiveDir, 'manifest.json'));
    zip.addLocalFile(path.join(archiveDir, 'primary_query.json'));
    
    const archivePath = path.join(tmpDir, `${archiveName}.zip`);
    zip.writeZip(archivePath);

    logger.info('Evaluation CID archive created successfully', { archivePath });

    // Clean up temporary directory (but keep the ZIP)
    await fs.rm(archiveDir, { recursive: true, force: true });

    return {
      archivePath,
      manifest,
      primaryQuery
    };

  } catch (error) {
    logger.error('Error creating Evaluation CID archive:', error);
    throw new Error(`Failed to create Evaluation CID archive: ${error.message}`);
  }
}

// Backward compatibility alias
const createPrimaryCIDArchive = createEvaluationCIDArchive;

/**
 * Create Hunter Submission CID archive structure
 * This archive contains: manifest.json + primary_query.json + work product file(s)
 * 
 * @param {Object} options
 * @param {Array} options.workProducts - Array of work product files
 * @param {string} options.workProducts[].path - Path to the file
 * @param {string} options.workProducts[].name - Original filename
 * @param {string} options.workProducts[].type - MIME type
 * @param {string} options.workProducts[].description - File description
 * @param {string} options.submissionNarrative - Custom narrative (optional, defaults to standard message)
 * @returns {Promise<{archivePath: string, manifest: Object, primaryQuery: Object}>}
 */
async function createHunterSubmissionCIDArchive(options) {
  const {
    workProducts = [],
    submissionNarrative = 'Thank you for giving me the opportunity to submit this work. You can find it below in the references section.'
  } = options;

  try {
    logger.info('Creating Hunter Submission CID archive', { 
      fileCount: workProducts.length,
      narrativeLength: submissionNarrative.length 
    });

    // Create temporary directory for archive files
    const tmpDir = path.join(__dirname, '../tmp');
    const archiveName = `hunter-submission-${Date.now()}`;
    const archiveDir = path.join(tmpDir, archiveName);
    const submissionDir = path.join(archiveDir, 'submission');
    
    await fs.mkdir(submissionDir, { recursive: true });

    // Build additional array and references
    const additional = [];
    const references = [];

    for (let i = 0; i < workProducts.length; i++) {
      const product = workProducts[i];
      const referenceName = workProducts.length === 1 
        ? 'submitted-work' 
        : `submitted-work-${i + 1}`;
      const submissionFilePath = `submission/${product.name}`;

      additional.push({
        name: referenceName,
        type: product.type,
        filename: submissionFilePath,
        description: product.description || `Work product file: ${product.name}`
      });

      references.push(referenceName);

      // Copy work product to submission directory
      await fs.copyFile(product.path, path.join(submissionDir, product.name));
    }

    // Create manifest.json with descriptions
    const manifest = {
      version: '1.0',
      name: 'submittedWork',
      primary: {
        filename: 'primary_query.json'
      },
      additional
    };

    // Create primary_query.json with custom narrative
    const primaryQuery = {
      query: submissionNarrative,
      references
    };

    // Write manifest and primary query
    await fs.writeFile(
      path.join(archiveDir, 'manifest.json'),
      JSON.stringify(manifest, null, 2)
    );
    await fs.writeFile(
      path.join(archiveDir, 'primary_query.json'),
      JSON.stringify(primaryQuery, null, 2)
    );

    // Create ZIP archive
    const zip = new AdmZip();
    zip.addLocalFile(path.join(archiveDir, 'manifest.json'));
    zip.addLocalFile(path.join(archiveDir, 'primary_query.json'));
    zip.addLocalFolder(submissionDir, 'submission');
    
    const archivePath = path.join(tmpDir, `${archiveName}.zip`);
    zip.writeZip(archivePath);

    logger.info('Hunter Submission CID archive created successfully', { 
      archivePath,
      fileCount: workProducts.length 
    });

    // Clean up temporary directory (but keep the ZIP)
    await fs.rm(archiveDir, { recursive: true, force: true });

    return {
      archivePath,
      manifest,
      primaryQuery
    };

  } catch (error) {
    logger.error('Error creating Hunter Submission CID archive:', error);
    throw new Error(`Failed to create Hunter Submission CID archive: ${error.message}`);
  }
}

/**
 * @deprecated This function is no longer needed.
 * The bCIDs field now contains descriptions, not CID values.
 * The actual hunter CID is passed separately to the Verdikta contract.
 * 
 * This function is kept for backward compatibility but should not be used.
 * 
 * @param {string} primaryArchivePath - Path to the primary archive ZIP
 * @param {string} hunterSubmissionCid - IPFS CID of hunter submission
 * @returns {Promise<string>} - Path to updated archive
 */
async function updatePrimaryArchiveWithHunterCID(primaryArchivePath, hunterSubmissionCid) {
  try {
    logger.info('Updating Primary archive with Hunter CID', { hunterSubmissionCid });

    const tmpDir = path.join(__dirname, '../tmp');
    const updateDir = path.join(tmpDir, `update-${Date.now()}`);
    await fs.mkdir(updateDir, { recursive: true });

    // Read the two files this needs out of the existing archive. Never extractAllTo(): it writes
    // every entry the archive names (as many and as large as it declares) to disk.
    const zip = openZip(await fs.readFile(primaryArchivePath));
    const manifestEntry = zip.getEntry('manifest.json');
    const queryEntry = zip.getEntry('primary_query.json');
    if (!manifestEntry || !queryEntry) throw new Error('archive lacks manifest.json or primary_query.json');
    const JSON_ENTRY_MAX_BYTES = 1024 * 1024;
    const manifest = JSON.parse(readEntryText(manifestEntry, JSON_ENTRY_MAX_BYTES));

    manifest.bCIDs.submittedWork = hunterSubmissionCid;

    await fs.writeFile(path.join(updateDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
    await fs.writeFile(path.join(updateDir, 'primary_query.json'), readEntry(queryEntry, JSON_ENTRY_MAX_BYTES));

    // Create new ZIP with updated manifest
    const newZip = new AdmZip();
    newZip.addLocalFile(path.join(updateDir, 'manifest.json'));
    newZip.addLocalFile(path.join(updateDir, 'primary_query.json'));
    
    const updatedArchivePath = primaryArchivePath.replace('.zip', '-updated.zip');
    newZip.writeZip(updatedArchivePath);

    logger.info('Primary archive updated successfully', { updatedArchivePath });

    // Clean up
    await fs.rm(updateDir, { recursive: true, force: true });

    return updatedArchivePath;

  } catch (error) {
    logger.error('Error updating Primary archive:', error);
    throw new Error(`Failed to update Primary archive: ${error.message}`);
  }
}

/**
 * Build the evaluation query exactly as createEvaluationCIDArchive will, and
 * report its length (JS String.length, the arbiters' measure) with a breakdown
 * of where the characters come from, so an over-cap creator knows what to cut.
 * `template` is the fixed protocol text: everything the creator did not write.
 */
function measureEvaluationQuery({ workProductType = 'Work Product', jobTitle, jobDescription, rubricCriteria, forbiddenContent, outcomes = 2 }) {
  const query = buildEvaluationQuery({ workProductType, jobTitle, jobDescription, rubricCriteria, forbiddenContent, outcomes });
  const len = (v) => (typeof v === 'string' ? v.length : 0);
  const usesCriteria = Array.isArray(rubricCriteria) && rubricCriteria.length > 0;
  const criteria = usesCriteria
    ? rubricCriteria.map(c => ({
        id: c.id || c.label || null,
        chars: len(c.label || c.id) + len(c.instructions || c.description || ''),
      }))
    : [];
  const forbidden = usesCriteria && Array.isArray(forbiddenContent)
    ? forbiddenContent.reduce((n, item) => n + len(item), 0)
    : 0;
  const authored = len(workProductType) + len(jobTitle) + len(jobDescription)
    + criteria.reduce((n, c) => n + c.chars, 0) + forbidden;
  return {
    query,
    composedLength: query.length,
    breakdown: {
      template: query.length - authored,
      workProductType: len(workProductType),
      title: len(jobTitle),
      description: len(jobDescription),
      criteria,
      forbiddenContent: forbidden,
    },
  };
}

module.exports = {
  toOneOutcomeQuery,
  oneOutcomeTemplateIsClean,
  createEvaluationCIDArchive,
  createPrimaryCIDArchive,  // Backward compatibility alias
  createHunterSubmissionCIDArchive,
  updatePrimaryArchiveWithHunterCID,
  buildEvaluationQuery,     // Exported for testing
  evaluationPackageFiles,
  measureEvaluationQuery
};


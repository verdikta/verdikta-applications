/**
 * Bounty Validation Utilities
 *
 * Validates that bounty evaluation packages are properly formatted
 * for the Verdikta oracle network to process.
 */

const logger = require('./logger');
const { readEntryText, openZip, InvalidZipError, assertNotKnownBadZip } = require('./safeZip');
const { unlistedClassWarning, classMapVersion } = require('./classPolicy');
const { PRIMARY_QUERY_MAX_CHARS } = require('@verdikta/common');

// ZIP file magic bytes: PK\x03\x04
const ZIP_MAGIC = Buffer.from([0x50, 0x4B, 0x03, 0x04]);

/**
 * Issue severity levels
 */
const IssueSeverity = {
  ERROR: 'error',     // Bounty will not work - oracles cannot process
  WARNING: 'warning', // May cause problems
  INFO: 'info'        // Informational only
};

/**
 * Known issue types
 */
const IssueType = {
  INVALID_FORMAT: 'INVALID_FORMAT',           // Not a ZIP file
  CID_INACCESSIBLE: 'CID_INACCESSIBLE',       // Cannot fetch from IPFS
  MISSING_RUBRIC: 'MISSING_RUBRIC',           // No rubric.json in ZIP
  INVALID_RUBRIC: 'INVALID_RUBRIC',           // Rubric JSON is malformed
  MISSING_JURY: 'MISSING_JURY',               // No jury configuration
  INVALID_CLASS: 'INVALID_CLASS',             // Class listed in the registry but not ACTIVE
  UNLISTED_CLASS: 'UNLISTED_CLASS',           // Class not in the registry (allowed; jury unverifiable)
  MODEL_UNAVAILABLE: 'MODEL_UNAVAILABLE',     // Jury model not in class
  INVALID_PRIMARY_QUERY: 'INVALID_PRIMARY_QUERY', // primary_query.json has wrong format
  QUERY_TOO_LONG: 'QUERY_TOO_LONG',           // primary_query.json "query" is over the arbiters' cap
  RUBRIC_FETCH_FAILED: 'RUBRIC_FETCH_FAILED', // Grading rubric could not be fetched (transient)
  MISSING_BCIDS: 'MISSING_BCIDS',             // manifest.json missing bCIDs
  NOT_ON_CHAIN: 'NOT_ON_CHAIN',               // Bounty does not exist on-chain
  CHAIN_STATUS: 'CHAIN_STATUS',               // On-chain status issue (not open, expired, etc.)
  JURY_NOT_RUNNABLE: 'JURY_NOT_RUNNABLE'      // The aggregator's live limits refuse the bounty's jury (lens juryProblem)
};

/**
 * ERROR types that depend only on the bytes of the evaluation package, so they
 * cannot change between runs and are safe to act on (e.g. to refuse a new
 * submission). Everything else stays informational for gating purposes:
 *  - CID_INACCESSIBLE / RUBRIC_FETCH_FAILED are IPFS gateway hiccups (rate
 *    limits, timeouts) that say nothing about the package. See TRANSIENT_ISSUE_TYPES.
 *  - INVALID_CLASS / MODEL_UNAVAILABLE reflect the @verdikta/common class
 *    registry, not the package; classes are permissionless, so a registry entry
 *    does not decide whether arbiters can serve a bounty.
 *  - CHAIN_STATUS / NOT_ON_CHAIN / JURY_NOT_RUNNABLE are checked by the routes against the contract
 *    (the jury's against the aggregator's live limits, which the owner may change).
 */
const GATING_ISSUE_TYPES = new Set([
  IssueType.INVALID_FORMAT,
  IssueType.MISSING_RUBRIC,
  IssueType.INVALID_RUBRIC,
  IssueType.INVALID_PRIMARY_QUERY,
  IssueType.QUERY_TOO_LONG,
]);

/** Issue types that mean "could not look", not "looked and it is bad". */
const TRANSIENT_ISSUE_TYPES = new Set([
  IssueType.CID_INACCESSIBLE,
  IssueType.RUBRIC_FETCH_FAILED,
]);

/** A deterministic package error: safe to refuse a submission over. */
function isGatingIssue(issue) {
  return !!issue && issue.severity === IssueSeverity.ERROR && GATING_ISSUE_TYPES.has(issue.type);
}

/** A fetch failure: never a verdict on the package, never worth caching. */
function isTransientIssue(issue) {
  return !!issue && TRANSIENT_ISSUE_TYPES.has(issue.type);
}

/**
 * Longest evaluation (primary) `query` string (JS String.length, i.e. UTF-16 code
 * units, which is how the arbiters measure it) that every arbiter accepts:
 * @verdikta/common's PRIMARY_QUERY_MAX_CHARS, 32,000 since 1.8.0 (issue #41).
 * Hunter archives keep the lower BCID_QUERY_MAX_CHARS (see archiveShapeValidator).
 */
const DEFAULT_MAX_EVALUATION_QUERY_CHARS = PRIMARY_QUERY_MAX_CHARS;

function maxEvaluationQueryChars() {
  const n = Number.parseInt(process.env.MAX_EVALUATION_QUERY_CHARS, 10);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_MAX_EVALUATION_QUERY_CHARS;
}

/**
 * On-chain bounty states that are terminal — the contract can no longer
 * accept submissions or pay out, regardless of whether the evaluation
 * package itself is well-formed. Used by callers (e.g. GET /:jobId/validate)
 * to avoid flagging a perfectly fine package as an ERROR just because the
 * bounty has already concluded. Mirrors the BountyStatus enum exported
 * from client/src/utils/statusDisplay.js (OPEN / EXPIRED / AWARDED / CLOSED).
 */
const TERMINAL_BOUNTY_STATUSES = new Set(['EXPIRED', 'AWARDED', 'CLOSED']);

/**
 * True when the given on-chain status string represents a terminal state.
 * Anything that is not in the set (including OPEN and unknown values) is
 * treated as non-terminal — callers should keep their stricter checks for
 * those.
 */
function isTerminalBountyStatus(status) {
  return typeof status === 'string' && TERMINAL_BOUNTY_STATUSES.has(status);
}

/**
 * Pick the right (severity, valid) outcome for a validate-time chain-status
 * issue. Terminal states get INFO severity and do not invalidate the
 * package; unknown statuses keep the legacy ERROR behavior so genuinely
 * broken bounties are still flagged. Returns null when no issue should
 * be pushed (status === 'OPEN').
 */
function chainStatusIssue(status) {
  if (status === 'OPEN' || status == null) return null;
  if (isTerminalBountyStatus(status)) {
    return {
      issue: {
        type: IssueType.CHAIN_STATUS,
        severity: IssueSeverity.INFO,
        message: `Bounty is "${status}" on-chain and is no longer accepting submissions or paying out.`
      },
      invalidatesPackage: false
    };
  }
  return {
    issue: {
      type: IssueType.CHAIN_STATUS,
      severity: IssueSeverity.ERROR,
      message: `Bounty is "${status}" on-chain and cannot accept submissions or pay out.`
    },
    invalidatesPackage: true
  };
}

/**
 * Check if content is a ZIP file by examining magic bytes
 * @param {Buffer} content - Content to check
 * @returns {boolean}
 */
function isZipFile(content) {
  if (!content || content.length < 4) return false;
  return content.slice(0, 4).equals(ZIP_MAGIC);
}

/**
 * Validate a bounty's evaluation package
 * @param {object} options
 * @param {string} options.evaluationCid - IPFS CID of evaluation package
 * @param {number} options.classId - Verdikta class ID
 * @param {object} options.ipfsClient - IPFS client instance
 * @param {object} [options.classMap] - Optional class map for model validation
 * @returns {Promise<{valid: boolean, issues: Array<{type: string, severity: string, message: string}>}>}
 */
async function validateBounty({ evaluationCid, classId, ipfsClient, classMap }) {
  const issues = [];

  if (!evaluationCid) {
    issues.push({
      type: IssueType.CID_INACCESSIBLE,
      severity: IssueSeverity.ERROR,
      message: 'No evaluation CID provided'
    });
    return { valid: false, issues };
  }

  // A package refused a short while ago (safeZip.js) is not fetched and read again.
  const refused = (err) => ({
    type: IssueType.INVALID_FORMAT,
    severity: IssueSeverity.ERROR,
    message: `Evaluation package is not a ZIP archive this server or the arbiters open: ${err.message}`
  });
  try {
    assertNotKnownBadZip(evaluationCid);
  } catch (err) {
    issues.push(refused(err));
    return { valid: false, issues };
  }

  // Step 1: Try to fetch the evaluation package from IPFS
  let content;
  try {
    // IPFSClient uses fetchFromIPFS method
    content = await ipfsClient.fetchFromIPFS(evaluationCid);
  } catch (err) {
    issues.push({
      type: IssueType.CID_INACCESSIBLE,
      severity: IssueSeverity.ERROR,
      message: `Cannot fetch evaluation package from IPFS: ${err.message}`
    });
    return { valid: false, issues };
  }

  // Step 2: Check if it's a ZIP file
  const contentBuffer = Buffer.isBuffer(content) ? content : Buffer.from(content);

  if (!isZipFile(contentBuffer)) {
    // Check if it looks like JSON (common mistake)
    const firstChar = String.fromCharCode(contentBuffer[0]);
    if (firstChar === '{' || firstChar === '[') {
      issues.push({
        type: IssueType.INVALID_FORMAT,
        severity: IssueSeverity.ERROR,
        message: 'Evaluation package is plain JSON, not a ZIP archive. Oracles cannot process this format.'
      });
    } else {
      issues.push({
        type: IssueType.INVALID_FORMAT,
        severity: IssueSeverity.ERROR,
        message: 'Evaluation package is not a valid ZIP archive. Expected ZIP file with rubric.json inside.'
      });
    }
    return { valid: false, issues };
  }

  // Step 3: Extract and validate content from ZIP
  let rubric = null;
  let juryNodes = [];
  let manifest = null;

  try {
    const zip = openZip(contentBuffer, { cid: evaluationCid });
    const entries = zip.getEntries();

    // Look for manifest.json first (new Verdikta format)
    const manifestEntry = entries.find(e =>
      e.entryName === 'manifest.json' || e.entryName.endsWith('/manifest.json')
    );

    if (manifestEntry) {
      try {
        const manifestText = readEntryText(manifestEntry);
        manifest = JSON.parse(manifestText);

        // Extract jury configuration from manifest.juryParameters.AI_NODES
        if (manifest.juryParameters?.AI_NODES && Array.isArray(manifest.juryParameters.AI_NODES)) {
          juryNodes = manifest.juryParameters.AI_NODES.map(node => ({
            provider: node.AI_PROVIDER,
            model: node.AI_MODEL,
            runs: node.NO_COUNTS || 1,
            weight: node.WEIGHT || 1
          }));
        }

        // Look for grading rubric reference in manifest.additional
        const gradingRubricRef = manifest.additional?.find(a => a.name === 'gradingRubric');
        if (gradingRubricRef?.hash) {
          // Fetch the grading rubric from IPFS. A failed fetch (gateway rate limit,
          // timeout) is transient and says nothing about the package; a rubric that
          // fetched fine but is not valid JSON is a real, repeatable package error.
          let rubricBuffer = null;
          try {
            rubricBuffer = await ipfsClient.fetchFromIPFS(gradingRubricRef.hash);
          } catch (err) {
            issues.push({
              type: IssueType.RUBRIC_FETCH_FAILED,
              severity: IssueSeverity.ERROR,
              message: `Cannot fetch grading rubric from IPFS (${gradingRubricRef.hash}): ${err.message}`
            });
          }
          if (rubricBuffer) {
            try {
              rubric = JSON.parse(Buffer.from(rubricBuffer).toString('utf8'));
            } catch (err) {
              issues.push({
                type: IssueType.INVALID_RUBRIC,
                severity: IssueSeverity.ERROR,
                message: `Failed to parse grading rubric (${gradingRubricRef.hash}): ${err.message}`
              });
            }
          }
        } else {
          // No gradingRubric reference - check if criteria are embedded elsewhere
          issues.push({
            type: IssueType.MISSING_RUBRIC,
            severity: IssueSeverity.WARNING,
            message: 'Manifest does not reference a grading rubric. Evaluation may use default criteria.'
          });
        }

        // Validate primary_query.json format (critical for oracle processing)
        const primaryFilename = manifest.primary?.filename || 'primary_query.json';
        const primaryEntry = entries.find(e =>
          e.entryName === primaryFilename || e.entryName.endsWith('/' + primaryFilename)
        );

        if (primaryEntry) {
          try {
            const primaryQuery = JSON.parse(readEntryText(primaryEntry));

            // Check for WRONG format: {title, description, outcomes}
            // Oracles require: {query, references, outcomes}
            if (primaryQuery.title !== undefined || primaryQuery.description !== undefined) {
              if (!primaryQuery.query) {
                issues.push({
                  type: IssueType.INVALID_PRIMARY_QUERY,
                  severity: IssueSeverity.ERROR,
                  message: 'primary_query.json uses wrong format: found "title"/"description" fields. Oracles require "query", "references", and "outcomes" fields. See Blockchain page for correct format.'
                });
              }
            }

            // Check for required "query" field
            if (!primaryQuery.query || typeof primaryQuery.query !== 'string') {
              if (!issues.some(i => i.type === IssueType.INVALID_PRIMARY_QUERY)) {
                issues.push({
                  type: IssueType.INVALID_PRIMARY_QUERY,
                  severity: IssueSeverity.ERROR,
                  message: 'primary_query.json missing required "query" field (must be a string with evaluation instructions).'
                });
              }
            }

            // Check for required "outcomes" field
            if (!primaryQuery.outcomes || !Array.isArray(primaryQuery.outcomes) || primaryQuery.outcomes.length < 1) {
              issues.push({
                type: IssueType.INVALID_PRIMARY_QUERY,
                severity: IssueSeverity.ERROR,
                message: 'primary_query.json missing or invalid "outcomes" field (must be an array: ["DONT_FUND", "FUND"], or ["FUND"] for a one-number bounty).'
              });
            }

            // The arbiters reject a primary query over their cap, so every round
            // against this package fails (bounty 100, issue #36).
            const queryCap = maxEvaluationQueryChars();
            if (typeof primaryQuery.query === 'string' && primaryQuery.query.length > queryCap) {
              issues.push({
                type: IssueType.QUERY_TOO_LONG,
                severity: IssueSeverity.ERROR,
                message: `primary_query.json "query" is ${primaryQuery.query.length} characters; arbiters reject a query over ${queryCap}. Shorten the title, description or criterion text.`
              });
            }

            // Check for "references" field
            if (!primaryQuery.references || !Array.isArray(primaryQuery.references)) {
              issues.push({
                type: IssueType.INVALID_PRIMARY_QUERY,
                severity: IssueSeverity.WARNING,
                message: 'primary_query.json missing "references" field. Oracles may not be able to access the grading rubric.'
              });
            }
          } catch (err) {
            issues.push({
              type: IssueType.INVALID_PRIMARY_QUERY,
              severity: IssueSeverity.ERROR,
              message: `Failed to parse ${primaryFilename}: ${err.message}`
            });
          }
        } else {
          issues.push({
            type: IssueType.INVALID_PRIMARY_QUERY,
            severity: IssueSeverity.ERROR,
            message: `ZIP archive does not contain ${primaryFilename} (referenced in manifest.primary.filename).`
          });
        }

        // Check for bCIDs in manifest
        if (!manifest.bCIDs || typeof manifest.bCIDs !== 'object' || Object.keys(manifest.bCIDs).length === 0) {
          issues.push({
            type: IssueType.MISSING_BCIDS,
            severity: IssueSeverity.WARNING,
            message: 'manifest.json missing "bCIDs" object. Oracles may not be able to access submitted work products.'
          });
        }
      } catch (err) {
        issues.push({
          type: IssueType.INVALID_RUBRIC,
          severity: IssueSeverity.ERROR,
          message: `Failed to parse manifest.json: ${err.message}`
        });
      }
    } else {
      // Fallback: Look for rubric.json directly in ZIP (legacy format)
      const rubricEntry = entries.find(e =>
        e.entryName === 'rubric.json' ||
        e.entryName.endsWith('/rubric.json')
      );

      if (rubricEntry) {
        try {
          const rubricContent = readEntryText(rubricEntry);
          rubric = JSON.parse(rubricContent);

          // Legacy format may have jury in rubric
          if (rubric.jury && Array.isArray(rubric.jury)) {
            juryNodes = rubric.jury;
          }
        } catch (err) {
          issues.push({
            type: IssueType.INVALID_RUBRIC,
            severity: IssueSeverity.ERROR,
            message: `Failed to parse rubric.json: ${err.message}`
          });
        }
      } else {
        // No manifest.json and no rubric.json
        issues.push({
          type: IssueType.MISSING_RUBRIC,
          severity: IssueSeverity.ERROR,
          message: 'ZIP archive does not contain manifest.json or rubric.json'
        });
        return { valid: false, issues };
      }
    }
  } catch (err) {
    if (err instanceof InvalidZipError) {
      issues.push(refused(err));
      return { valid: false, issues };
    }
    issues.push({
      type: IssueType.INVALID_RUBRIC,
      severity: IssueSeverity.ERROR,
      message: `Failed to process ZIP archive: ${err.message}`
    });
    return { valid: false, issues };
  }

  // Step 4: Validate jury configuration
  if (juryNodes.length === 0) {
    issues.push({
      type: IssueType.MISSING_JURY,
      severity: IssueSeverity.WARNING,
      message: 'No jury configuration found. Default jury will be used.'
    });
  } else {
    // Validate jury models against class (if classMap provided)
    if (classMap) {
      try {
        const classInfo = classMap.getClass(classId);
        if (!classInfo) {
          // Classes are permissionless (see utils/classPolicy.js): a class outside the
          // registry is valid, its jury just can't be checked against a model list.
          issues.push({
            type: IssueType.UNLISTED_CLASS,
            severity: IssueSeverity.WARNING,
            message: unlistedClassWarning(classId, classMapVersion(classMap))
          });
        } else if (classInfo.status !== 'ACTIVE') {
          issues.push({
            type: IssueType.INVALID_CLASS,
            severity: IssueSeverity.ERROR,
            message: `Class ${classId} is not active (status: ${classInfo.status})`
          });
        } else if (classInfo.models && Array.isArray(classInfo.models)) {
          // Provider names are case-insensitive in the oracle network (AI_PROVIDER
          // accepts both "OpenAI" and "openai"). Model IDs stay case-sensitive.
          const availableModels = classInfo.models.map(m => `${(m.provider || '').toLowerCase()}/${m.model}`);
          for (const node of juryNodes) {
            const modelKey = `${(node.provider || '').toLowerCase()}/${node.model}`;
            if (!availableModels.includes(modelKey)) {
              issues.push({
                type: IssueType.MODEL_UNAVAILABLE,
                severity: IssueSeverity.ERROR,
                message: `Jury model ${node.provider}/${node.model} is not available in class ${classId}`
              });
            }
          }
        }
      } catch (err) {
        logger.warn('Could not validate class:', err.message);
      }
    }
  }

  // Step 5: Validate rubric structure
  if (rubric) {
    // Check for criteria
    if (!rubric.criteria || !Array.isArray(rubric.criteria) || rubric.criteria.length === 0) {
      issues.push({
        type: IssueType.INVALID_RUBRIC,
        severity: IssueSeverity.WARNING,
        message: 'Grading rubric does not contain evaluation criteria'
      });
    } else {
      let scoredWeightSum = 0;
      let scoredCount = 0;
      rubric.criteria.forEach((criterion, index) => {
        if (criterion.must === true && typeof criterion.weight === 'number' && criterion.weight !== 0) {
          issues.push({
            type: IssueType.INVALID_RUBRIC,
            severity: IssueSeverity.ERROR,
            message: `Criterion ${index} ("${criterion.label || criterion.id || 'unknown'}"): Must-pass criteria must have weight 0 (got ${criterion.weight})`
          });
        }
        if (!criterion.must) {
          scoredCount += 1;
          if (typeof criterion.weight === 'number') scoredWeightSum += criterion.weight;
        }
      });

      // A rubric of only must-pass criteria has no weights to sum: it passes
      // when every gate passes (archiveGenerator scores FUND = 100), and
      // /jobs/create accepts it (utils/validation.js).
      if (scoredCount > 0 && Math.abs(scoredWeightSum - 1.0) > 0.001) {
        issues.push({
          type: IssueType.INVALID_RUBRIC,
          severity: IssueSeverity.ERROR,
          message: `Rubric: Scored criteria weights must sum to 1.0 (got ${scoredWeightSum.toFixed(3)})`
        });
      }
    }
  }

  const hasErrors = issues.some(i => i.severity === IssueSeverity.ERROR);

  return {
    valid: !hasErrors,
    issues
  };
}

/**
 * Quick format check without full IPFS fetch
 * Uses cached content if available
 * @param {Buffer|string} content - Content to check
 * @returns {{isZip: boolean, isJson: boolean, firstBytes: string}}
 */
function quickFormatCheck(content) {
  const buffer = Buffer.isBuffer(content) ? content : Buffer.from(content);
  const isZip = isZipFile(buffer);
  const firstChar = buffer.length > 0 ? String.fromCharCode(buffer[0]) : '';
  const isJson = firstChar === '{' || firstChar === '[';

  return {
    isZip,
    isJson,
    firstBytes: buffer.slice(0, 4).toString('hex')
  };
}

/**
 * The validate-time issue for a bounty whose jury the aggregator refuses (review 2026-11-26 #19),
 * or null when `problem` (the lens's juryProblem) is empty. An ERROR: no submission can run.
 */
function juryIssue(problem) {
  if (!problem) return null;
  return {
    type: IssueType.JURY_NOT_RUNNABLE,
    severity: IssueSeverity.ERROR,
    message: `The aggregator refuses this bounty's jury under its current limits (${problem}): every start would revert, so no submission can be evaluated.`,
  };
}

module.exports = {
  juryIssue,
  validateBounty,
  quickFormatCheck,
  isZipFile,
  IssueSeverity,
  IssueType,
  GATING_ISSUE_TYPES,
  TRANSIENT_ISSUE_TYPES,
  isGatingIssue,
  isTransientIssue,
  maxEvaluationQueryChars,
  DEFAULT_MAX_EVALUATION_QUERY_CHARS,
  TERMINAL_BOUNTY_STATUSES,
  isTerminalBountyStatus,
  chainStatusIssue,
};

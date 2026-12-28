/**
 * Archive Generator Utility
 * Creates Verdikta-compatible archive structures for Primary CID and Hunter Submission CID
 */

const fs = require('fs').promises;
const path = require('path');
const AdmZip = require('adm-zip');
const { openZip, readEntry, readEntryText } = require('./safeZip');
const logger = require('./logger');

// The package's two files and the query text are built in shared/evaluationPackage.js (pure, and
// vendored by the agent scripts so they can build the same package with the website unreachable).
const {
  buildEvaluationQuery, toOneOutcomeQuery, oneOutcomeTemplateIsClean, evaluationPackageFiles,
} = require('../../shared/evaluationPackage');
const { hunterSubmissionFiles } = require('../../shared/submissionPackage');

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

    // The manifest and the query: shared/submissionPackage.js, which the bounty skill's direct mode also uses
    const { manifest, primaryQuery } = hunterSubmissionFiles({ workProducts, submissionNarrative });
    for (const product of workProducts) {
      // Copy work product to submission directory
      await fs.copyFile(product.path, path.join(submissionDir, product.name));
    }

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


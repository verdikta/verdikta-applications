// VENDORED from example-bounty-program/shared/submissionPackage.js (the work-file rules and the archive /api/jobs/:id/submit builds).
// Every line below this header is that file, byte for byte: test/direct-submit.test.js fails when they differ.
// Change that file first, then copy it here with: node sync_contract_assets.js
// ---- end of vendored header ----
'use strict';
// A hunter's submission package and the rules for the work files in it: one module for the bounty server
// (server/utils/validation.js, imageLimits.js and archiveGenerator.js take these from here) and for the bounty skill's
// direct mode, which builds and pins a submission with the website unreachable (a byte copy is vendored there by
// skills/verdikta-bounties-onboarding/scripts/sync_contract_assets.js). Pure: no file, network or package is used.

const ALLOWED_FILE_TYPES = [
  'text/plain',
  'text/markdown',
  'image/jpeg',
  'image/png',
  'image/bmp',
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document', // .docx
  // Code/text file MIME types
  'text/x-python',
  'text/javascript',
  'application/javascript',
  'application/json',
  'text/html',
  'text/css',
  'application/xml',
  'text/xml',
  'application/x-sh',
  'application/sql',
  'text/x-c',
  'text/x-c++',
  'text/x-java',
  'text/x-go',
  'text/x-rust',
  'text/x-ruby',
  'text/x-php',
  'text/csv',
  'application/octet-stream' // Many code files use this generic type
];

const ALLOWED_EXTENSIONS = [
  // Documents
  '.txt', '.md', '.pdf', '.docx',
  // Images
  '.jpg', '.jpeg', '.png', '.bmp',
  // Programming languages
  '.py', '.js', '.ts', '.jsx', '.tsx', '.java', '.c', '.cpp', '.h', '.hpp',
  '.cs', '.rb', '.go', '.rs', '.php', '.swift', '.kt', '.sol', '.r', '.m',
  // Web
  '.html', '.css', '.scss', '.sass',
  // Data/Config
  '.json', '.xml', '.yaml', '.yml', '.toml', '.csv',
  // Shell
  '.sh', '.bat', '.ps1',
  // Other
  '.sql'
];

const MAX_FILE_SIZE = 20 * 1024 * 1024; // 20 MB

/**
 * Validate file type
 * @param {string} mimeType - File MIME type
 * @param {string} filename - File name
 * @returns {boolean} - Whether file type is allowed
 */
function isValidFileType(mimeType, filename) {
  const extension = filename.toLowerCase().split('.').pop();
  return ALLOWED_FILE_TYPES.includes(mimeType) || 
         ALLOWED_EXTENSIONS.includes(`.${extension}`);
}

/**
 * Validate file size
 * @param {number} size - File size in bytes
 * @returns {boolean} - Whether file size is within limit
 */
function isValidFileSize(size) {
  return size > 0 && size <= MAX_FILE_SIZE;
}

// The Verdikta oracle pipeline silently SKIPS archive/binary attachments it can't
// read: the models see no content, a must-pass-override kicks in, and the score is
// 0 — with NO error at upload time. Detect these up front so a hunter never burns
// the ETH prepay on a submission that can't actually be evaluated.
//
// Note: application/octet-stream is an allowed mimetype (many code files arrive
// with it), which is exactly why a .zip can slip past isValidFileType — these
// checks are extension/mimetype/magic-byte based and do not rely on octet-stream.
const ORACLE_UNREADABLE_EXTENSIONS = [
  '.zip', '.tar', '.gz', '.tgz', '.tbz2', '.bz2', '.7z', '.rar', '.xz', '.zst', '.lz', '.lzma',
  '.jar', '.war', '.apk', '.exe', '.dll', '.so', '.dylib', '.bin', '.o', '.a',
  '.iso', '.dmg', '.class', '.wasm', '.pyc'
];
const ORACLE_UNREADABLE_MIMETYPES = [
  'application/zip', 'application/x-zip-compressed', 'application/x-tar',
  'application/gzip', 'application/x-gzip', 'application/x-7z-compressed',
  'application/x-rar-compressed', 'application/vnd.rar', 'application/x-bzip2',
  'application/x-xz', 'application/java-archive', 'application/x-msdownload',
  'application/wasm', 'application/x-iso9660-image'
];
// OOXML documents (.docx) are ZIP-based but ARE oracle-readable, so they must be
// exempt from magic-byte ZIP detection.
const ALLOWED_ZIP_BASED_EXTENSIONS = ['.docx'];

/**
 * Detect an archive/binary container from its leading bytes. Catches files whose
 * extension or mimetype was renamed/generic (e.g. a .zip sent as octet-stream, or
 * renamed to .txt). Callers must exempt ALLOWED_ZIP_BASED_EXTENSIONS for ZIP hits.
 * @param {Buffer} buffer - the first bytes of the file (>= 8 recommended)
 * @returns {string|null} - human label of the detected container, or null
 */
function detectBinaryContainer(buffer) {
  if (!buffer || buffer.length < 4) return null;
  const b = buffer;
  if (b[0] === 0x50 && b[1] === 0x4B && (b[2] === 0x03 || b[2] === 0x05 || b[2] === 0x07)) return 'ZIP archive'; // PK..
  if (b[0] === 0x1F && b[1] === 0x8B) return 'gzip archive';
  if (b[0] === 0x37 && b[1] === 0x7A && b[2] === 0xBC && b[3] === 0xAF) return '7z archive';
  if (b[0] === 0x52 && b[1] === 0x61 && b[2] === 0x72 && b[3] === 0x21) return 'RAR archive';
  if (b[0] === 0x42 && b[1] === 0x5A && b[2] === 0x68) return 'bzip2 archive';
  if (b.length >= 6 && b[0] === 0xFD && b[1] === 0x37 && b[2] === 0x7A && b[3] === 0x58 && b[4] === 0x5A && b[5] === 0x00) return 'xz archive';
  if (b[0] === 0x7F && b[1] === 0x45 && b[2] === 0x4C && b[3] === 0x46) return 'ELF binary';
  if (b[0] === 0x4D && b[1] === 0x5A) return 'Windows executable'; // MZ
  return null;
}

/**
 * Reason string if this attachment would be skipped by the oracle (archive/binary),
 * based on extension + mimetype. Returns null if it looks evaluable.
 * @param {string} mimeType
 * @param {string} filename
 * @returns {string|null}
 */
function oracleUnreadableReason(mimeType, filename) {
  const ext = '.' + (filename || '').toLowerCase().split('.').pop();
  if (ORACLE_UNREADABLE_EXTENSIONS.includes(ext)) {
    return `${filename} is a ${ext.slice(1).toUpperCase()} archive/binary — the oracle skips it and evaluates no content (score 0)`;
  }
  if (ORACLE_UNREADABLE_MIMETYPES.includes((mimeType || '').toLowerCase())) {
    return `${filename} has archive/binary type "${mimeType}" — the oracle skips it and evaluates no content (score 0)`;
  }
  return null;
}

// --- Oracle image-size guards ------------------------------------------------
// Arbiters forward image attachments to every jury model unchanged. Past a provider's pixel limit the model call
// fails; when every jury model rejects the same image, no oracle commits and the prepay is spent.
// Anthropic: "At least one of the image dimensions exceed max allowed size: 8000 pixels"
const MAX_IMAGE_SIDE_PX = 8000;
// OpenAI: "requires 30720 patches after processing, exceeding the limit of 30000"
// (32 x 32 px patches: ceil(w/32) * ceil(h/32))
const IMAGE_PATCH_PX = 32;
const MAX_IMAGE_PATCHES = 30000;

// Formats the arbiter sends to models and sharp can read from the header.
function detectImageFormat(buffer) {
  const b = buffer;
  if (!b || b.length < 12) return null;
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47) return 'PNG';
  if (b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF) return 'JPEG';
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return 'GIF';
  if (b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return 'WebP';
  return null;
}

function imagePatchCount(width, height) {
  return Math.ceil(width / IMAGE_PATCH_PX) * Math.ceil(height / IMAGE_PATCH_PX);
}

/**
 * Reason string if an image of this size would be rejected by the jury models,
 * or null if it fits.
 * @param {string} filename
 * @param {number} width
 * @param {number} height
 * @returns {string|null}
 */
function imageSizeProblem(filename, width, height) {
  const patches = imagePatchCount(width, height);
  const reasons = [];
  if (Math.max(width, height) > MAX_IMAGE_SIDE_PX) reasons.push(`a side is longer than ${MAX_IMAGE_SIDE_PX} px`);
  if (patches > MAX_IMAGE_PATCHES) reasons.push(`it is ${patches} image patches, over the ${MAX_IMAGE_PATCHES} limit`);
  if (!reasons.length) return null;
  return `${filename} is ${width} x ${height} px — too large for the AI models (${reasons.join('; ')}). Every model rejects it, so no oracle can score the submission (ORACLE_TIMEOUT)`;
}

const OVERSIZED_IMAGE_FIX = `Split tall screenshots into several images (about 1920 x 1080 each works well) or scale them down. Each image needs every side at most ${MAX_IMAGE_SIDE_PX} px and at most ${MAX_IMAGE_PATCHES} patches of ${IMAGE_PATCH_PX} x ${IMAGE_PATCH_PX} px (roughly 30 megapixels). Splitting also keeps text readable: models shrink very large images before reading them.`;

/** The default narrative of a submission that gives none. */
const DEFAULT_SUBMISSION_NARRATIVE = 'Thank you for giving me the opportunity to submit this work. You can find it below in the references section.';

/** The most words a submission narrative may have. */
const MAX_NARRATIVE_WORDS = 200;

/** The most work files in one submission. */
const MAX_WORK_FILES = 10;

/**
 * The manifest and the primary query of a hunter's submission archive. The archive is these two as manifest.json
 * and primary_query.json (JSON, two-space indent) and each work file under submission/<name>.
 * @param {{ workProducts: { name: string, type: string, description?: string }[], submissionNarrative?: string }} options
 * @returns {{ manifest: object, primaryQuery: object }}
 */
function hunterSubmissionFiles({ workProducts = [], submissionNarrative = DEFAULT_SUBMISSION_NARRATIVE } = {}) {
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

  return { manifest, primaryQuery };
}

module.exports = {
  ALLOWED_FILE_TYPES, ALLOWED_EXTENSIONS, MAX_FILE_SIZE, isValidFileType, isValidFileSize,
  ORACLE_UNREADABLE_EXTENSIONS, ORACLE_UNREADABLE_MIMETYPES, ALLOWED_ZIP_BASED_EXTENSIONS, detectBinaryContainer, oracleUnreadableReason,
  MAX_IMAGE_SIDE_PX, IMAGE_PATCH_PX, MAX_IMAGE_PATCHES, OVERSIZED_IMAGE_FIX, detectImageFormat, imagePatchCount, imageSizeProblem,
  DEFAULT_SUBMISSION_NARRATIVE, MAX_NARRATIVE_WORDS, MAX_WORK_FILES, hunterSubmissionFiles,
};

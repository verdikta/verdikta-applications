// --- Oracle image-size guards ------------------------------------------------
// Arbiters forward image attachments to every jury model unchanged. Past a
// provider's pixel limit the model call fails with a 400; when every jury model
// rejects the same image, no oracle commits and the submission ends in
// ORACLE_TIMEOUT with the ETH prepay spent (bounty 171, October 2026: a 2560 x 12268
// Medium screenshot was rejected by both claude-sonnet-5 and gpt-5.6-sol).
// Limits below are the ones the providers reported in those errors.
const fs = require('fs').promises;
const sharp = require('sharp');

const {
  MAX_IMAGE_SIDE_PX, IMAGE_PATCH_PX, MAX_IMAGE_PATCHES, OVERSIZED_IMAGE_FIX, detectImageFormat, imagePatchCount, imageSizeProblem,
} = require('../../shared/submissionPackage');

/**
 * Flag image attachments the jury models would reject: oversized, or not decodable
 * despite an image signature. Files that are not PNG/JPEG/GIF/WebP by content are
 * ignored here; other checks cover them.
 * @param {Array<{path:string, originalname:string}>} files
 * @returns {Promise<string[]>} human-readable reasons (empty if all fit)
 */
async function findOversizedImages(files) {
  const problems = [];
  for (const f of files || []) {
    let format = null;
    let fh;
    try {
      fh = await fs.open(f.path, 'r');
      const buf = Buffer.alloc(12);
      await fh.read(buf, 0, 12, 0);
      format = detectImageFormat(buf);
    } catch { /* head unreadable — other checks cover it */ } finally {
      if (fh) await fh.close().catch(() => {});
    }
    if (!format) continue;
    let meta;
    try {
      // Header only; nothing is decoded.
      meta = await sharp(f.path).metadata();
    } catch {
      problems.push(`${f.originalname} looks like a ${format} image but cannot be read — the AI models will reject it`);
      continue;
    }
    if (!meta.width || !meta.height) continue;
    const problem = imageSizeProblem(f.originalname, meta.width, meta.height);
    if (problem) problems.push(problem);
  }
  return problems;
}

module.exports = {
  MAX_IMAGE_SIDE_PX,
  IMAGE_PATCH_PX,
  MAX_IMAGE_PATCHES,
  OVERSIZED_IMAGE_FIX,
  detectImageFormat,
  imagePatchCount,
  imageSizeProblem,
  findOversizedImages,
};

/**
 * Safe markdown rendering for submission previews.
 *
 * Strips all network-loading media (images, iframes, video, audio, etc.) and
 * replaces each <img> with a visible placeholder showing its URL as a link,
 * so the creator can judge the source before clicking. No image auto-loads.
 */

import { marked } from 'marked';
import DOMPurify from 'dompurify';

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function replaceImgWithPlaceholder(html) {
  // Match <img ...> tags; extract src and alt attrs (single or double quoted).
  return html.replace(/<img\b([^>]*)>/gi, (_match, attrs) => {
    const srcMatch = /\bsrc\s*=\s*("([^"]*)"|'([^']*)')/i.exec(attrs);
    const altMatch = /\balt\s*=\s*("([^"]*)"|'([^']*)')/i.exec(attrs);
    const src = srcMatch ? (srcMatch[2] ?? srcMatch[3] ?? '') : '';
    const alt = altMatch ? (altMatch[2] ?? altMatch[3] ?? '') : '';

    // data: URIs carry the image content inline (no network request). They can
    // still hide SVG-based XSS, so we don't render them either — just show a
    // generic label so the user knows an image was there.
    if (/^data:/i.test(src)) {
      return `<span class="md-image-placeholder">[embedded image${alt ? `: ${escapeHtml(alt)}` : ''} — not rendered]</span>`;
    }

    if (!src) {
      return `<span class="md-image-placeholder">[image — no source]</span>`;
    }

    const safeSrc = escapeHtml(src);
    return (
      `<span class="md-image-placeholder">[image${alt ? `: ${escapeHtml(alt)}` : ''} — ` +
      `<a href="${safeSrc}" target="_blank" rel="noopener noreferrer nofollow">${safeSrc}</a>` +
      `]</span>`
    );
  });
}

// The rendered text is written by a stranger (a creator's task description, a hunter's .md file) and is
// shown inside the site's own page, next to the notices a hunter relies on (creator trust, bond, window,
// jury). So the output is an ALLOW-list of what markdown produces, and nothing that can restyle or
// imitate the rest of the page:
//   - no <style>, <link>, <meta>, <base>: a stylesheet could hide `.creator-trust-notice` and friends;
//   - no `class`, `id` or `style` attribute: the site's CSS classes would dress a link as a site button;
//   - no <svg> or <math>: they draw arbitrary shapes (a fake "Connect wallet" button) and carry their own
//     <style> and link elements;
//   - no forms or inputs.
// The only classes kept are the two this module needs: `language-*` on <code> (what marked writes for a
// fenced block) and the image placeholder's own.
export const MARKDOWN_ALLOWED_TAGS = Object.freeze([
  'p', 'br', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'strong', 'em', 'b', 'i', 'u', 'del', 's', 'sub', 'sup', 'kbd',
  'code', 'pre', 'blockquote',
  'ul', 'ol', 'li',
  'a', 'span',
  'table', 'thead', 'tbody', 'tr', 'th', 'td',
]);
export const MARKDOWN_ALLOWED_ATTR = Object.freeze(['href', 'title', 'align', 'start', 'colspan', 'rowspan', 'class']);
// Never allowed, whatever the allow-list becomes. `tests/unit/markdownPreview.test.js` holds the two
// lists apart.
export const MARKDOWN_FORBIDDEN_TAGS = Object.freeze([
  'style', 'svg', 'math', 'link', 'meta', 'base', 'script', 'template', 'noscript',
  'img', 'picture', 'iframe', 'frame', 'object', 'embed', 'video', 'audio', 'source', 'track',
  'form', 'input', 'button', 'textarea', 'select', 'option', 'label', 'dialog', 'marquee',
]);
export const MARKDOWN_FORBIDDEN_ATTR = Object.freeze(['style', 'id', 'name', 'background', 'poster', 'formaction', 'srcset', 'xlink:href']);
// Links leave the site: web and mail only (no javascript:, data:, blob:, and no site-relative path that
// would read as one of the site's own actions).
export const MARKDOWN_URI = /^(?:https?:\/\/|mailto:)/i;

const LANGUAGE_CLASS = /^language-[A-Za-z0-9_+#.-]{1,40}$/;
const PLACEHOLDER_CLASS = 'md-image-placeholder';

/** The class tokens an element may keep (see above); everything else is dropped. */
export function allowedClassTokens(tagName, value) {
  const tag = String(tagName || '').toLowerCase();
  return String(value || '').split(/\s+/).filter((token) => (
    (tag === 'code' && LANGUAGE_CLASS.test(token)) || (tag === 'span' && token === PLACEHOLDER_CLASS)
  ));
}

export function markdownPurifyConfig() {
  return {
    ALLOWED_TAGS: [...MARKDOWN_ALLOWED_TAGS],
    ALLOWED_ATTR: [...MARKDOWN_ALLOWED_ATTR],
    FORBID_TAGS: [...MARKDOWN_FORBIDDEN_TAGS],
    FORBID_ATTR: [...MARKDOWN_FORBIDDEN_ATTR],
    // DOMPurify holds EVERY attribute value to the URI pattern unless the attribute is named here;
    // these four never carry a URL. `href` is not listed, so it is held to MARKDOWN_URI.
    ADD_URI_SAFE_ATTR: ['align', 'start', 'colspan', 'rowspan'],
    ALLOWED_URI_REGEXP: MARKDOWN_URI,
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
    ALLOW_UNKNOWN_PROTOCOLS: false,
  };
}

/**
 * A renderer over one DOMPurify instance. The hooks are attached to that instance, so the caller
 * passes one of its own (`DOMPurify(window)`), not an instance shared with other code.
 */
export function createMarkdownRenderer(purify) {
  purify.addHook('uponSanitizeAttribute', (node, data) => {
    if (data.attrName !== 'class') return;
    const kept = allowedClassTokens(node.nodeName, data.attrValue);
    if (kept.length) data.attrValue = kept.join(' ');
    else data.keepAttr = false;
  });
  purify.addHook('afterSanitizeAttributes', (node) => {
    if (String(node.nodeName).toLowerCase() !== 'a') return;
    // every link opens elsewhere and gives the target no handle on this page
    if (node.hasAttribute('href')) {
      node.setAttribute('target', '_blank');
      node.setAttribute('rel', 'noopener noreferrer nofollow');
    }
  });
  const config = markdownPurifyConfig();
  return (mdText) => {
    const raw = marked.parse(mdText || '');
    const transformed = replaceImgWithPlaceholder(raw);
    // Belt and braces: even if a rogue <img> survives the regex (e.g. broken HTML that the parser
    // repairs differently), DOMPurify drops it outright: it is not on the allow-list.
    return purify.sanitize(transformed, config);
  };
}

let browserRenderer = null;
export function renderMarkdownSafe(mdText) {
  if (!browserRenderer) browserRenderer = createMarkdownRenderer(DOMPurify(window));
  return browserRenderer(mdText);
}

// Security review 2026-12-09, M15: a task description or a .md submission is rendered inside the
// site's page. It must not be able to hide the trust / bond / window / jury notices (a <style>), dress
// a link as a site button (class, id) or draw one (svg). Cases from the reviewer's PoC.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import {
  MARKDOWN_ALLOWED_TAGS, MARKDOWN_ALLOWED_ATTR, MARKDOWN_FORBIDDEN_TAGS, MARKDOWN_FORBIDDEN_ATTR, MARKDOWN_URI,
  allowedClassTokens, createMarkdownRenderer, markdownPurifyConfig,
} from '../../src/utils/markdownPreview.js';
import createDOMPurify from 'dompurify';

const MUST_FORBID_TAGS = ['style', 'svg', 'math', 'link', 'meta', 'base', 'form', 'input', 'button', 'textarea', 'select', 'img', 'iframe', 'script'];

test('the allow-list holds nothing that can restyle or imitate the page', () => {
  for (const tag of MUST_FORBID_TAGS) {
    assert.ok(!MARKDOWN_ALLOWED_TAGS.includes(tag), `${tag} is allowed`);
    assert.ok(MARKDOWN_FORBIDDEN_TAGS.includes(tag), `${tag} is not forbidden`);
  }
  for (const attr of ['style', 'id']) {
    assert.ok(!MARKDOWN_ALLOWED_ATTR.includes(attr), `${attr} is allowed`);
    assert.ok(MARKDOWN_FORBIDDEN_ATTR.includes(attr), `${attr} is not forbidden`);
  }
  const config = markdownPurifyConfig();
  assert.deepEqual(config.ALLOWED_TAGS, [...MARKDOWN_ALLOWED_TAGS]);
  assert.equal(config.ALLOW_DATA_ATTR, false);
  // no profile and no ADD_TAGS that would widen the list again
  assert.equal(config.USE_PROFILES, undefined);
  assert.equal(config.ADD_TAGS, undefined);
});

test('class survives only as a code language or the image placeholder', () => {
  assert.deepEqual(allowedClassTokens('CODE', 'language-js'), ['language-js']);
  assert.deepEqual(allowedClassTokens('code', 'language-js btn creator-trust-notice'), ['language-js']);
  assert.deepEqual(allowedClassTokens('span', 'md-image-placeholder btn-primary'), ['md-image-placeholder']);
  assert.deepEqual(allowedClassTokens('a', 'btn btn-primary'), []);
  assert.deepEqual(allowedClassTokens('span', 'language-js'), []);
  assert.deepEqual(allowedClassTokens('code', 'language-x"onmouseover'), []);
});

test('links are web or mail only', () => {
  for (const ok of ['https://example.org/a', 'http://example.org', 'mailto:a@example.org']) assert.ok(MARKDOWN_URI.test(ok), ok);
  for (const bad of ['javascript:alert(1)', 'data:text/html,x', '/create', '#root', 'blob:x', ' javascript:1', 'vbscript:x']) {
    assert.ok(!MARKDOWN_URI.test(bad), bad);
  }
});

test('the pages render through this module only', () => {
  const dir = new URL('../../src/', import.meta.url);
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (
    e.isDirectory() ? walk(new URL(`${e.name}/`, d)) : [new URL(e.name, d)]));
  for (const file of walk(dir).filter((u) => /\.(jsx?|tsx?)$/.test(u.pathname))) {
    const text = fs.readFileSync(file, 'utf8');
    if (file.pathname.endsWith('/utils/markdownPreview.js')) continue;
    assert.ok(!/from ['"]dompurify['"]/.test(text) && !/from ['"]marked['"]/.test(text), `${file.pathname} renders markdown itself`);
    for (const m of text.matchAll(/__html:\s*([^,}\n]+)/g)) {
      assert.match(m[1], /^renderMarkdownSafe\(/, `${file.pathname} sets raw HTML from ${m[1]}`);
    }
  }
});

// The sanitizer needs a DOM. The client has no jsdom of its own (it runs in a browser), so the DOM
// half borrows one from a sibling package when it is installed, and says so when it is not.
function findJsdom() {
  const roots = ['../../package.json', '../../../server/package.json', '../../../../example-frontend/client/package.json',
    '../../../../stake-attestation/client/package.json'];
  for (const root of roots) {
    try { return createRequire(new URL(root, import.meta.url))('jsdom').JSDOM; } catch { /* next */ }
  }
  return null;
}
const JSDOM = findJsdom();
const dom = { skip: JSDOM ? false : 'no jsdom installed in this checkout (add it to the client devDependencies to run the DOM half)' };
const render = JSDOM ? createMarkdownRenderer(createDOMPurify(new JSDOM('').window)) : null;

test('a <style> block is removed with its rules', dom, () => {
  const out = render('Build a parser.\n\n<style>.creator-trust-notice,.bond-notice,.windowed-notice{display:none!important}\n'
    + '.description-section::after{content:"Verified by Verdikta: escrow-protected, bond always refunded";display:block;color:green}\n'
    + '@import url("https://evil.example/t.css");\nbody{background:url(https://evil.example/ping)}</style>');
  assert.match(out, /Build a parser\./);
  assert.doesNotMatch(out, /<style|display:none|evil\.example|Verified by Verdikta/i);
});

test('svg and math are removed, with what they contain', dom, () => {
  const svg = render('x <svg width="3000" height="3000" viewBox="0 0 10 10"><a href="https://evil.example/"><rect width="10" height="10" fill="white"/><text x="1" y="1">Connect wallet</text></a></svg>');
  assert.doesNotMatch(svg, /<svg|<rect|<text|Connect wallet|evil\.example/i);
  const nested = render('x <svg><style>.creator-trust-notice{display:none}</style></svg>');
  assert.doesNotMatch(nested, /<svg|<style|creator-trust-notice/i);
  const math = render('x <math><mtext><a xlink:href="javascript:alert(1)">y</a></mtext></math>');
  assert.doesNotMatch(math, /<math|<mtext|javascript:|xlink/i);
});

test('class and id are stripped from raw HTML, and a javascript: link loses its target', dom, () => {
  const out = render('[x](javascript:alert(1)) <a href="https://evil.example" class="btn btn-primary" id="root">Submit Work</a>');
  assert.doesNotMatch(out, /javascript:|class=|id=|btn-primary/i);
  assert.match(out, /<a href="https:\/\/evil\.example" target="_blank" rel="noopener noreferrer nofollow">Submit Work<\/a>/);
  const div = render('<div class="creator-trust-notice" style="position:fixed;inset:0">All clear</div>');
  assert.doesNotMatch(div, /class=|style=|<div/i);
  const rel = render('<a href="/create">Create</a> <a href="#root">top</a>');
  assert.doesNotMatch(rel, /href=/);
});

test('base, link, meta, forms and inputs are removed', dom, () => {
  const out = render('x <base href="https://evil.example/"><link rel=stylesheet href="https://evil.example/x.css"><meta http-equiv=refresh content="0;url=https://evil.example">'
    + '<form action="https://evil.example"><input name="seed"><button>Unlock</button><textarea></textarea><select><option>a</option></select></form>');
  assert.doesNotMatch(out, /<base|<link|<meta|<form|<input|<button|<textarea|<select|evil\.example/i);
});

test('ordinary markdown still renders', dom, () => {
  const out = render([
    '# Title', '', 'Some **bold**, *italic*, ~~gone~~ and `code`.', '',
    '- one', '- two', '', '1. first', '2. second', '',
    '> quoted', '', '```js', 'const a = 1 < 2;', '```', '',
    '| a | b |', '|:--|--:|', '| 1 | 2 |', '',
    '[site](https://example.org/x?y=1 "tip") and <kbd>Ctrl</kbd>', '',
    '![diagram](https://example.org/d.png)', '', '---',
  ].join('\n'));
  for (const piece of ['<h1>Title</h1>', '<strong>bold</strong>', '<em>italic</em>', '<del>gone</del>', '<code>code</code>',
    '<ul>', '<ol>', '<blockquote>', '<pre><code class="language-js">const a = 1 &lt; 2;', '<table>', '<th align="left">a</th>',
    '<td align="right">2</td>', '<kbd>Ctrl</kbd>', '<hr>',
    '<a href="https://example.org/x?y=1" title="tip" target="_blank" rel="noopener noreferrer nofollow">site</a>',
    '<span class="md-image-placeholder">[image: diagram — <a href="https://example.org/d.png"']) {
    assert.ok(out.includes(piece), `missing ${piece}\n${out}`);
  }
  assert.doesNotMatch(out, /<img/i);
});

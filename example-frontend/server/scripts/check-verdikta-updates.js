#!/usr/bin/env node

/**
 * Reports whether the installed @verdikta/common is the one package.json pins. It REPORTS ONLY: it never
 * installs, updates or writes anything.
 *
 * Until the review of 2026-12-09 this script ran as `prestart` and, when the registry's `latest` was newer than
 * the pin, ran `npm install @verdikta/common@latest`: every start of the server replaced the exact, lockfile-held
 * version with whatever the registry served at that moment, and rewrote package.json and the lockfile. A release
 * published by mistake, or by someone holding the publish token, reached this server on its next restart. The
 * version is now changed by a person, in a commit: edit the pin, run `npm ci`, review the lockfile diff.
 *
 * Without arguments nothing leaves this machine. `--latest` also asks the registry which versions exist, to tell
 * you an update is there; it still installs nothing.
 */

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const PACKAGE_NAME = '@verdikta/common';
const SERVER_DIR = path.join(__dirname, '..');

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** @returns {{pinned: string|null, installed: string|null, exact: boolean, ok: boolean, lines: string[]}} */
function report(serverDir = SERVER_DIR) {
  const pkg = readJson(path.join(serverDir, 'package.json'));
  const pinned = pkg?.dependencies?.[PACKAGE_NAME] ?? null;
  const installed = readJson(path.join(serverDir, 'node_modules', ...PACKAGE_NAME.split('/'), 'package.json'))?.version ?? null;
  const exact = typeof pinned === 'string' && /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(pinned);
  const lines = [`package.json pins ${PACKAGE_NAME} at ${pinned ?? '(nothing)'}; installed: ${installed ?? '(not installed)'}`];
  if (!exact) lines.push(`WARNING: the pin is not one exact version. Pin ${PACKAGE_NAME} to an exact version.`);
  if (installed === null) lines.push('WARNING: not installed. Run `npm ci` (it installs what the lockfile holds).');
  else if (exact && installed !== pinned) lines.push('WARNING: the installed version is not the pinned one. Run `npm ci` to restore the lockfile\'s version. Nothing was changed.');
  return { pinned, installed, exact, ok: exact && installed === pinned, lines };
}

/** Asks the registry for the dist-tags. Read-only; a failure is reported and ignored. */
function registryTags() {
  try {
    const out = execFileSync('npm', ['view', PACKAGE_NAME, 'dist-tags', '--json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 20000 });
    return JSON.parse(out);
  } catch {
    return null;
  }
}

function main(argv = process.argv.slice(2), log = (m) => console.log(`[VERDIKTA VERSION CHECK] ${m}`)) {
  const r = report();
  r.lines.forEach((l) => log(l));
  if (argv.includes('--latest')) {
    const tags = registryTags();
    if (!tags) log('The registry could not be asked. Nothing was changed.');
    else log(`Registry dist-tags: ${Object.entries(tags).map(([k, v]) => `${k}=${String(v).replace(/[^0-9A-Za-z.+-]/g, '')}`).join(', ')}. To move to one: edit the pin in package.json, run npm install for that exact version, review the lockfile diff and commit it. This script installs nothing.`);
  }
  return r;
}

if (require.main === module) {
  // never fails a start: it is a report
  main();
}

module.exports = { PACKAGE_NAME, main, report };

// The attestation app is a separate site (design §20 decision 18): its changes stay in
// stake-attestation/ and its own workflow, and the bounty program's escrow is never modified.
// A change that needs another path adds it to ALLOWED_OUTSIDE in the same PR, where review sees it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

import { REPO_ROOT } from './helpers.js';

// The reusable builder workflow (P3b) lives beside it: GitHub runs a called workflow only from .github/workflows.
// The repository's own proof file (P25) is at its root, where a listing of the repository looks for it.
// Buyer skills' runner pin to ubuntu-24.04 (P28) goes to main too: ubuntu-latest is 26.04, where the bounty client's locked Playwright can't install Chromium.
// The contracts' Foundry build (P48) is read from the repository's root, where a stake listing runs forge: foundry.toml,
// its workflow, and the line-ending rules for its paths in .gitattributes (foundry.test.js holds what each may say).
const ALLOWED_OUTSIDE = ['.github/workflows/stake-attestation.yml', '.github/workflows/stake-attestation-builder.yml', '.github/workflows/stake-attestation-builder-sign.yml', '.verdikta/stake-control.json', '.github/workflows/buyer-skills.yml', 'foundry.toml', '.gitattributes', '.github/workflows/stake-attestation-foundry.yml'];
const UNTOUCHABLE = ['example-bounty-program/onchain/contracts/BountyEscrow.sol'];

function git(...args) {
  return execFileSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function resolves(ref) {
  try {
    git('rev-parse', '--verify', '--quiet', `${ref}^{commit}`);
    return true;
  } catch {
    return false;
  }
}

// SA_BASE_REF overrides; in a pull request CI uses the PR's base; locally the integration branch.
function baseRef() {
  const candidates = [
    process.env.SA_BASE_REF,
    process.env.GITHUB_BASE_REF && `origin/${process.env.GITHUB_BASE_REF}`,
    'origin/claude/stake-attestation',
    'origin/main',
  ].filter(Boolean);
  const ref = candidates.find(resolves);
  assert.ok(ref, `none of ${candidates.join(', ')} resolves; fetch the base branch or set SA_BASE_REF`);
  return ref;
}

function changedPaths() {
  const base = git('merge-base', baseRef(), 'HEAD');
  const committed = git('diff', '--name-only', base).split('\n');
  const untracked = git('ls-files', '--others', '--exclude-standard').split('\n');
  return [...new Set([...committed, ...untracked].filter(Boolean))];
}

test('changes stay inside stake-attestation/ and its workflow', () => {
  const outside = changedPaths().filter(
    (p) => !p.startsWith('stake-attestation/') && !ALLOWED_OUTSIDE.includes(p)
  );
  assert.deepEqual(outside, []);
});

test('BountyEscrow is untouched', () => {
  const touched = changedPaths().filter((p) => UNTOUCHABLE.includes(p));
  assert.deepEqual(touched, []);
});

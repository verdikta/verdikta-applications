// A maker's side of a test (node P50): a listing folder with a key the tool made and a draft that names it, the
// maker's wallet (the world's `maker`, a key of Hardhat's test mnemonic) and the library on the world's chain.
import fs from 'node:fs';
import path from 'node:path';
import { ethers } from 'ethers';

import { createMaker } from '../../src/index.js';
import { freshCommit, specFor, tmpDir } from './world.js';

export const STATE_DIR = '.verdikta-listing';
export const KEY_FILE = 'disclosure-key.txt';
const MAKER_INDEX = 1;

export const stateFile = (dir, name = 'state.json') => path.join(dir, STATE_DIR, name);
export const readState = (dir, name = 'state.json') => JSON.parse(fs.readFileSync(stateFile(dir, name), 'utf8'));
export const readDraft = (dir, name = 'code_review.json') => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
export const writeDraft = (dir, value, name = 'code_review.json') => fs.writeFileSync(path.join(dir, name), `${JSON.stringify(value, null, 2)}\n`);
/** The private half, read from its own file: what no other file and no output may hold. */
export const identityIn = (dir) => /^AGE-SECRET-KEY-1[0-9A-Z]+$/m.exec(fs.readFileSync(stateFile(dir, KEY_FILE), 'utf8'))[0];
/** Every file the tool keeps in the folder but the key's own, as one text. */
export const otherFiles = (dir) => fs.readdirSync(path.join(dir, STATE_DIR)).filter((f) => f !== KEY_FILE).map((f) => fs.readFileSync(stateFile(dir, f), 'utf8')).join('\n');

/** A draft as a maker writes it: no image and no limits, which the builder measures; the windows common defaults are left out. */
export function draftFor(recipient, { stake = {}, ...over } = {}) {
  const { env: _env, limits: _limits, ...rest } = specFor({ baseCommit: freshCommit(), recipient, stake, ...over });
  return { ...rest, env: { from: 'foundry' } };
}

export const KNOWN_ISSUES = Object.freeze([{ id: `sha256:${'5a'.repeat(32)}`, title: 'Owner can pause deposits', class: 'MEDIUM', paths: ['src/Vault.sol'], description: 'The owner may pause deposits at any time; withdrawals stay open.' }]);

export const makerWallet = (w) => new ethers.Wallet(w.keyOf(MAKER_INDEX), w.provider);

/** The wallet as the library uses it, with everything it is asked to sign recorded. */
export function recordingSigner(w) {
  const wallet = makerWallet(w);
  const signed = { messages: [], transactions: [] };
  return {
    signed,
    getAddress: () => wallet.getAddress(),
    signMessage: (m) => { signed.messages.push(m); return wallet.signMessage(m); },
    signTransaction: (tx) => { signed.transactions.push(tx); return wallet.signTransaction(tx); },
  };
}

/** The library on this world's chain; `api` is the site (helpers/listingApi.js). `options` override anything. */
export function makerOf(w, api = null, options = {}) {
  return createMaker({ provider: w.provider, signer: makerWallet(w), contract: w.address, site: api?.url, pollMs: 1, onNotice: () => {}, ...options });
}

/** A listing folder: the key made by `maker keygen`, and a draft that names it. */
export async function makeListingDir(w, { draft = {}, knownIssues = null, allowlist = null, deploymentProof = null } = {}) {
  const dir = tmpDir('sa-listing-');
  const { recipient } = await makerOf(w).keygen({ listingDir: dir });
  writeDraft(dir, draftFor(recipient, knownIssues ? { ...draft, stake: { knownIssues: 'known_issues.json', ...draft.stake } } : draft));
  if (knownIssues) writeDraft(dir, knownIssues, 'known_issues.json');
  if (allowlist) writeDraft(dir, allowlist, 'allowlist.json');
  if (deploymentProof) writeDraft(dir, deploymentProof, 'deployment_proof.json');
  return dir;
}

/** An onStep that stops the run at `step` by throwing: what was saved before it is on disk, and nothing after it runs. */
export const stopAt = (step, seen = []) => (s) => {
  seen.push(s);
  if (s === step) throw new Error('stop');
};

/** The CLI's environment for a maker's run: the maker's key and the site, over the world's. */
export const makerEnv = (w, api) => ({ VERDIKTA_WALLET_KEY: w.keyOf(MAKER_INDEX), VERDIKTA_SITE_URL: api.url });

/**
 * A provider of the world's chain whose finalized block the test sets (node P51; maker.open.test.js has its own):
 * `ctl.number` (a block number; null: the newest) and `ctl.down`, a node that does not serve it. `ctl.freeze()` puts it
 * at the newest block now. Everything else is the chain's.
 */
export function finality(w) {
  const ctl = { number: null, down: false };
  const request = async (call) => {
    if (call.method === 'eth_getBlockByNumber' && ['finalized', 'safe'].includes(call.params?.[0])) {
      if (ctl.down) throw Object.assign(new Error('unknown block tag finalized'), { code: -32602 });
      const n = ctl.number ?? Number(await w.rpc('eth_blockNumber', []));
      return w.hre.network.provider.request({ method: 'eth_getBlockByNumber', params: [`0x${n.toString(16)}`, call.params[1]] });
    }
    return w.hre.network.provider.request(call);
  };
  const provider = new ethers.BrowserProvider({ request }, 31337, { cacheTimeout: -1, staticNetwork: true });
  ctl.freeze = async () => { ctl.number = Number(await w.rpc('eth_blockNumber', [])); };
  return { provider, ctl };
}

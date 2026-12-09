/**
 * The bot registry: who holds an X-Bot-API-Key.
 *
 * Keys are stored as SHA-256 hashes (`apiKeyHash`), never in the clear: a key is 192 random
 * bits, so a plain hash cannot be reversed or guessed, and a copy of the file (a backup, a
 * mis-set permission, a path traversal elsewhere) no longer hands out every bot's key (review
 * 2026-12-09). The file is written with mode 0600.
 *
 * One file per network, data/<network>/bots.json. The mainnet and testnet processes used to share
 * data/bots.json, each rewriting the whole file on every registration, so one could overwrite the
 * other's new bot.
 *
 * Migration, so that every key issued before this keeps working: a registry holding plaintext
 * `apiKey` values is read as if they were hashed (lookups hash the presented key either way), and
 * migrate(), which the server calls at start and before every write, (1) creates this network's
 * file from the shared legacy file when it has none, and (2) rewrites the legacy file in place with
 * hashes, so no plaintext stays on disk while the other network's process has yet to migrate (it
 * reads the hashed legacy file the same way). Bots registered after the split belong to the
 * network they registered on.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const logger = require('./logger');

function hashKey(apiKey) {
  return crypto.createHash('sha256').update(String(apiKey), 'utf8').digest('hex');
}

/** A bot record as it is stored: `apiKeyHash`, no `apiKey`. */
function hashed(bot) {
  if (!bot || typeof bot !== 'object') return bot;
  if (typeof bot.apiKey !== 'string') return bot;
  const { apiKey, ...rest } = bot;
  return { ...rest, apiKeyHash: rest.apiKeyHash || hashKey(apiKey) };
}

function createBotRegistry({ file, legacyFile = null } = {}) {
  let cache = { source: null, mtimeMs: -1, size: -1, registry: { bots: [] }, byHash: new Map() };

  const readRaw = (p) => {
    if (!p || !fs.existsSync(p)) return null;
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
    return { ...parsed, bots: Array.isArray(parsed && parsed.bots) ? parsed.bots : [] };
  };
  const hasPlaintext = (raw) => !!raw && raw.bots.some((b) => b && typeof b.apiKey === 'string');
  const write = (p, registry) => {
    const dir = path.dirname(p);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    // Atomic: a crash mid-write used to leave a truncated file, which reads as an empty registry,
    // and the next registration then overwrote every bot's key.
    const tmp = `${p}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ ...registry, bots: registry.bots.map(hashed) }, null, 2), { mode: 0o600 });
    try { fs.chmodSync(tmp, 0o600); } catch { /* a filesystem without modes */ }
    fs.renameSync(tmp, p);
    cache.mtimeMs = -1;
  };
  /** Which file holds the registry now: this network's, else the shared legacy one, else none. */
  const sourceFile = () => (fs.existsSync(file) ? file : (legacyFile && fs.existsSync(legacyFile) ? legacyFile : null));

  /** The registry (`{ bots: [...] }`, every record hashed), parsed once per file change. */
  function load() {
    try {
      const source = sourceFile();
      if (!source) return { bots: [] };
      let st = null;
      try { st = fs.statSync(source); } catch { /* no stat: parse every time */ }
      if (!st || source !== cache.source || st.mtimeMs !== cache.mtimeMs || st.size !== cache.size) {
        const raw = readRaw(source);
        const registry = { ...raw, bots: raw.bots.map(hashed) };
        const byHash = new Map();
        for (const b of registry.bots) if (b && typeof b.apiKeyHash === 'string') byHash.set(b.apiKeyHash, b);
        cache = { source, mtimeMs: st ? st.mtimeMs : -1, size: st ? st.size : -1, registry, byHash };
      }
      return cache.registry;
    } catch (e) {
      logger.error('Failed to load bots registry', e);
      return { bots: [] };
    }
  }

  /** The bot holding this key, or null. */
  function findByKey(apiKey) {
    if (typeof apiKey !== 'string' || !apiKey || apiKey.length > 200) return null;
    load();
    return cache.byHash.get(hashKey(apiKey)) || null;
  }

  /** Write the registry to this network's file (hashes only, mode 0600). */
  function save(registry) {
    write(file, registry);
  }

  /**
   * Bring the files to the current form (see the file comment). Safe to call any number of times
   * and from both networks' processes. Returns what it did.
   */
  function migrate() {
    const done = { createdFromLegacy: false, hashedFile: false, hashedLegacy: false };
    try {
      if (!fs.existsSync(file) && legacyFile && fs.existsSync(legacyFile)) {
        write(file, readRaw(legacyFile));
        done.createdFromLegacy = true;
      } else if (hasPlaintext(readRaw(file))) {
        write(file, readRaw(file));
        done.hashedFile = true;
      }
      if (legacyFile && fs.existsSync(legacyFile)) {
        if (hasPlaintext(readRaw(legacyFile))) {
          write(legacyFile, readRaw(legacyFile));
          done.hashedLegacy = true;
        } else {
          try { fs.chmodSync(legacyFile, 0o600); } catch { /* ignore */ }
        }
      }
      if (fs.existsSync(file)) { try { fs.chmodSync(file, 0o600); } catch { /* ignore */ } }
      if (done.createdFromLegacy || done.hashedFile || done.hashedLegacy) {
        logger.info('[bots] registry migrated: API keys are stored as hashes', { file, ...done });
      }
    } catch (e) {
      logger.error('[bots] registry migration failed (keys still work; plaintext may remain on disk)', { file, error: e.message });
    }
    return done;
  }

  return { load, findByKey, save, migrate, file, legacyFile };
}

let defaultRegistry = null;
/** The server's registry: data/<network>/bots.json, migrating from the shared data/bots.json. */
function getBotRegistry() {
  if (!defaultRegistry) {
    const { config } = require('../config');
    const network = config.network || 'base-sepolia';
    defaultRegistry = createBotRegistry({
      file: path.join(__dirname, '..', 'data', network, 'bots.json'),
      legacyFile: path.join(__dirname, '..', 'data', 'bots.json'),
    });
  }
  return defaultRegistry;
}

module.exports = { createBotRegistry, getBotRegistry, hashKey };

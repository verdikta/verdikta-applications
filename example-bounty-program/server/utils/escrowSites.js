/**
 * The other BountyEscrow deployments of this network, and the site that serves each.
 *
 * A BountyEscrow's aggregator is immutable, so a new aggregator means a new BountyEscrow beside
 * the old one, and bounty ids start at 0 again on it. This site serves ONE escrow: its ids are
 * that escrow's on-chain ids, and its data, sync and keeper are that escrow's alone. Every other
 * escrow has a site of its own (its own server process, data directory and client build, the way
 * ops/test-sites runs a second deployment), so ids are never mixed and each escrow keeps the
 * code that matches its ABI. What this module adds is the list that joins them: the site names
 * the others (GET /api/escrows), the website offers them in its footer's contract menu, and the
 * scripts use the list to find the API that belongs to an escrow.
 *
 * BOUNTY_ESCROW_OTHERS_<NETWORK> holds the list: entries separated by ";" or a line break, each
 *
 *   <escrow address>|<site URL>|<label>|current
 *
 * The label and the word "current" are optional. "current" marks the escrow that takes new
 * bounties, which a retired site (BOUNTY_ESCROW_RETIRED_<NETWORK>=true) sends its creators to.
 */

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const LABEL_MAX = 80;

function cleanLabel(text) {
  // One line of plain text: it is shown in the site's menu and in script output.
  return String(text || '').replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, LABEL_MAX);
}

/** A site URL as an origin plus an optional path, without a trailing slash; null when not usable. */
function cleanSiteUrl(text) {
  let url;
  try { url = new URL(String(text || '').trim()); } catch { return null; }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.username || url.password || url.search || url.hash) return null;
  return (url.origin + url.pathname).replace(/\/+$/, '');
}

/**
 * Parse BOUNTY_ESCROW_OTHERS_*. An entry that cannot be used is left out and named in `problems`
 * (the server logs them at start): a wrong entry must not stop the site that serves this escrow.
 *
 * @param {string} text  the variable's value
 * @param {string} [own] this site's escrow address, which is never one of the others
 * @returns {{ entries: Array<{address: string, siteUrl: string, label: string, current: boolean}>, problems: string[] }}
 */
function parseOtherEscrows(text, own = '') {
  const entries = [];
  const problems = [];
  const seen = new Set();
  const ownLc = String(own || '').toLowerCase();
  for (const raw of String(text || '').split(/[;\n]/)) {
    const item = raw.trim();
    if (!item) continue;
    const parts = item.split('|').map((p) => p.trim());
    const [address, site] = parts;
    if (!ADDRESS.test(address || '')) { problems.push(`"${item}": the first field is not an address`); continue; }
    const lc = address.toLowerCase();
    if (lc === ownLc) { problems.push(`${address}: this is the escrow this site serves`); continue; }
    if (seen.has(lc)) { problems.push(`${address}: listed twice`); continue; }
    const siteUrl = cleanSiteUrl(site);
    if (!siteUrl) { problems.push(`${address}: "${site || ''}" is not an http(s) site URL`); continue; }
    if (parts.length > 4) { problems.push(`${address}: more than four fields`); continue; }
    let label = parts[2] || '';
    let current = false;
    if (parts.length === 4) {
      if (parts[3].toLowerCase() !== 'current') { problems.push(`${address}: the fourth field can only be "current"`); continue; }
      current = true;
    } else if (parts.length === 3 && label.toLowerCase() === 'current') {
      // <address>|<site>|current, with no label
      label = '';
      current = true;
    }
    seen.add(lc);
    entries.push({ address, siteUrl, label: cleanLabel(label), current });
  }
  const marked = entries.filter((e) => e.current);
  if (marked.length > 1) {
    problems.push(`"current" is on ${marked.length} entries: only the first keeps it (${marked[0].address})`);
    for (const e of marked.slice(1)) e.current = false;
  }
  return { entries, problems };
}

/**
 * What GET /api/escrows answers: this site's escrow and the others it names.
 *
 * @param {object} config        the server's config
 * @param {string|null} aggregator this escrow's aggregator when the server has read it
 */
function escrowDirectory(config, aggregator = null) {
  const others = (config.otherEscrows || []).map((e) => ({ ...e }));
  const current = others.find((e) => e.current) || null;
  return {
    network: config.network || null,
    chainId: config.chainId || null,
    escrow: {
      address: config.bountyEscrowAddress || null,
      siteUrl: config.publicSiteUrl || null,
      aggregator: aggregator || null,
      deploymentBlock: config.deploymentBlock || null,
      // true: this escrow's bounties and submissions run to their end here, and new bounties
      // are created on the current escrow's site.
      retired: Boolean(config.escrowRetired),
      // on a site that is not retired, this escrow is the one that takes new bounties
      current: !config.escrowRetired
    },
    others,
    createAt: config.escrowRetired ? (current ? { address: current.address, siteUrl: current.siteUrl } : null) : null
  };
}

module.exports = { parseOtherEscrows, escrowDirectory, cleanSiteUrl, cleanLabel };

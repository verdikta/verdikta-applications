/**
 * Scripts that use the site's API and the chain together (createBounties, createAIBounty,
 * submitToBounties, claimResults) must do both for the SAME BountyEscrow. A network can have
 * more than one escrow, each with its own site and its own bounty ids (utils/escrowSites.js):
 * a bounty id read from one site and sent to another escrow is another bounty, and a job made
 * at one site with its bounty created on another escrow leaves that site's ids out of step.
 *
 *   --escrow <address>   (or BOUNTY_ESCROW=<address>)
 *       the escrow to work on, in place of BOUNTY_ESCROW_ADDRESS_<NETWORK> from .env.
 *       API_URL must be the site that serves it, and BOT_API_KEY a key of that site.
 *
 * With or without the option, confirmEscrowSite asks the API which escrow it serves
 * (GET /api/escrows) and stops the script when it is not the one the script will send to.
 */

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/**
 * Take `--escrow <address>` out of argv (so each script's own option parser never sees it) and
 * return the address; without the option, BOUNTY_ESCROW from the environment; else null.
 */
function takeEscrowOption(argv = process.argv, env = process.env) {
  let value = null;
  for (let i = 2; i < argv.length; i++) {
    let found = null;
    let width = 0;
    if (argv[i] === '--escrow') { found = argv[i + 1] ?? ''; width = 2; }
    else if (argv[i].startsWith('--escrow=')) { found = argv[i].slice('--escrow='.length); width = 1; }
    if (found === null) continue;
    argv.splice(i, width);
    i -= 1;
    value = found;
  }
  if (value === null) value = env.BOUNTY_ESCROW || null;
  if (value === null) return null;
  if (!ADDRESS.test(value)) throw new Error(`--escrow / BOUNTY_ESCROW must be an address (0x and 40 hex digits), got "${value}"`);
  return value;
}

/**
 * Stop unless the API at config.apiUrl serves config.contractAddress.
 *
 * @param {{apiUrl: string, contractAddress: string}} config
 * @param {object} [opts]
 * @param {boolean} [opts.creating]  the script creates bounties: a retired escrow refuses
 * @param {Function} [opts.fetchImpl]
 * @param {Function} [opts.log]
 * @returns {Promise<object|null>} the site's directory, or null when the server has none
 */
async function confirmEscrowSite(config, { creating = false, fetchImpl = fetch, log = console.log } = {}) {
  const wanted = String(config.contractAddress || '');
  if (!ADDRESS.test(wanted)) throw new Error('No BountyEscrow address: set BOUNTY_ESCROW_ADDRESS_<NETWORK> in .env or pass --escrow <address>');
  const url = `${String(config.apiUrl).replace(/\/+$/, '')}/api/escrows`;
  let res;
  try {
    res = await fetchImpl(url, { signal: AbortSignal.timeout(15000) });
  } catch (err) {
    throw new Error(`Could not ask ${url} which escrow that site serves (${err.message}). Is API_URL right and the server up?`);
  }
  if (res.status === 404) {
    // A server from before this route serves exactly one escrow and cannot say which.
    log(`Note: ${url} does not exist (an older server), so the escrow it serves was not checked.`);
    return null;
  }
  if (!res.ok) throw new Error(`${url} answered ${res.status}: cannot tell which escrow that site serves`);
  const directory = await res.json();
  const served = String(directory?.escrow?.address || '');
  if (!ADDRESS.test(served)) throw new Error(`${url} names no escrow: cannot tell which escrow that site serves`);
  if (served.toLowerCase() !== wanted.toLowerCase()) {
    const other = (directory.others || []).find((e) => String(e.address || '').toLowerCase() === wanted.toLowerCase());
    throw new Error(
      `The site at ${config.apiUrl} serves escrow ${served}, but this script would send to ${wanted}. `
      + 'Bounty ids are per escrow, so nothing was sent. '
      + (other
        ? `Escrow ${wanted} is served at ${other.siteUrl}: set API_URL to that site's API and BOT_API_KEY to a key of that site.`
        : `Pass --escrow ${served} to work on the site's escrow, or set API_URL to the site that serves ${wanted}.`));
  }
  if (creating && directory.escrow.retired) {
    const at = directory.createAt;
    throw new Error(
      `Escrow ${served} is retired on its site and takes no new bounties there.`
      + (at ? ` Create on the current escrow ${at.address}, served at ${at.siteUrl}.` : ' GET /api/escrows on that site lists the others.'));
  }
  return directory;
}

module.exports = { takeEscrowOption, confirmEscrowSite };

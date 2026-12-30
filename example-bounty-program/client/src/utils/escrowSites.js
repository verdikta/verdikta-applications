// More than one BountyEscrow on a network. One site serves one escrow (a new aggregator means a
// new escrow, whose bounty ids start at 0 again), and GET /api/escrows names the others with
// their sites. These helpers turn that answer into the footer's contract menu. Pure: no DOM, no
// network (tests/unit/escrowSites.test.js).

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/** An http(s) URL without credentials, or null: the menu navigates to it. */
export function safeSiteUrl(url) {
  let u;
  try { u = new URL(String(url || '')); } catch { return null; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  if (u.username || u.password) return null;
  return u.href.replace(/\/+$/, '');
}

export function shortAddress(address) {
  const a = String(address || '');
  return ADDRESS.test(a) ? `${a.slice(0, 6)}…${a.slice(-4)}` : a;
}

/**
 * The menu's entries: this site's escrow first, then the others the server names.
 * Entries with a wrong address or site URL are left out.
 *
 * @param {object|null} directory  GET /api/escrows
 * @param {string} ownAddress      the escrow this client build was made for
 * @returns {Array<{address: string, siteUrl: string|null, here: boolean, text: string}>}
 */
export function escrowMenu(directory, ownAddress) {
  const own = String(directory?.escrow?.address || ownAddress || '');
  const retired = Boolean(directory?.escrow?.retired);
  const entries = [];
  if (ADDRESS.test(own)) {
    entries.push({
      address: own,
      siteUrl: null,
      here: true,
      text: `${shortAddress(own)} · this site${retired ? ' (earlier contract)' : ' (current)'}`
    });
  }
  const seen = new Set([own.toLowerCase()]);
  for (const e of Array.isArray(directory?.others) ? directory.others : []) {
    const address = String(e?.address || '');
    const siteUrl = safeSiteUrl(e?.siteUrl);
    if (!ADDRESS.test(address) || !siteUrl || seen.has(address.toLowerCase())) continue;
    seen.add(address.toLowerCase());
    const label = String(e.label || '').slice(0, 80);
    entries.push({
      address,
      siteUrl,
      here: false,
      text: `${shortAddress(address)} · ${e.current ? 'current' : 'earlier'}${label ? ` · ${label}` : ''}`
    });
  }
  return entries;
}

/** Where a retired escrow's site sends its creators: { address, siteUrl } or null. */
export function createSite(directory) {
  if (!directory?.escrow?.retired) return null;
  const siteUrl = safeSiteUrl(directory?.createAt?.siteUrl);
  const address = String(directory?.createAt?.address || '');
  return siteUrl && ADDRESS.test(address) ? { address, siteUrl } : null;
}

/** True when the server serves another escrow than the one this client build signs for. */
export function escrowMismatch(directory, ownAddress) {
  const served = String(directory?.escrow?.address || '');
  return ADDRESS.test(served) && ADDRESS.test(String(ownAddress || '')) && served.toLowerCase() !== String(ownAddress).toLowerCase();
}

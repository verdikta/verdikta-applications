import { useEscrowDirectory } from '../hooks/useEscrowDirectory';
import { escrowMenu, createSite, escrowMismatch, shortAddress } from '../utils/escrowSites';
import { config } from '../config';

/**
 * The footer's contract menu (advanced). A network can have more than one BountyEscrow: a new
 * aggregator means a new escrow, with bounty ids from 0 again. Each escrow has its own site, so
 * ids never mix; this menu goes from one site to another. It is not shown when the server names
 * no other escrow.
 */
export function EscrowSwitcher() {
  const directory = useEscrowDirectory();
  const entries = escrowMenu(directory, config.bountyEscrowAddress);
  if (entries.length < 2) return null;
  const here = entries.find((e) => e.here);
  const onChange = (event) => {
    const picked = entries.find((e) => e.address === event.target.value);
    if (picked && !picked.here && picked.siteUrl) window.location.assign(picked.siteUrl);
  };
  return (
    <label className="escrow-switcher" title="Each BountyEscrow contract has its own site and its own bounty ids. Pick another contract to open its site.">
      <span>Contract (advanced)</span>
      <select value={here ? here.address : ''} onChange={onChange} aria-label="BountyEscrow contract">
        {entries.map((e) => (
          <option key={e.address} value={e.address}>{e.text}</option>
        ))}
      </select>
    </label>
  );
}

/**
 * Shown on every page of a retired escrow's site, and when the server serves another escrow than
 * the one this client build signs for (a deployment mistake that would send transactions to the
 * wrong contract).
 */
export function EscrowNotice() {
  const directory = useEscrowDirectory();
  if (!directory) return null;
  if (escrowMismatch(directory, config.bountyEscrowAddress)) {
    return (
      <div className="escrow-notice escrow-notice-error" role="alert">
        This page was built for contract <code>{shortAddress(config.bountyEscrowAddress)}</code>, but its server
        serves <code>{shortAddress(directory.escrow.address)}</code>. Do not send transactions from this page;
        tell the site's operator.
      </div>
    );
  }
  if (!directory.escrow?.retired) return null;
  const target = createSite(directory);
  return (
    <div className="escrow-notice" role="status">
      This site serves an earlier bounty contract (<code>{shortAddress(directory.escrow.address)}</code>). Its
      bounties and submissions run to their end here.{' '}
      {target
        ? <>New bounties are created on the <a href={target.siteUrl}>current site</a>.</>
        : <>New bounties are created on the current contract's site.</>}
    </div>
  );
}

/** The /create page of a retired escrow's site. */
export function RetiredCreate() {
  const directory = useEscrowDirectory();
  const target = createSite(directory);
  return (
    <div className="not-found">
      <h1>This contract takes no new bounties here</h1>
      <p>
        This site serves an earlier bounty contract. The bounties already on it run to their end; new ones are
        created on the current contract.
      </p>
      {target && <p><a className="btn btn-primary" href={`${target.siteUrl}/create`}>Create a bounty on the current site</a></p>}
    </div>
  );
}

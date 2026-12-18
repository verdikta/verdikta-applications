import { useEffect, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { getContractService } from '../services/contractService';
import { juryTerms, isLinkedOnChain } from '../utils/juryTerms';

/**
 * The "jury narrowed by the creator" and "every seat must commit (M = K)" notices
 * (utils/juryTerms.js; security review 2026-12-09, H5 and H6). Shown wherever the creator-trust and
 * bond notices are: the list, the bounty page and the submit page.
 *
 * The API's job record carries them (`noticeCodes`, `excludedClasses`, the notices on the detail);
 * both facts are also read from the escrow (read-only RPC, no wallet), which is the fallback when the
 * API has a null and the check on what it says. The API's two other jury notices (a jury that is no
 * size class; terms not yet read from the chain) are shown as the API gives them. Nothing a creator can write reaches these elements: the text comes from
 * utils/juryTerms.js and the class IDs are numbers read from the contract.
 */

// At most three reads at a time, so a list of bounties does not burst the public RPC. The values
// never change, and contractService caches each successful read.
const MAX_READS = 3;
let running = 0;
const waiting = [];
function schedule(fn) {
  return new Promise((resolve, reject) => {
    const run = () => {
      running += 1;
      Promise.resolve().then(fn).then(resolve, reject).finally(() => {
        running -= 1;
        const next = waiting.shift();
        if (next) next();
      });
    };
    if (running < MAX_READS) run(); else waiting.push(run);
  });
}

/**
 * `{ terms, chainState }` for a job: `chainState` is 'unlinked' (no on-chain bounty yet), 'loading',
 * 'ok' or 'failed'. `terms` is always usable (API facts alone until the chain answers).
 */
function useJuryTerms(job) {
  const linked = isLinkedOnChain(job);
  const bountyId = linked ? Number(job.jobId) : null;
  const [chain, setChain] = useState({ id: null, value: null, state: 'loading' });

  useEffect(() => {
    if (bountyId == null || Number.isNaN(bountyId)) return undefined;
    let live = true;
    schedule(() => getContractService().getJuryTerms(bountyId))
      .then((value) => { if (live) setChain({ id: bountyId, value, state: 'ok' }); })
      .catch(() => { if (live) setChain({ id: bountyId, value: null, state: 'failed' }); });
    return () => { live = false; };
  }, [bountyId]);

  const current = chain.id === bountyId ? chain : { value: null, state: 'loading' };
  const chainState = bountyId == null ? 'unlinked' : current.state;
  return { terms: juryTerms({ job, chain: current.value }), chainState };
}

const BOX = { backgroundColor: '#fffbeb', border: '1px solid #d97706', borderRadius: 8, padding: '0.75rem 1rem', marginBottom: '1rem', color: '#78350f', fontSize: '0.9rem' };

function Notice({ className, variant, label, children }) {
  if (variant === 'alert') {
    return (
      <div className={`alert ${className}`} role="note" style={BOX}>
        <h3 style={{ marginTop: 0 }}>{label}</h3>
        {children}
      </div>
    );
  }
  return (
    <section className={className} role="note" style={BOX}>
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: '0.75rem' }}>
        <AlertTriangle size={18} style={{ color: '#b45309', marginTop: 2, flexShrink: 0 }} />
        <div style={{ flex: 1 }}>
          <p style={{ margin: 0, fontWeight: 600 }}>{label}</p>
          {children}
        </div>
      </div>
    </section>
  );
}

/** The full notices: `variant="section"` on the bounty page, `"alert"` on the submit page. */
export function JuryTermsNotices({ job, variant = 'section' }) {
  const { terms, chainState } = useJuryTerms(job);
  const para = { margin: '0.35rem 0 0 0' };
  return (
    <>
      {terms.narrowed && (
        <Notice className="jury-narrowed-notice" variant={variant} label={terms.narrowed.label}>
          <p style={para}>{terms.narrowed.text}</p>
        </Notice>
      )}
      {terms.allSeats && (
        <Notice className="jury-all-seats-notice" variant={variant} label={terms.allSeats.label}>
          <p style={para}>{terms.allSeats.text}</p>
        </Notice>
      )}
      {terms.preset && (
        <Notice className="jury-preset-notice" variant={variant} label={terms.preset.label}>
          <p style={para}>{terms.preset.text}</p>
        </Notice>
      )}
      {terms.termsUnverified && (
        <Notice className="terms-unverified-notice" variant={variant} label={terms.termsUnverified.label}>
          <p style={para}>{terms.termsUnverified.text}</p>
        </Notice>
      )}
      {terms.mismatch && (
        <Notice className="jury-terms-mismatch-notice" variant={variant} label="The site's record differs from the contract">
          <p style={para}>{terms.mismatch}</p>
        </Notice>
      )}
      {/* Never let silence read as "checked": say when the contract could not be asked. */}
      {chainState === 'failed' && !terms.checked.excluded && (
        <Notice className="jury-terms-unread-notice" variant={variant} label="Jury terms not checked">
          <p style={para}>
            The contract could not be read, so this page cannot say whether the creator narrowed this bounty&apos;s jury
            (excluded arbiter classes) or requires every seat to commit. Reload before you submit, or read
            {' '}<code>excludedClasses({String(job?.jobId)})</code> and <code>getBounty({String(job?.jobId)})</code> on the escrow.
          </p>
        </Notice>
      )}
    </>
  );
}

/** Small badges for a list card or a page header. `className` is the page's badge class. */
export function JuryTermsBadges({ job, className = 'badge badge-custom-class', style }) {
  const { terms } = useJuryTerms(job);
  return (
    <>
      {terms.narrowed && (
        <span className={`${className} jury-narrowed-badge`} style={style} title={terms.narrowed.text}>
          {terms.narrowed.badge}
        </span>
      )}
      {terms.allSeats && (
        <span className={`${className} jury-all-seats-badge`} style={style} title={terms.allSeats.text}>
          {terms.allSeats.badge}
        </span>
      )}
      {terms.preset && (
        <span className={`${className} jury-preset-badge`} style={style} title={terms.preset.text}>
          Custom jury
        </span>
      )}
      {terms.termsUnverified && (
        <span className={`${className} terms-unverified-badge`} style={style} title={terms.termsUnverified.text}>
          Terms unverified
        </span>
      )}
    </>
  );
}

export default JuryTermsNotices;

import { useCallback, useEffect, useId, useRef, useState } from 'react';

import { CLAIM_STATES, DISPUTE_KINDS, DISPUTE_RESULTS, LISTING_STATES, OUTCOMES } from '../chain/abi.js';
import { WalletError, chainReader, stakeAttestation } from '../chain/wallet.js';
import { ApiError, disputeStatementChallenge, pinDisputeStatement } from '../lib/api.js';
import { disputeOffer, firstVerdictView, pendingRound, queueRows, queueView, releaseOffer, retriggerRow, roundOver, safeguardView } from '../lib/claimActions.js';
import { errorReason, formatEth, formatTime } from '../lib/format.js';
import { POLL_MS, READ_TIMEOUT_MS, WATCH_MS, watchUntil, withTimeout } from '../lib/poll.js';
import { MAX_STATEMENT_BYTES, checkStatement, cidMatches, statementSha256 } from '../lib/statement.js';
import { STRINGS, fill } from '../strings.js';
import { Facts } from './Facts.jsx';
import { TextField } from './Field.jsx';
import { useWalletContext, walletMessage } from './wallet.js';

const C = STRINGS.claim;
const E = STRINGS.enums;
const P = STRINGS.pending;
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
// after a mined transaction: how many reads of the claim, how far apart
const AFTER_TX_READS = 4;
const AFTER_TX_WAIT_MS = 2000;
const when = (t) => (t === 0n ? C.notYet : formatTime(t));

/**
 * The claim as the chain has it at one block, the latest, read through `provider` (the site's
 * reader by default, the wallet's just before a transaction): the stored claim, its listing, the
 * lens's derived state (Revealable) and times, the dispute deadline, the settlement safeguards'
 * views (errata E7-E9: settleableAt, appealDeadline, retriggerDeadline, confirmWindow, and
 * judgeVector of the claim's vector under its listing's terms), and that block's time as the
 * clock. One block, so a finalize mined between two reads never pairs a new state with the old
 * claim. Null for no such claim.
 */
async function readClaim(claimId, provider = null) {
  const p = provider ?? await chainReader();
  const sa = stakeAttestation(p);
  const id = BigInt(claimId);
  // a raw eth_getBlockByNumber: ethers may answer getBlock() from a cache
  const block = await p.send('eth_getBlockByNumber', ['latest', false]);
  const at = { blockTag: Number(block.number) };
  if (id === 0n || id > (await sa.claimCount(at))) return null;
  const claim = await sa.getClaim(id, at);
  const judged = claim.judgedAt !== 0n;
  const [listing, state, times, deadline, settleableAt, appealDeadline, retriggerDeadline, confirm, judgement] = await Promise.all([
    sa.getListing(claim.listingId, at), sa.claimState(id, at), sa.claimTimes(id, at), sa.disputeDeadline(id, at),
    sa.settleableAt(id, at), sa.appealDeadline(id, at), sa.retriggerDeadline(id, at), sa.confirmWindow(id, at),
    judged ? sa.judgeVector(claim.listingId, [...claim.vector], at) : null,
  ]);
  const safeguards = {
    settleableAt,
    appealDeadline,
    retriggerDeadline,
    confirmOpensAt: confirm.opensAt,
    confirmDeadline: confirm.deadline,
    narrow: judgement?.wellFormed ? judgement.narrow : null,
    awardWei: judgement?.wellFormed ? judgement.awardWei : 0n,
  };
  return { claim, listing, state: CLAIM_STATES[Number(state)], times, deadline, safeguards, now: BigInt(block.timestamp), block: at.blockTag };
}

/** What the safeguards say of this read (lib/claimActions.js safeguardView). */
const safeguardsOf = (d) => safeguardView({
  state: d.state,
  outcome: d.claim.judgedAt !== 0n ? OUTCOMES[Number(d.claim.outcome)] : null,
  dispute: DISPUTE_RESULTS[Number(d.claim.dispute)],
  disputeKind: DISPUTE_KINDS[Number(d.claim.disputeKind)],
  late: d.claim.late,
  now: d.now,
  ...d.safeguards,
  confirmAboveWei: d.listing.confirmAboveWei,
});

/**
 * Whether the dispute panel may still replace this read's verdict (lib/claimActions.js firstVerdictView): from the
 * claim's own fields and the lens's disputeDeadline, appealDeadline, retriggerDeadline and confirmWindow.
 */
const firstVerdictOf = (d) => firstVerdictView({
  state: d.state,
  outcome: d.claim.judgedAt !== 0n ? OUTCOMES[Number(d.claim.outcome)] : null,
  dispute: DISPUTE_RESULTS[Number(d.claim.dispute)],
  disputeKind: DISPUTE_KINDS[Number(d.claim.disputeKind)],
  late: d.claim.late,
  now: d.now,
  disputeDeadline: d.deadline,
  appealDeadline: d.safeguards.appealDeadline,
  retriggerDeadline: d.safeguards.retriggerDeadline,
  confirmOpensAt: d.safeguards.confirmOpensAt,
  confirmDeadline: d.safeguards.confirmDeadline,
});

const releaseArgs = (d) => ({ disclosedAt: d.claim.disclosedAt, state: d.state, revealableAt: d.times.revealableAt, now: d.now });
/** Where this read puts the claim in its listing's commit order (lib/claimActions.js queueView). */
const queueOf = (claimId, d) => queueView({
  claimId: BigInt(claimId),
  state: d.state,
  disclosedAt: d.claim.disclosedAt,
  headClaim: d.listing.headClaim,
  discloseDeadline: d.times.discloseDeadline,
  revealDeadline: d.times.revealDeadline,
  now: d.now,
});
/** The claim an unrevealed claim waits for in this read, or null: none, or the claim has moved on. */
const waitsForOf = (claimId, d) => queueOf(claimId, d)?.waitsFor ?? null;
// StakeAttestation.rollForward takes an Open or Depleted listing only. A listing its maker has on hold (node P42)
// is one of the two: a hold is not a state, and a roll forward from it ends the fix window of the claims disclosed
// on it, late ones too, as from any other. So the reveal text that names the roll-forward is right there.
const ROLLABLE = new Set(['Open', 'Depleted']);
const disputeArgs = (d) => ({ state: d.state, outcome: OUTCOMES[Number(d.claim.outcome)], dispute: DISPUTE_RESULTS[Number(d.claim.dispute)], deadline: d.deadline, now: d.now });

/** The maker's account from the wallet, or an error line when it is not the listing's maker. */
async function makerWallet(w, maker) {
  const wallet = await w.ensure();
  if (!same(wallet.account, maker)) return { error: fill(C.notMaker, { maker, account: wallet.account }) };
  return { wallet };
}

const disputeOf = (d) => DISPUTE_RESULTS[Number(d.claim.dispute)];

/**
 * Watches a pending round (design §11, erratum E4): reads the claim every POLL_MS until the round
 * is over (roundOver), for up to WATCH_MS, then says plainly that it stopped and offers a
 * re-check. `at` is when the round was requested, 0 when the page's read does not show it yet (a
 * dispute this page sent, read from before it was mined).
 */
function PendingWatch({ claimId, kind, panel = 'Maker', at, onData }) {
  const [timedOut, setTimedOut] = useState(false);
  const [round, setRound] = useState(0);
  const latest = useRef(onData);
  latest.current = onData;

  useEffect(() => {
    const ac = new AbortController();
    setTimedOut(false);
    watchUntil({
      read: () => readClaim(claimId),
      done: (d) => d !== null && roundOver(kind, { state: d.state, dispute: disputeOf(d) }),
      onValue: (d) => { if (d && !ac.signal.aborted) latest.current(d); },
      signal: ac.signal,
    }).then((r) => { if (r.outcome === 'timeout') setTimedOut(true); });
    return () => ac.abort();
  }, [claimId, kind, round]);

  const minutes = WATCH_MS / 60000;
  return (
    <section className="claim" data-testid="pending" aria-live="polite">
      {!timedOut && (
        <p>
          {at === 0n
            ? fill(P.disputeSent, { seconds: POLL_MS / 1000, minutes })
            : fill(kind === 'dispute' ? ({ Appeal: P.appeal, Confirmation: P.confirmation }[panel] ?? P.dispute) : P.claim, { time: formatTime(at), seconds: POLL_MS / 1000, minutes })}
        </p>
      )}
      {!timedOut && <p className="hint">{P.typical}</p>}
      {timedOut && (
        <>
          <p data-testid="pending-timeout">{fill(P.timedOut, { minutes })}</p>
          <button type="button" onClick={() => setRound((x) => x + 1)}>{P.recheck}</button>
        </>
      )}
    </section>
  );
}

/** release(): the maker waives the rest of a disclosed claim's fix window. */
function ReleasePanel({ claimId, data, onData, onSent }) {
  const w = useWalletContext();
  const id = useId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const offer = releaseOffer(releaseArgs(data));
  if (!offer.offer) return null;
  // a release ends the fix window, not the wait behind an earlier claim: the panel says which claim comes first
  const waitsFor = waitsForOf(claimId, data);

  const release = async () => {
    setBusy(true);
    setError(null);
    try {
      const m = await makerWallet(w, data.listing.maker);
      if (m.error) return setError(m.error);
      const { signer, provider } = m.wallet;
      // the window may have ended, or the claim moved on, since the page read it
      const fresh = await readClaim(claimId, provider);
      // nor is it sent under words that no longer hold: the claim it waits for may have been settled or expired
      // since, and then a release lets the hunter reveal at once
      if (!releaseOffer(releaseArgs(fresh)).offer || waitsForOf(claimId, fresh) !== waitsFor) {
        onData(fresh);
        return setError(C.changed);
      }
      const tx = await stakeAttestation(signer).release(BigInt(claimId));
      await tx.wait();
      onSent({ release: { tx: tx.hash } }, provider);
    } catch (err) {
      setError(fill(C.failed, { reason: walletMessage(err) }));
    } finally {
      setBusy(false);
    }
    return undefined;
  };

  return (
    <section className="claim" aria-labelledby={id} data-testid="release-panel">
      <h3 id={id}>{STRINGS.release.title}</h3>
      <p data-testid="release-intro">
        {waitsFor === null ? STRINGS.release.intro : fill(STRINGS.release.introWaits, { head: waitsFor })}
        {data.claim.late ? null : ` ${STRINGS.release.counted}`}
      </p>
      <p>{fill(STRINGS.release.until, { time: formatTime(offer.until) })}</p>
      <button type="button" onClick={release} disabled={busy}>{busy ? STRINGS.release.sending : STRINGS.release.button}</button>
      {error && <p className="error" role="alert">{error}</p>}
    </section>
  );
}

/**
 * dispute(): the maker escalates a valid verdict once, inside the dispute window (design §13.2).
 * The escalation prepay (the lens's disputeFee: the dispute panel's maxTotalFee) is read from the
 * chain and shown before anything is sent; it is read again just before sending, and a higher
 * figure stops the dispute until the maker has seen it. The statement is pinned by the site's
 * server once the maker's wallet signs its sign-in challenge (the browser has no pinning
 * credentials), and its CID goes on-chain; the contract names it in the request's second
 * addendum line (erratum E2).
 */
function DisputePanel({ claimId, data, onData, onSent }) {
  const w = useWalletContext();
  const id = useId();
  const D = STRINGS.dispute;
  const listingId = data.claim.listingId;
  const [fee, setFee] = useState(null);
  const [text, setText] = useState('');
  const [pinned, setPinned] = useState(null); // { sha, cid }
  const [stage, setStage] = useState(null); // checking | signing | pinning | sending
  const [error, setError] = useState(null);
  const offer = disputeOffer(disputeArgs(data));
  const open = offer.offer;

  useEffect(() => {
    if (!open) return undefined;
    let live = true;
    chainReader().then((p) => stakeAttestation(p).disputeFee(listingId)).then((f) => { if (live) setFee(f); }).catch((err) => {
      if (live) setError(fill(C.readFailed, { reason: err instanceof WalletError ? walletMessage(err) : errorReason(err) }));
    });
    return () => { live = false; };
  }, [listingId, open]);

  if (!offer.offer) return null;

  const check = checkStatement(text);
  let statementError = null;
  if (check.error === 'tooLong') statementError = fill(D.tooLong, { bytes: check.length, max: MAX_STATEMENT_BYTES });
  else if (check.error === 'malformed') statementError = D.malformed;

  /** The fee and the claim now, through the wallet; an error line when the dispute cannot go on. */
  const stillOpen = async (provider) => {
    const [live, fresh] = await Promise.all([stakeAttestation(provider).disputeFee(listingId), readClaim(claimId, provider)]);
    if (!disputeOffer(disputeArgs(fresh)).offer) {
      onData(fresh);
      return { error: D.closed };
    }
    if (live > fee) {
      setFee(live);
      return { error: fill(D.feeRose, { fee: formatEth(live) }) };
    }
    return { live };
  };

  const dispute = async () => {
    setError(null);
    setStage('checking');
    try {
      const m = await makerWallet(w, data.listing.maker);
      if (m.error) return setError(m.error);
      const { signer, provider, account } = m.wallet;
      let s = await stillOpen(provider);
      if (s.error) return setError(s.error);

      const sha = statementSha256(check.bytes);
      let cid = pinned?.sha === sha ? pinned.cid : null;
      if (!cid) {
        setStage('signing');
        const resource = `claim:${claimId}`;
        const ch = await disputeStatementChallenge(claimId);
        // sign only a challenge to pin a statement on this claim, for this wallet
        if (ch.action !== 'pin-dispute' || ch.resource !== resource || !same(ch.address, account) || !String(ch.message).split('\n').includes(`Resource: ${resource}`)) {
          return setError(fill(D.pinFailed, { reason: 'CHALLENGE_MISMATCH' }));
        }
        const signature = await signer.signMessage(ch.message);
        setStage('pinning');
        const r = await pinDisputeStatement(claimId, { nonce: ch.nonce, signature, statement: text });
        if (!cidMatches(r.cid, check.bytes)) return setError(fill(D.cidMismatch, { cid: String(r.cid) }));
        cid = r.cid;
        setPinned({ sha, cid });
      }

      // signing took time: the window and the fee are read again
      s = await stillOpen(provider);
      if (s.error) return setError(s.error);
      setStage('sending');
      const tx = await stakeAttestation(signer).dispute(BigInt(claimId), cid, { value: s.live });
      await tx.wait();
      onSent({ dispute: { tx: tx.hash, cid } }, provider);
    } catch (err) {
      if (err instanceof ApiError) setError(fill(D.pinFailed, { reason: err.body?.error ?? err.message }));
      else setError(fill(C.failed, { reason: walletMessage(err) }));
    } finally {
      setStage(null);
    }
    return undefined;
  };

  const feeText = fee === null ? null : formatEth(fee);
  const stageText = { checking: D.checking, signing: D.signing, pinning: D.pinning, sending: D.sending };
  return (
    <section className="claim" aria-labelledby={id} data-testid="dispute-panel">
      <h3 id={id}>{D.title}</h3>
      <p>{fill(D.intro, { deadline: formatTime(offer.until) })}</p>
      <p data-testid="dispute-prepay">{feeText === null ? D.prepayLoading : fill(D.prepay, { fee: feeText })}</p>
      <TextField
        label={fill(D.statement, { max: MAX_STATEMENT_BYTES })}
        value={text}
        onChange={setText}
        multiline
        rows={6}
        hint={D.statementHint}
        error={statementError}
      />
      <p className="hint">{fill(D.bytes, { bytes: check.length, max: MAX_STATEMENT_BYTES })}</p>
      {pinned && <p className="mono">{fill(D.pinned, { cid: pinned.cid })}</p>}
      <button type="button" onClick={dispute} disabled={stage !== null || feeText === null || !check.ok}>
        {stage ? stageText[stage] : fill(D.button, { fee: feeText ?? '…' })}
      </button>
      {error && <p className="error" role="alert">{error}</p>}
    </section>
  );
}

function ClaimLookup() {
  const [id, setId] = useState('');
  const go = () => { if (/^\d{1,20}$/.test(id.trim())) window.location.hash = `#/claim/${id.trim()}`; };
  return (
    <div className="lookup">
      <TextField label={C.claimId} value={id} onChange={setId} inputMode="numeric" />
      <button type="button" onClick={go}>{C.load}</button>
    </div>
  );
}

/**
 * One claim (#/claim/<id>): its state and times as the chain holds them, a pending round watched
 * for up to 15 minutes, and the maker's actions: release in the fix window, dispute of a valid
 * verdict. Every transaction goes through the maker's wallet after the claim is read again. The
 * settlement safeguards (errata E7-E9) are shown as the lens reports them: the hunter's appeal
 * window and its waiver, the dispute-panel round's kind, a confirmation's state and deadline, a
 * narrow INVALID, and the bond once settle has moved it. The hunter appeals with the tool.
 * While the dispute panel may still replace a verdict (the maker's dispute window, a confirmation
 * that is due or running, the hunter's appeal), the outcome is labelled a first verdict, not final,
 * and a box says what the panel's outcome can be and until when.
 */
export function ClaimPage({ claimId }) {
  const headingId = useId();
  const [loaded, setLoaded] = useState(null); // { data } | { missing } | { failed }
  const [attempt, setAttempt] = useState(0);
  // what this page sent and saw mined: { release: { tx }, dispute: { tx, cid } }
  const [sent, setSent] = useState({});
  const [refreshFailed, setRefreshFailed] = useState(null);
  const onData = useCallback((data) => setLoaded({ data }), []);
  /** Whether a read shows every transaction this page sent (a later read may, when the first did not). */
  const showsSent = (d) => Boolean(d) && (!sent.release || d.claim.released) && (!sent.dispute || disputeOf(d) !== 'None');
  /**
   * After a mined transaction the claim is read again through the wallet that sent it, each read
   * bounded, until a read shows the transaction (released, or a dispute recorded), a few times at
   * most; then the page says it could not and offers to read again. What was sent stays on the
   * page, and a dispute's round is watched from the moment it is mined whatever these reads do.
   */
  const onSent = useCallback(async (s, provider) => {
    setSent((x) => ({ ...x, ...s }));
    setRefreshFailed(null);
    const shows = (d) => (s.release ? d.claim.released : disputeOf(d) !== 'None');
    let reason = 'the chain does not show the transaction yet';
    for (let i = 0; i < AFTER_TX_READS; i += 1) {
      if (i) await new Promise((r) => setTimeout(r, AFTER_TX_WAIT_MS));
      try {
        const d = await withTimeout(readClaim(claimId, provider), READ_TIMEOUT_MS);
        if (d && shows(d)) return setLoaded({ data: d });
      } catch (err) {
        reason = err instanceof WalletError ? walletMessage(err) : errorReason(err);
      }
    }
    return setRefreshFailed(reason);
  }, [claimId]);

  useEffect(() => {
    if (claimId === null) return undefined;
    let live = true;
    setLoaded(null);
    readClaim(claimId)
      .then((d) => { if (live) setLoaded(d ? { data: d } : { missing: true }); })
      .catch((err) => { if (live) setLoaded({ failed: err instanceof WalletError ? walletMessage(err) : errorReason(err) }); });
    setRefreshFailed(null);
    return () => { live = false; };
  }, [claimId, attempt]);

  const header = (
    <>
      <h2>{C.title}</h2>
      <p className="lead">{C.intro}</p>
    </>
  );
  // what a release this page sent means for the hunter: with a read of the claim, whether it still waits for another
  const releasedText = () => {
    const q = loaded?.data ? queueOf(claimId, loaded.data) : null;
    // no read yet, or the claim is revealed or beyond: neither sentence about its reveal is this page's to say
    if (!q) return fill(STRINGS.release.doneBare, { tx: sent.release.tx });
    const head = q.waitsFor;
    return head === null ? fill(STRINGS.release.done, { tx: sent.release.tx }) : fill(STRINGS.release.doneWaits, { tx: sent.release.tx, head });
  };
  const notices = (
    <>
      {sent.release && <p data-testid="released" className="ok">{releasedText()}</p>}
      {sent.dispute && (
        <section className="claim" data-testid="dispute-done">
          <p data-testid="statement-cid" className="mono">{fill(STRINGS.dispute.pinned, { cid: sent.dispute.cid })}</p>
          <p data-testid="disputed" className="ok">{fill(STRINGS.dispute.done, { tx: sent.dispute.tx })}</p>
        </section>
      )}
      {refreshFailed && !showsSent(loaded?.data) && (
        <>
          <p className="error">{fill(C.readFailed, { reason: refreshFailed })}</p>
          <button type="button" onClick={() => setAttempt((a) => a + 1)}>{C.retry}</button>
        </>
      )}
    </>
  );
  if (claimId === null) return <>{header}<ClaimLookup /></>;
  if (!loaded) return <>{header}{notices}<p className="hint">{C.loading}</p></>;
  if (loaded.missing) return <>{header}<p className="error">{fill(C.notFound, { id: claimId })}</p><ClaimLookup /></>;
  if (loaded.failed) {
    return (
      <>
        {header}
        {notices}
        <p className="error">{fill(C.readFailed, { reason: loaded.failed })}</p>
        <button type="button" onClick={() => setAttempt((a) => a + 1)}>{C.retry}</button>
      </>
    );
  }

  const d = loaded.data;
  const c = d.claim;
  const listingId = String(c.listingId);
  const judged = c.judgedAt !== 0n;
  const dispute = DISPUTE_RESULTS[Number(c.dispute)];
  const kind = DISPUTE_KINDS[Number(c.disputeKind)];
  const g = safeguardsOf(d);
  // a verdict the dispute panel may still replace: said on the outcome's row and in a box of its own
  const first = firstVerdictOf(d);
  const firstLine = (part) => {
    const vars = {};
    for (const name of ['until', 'opensAt', 'deadline']) if (part[name] !== undefined) vars[name] = formatTime(part[name]);
    return fill(C.notFinal[part.key], vars);
  };
  const q = queueOf(claimId, d);
  const at = (t) => (t === null ? C.notYet : formatTime(t));
  // its place in commit order and its reveal deadline as the lens has it (lib/claimActions.js queueRows), and, for a
  // claim whose round ended with no verdict, until when it holds its place
  const rows = queueRows(q, { rollable: ROLLABLE.has(LISTING_STATES[Number(d.listing.state)]) });
  const said = (row) => {
    if (!row) return null;
    const vars = {};
    if (row.head !== undefined) vars.head = row.head;
    if (row.at !== undefined) vars.time = formatTime(row.at);
    return fill(C[row.key], vars);
  };
  const retrigger = retriggerRow({ state: d.state, retriggerDeadline: d.safeguards.retriggerDeadline, now: d.now });
  // a dispute this page sent is watched even while the page's last read predates it
  const pending = pendingRound(d.state) ?? (sent.dispute && dispute === 'None' ? 'dispute' : null);
  return (
    <>
      {header}
      <section className="claim" aria-labelledby={headingId}>
        <h3 id={headingId}>{fill(C.summary, { id: claimId, listingId })}</h3>
        {/* a first verdict that is not final: why, what the dispute panel's outcome can be, and what follows with none */}
        {first && (
          <ul className="warning" data-testid="claim-not-final">
            <li data-testid="claim-not-final-why">{firstLine(first.why)}</li>
            <li data-testid="claim-not-final-replaces">{C.notFinal[first.replaces]}</li>
            <li data-testid="claim-not-final-otherwise">{firstLine(first.otherwise)}</li>
          </ul>
        )}
        <Facts testId="claim-facts" rows={[
          { id: 'claim-state', label: C.state, value: E.claimStates[d.state] ?? d.state },
          c.late ? { id: 'claim-late', label: C.late, value: C.yes } : null,
          { id: 'claim-hunter', label: C.hunter, value: <span className="mono">{c.hunter}</span> },
          { id: 'claim-committed', label: C.committedAt, value: when(c.committedAt) },
          { id: 'claim-disclosed', label: C.disclosedAt, value: when(c.disclosedAt) },
          c.disclosedAt !== 0n ? { id: 'claim-fix-window-end', label: C.fixWindowEnd, value: formatTime(d.times.revealableAt) } : null,
          { id: 'claim-released', label: C.released, value: c.released ? C.yes : C.no },
          rows.order ? { id: 'claim-queue', label: C.queue, value: said(rows.order) } : null,
          rows.reveal ? { id: 'claim-reveal-before', label: C.revealBefore, value: said(rows.reveal) } : null,
          retrigger ? { id: 'claim-retrigger', label: C.retrigger, value: said(retrigger) } : null,
          { id: 'claim-revealed', label: C.revealedAt, value: when(c.revealedAt) },
          { id: 'claim-judged', label: C.judgedAt, value: when(c.judgedAt) },
          judged ? { id: 'claim-outcome', label: first ? C.firstVerdict : C.outcome, value: OUTCOMES[Number(c.outcome)] } : null,
          dispute !== 'None' && (kind === 'Maker' || kind === 'None') ? { id: 'claim-dispute', label: C.dispute, value: E.disputes[dispute] ?? dispute } : null,
          // the settlement safeguards (errata E7-E9): each row from the contract's own reads
          g.roundKind !== 'None' ? { id: 'claim-round-kind', label: C.roundKind, value: fill(C.roundKindLine, { kind: E.disputeKinds[g.roundKind], result: E.panelResults[dispute] ?? dispute }) } : null,
          g.appeal ? { id: 'claim-appeal', label: C.appeal, value: fill(g.appeal.open ? C.appealUntil : C.appealOver, { time: formatTime(g.appeal.until) }) } : null,
          g.appealRetrigger ? { id: 'claim-appeal-retrigger', label: C.appeal, value: fill(C.appealRetrigger, { time: formatTime(g.appealRetrigger.until) }) } : null,
          g.confirmation ? { id: 'claim-confirmation', label: C.confirmation, value: fill(C.confirmationStates[g.confirmation.state], { opensAt: at(g.confirmation.opensAt), deadline: at(g.confirmation.deadline) }) } : null,
          g.narrow !== null && g.bond === null ? { id: 'claim-narrow', label: C.narrow, value: g.narrow ? C.narrowYes : C.narrowNo } : null,
          { id: 'claim-settled', label: C.settledAt, value: when(c.settledAt) },
          c.settledAt !== 0n ? { id: 'claim-paid', label: C.paid, value: fill(STRINGS.record.eth, { eth: formatEth(c.paidWei) }) } : null,
          g.bond ? { id: 'claim-bond', label: C.bond, value: C.bonds[g.bond] } : null,
        ]} />
        {g.waiver && <p className="hint" data-testid="claim-waiver">{fill(C.waiver, { time: formatTime(d.safeguards.settleableAt) })}</p>}
        <p className="actions">
          <a href={`#/fund/${listingId}`}>{fill(C.listingPage, { id: listingId })}</a>
          {c.disclosedAt !== 0n && <a href={`#/check/${claimId}`}>{C.checkPage}</a>}
          {rows.order?.head !== undefined && <a data-testid="claim-queue-head" href={`#/claim/${rows.order.head}`}>{fill(C.queueLink, { id: rows.order.head })}</a>}
        </p>
      </section>
      {notices}
      {pending && <PendingWatch key={pending} claimId={claimId} kind={pending} panel={kind} at={pending === 'dispute' ? c.disputedAt : c.revealedAt} onData={onData} />}
      {!sent.release && <ReleasePanel claimId={claimId} data={d} onData={onData} onSent={onSent} />}
      {!sent.dispute && <DisputePanel claimId={claimId} data={d} onData={onData} onSent={onSent} />}
    </>
  );
}

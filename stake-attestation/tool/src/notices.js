// What the tool says before anyone pays. P9's warning, word for word (shared/src/listingWarning.js), and the
// hunter-diligence text of design §8.6, with the two things owner decision Q35 wants stated plainly: what the
// forecast cannot catch, and what a failed integrity check costs. Design §12 adds what an abstention costs.
import { DISCLOSURE_KEY_NOTE } from '@verdikta/stake-attestation-shared/disclosure-key';
import { LISTING_WARNING } from '@verdikta/stake-attestation-shared/listing-warning';
import { formatEther } from 'ethers';

const eth = (wei) => `${formatEther(wei)} ETH`;

export const DILIGENCE = Object.freeze([
  'Read the scope, the known issues and the rubric before working.',
  'Run check before committing: nothing leaves this machine, and it is the only place some failures show.',
  'The prepay is spent whatever the verdict.',
  'The bond is forfeited on INVALID and returned on DUPLICATE.',
  'The award is for the committed hash, not for the fixed version.',
]);

/**
 * A late claim's three warnings (node P43; design §13.2, decision D6), said before one is paid for, each as the
 * contract has it: ClaimLogic.settle pays a late claim no award at any class and counts it under the record's `later`;
 * an INVALID's bond goes to the maker unless the INVALID is narrow (erratum E8), late or not, and every other outcome
 * returns it; the prepay goes to the round, whose wallet returns what it did not spend at finalize, in a call that is
 * caught: when it fails the refund is deferred, and recoverLeftoverEth, which anyone may call, pays it to the hunter.
 * agents.txt says the three word for word (client/test/agentDocs.test.js).
 */
export const LATE_CLAIM_WARNINGS = Object.freeze([
  'A late claim pays no award, whatever class the arbiters give it: it is judged and recorded on the record, under "later".',
  'The bond is forfeited on INVALID, as on any claim: it goes to the maker, unless the INVALID is narrow. On any other outcome it comes back, with no award.',
  'The prepay is spent on the evaluation whatever the verdict: what a round does not spend comes back when the round is finalized or, if the refund fails then, when anyone calls recoverLeftoverEth(wallet) on the contract, with the wallet of that round.',
]);

/** What commit, status and claim say of a claim that is a late one (getClaim's `late`). */
export const LATE_CLAIM_NOTE = 'A late claim: it is judged and recorded on the record under "later", and pays no award. When it settles, its bond comes back unless the outcome is INVALID (a narrow INVALID\'s comes back too).';

/** What `commit --late` says when the folder holds an ordinary commit, signed or on the chain: the run goes on with it. */
export const COMMIT_HERE = 'This folder holds an ordinary commit, not a late claim: --late changes nothing here, and this run goes on with that commit.';

/**
 * How report.md is written (owner, 2026-11-10). Q73 #4: the claim query classes a finding by the consequence the PoC
 * demonstrates, or that follows from it by reasoning the claim sets out; this sentence is the owner's, word for word.
 * Q73 #2: the report says where the code is required to behave as the PoC asserts, and says so when nothing states it.
 * No gate reads the section: check and commit warn without it (report.js), and refuse nothing.
 */
export const CONSEQUENCE = 'Make the PoC demonstrate the consequence you claim; the jury classes by what it shows.';
export const REQUIREMENT = 'In report.md, a section headed "## Requirement" says where the code is required to behave as your PoC asserts: a file and line, or a listing document. If nothing in the code or the listing states it, say so there.';

export const DATE_TRAP = 'The forecast does not catch a trap keyed on the date: the runner fakes no clock, so what repository code or a vyper does on a later day may differ.';
export const INTEGRITY_COSTS = 'A tamper flag costs the bond, even beside another failed check. Any other failed integrity check returns the bond, with no award.';

/**
 * Design §12: nothing of this reaches the chain or IPFS, so the words are all a hunter gets. No amount is fixed here
 * (node P32): the fee follows the aggregator's, so status reads a failed round's own numbers from the chain.
 */
export const ABSTAIN_COSTS = 'Each failed round costs you its base fees (K × the per-juror fee, K the listing\'s jury size, paid when the jury is drawn), a part of its prepay; the rest of the prepay comes back at finalize, except where the aggregator keeps it: for its arbiter pool (a round never drawn, a missed beacon quorum), or shared by the jurors that committed (commits nobody promoted), and status shows the round\'s own numbers, in ETH. If no round settles a verdict, the bond comes back at expiry, unless a round\'s jury answered with a result that is no verdict: then it goes to the maker. Nothing on-chain or on IPFS says why.';

/**
 * What a round that ends with no verdict means (node P32): too few arbiters' answers in the round's time, which is its
 * jury's timeout from the draw (the listing's jury, sent with every request; the v2 aggregator's getJury reads a
 * round's own), stated when `timeoutSeconds` is given.
 * @param {bigint|number|null} [timeoutSeconds]
 */
export function noVerdictMeans(timeoutSeconds = null) {
  const time = timeoutSeconds ? `the listing's jury timeout, ${timeoutSeconds} s` : 'the listing\'s jury timeout';
  return `A round ends with no verdict when too few arbiters commit and reveal a result within the round's time (${time}, counted from the jury's draw): most often every arbiter abstained on this claim, from a proof that loops or runs out of time, memory or processes, or a build the runner could not finish; or the arbiters were down. It also ends with none when its jury was never drawn in time (about 8,191 blocks after the request if its seed was never stored, a day after it if it was), or its beacon quorum was missed.`;
}

/** Why a re-trigger of the same claim is likely to fail as the last round did (node P32). */
export const RETRIGGER_SAME_CLAIM = 'A re-trigger sends the same committed claim to the same arbiters, so unless the cause was on their side it is likely to fail the same way: run check on this claim first, and re-trigger only once it does not abstain there. A claim round can be re-triggered once: if that round fails too, the claim can only be expired.';
export const ABSTAIN_BY_CLAIM = `A run that ends this way decides nothing: every arbiter abstains the same way, with no commit and no verdict, unless its host differs. ${ABSTAIN_COSTS} So this check is the one place you can see it.`;
export const ABSTAIN_BY_HOST = `No forecast: this machine's runner could not finish the run, which says nothing of your claim. Fix it and run check again. On the arbiters, an abstain costs this: ${ABSTAIN_COSTS}`;

/**
 * A first verdict is not the last word (owner, 2026-12-28): said before a commit is paid for, with the listing's own
 * confirmation size (getListing's confirmAboveWei, fixed when it was listed). By the contract: a verdict of the dispute
 * panel replaces the claim round's vector and outcome, in either direction, and is final (ClaimLogic.finalize); settle
 * applies it, an INVALID's bond to the maker unless it is narrow; and appeal takes only an INVALID no panel round has
 * judged. The panel judges a claim on a confirmation (a table award above the size; never a late claim's, which has no
 * award), on the maker's dispute of a valid verdict and on the hunter's appeal, the last two before judgedAt +
 * disputeWindow.
 * @param {{ confirmAboveWei?: bigint|null, late?: boolean }} t
 * @returns {string[]} two lines
 */
export function firstVerdictNotice(t = {}) {
  if (t.late) {
    return [
      'A first verdict can change: when the dispute panel judges the claim a second time, its outcome replaces the first, up or down, and is final. An INVALID from the panel sends the bond to the maker unless that INVALID is narrow, and you cannot appeal it.',
      'On a late claim that second judgement comes for any valid verdict the maker disputes inside the dispute window, and for a first INVALID you appeal inside the same window. No confirmation round follows: a late claim has no award.',
    ];
  }
  const size = t.confirmAboveWei === undefined || t.confirmAboveWei === null ? null : BigInt(t.confirmAboveWei);
  let confirmed = 'for an award above the listing\'s confirmation size';
  if (size === 0n) confirmed = 'for every counted award on this listing (its confirmation size is 0)';
  else if (size !== null) confirmed = `for an award above ${eth(size)}, this listing's confirmation size`;
  return [
    'A first verdict can change: when the dispute panel judges the claim a second time, its outcome replaces the first, up or down. It can be the same class, a higher or a lower one, DUPLICATE (bond back, no award) or INVALID (the bond goes to the maker unless that INVALID is narrow, and you cannot appeal it).',
    `That second judgement comes ${confirmed}, for any valid verdict the maker disputes inside the dispute window, and for a first INVALID you appeal inside the same window.`,
  ];
}

/**
 * Claims on a listing reveal in commit order (decision D5; ClaimLogic.revealDeadline): said before anyone pays, with the
 * listing's own count. A listing that takes commits holds no late claim, so its pendingClaims are the claims ahead.
 * @param {{ pendingClaims?: bigint, headClaim?: bigint }} t
 */
export function queueNotice(t) {
  if (t.pendingClaims === undefined || t.pendingClaims === null) return null;
  const open = BigInt(t.pendingClaims);
  if (open === 0n) return 'No other claim on this listing is open now, so a commit sent now would be first in commit order.';
  return `Open claims on this listing now: ${open}, the earliest claim ${t.headClaim}. Claims reveal in commit order: yours can be revealed only once every claim committed before it is settled or expired, whatever its own fix window says and even if the maker releases it.`;
}

/**
 * What an admission refusal for memory is on a hunter's machine, said under every admission refusal: the runner's own
 * detail, printed above it, says which refusal it is and names the figures (it also refuses for a busy slot, a full
 * disk or a shutdown), and no words of the runner's are matched to decide. The memory a run may use is the class's
 * hard limit (@verdikta/common CLASS_HARD_LIMITS), which no setting lowers; a claim with a fix.patch opens two
 * sandboxes at once (code-runner src/claim.js, sandboxesFor).
 */
export const ADMISSION_HINT = 'When the runner refuses for memory, as its detail says: a run\'s sandbox may use up to the class\'s memory limit, which no setting lowers, twice over for a claim with a fix.patch, and the runner holds more back for an arbiter\'s other services. Give the machine Docker runs in more memory, check the claim without its fix.patch, or lower that reserve in the runner\'s settings on a machine that runs no arbiter.';

export const NO_PROOF_CHECK = 'This tool checks that the builder signed this listing. It does not check that the on-chain maker is the address the repository names: the site does that, and shows a listing that fails it apart.';

/**
 * queueNotice for a late claim (node P43). It joins the listing's one commit-order queue, on a listing that may hold
 * other late claims, which pendingClaims never counts: `lateOpenClaims` (listing.js) is how many of those are neither
 * settled nor expired, and the count said is both.
 * @param {{ pendingClaims: bigint, headClaim: bigint, lateOpenClaims: bigint }} t
 */
function lateQueueNotice(t) {
  const lateOpen = BigInt(t.lateOpenClaims);
  const open = BigInt(t.pendingClaims) + lateOpen;
  if (open === 0n) return 'No other claim on this listing is open now, so a late claim sent now would be first in commit order.';
  const among = lateOpen === 0n ? '' : ` (${lateOpen} of them ${lateOpen === 1n ? 'a late claim' : 'late claims'})`;
  return `Open claims on this listing now: ${open}, the earliest claim ${t.headClaim}${among}. Claims reveal in commit order: yours can be revealed only once every claim committed before it is settled or expired, whatever its own fix window says and even if the maker releases it.`;
}

/**
 * What `commit --late` says before a late claim is paid for (node P43): the listing's warning and the diligence that
 * hold for any claim, the three warnings in place of what a commit says of its award, and the terms that apply. The
 * listing's award table and its allowlist do not: a late claim pays no award and is open to every hunter.
 * @param {object} t - the terms (listing.js lateTermsForNotice)
 */
export function lateClaimNotice(t) {
  const [readFirst, runCheck] = DILIGENCE;
  const rolledTo = t.state === 'Rolled' && t.successor ? `, its stake rolled forward to listing ${t.successor}` : '';
  return [
    LISTING_WARNING.title,
    LISTING_WARNING.proofFirst,
    LISTING_WARNING.elsewhere,
    '',
    NO_PROOF_CHECK,
    '',
    'A late claim, not a commit: this listing takes no commit any more',
    ...LATE_CLAIM_WARNINGS.map((line) => `- ${line}`),
    '',
    'Before you commit',
    `- ${readFirst}`,
    `- ${runCheck}`,
    `- ${CONSEQUENCE}`,
    `- ${REQUIREMENT}`,
    `- ${DATE_TRAP}`,
    `- ${INTEGRITY_COSTS}`,
    `- A proof that loops, or runs out of memory or processes, makes every arbiter abstain. ${ABSTAIN_COSTS}`,
    '',
    `Listing ${t.listingId} (${t.state}${rolledTo}): ${t.repo} at ${t.baseCommit}`,
    ...(t.invited ? ['The listing is invited, which holds for its commits only: a late claim is open to every hunter.'] : []),
    `This late claim sends ${eth(t.priceWei)}: the bond ${eth(t.bondWei)} and the prepay ${eth(t.feeWei)}, the live maximum fee.`,
    `The fix window is ${t.fixWindow} s from your disclosure, the reveal window ${t.revealWindow} s, the dispute window ${t.disputeWindow} s.`,
    ...firstVerdictNotice({ late: true }),
    lateQueueNotice(t),
    ...(t.disclosureRecipient ? [`Disclosure key: ${t.disclosureRecipient}, on-chain the bytes32 ${t.disclosureKey}. ${DISCLOSURE_KEY_NOTE}`] : []),
  ].join('\n');
}

/** @param {object} t - the terms (listing.js termsForNotice) */
export function commitNotice(t) {
  const awards = t.awards.map((a, i) => `${['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'][i]} ${eth(a)}`).join(', ');
  return [
    LISTING_WARNING.title,
    LISTING_WARNING.proofFirst,
    LISTING_WARNING.elsewhere,
    '',
    NO_PROOF_CHECK,
    '',
    'Before you commit',
    ...DILIGENCE.map((line) => `- ${line}`),
    `- ${CONSEQUENCE}`,
    `- ${REQUIREMENT}`,
    `- ${DATE_TRAP}`,
    `- ${INTEGRITY_COSTS}`,
    `- A proof that loops, or runs out of memory or processes, makes every arbiter abstain. ${ABSTAIN_COSTS}`,
    '',
    `Listing ${t.listingId}: ${t.repo} at ${t.baseCommit}${t.invited ? ' (invited)' : ''}`,
    `Awards: ${awards}; lowest class counted: ${t.lowestClass}`,
    `This commit sends ${eth(t.priceWei)}: the bond ${eth(t.bondWei)} and the prepay ${eth(t.feeWei)}, the live maximum fee.`,
    `The fix window is ${t.fixWindow} s from your disclosure, the reveal window ${t.revealWindow} s, the dispute window ${t.disputeWindow} s.`,
    // a commit's own terms, whatever else the caller's object carries: the size alone decides what is said
    ...firstVerdictNotice({ confirmAboveWei: t.confirmAboveWei }),
    ...(t.jury ? [juryLine(t.jury)] : []),
    ...(queueNotice(t) ? [queueNotice(t)] : []),
    // node P35: the key in both its forms, the archive's and the chain's, and that they are one key
    ...(t.disclosureRecipient ? [`Disclosure key: ${t.disclosureRecipient}, on-chain the bytes32 ${t.disclosureKey}. ${DISCLOSURE_KEY_NOTE}`] : []),
  ].join('\n');
}

/**
 * The listing's jury, as every round of it (claim round and dispute panel) asks the aggregator for it.
 * @param {{ K: number, M: number, N: number, P: number, timeout: bigint|number, withBeacons?: boolean }} j
 */
export function juryLine(j) {
  return `Jury: ${j.K} arbiters drawn, ${j.M} promoted to reveal, the first ${j.N} reveals counted and the closest ${j.P} averaged; a round has ${j.timeout} s from the draw${j.withBeacons ? ', with the beacon stage before the draw' : ''}. Every round of this listing, the dispute panel's too, asks for this jury.`;
}

/** What every forecast ends with (owner decision Q35). */
export function forecastFooter() {
  return [DATE_TRAP, INTEGRITY_COSTS].join('\n');
}

export const REMOTE_RUNNER_NOTICE = 'This runner is not on this machine as far as the tool can tell, and it reads the plaintext of your claim: an unfixed finding, in the hands of whoever runs it.';

/**
 * What an appeal (erratum E7) or its one re-trigger costs and does, said before anything is sent. On a late claim
 * (`late`, node P43) an overturned INVALID returns the bond and pays nothing more: no class of a late claim has an award.
 * @param {{ action: 'appeal'|'retrigger', claimId: bigint, valueWei: bigint, deadline: bigint, revealWindow: bigint, late?: boolean }} a
 */
export function appealNotice(a) {
  const pays = `This sends ${eth(a.valueWei)} from this wallet: the live dispute fee the contract quotes now, all of it the prepay of one round of the listing's dispute panel. The prepay is spent whatever the result: you bear what the round spends, and the unspent part comes back to this wallet when the round is finalized. Nothing of it comes from the escrow or the bond.`;
  const overturned = a.late
    ? 'overturned, the panel\'s outcome settles at once and the bond comes back, with nothing more: a late claim pays no award, whatever the class.'
    : 'overturned, the panel\'s outcome settles at once, a counted class with its award.';
  const verdict = `The panel reads the claim as it was revealed, and its report.md is your argument. Its verdict is final: held, the INVALID stands and the bond goes to the maker, unless the panel's vector is a narrow INVALID, whose bond comes back; ${overturned}`;
  if (a.action === 'retrigger') {
    return [
      `Re-trigger the appeal of claim ${a.claimId}: its round settled no verdict, and this is its one re-trigger.`,
      `${pays} The failed round's prepay was spent, so this one is a fresh fee in full.`,
      verdict,
      'If this round settles no verdict too, the INVALID stands, narrow or not by its own vector.',
      `Re-trigger before ${a.deadline} on the chain's clock.`,
    ].join('\n');
  }
  return [
    `Appeal claim ${a.claimId}'s INVALID to the dispute panel, once.`,
    pays,
    verdict,
    `If the round settles no verdict, you may re-trigger it once, for a fresh fee in full, until ${a.revealWindow} s after it ended: run appeal again.`,
    `Appeal before ${a.deadline} on the chain's clock.`,
  ].join('\n');
}

/**
 * What a claim round's re-trigger (design §12, erratum E6) costs and does, said before anything is sent. The value is
 * the lens's retriggerTopUp: the live maximum fee less what a refused submission left held, so after a round that ran
 * it is a fresh prepay in full.
 * @param {{ claimId: bigint, valueWei: bigint, deadline: bigint }} r
 */
export function retriggerNotice({ claimId, valueWei, deadline }) {
  return [
    `Re-trigger claim ${claimId}'s failed round: the request its reveal sent goes to the arbiters again, as a new round.`,
    `This sends ${eth(valueWei)} from this wallet: the top-up the contract quotes now, the live maximum fee less any prepay a refused submission left held. A round that ran took its prepay, so after one this is a fresh prepay in full.`,
    `If this round fails too: ${ABSTAIN_COSTS}`,
    `Re-trigger before ${deadline} on the chain's clock. This is the claim's one re-trigger after a round that ran: if this round fails too, no other can be sent and anyone may expire the claim.`,
  ].join('\n');
}

/**
 * What a reveal sends and does, said before anything is pinned or sent (node P32): without `acknowledge` (--yes) it is
 * a dry run, as a re-trigger is. The top-up is the lens's revealTopUp, read again just before the reveal is signed.
 * @param {{ claimId: bigint, valueWei: bigint, deadline: bigint }} r
 */
export function revealNotice({ claimId, valueWei, deadline }) {
  return [
    `Reveal claim ${claimId}: this pins the plaintext archive, your proof and report, which is public from then on, and sends the reveal with its keys.`,
    `It sends ${eth(valueWei)} from this wallet now: the top-up the contract quotes (revealTopUp), the rise in the live fee since your commit, 0 when the prepay covers it, read again as it is signed. Gas is on top.`,
    'The arbiters then run the round; status --wait follows it.',
    `Reveal before ${deadline} on the chain's clock: unrevealed by then, anyone may expire the claim, and the bond goes to the maker.`,
  ].join('\n');
}

/**
 * A hunter who settles their own INVALID before anyone else may waives the appeal (erratum E7), or the appeal's one
 * re-trigger when its round settled no verdict.
 * @param {{ what: 'appeal'|'retrigger', until: bigint }} w
 */
export function waiverNotice({ what, until }) {
  const gives = what === 'retrigger' ? 'waives the appeal\'s re-trigger, the round your appeal has left' : 'waives the appeal';
  return `Settling your own INVALID now ${gives}: until ${until} on the chain's clock only you may settle it, and the INVALID then stands as it is. From then on anyone may settle it, and nothing is waived.`;
}

// What a hunter must see before submitting to a bounty, read from the ESCROW (never from the API's
// record, which may be what the creator told the site): security review 2026-12-09, H5 and H6, and
// the two earlier terms the site labels (creator trust, bond to the creator).
//
//   CREATOR_TRUST_REQUIRED     open (no target hunter) with a creator approval window: the creator can end
//                              the bounty and take the funds back after work is submitted. The escrow does
//                              not protect the hunter.
//   BOND_FORFEIT_TO_CREATOR    a hard fail (fewer than R scores at the threshold) pays the hunter bond to
//                              the creator, who chose the rubric, threshold, jury, R and bond.
//   JURY_NARROWED_BY_CREATOR   the creator excluded arbiter classes from the jury (excludedClasses(bountyId),
//                              64 bits per class): the pool may be down to the creator's own arbiters.
//   JURY_NEEDS_EVERY_COMMIT M = K: one drawn arbiter that misses its commit ends the round with no result.
//
// The first and third need the owner's explicit acceptance (a flag); all four are printed.
const ZERO = '0x0000000000000000000000000000000000000000';
const MASK64 = (1n << 64n) - 1n;

export const TERM_FLAGS = Object.freeze({
  CREATOR_TRUST_REQUIRED: 'accept-creator-trust',
  JURY_NARROWED_BY_CREATOR: 'accept-narrowed-jury',
});

/** The class IDs packed in excludedClasses(bountyId): 64 bits each, at most three. */
export function unpackExcludedClasses(packed) {
  let v = BigInt(packed ?? 0n);
  if (v < 0n) throw new Error('excludedClasses is negative');
  const out = [];
  for (let i = 0; i < 4 && v > 0n; i += 1) {
    const id = v & MASK64;
    if (id !== 0n) out.unshift(id.toString());
    v >>= 64n;
  }
  return out;
}

const big = (v) => { try { return v == null ? null : BigInt(v); } catch { return null; } };

/**
 * `bounty`: the escrow's getBounty(bountyId). `excludedPacked`: the escrow's excludedClasses(bountyId).
 * Returns `{ terms: [{ code, text, flag? }], facts }`. Every number is the chain's.
 */
export function hunterTerms({ bounty, excludedPacked, formatEther = (wei) => `${wei} wei` }) {
  const terms = [];
  const target = String(bounty.targetHunter ?? ZERO).toLowerCase();
  const windowSeconds = big(bounty.creatorAssessmentWindowSize) ?? 0n;
  const open = target === ZERO, windowed = windowSeconds > 0n;
  const bond = big(bounty.bond) ?? 0n;
  const K = big(bounty.juryK), M = big(bounty.juryM), N = big(bounty.juryN);
  const R = big(bounty.forfeitLine), Q = big(bounty.quota);
  const excluded = unpackExcludedClasses(excludedPacked);

  if (open && windowed) {
    terms.push({ code: 'CREATOR_TRUST_REQUIRED', flag: TERM_FLAGS.CREATOR_TRUST_REQUIRED,
      text: `REQUIRES TRUST IN THE CREATOR: open to everyone with a creator approval window (${windowSeconds} s). The escrow does not protect the hunter here: the creator can end the bounty and get the whole amount back, including after your work is submitted and public, by approving a submission from an address it controls. No check removes this.` });
  }
  if (bond > 0n) {
    terms.push({ code: 'BOND_FORFEIT_TO_CREATOR',
      text: `HUNTER BOND ${formatEther(bond)} ETH: a hard fail (fewer than ${R ?? '?'}${N != null ? ` of the ${N}` : ''} counted arbiters scoring the work at the threshold; a pass needs ${Q ?? '?'}) pays it to the bounty's creator. Every other outcome returns it. The creator chose the rubric, the threshold, the jury, this line and the bond.` });
  }
  if (excluded.length) {
    terms.push({ code: 'JURY_NARROWED_BY_CREATOR', flag: TERM_FLAGS.JURY_NARROWED_BY_CREATOR,
      text: `JURY NARROWED BY THE CREATOR: arbiters registered in class ${excluded.join(', ')} cannot be drawn for this bounty. That can leave only a few arbiters eligible, including the creator's own, and a small pool fills seats by repetition. A jury the creator controls can hard-fail honest work${bond > 0n ? ', which pays the bond above to the creator' : ''}. The bounty's oracle check counts the pool left after the exclusion; class-wide arbiter counts do not.` });
  }
  if (K != null && M != null && M >= K) {
    terms.push({ code: 'JURY_NEEDS_EVERY_COMMIT',
      text: `EVERY SEAT MUST COMMIT (M = K = ${K}): there is no spare seat. One drawn arbiter that is slow or offline ends the round with no result, whatever the work; a re-run costs the prepay again (within 2 hours, at most 6 rounds). Expect failed rounds.` });
  }
  return { terms, facts: { open, windowed, bondWei: bond, excluded, K, M, N, quota: Q, forfeitLine: R } };
}

/**
 * Print the terms and stop unless every term that needs the owner's acceptance has its flag.
 * `hasFlag(name)` answers for `--name`. Returns the lines printed (also given to the spend review).
 */
export function reviewHunterTerms({ terms, facts }, { hasFlag, jobId, log = console.log }) {
  const jury = facts.K != null ? `jury K/M/N ${facts.K}/${facts.M}/${facts.N}, pass quota Q ${facts.quota}, forfeit line R ${facts.forfeitLine}` : 'jury not read';
  const lines = [`BOUNTY ${jobId} TERMS (read from the escrow): ${facts.open ? 'open' : 'targeted'}, ${facts.windowed ? 'creator approval window' : 'no creator window'}, ${jury}, ${facts.excluded.length ? `excluded classes ${facts.excluded.join(', ')}` : 'no excluded classes'}.`,
    ...terms.map((t) => `${t.code}: ${t.text}`)];
  if (!terms.length) lines.push('No creator-trust, bond, narrowed-jury or M = K term applies.');
  for (const line of lines) log(line);
  const missing = terms.filter((t) => t.flag && !hasFlag(t.flag));
  if (missing.length) {
    throw new Error(`Bounty ${jobId} needs the owner's explicit acceptance: ${missing.map((t) => `${t.code} (--${t.flag})`).join(', ')}. ` +
      'Show the owner the terms printed above; re-run with the flag(s) only if the owner accepts them in their own message. Nothing was uploaded or signed.');
  }
  return lines;
}

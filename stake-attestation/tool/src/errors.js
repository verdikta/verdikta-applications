// Every error the tool raises, a hunter's verbs and a maker's alike. The text is fixed here, with public values (ids,
// hashes, times) added by the caller. No error relays the text of an ethers error, an RPC, a pin service or a runner's credentials: ethers
// puts a transaction's calldata in its messages, and at reveal that calldata holds the keys. So a ToolError has
// no `cause`, and what is known of a failure from outside is a code or an allow-listed revert reason.
/**
 * What a refusal that sends a hunter to a late claim says of it (nodes P43 and P41): what one is, and in which folder
 * `commit --late` is a dry run. One sentence for both refusals, so that the two cannot drift: a prepared folder whose
 * two hashes already have a claim on the chain has that claim disclosed, --yes or not (commit.js, runCommit).
 */
const LATE_CLAIM_INSTEAD = 'A late claim is judged and recorded, and pays no award: in a folder where nothing is saved yet, commit --late prints its terms and its price, and with --yes files one. In a prepared folder, commit --late first looks for a claim of these files on the chain, and discloses one it finds, --yes or not. Nothing was pinned or sent.';

export const ERROR_TEXTS = Object.freeze({
  APPEAL_REFUSED: 'The contract would refuse this appeal. Nothing was sent.',
  APPEAL_REVERTED: 'The appeal transaction reverted. Run appeal again to see where the claim stands.',
  ARCHIVE_INVALID: 'The listing archive is not, byte for byte, what the listing flow issues for its files, so the builder did not sign this listing. Refused.',
  ARCHIVE_MISMATCH: 'What the chain holds for this listing is not what its signed archive says: another artifact, disclosure key or terms. A proof encrypted to it could cost the bond at the arbiters\' gate. Refused.',
  ARCHIVE_NOT_CID: 'The gateway answered bytes that are not this CID.',
  ARCHIVE_TOO_LARGE: 'The archive is larger than this tool reads.',
  ARCHIVE_UNAVAILABLE: 'A listing archive could not be read from the gateway. Nothing was sent; try again.',
  CIPHERTEXT_CID_DIFFERS: 'The pin target answered a CID other than the one disclosed. Nothing was sent.',
  CLAIM_ENDED: 'This claim has ended.',
  CLAIM_MISMATCH: 'The claim on-chain is not the one this folder committed. Nothing was pinned or sent.',
  COMMIT_REVERTED: 'The commit transaction reverted, so no claim exists and nothing was pinned. Run commit again to price it afresh.',
  CONTRACT_REFUSED: 'The contract refused the call.',
  DISCLOSE_REVERTED: 'The disclose transaction reverted. Run commit again to resume.',
  DISCLOSE_WINDOW_OVER: 'The disclose window is over, so the ciphertext was not pinned: publishing it would buy nothing. Anyone may expire this claim: the bond goes to the maker and the prepay comes back to you.',
  DISCLOSURE_KEY_EXISTS: 'This folder has a disclosure key already, and a key is never replaced: the proofs encrypted to it could not be read again. Nothing was written. For another key, use another folder.',
  DISCLOSURE_KEY_INVALID: 'This folder\'s disclosure key file holds no age identity this tool can read. It was left as it is.',
  DISCLOSURE_KEY_MISMATCH: 'The draft\'s stake.disclosureKey is not this folder\'s key, so this folder could not read a single proof sent to the listing. Put this folder\'s key in the draft. Nothing was signed or sent.',
  DISCLOSURE_KEY_MISSING: 'This folder has no disclosure key. Run maker keygen on it first, and put the key it prints in the draft.',
  DRAFT_CHANGED: 'The draft is not the one this folder\'s request was made for: the site builds, or has built, the two archives of that one. One folder holds one listing: restore the draft, or write the changed one in a new listing folder. Nothing was signed or sent.',
  DRAFT_HOLDS_PRIVATE_KEY: 'The draft holds the private half of this folder\'s disclosure key, and the draft is sent to the site and published with the listing. Take it out: it belongs in the key file alone, and the draft names the public half. Nothing was signed or sent.',
  DRAFT_INVALID: 'The listing folder\'s draft cannot be read.',
  FEE_ABOVE_CEILING: 'The network fee the RPC asks is above this tool\'s ceiling, so nothing was signed or sent. Check the RPC you gave it; if the fee is real, set VERDIKTA_MAX_FEE_GWEI to the most you accept per gas and run the same command again.',
  GAS_LIMIT_ABOVE_MAXIMUM: 'The gas limit this transaction would be given, from what the RPC answered, is above the most this tool signs for such a call, so nothing was signed or sent. The tool allows 3000000 gas for a light call and 15000000 for one that starts a round or draws a jury. Check the RPC you gave the tool first. If another RPC gives the same estimate, the call needs more gas than this tool signs, and it has to be sent another way: any wallet can send it, and a round whose jury is not drawn within a day of its request is cancelled and its prepay is not returned.',
  FILE_CHANGED: 'A saved file is not what the commitment says. Nothing was pinned or sent.',
  FILE_ERROR: 'A file could not be read or written.',
  FILE_EXISTS: 'A file of that name is there already, and it is never replaced.',
  FILE_MISSING: 'A saved file is missing, and it cannot be made again: losing the keys or the archive forfeits the bond.',
  FILE_NOT_PRIVATE: 'A file or folder here is readable by someone else, is a link, or belongs to another user. Refused rather than repaired, since its contents may have been seen. On a Windows drive, mounted in WSL or not, every file reads this way: keep the folder on a Linux or macOS path.',
  FINDING_INVALID: 'finding.json would settle INVALID: fix it first. Nothing was sent.',
  FOLDER_BUSY: 'Another run of this tool holds this folder.',
  INPUTS_CHANGED: 'The claim files changed since this commit was prepared, and nothing has been signed. Restore them, or pass --restart to draw new keys for the new files.',
  INSUFFICIENT_FUNDS: 'This wallet cannot pay for this. Nothing was sent.',
  INTERNAL: 'The tool failed unexpectedly.',
  JURY_NOT_RUNNABLE: 'The aggregator refuses this listing\'s jury under its current limits: no claim on it can be judged, and a commit would disclose your finding for nothing.',
  LATE_INPUTS_CHANGED: 'The claim files changed since this late claim was prepared, and nothing has been signed. Restore them, or prepare the changed claim in a new folder: a late claim is not started over.',
  LATE_CLAIMS_ONLY: `This listing takes no commits now, only late claims. ${LATE_CLAIM_INSTEAD}`,
  LATE_NEEDS_NEW_FOLDER: 'A late claim is not started over: --restart is refused for one, and a changed late claim goes in a new folder. Copy finding.json, report.md and the patches to a new folder and run commit --late there. Keep this folder as it is: nothing in it was deleted, and nothing was pinned or sent.',
  LATE_PRICE_CHANGED: 'The price of this late claim changed after its terms were printed, so nothing was signed or sent. Run the same command again: it prints the terms with the price as it is now.',
  LISTING_ARCHIVE_INVALID: 'That is no listing archive this tool can read.',
  LISTING_LOST: 'The site no longer knows this request: it keeps listing requests in memory, and a restart forgets them. Nothing was listed. Run request again to send the draft anew.',
  LISTING_NOT_ACCEPTING: 'This listing takes no commits now.',
  LISTING_NOT_FOUND: 'No such listing on this contract.',
  LISTING_ON_HOLD: `This listing is on hold: its maker stopped new commits on it, and a hold is not lifted, so it takes late claims only from now on. ${LATE_CLAIM_INSTEAD}`,
  LISTING_TAKES_COMMITS: 'This listing takes commits, so it takes no late claim: --late is for a listing that takes none any more. Run commit without --late. Nothing was pinned or sent.',
  NEEDS_ACKNOWLEDGEMENT: 'Read the above, then run again with --yes. Nothing was sent.',
  NETWORK_NOT_ALLOWED: 'This tool is for Base Sepolia and local nodes for now. Refused.',
  NOTHING_TO_WITHDRAW: 'This wallet has nothing to withdraw.',
  NO_LATE_CLAIMS: 'This listing takes no late claim now. A listing takes one once its stake has rolled forward, or closed after it opened, or while its maker holds it. Nothing was pinned or sent.',
  NOT_APPEALABLE: 'This claim cannot be appealed now. Nothing was sent.',
  NOT_YOUR_CLAIM: 'This wallet is not the claim\'s hunter, and only the hunter may appeal. Nothing was sent.',
  NEEDS_WAIVER: 'Settling your own INVALID now waives the appeal. Read the above, then run again with --waive-appeal. Nothing was sent.',
  NOT_ALLOWED: 'This listing is invited, and this wallet is not on its list.',
  NOT_DISCLOSED: 'This claim has not been disclosed. Run commit again to finish it, before the disclose window ends. The plaintext was not pinned.',
  NOT_READY: 'Not ready yet.',
  NOT_RETRIGGERABLE: 'This claim has no failed round to re-trigger. Nothing was pinned or sent.',
  NOT_REVEALABLE_YET: 'The fix window is still open. The plaintext was not pinned.',
  NOT_SIGNED_BY_BUILDER: 'The builder did not sign this listing: its attestation does not verify. Arbiters would not judge a claim on it. Refused.',
  NOT_THE_CONTRACT: 'There is no StakeAttestation at that address on this chain.',
  NO_CLAIM_FILES: 'That folder holds none of a claim\'s files (finding.json, report.md, poc.patch), so nothing was checked. This is no forecast, and it says nothing of any claim: check the folder you passed.',
  NO_CLAIM_HERE: 'This folder holds no commit.',
  OUT_OF_ORDER: 'An earlier claim on this listing is not settled or expired, and claims reveal in commit order. The plaintext was not pinned.',
  PIN_BAD_CID: 'The pin target answered no CID the contract can store. Nothing was sent.',
  PIN_CID_MISMATCH: 'The pin target answered a CID that is not the CID of the bytes sent. Nothing was sent.',
  PIN_CONFIG: 'The pinning settings are not usable.',
  PIN_FAILED: 'The pin target did not take the upload. Nothing was sent; run again.',
  PIN_NOT_READABLE: 'The pinned bytes could not be read back through the gateway. Nothing was sent; run again.',
  PIN_READBACK_MISMATCH: 'The gateway serves other bytes under the pinned CID. Nothing was sent.',
  POC_INVALID: 'poc.patch would settle INVALID: fix it first. Nothing was sent.',
  REPORT_INVALID: 'report.md would settle INVALID: fix it first. Nothing was sent.',
  NOTHING_TO_SEND_AGAIN: 'This folder has nothing to send again: --send-again is only for a folder whose request went unanswered (REQUEST_UNANSWERED), and for going on with the request sent that way. Run request without it. Nothing was signed or sent.',
  REQUEST_NOT_TAKEN: 'The site did not take the request this folder had signed: its sign-in was used already or has expired. Nothing else was sent.',
  ROUND_NOT_RECORDED: 'This claim\'s round ended with no verdict, but finalize has not recorded it as failed yet, so there is no failed round to re-trigger. Nothing was pinned or sent: run claim to record it, then reveal --retrigger.',
  RESTART_REFUSED: 'A transaction has been signed for this claim, so its files stay. --restart only works before that.',
  RETRIGGER_REFUSED: 'The contract would refuse this re-trigger. Nothing was sent.',
  REVEAL_REFUSED: 'The contract would refuse this reveal. The plaintext was not pinned.',
  REVEAL_REVERTED: 'The reveal transaction reverted. Run reveal again to see where the claim stands.',
  REVEAL_WINDOW_OVER: 'The reveal window is over, so the plaintext was not pinned. Anyone may expire this claim: the bond goes to the maker.',
  RPC_UNAVAILABLE: 'The RPC did not give a usable answer. What was saved stays saved: run the same command again.',
  RUNNER_ANSWER_INVALID: 'The code-runner answered something this tool cannot read.',
  RUNNER_BODY_TOO_LARGE: 'The code-runner refused the request for its size.',
  RUNNER_NOT_CONFIGURED: 'check needs CODE_RUNNER_URL and CODE_RUNNER_TOKEN.',
  RUNNER_NOT_HTTPS: 'CODE_RUNNER_URL is not this machine and not https: the plaintext claim and the runner\'s token would cross the network in the clear. Nothing was sent.',
  RUNNER_NOT_LOCAL: 'CODE_RUNNER_URL is not this machine, and a runner reads the plaintext claim. Pass --remote-runner if you mean it.',
  RUNNER_UNAUTHORIZED: 'The code-runner refused the token in CODE_RUNNER_TOKEN.',
  RUNNER_UNREACHABLE: 'The code-runner could not be reached at CODE_RUNNER_URL.',
  REQUEST_UNANSWERED: 'This folder tried a request whose answer never reached it, and the site then refused it: the site may have taken the request the first time and be building it. No page of the site shows a wallet\'s requests, and the request\'s id never reached this folder, so the tool cannot tell and does not decide. Nothing was signed or sent.',
  SAVED_ANSWER_CHANGED: 'A file this folder saved from the site\'s answer is not what was saved. Nothing was signed or sent. Restore the folder from a backup, or request the listing from a new folder.',
  SIGN_IN_MISMATCH: 'The site asked this wallet to sign something other than the sign-in message this tool builds for itself. Nothing was signed.',
  SITE_MISMATCH: 'The site does not serve the chain and the contract this tool is set to. Nothing was signed or sent.',
  SITE_REFUSED: 'The site refused the call.',
  SITE_UNAVAILABLE: 'The site did not give a usable answer. What was saved stays saved: run the same command again.',
  STATE_INVALID: 'state.json cannot be read. It was left as it is; nothing was drawn or sent.',
  STATE_MISMATCH: 'This folder belongs to another wallet, listing, chain or contract.',
  TX_PENDING: 'The transaction is not mined yet. It stays saved: run the same command again to wait for it, and no second one is sent.',
  USAGE: 'Usage error.',
  WALLET_BUSY: 'A transaction of this wallet is not mined yet, and it may be the one this command sends, from a run that stopped: run the same command again once it is. Nothing was sent.',
  WALLET_KEY_FILE: 'The wallet key file must be a regular file only you can read (0600 or 0400). A Windows drive, mounted in WSL or not, cannot give a file that mode: keep it on a Linux or macOS path.',
  WALLET_KEY_INVALID: 'The wallet key is not 32 bytes of hex.',
  WALLET_KEY_MISSING: 'This needs a wallet: VERDIKTA_WALLET_KEY in the environment, or --key-file <path>.',
  ALREADY_LISTED: 'This wallet already lists this version, with terms that are not this folder\'s. Nothing was sent: close that listing before this folder\'s are listed.',
  CLASSES_EXCLUDED: 'The listing excludes arbiter classes.',
  ESCROW_BELOW_TOP_AWARD: 'The escrow must be at least the listing\'s top award: the contract refuses an opening below it. Nothing was sent.',
  ESCROW_SIGNED: 'The escrow cannot change while a fund() of this folder is outstanding or paid. Nothing was sent.',
  FEE_CHANGED: 'The listing fee changed since this run said it.',
  FINALIZED_UNAVAILABLE: 'The RPC does not serve the chain\'s finalized block, which this tool reads before it signs a payment. Nothing was signed or sent: use an RPC that answers eth_getBlockByNumber with "finalized".',
  LEDGER_INVALID: 'This folder\'s ledger of signed payments (payments.json) cannot be read as the tool wrote it. Nothing was signed or sent, and nothing in it was changed: restore it from a backup.',
  LIST_MISMATCH: 'The arguments of list() the site answered are not the draft\'s. Nothing was signed or sent.',
  LISTING_CHANGED: 'The listing is not the one this folder listed, or not in a state this command can go on from. Nothing was sent.',
  LISTING_NOT_READY: 'This folder\'s listing request is not ready: run maker request first. Nothing was sent.',
  PAYMENT_OUTSTANDING: 'A payment of this folder is outstanding.',
  PAYMENT_UNPAID: 'A payment this run signed was settled in a final block and paid nothing.',
  WALLET_NOT_FINAL: 'A transaction of this wallet is not final yet. Nothing was signed: run the same command again later.',
  AMOUNT_OWED: 'The listing owes hunters an award, and the contract refuses a close until it is paid: top up first. Nothing was sent.',
  BAD_SUCCESSOR: 'The successor folder\'s listing is not one the stake can roll forward to: rollForward takes another listing of this wallet, Open, of the same repository at another commit, not on hold and the successor of none. Nothing was sent.',
  CLAIMS_PENDING: 'A claim on the listing is pending, and the contract refuses a close until each is settled or expired. Nothing was sent.',
  LISTING_STATE: 'The listing\'s state does not take this call. Nothing was sent.',
  NOT_LISTED: 'This folder\'s version has no listing of this wallet on the chain: maker open lists it. Nothing was sent.',
  TERMS_CHANGED: 'The terms this command names are not the listing\'s or this folder\'s now. Run it without --yes to see them as they are.',
  CLAIM_DISPUTED: 'The claim has a round of the dispute panel already. Nothing was sent.',
  CLAIM_NOT_DISCLOSED: 'The claim is not disclosed: there is nothing to read, flag or release yet. Nothing was sent.',
  CLAIM_NOT_ON_LISTING: 'That claim is not on this folder\'s listing. Nothing was read or sent.',
  DISPUTE_REFUSED: 'The contract or the aggregator would refuse this dispute now, by a dry run. Nothing was pinned, signed or paid.',
  FEE_ABOVE_AGREED: 'The live fee is above the most the command agrees to pay.',
  FLAG_NOT_FOUND_BAD: 'A flag is sent only for a disclosure this folder\'s own maker read found bad or unavailable, with the listing\'s key. Nothing was sent.',
  GRACE_OVER: 'The claim\'s disclosure grace is over: the contract takes no flag after it. Nothing was sent.',
  KEEPER_NOT_DRIVING: 'The site\'s keeper does not drive rounds now, and a dispute\'s round needs the steps it sends after the dispute: the fee would be spent and the first verdict would stand. Tell your human; dispute nothing until the status says so again. Nothing was paid.',
  NOT_DISPUTABLE: 'The claim cannot be disputed now. Nothing was paid.',
  NOT_IN_FIX_WINDOW: 'The claim\'s fix window is over: the contract takes a release only inside it. Nothing was sent.',
  PIN_MISMATCH: 'The site did not answer the statement\'s own CID, the one this tool computed from its bytes. Nothing was paid.',
  SITE_REFUSED: 'The site refused the call.',
  STATEMENT_INVALID: 'The statement is not a dispute statement the site and the arbiters take: UTF-8 text, not blank.',
  STATEMENT_HOLDS_SECRET: 'The statement holds a secret: an age identity (a disclosure key\'s private half) or the wallet\'s key. A statement is published: nothing was pinned or sent. Write it anew, without the key.',
  WRONG_KEY: 'This folder\'s disclosure key is not the listing\'s: the mistake is the folder\'s, not the hunter\'s. Find the listing\'s key, and flag nothing. Nothing was fetched.',
});

const EXIT = Object.freeze({ USAGE: 2, NOTHING_TO_SEND_AGAIN: 2, NEEDS_ACKNOWLEDGEMENT: 3, NEEDS_WAIVER: 3, TX_PENDING: 4, WALLET_BUSY: 4, WALLET_NOT_FINAL: 4 });

export class ToolError extends Error {
  /**
   * @param {keyof typeof ERROR_TEXTS} code
   * @param {string} [detail] - public values only, added after the fixed text
   */
  constructor(code, detail) {
    const base = ERROR_TEXTS[code] ?? ERROR_TEXTS.INTERNAL;
    super(detail ? `${base} ${detail}` : base);
    this.name = 'ToolError';
    this.code = code;
    this.detail = detail ?? null;
    this.exitCode = EXIT[code] ?? 1;
  }

  toJSON() {
    return { code: this.code, message: this.message };
  }
}

export const fail = (code, detail) => new ToolError(code, detail);

// Every revert string in onchain/contracts (test/abi.test.js holds this list to them). Only these are ever
// repeated from a failure: anything else stays unnamed, since a node's message can quote the calldata.
// 'not accepting late claims' is lateClaim's own (node P43; test/late.test.js holds it to ClaimLogic.sol).
export const KNOWN_REVERTS = Object.freeze([
  'active listing exists', 'allowlist too long', 'already closed', 'already disclosed', 'already disputed', 'already flagged', 'already held', 'already retriggered', 'already started', 'amount owed', 'appeal window open', 'appeal window over', 'awaiting confirmation', 'awards decrease', 'awards owed', 'bad allowlist', 'bad alpha', 'bad archiveHash', 'bad baseCommit', 'bad bcid', 'bad budget', 'bad ciphertextCid', 'bad ciphertextSha256', 'bad claimId', 'bad dispute oracle fee', 'bad disputeCid', 'bad fee floor', 'bad fee recipient', 'bad fee scaling', 'bad knownIssueIds', 'bad listingCid', 'bad listingId', 'bad lowestClassCounted', 'bad oracle fee', 'bad repo', 'bad statementCid', 'base cost must be below dispute fee', 'base cost must be below fee', 'call at the StakeAttestation address', 'claims pending', 'confirmation deadline over', 'confirmation retried', 'contract artifact needs a deployment', 'counted class pays nothing', 'disclose window over', 'dispute oracle fee above ceiling', 'dispute window open', 'dispute window over', 'dispute window too long', 'dispute window too short', 'earlier claim unresolved', 'escrow below fee', 'escrow below top award', 'evaluation not ready', 'fee changed', 'fee not paid', 'fix window open', 'fix window too long', 'floor out of bounds', 'gas below INLINE_REFUND_GAS_NEEDED', 'gas below SUBMISSION_GAS_NEEDED', 'grace exceeds fix window', 'grace over', 'no confirmation due', 'no contract', 'no deposits', 'no disclosure key', 'no guide', 'no round open', 'no value', 'not INVALID', 'not a valid outcome', 'not accepting commits', 'not accepting late claims', 'not allowed', 'not committed', 'not disclosed', 'not failed', 'not fundable', 'not hunter', 'not in fix window', 'not judged', 'not maker', 'not maker of an unfunded listing', 'not renewable', 'not requester', 'not revealed', 'not rollable', 'nothing to recover', 'nothing to withdraw', 'oracle fee above ceiling', 'payment below bond + fee', 'plain ETH refused', 'prepay below fee', 'reentered', 'reentrant', 'repatriate failed', 'repo artifact has a deployment', 'retrigger window open', 'retrigger window over', 'reveal window open', 'reveal window over', 'reveal window too long', 'reveal window too short', 'self only', 'too many excluded classes', 'too many known issues', 'unknown function', 'unknown wallet', 'withdraw failed', 'wrong fee', 'zero aggregator',
]);

// Longest first, so 'not disclosed' cannot shadow something that contains it.
const BY_LENGTH = [...KNOWN_REVERTS].sort((a, b) => b.length - a.length);

/** The contract's revert reason in an ethers or node error, if it is one of its own strings; else null. */
export function revertReasonOf(err) {
  const seen = new Set();
  const texts = [];
  const walk = (value, depth) => {
    if (depth > 4 || value === null || value === undefined) return;
    if (typeof value === 'string') {
      texts.push(value);
      return;
    }
    if (typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    for (const key of ['reason', 'shortMessage', 'message', 'data', 'info', 'error', 'revert', 'args']) walk(value[key], depth + 1);
  };
  walk(err, 0);
  for (const text of texts) {
    const direct = /reverted with reason string '([^']*)'|execution reverted: ([^"\n]*)/.exec(text);
    const named = direct?.[1] ?? direct?.[2];
    if (named !== undefined) {
      const hit = BY_LENGTH.find((r) => r === named.trim());
      if (hit) return hit;
    }
    if (BY_LENGTH.includes(text)) return text;
    const decoded = decodeErrorString(text);
    if (decoded && BY_LENGTH.includes(decoded)) return decoded;
  }
  return null;
}

// Error(string) in revert data: 0x08c379a0, offset, length, bytes.
function decodeErrorString(text) {
  if (!/^0x08c379a0[0-9a-fA-F]+$/.test(text) || text.length < 10 + 128) return null;
  try {
    const length = Number.parseInt(text.slice(10 + 64, 10 + 128), 16);
    return Buffer.from(text.slice(10 + 128, 10 + 128 + length * 2), 'hex').toString('utf8');
  } catch {
    return null;
  }
}

// The commands, a hunter's and a maker's, and the help text.
import { CONSEQUENCE, REQUIREMENT } from './notices.js';

/** Words to lines of at most `width` columns. */
function wrap(text, width = 100) {
  const lines = [];
  for (const word of text.split(' ')) {
    if (lines.length > 0 && lines.at(-1).length + 1 + word.length <= width) lines[lines.length - 1] += ` ${word}`;
    else lines.push(word);
  }
  return lines.join('\n');
}

export const COMMANDS = {
  check: 'Run the arbiters\' pipeline minus the jury on a claim, locally',
  commit: 'Encrypt a claim to the maker\'s disclosure key, commit it on-chain, then pin and disclose it',
  reveal: 'Pin the plaintext claim and reveal it once it is revealable',
  status: 'Show a claim\'s state and its pending evaluation',
  claim: 'Finalize, settle and withdraw a claim\'s payout',
  appeal: 'Appeal an INVALID to the dispute panel, or re-trigger the appeal\'s round',
  keep: 'Send a call anyone may send to move a claim on, as the site\'s keeper does',
  maker: 'A maker\'s verbs, on a listing folder: keygen, request, open, status, renew, top-up, hold, roll-forward, close, withdraw, read, flag, release, dispute, due',
};

export const USAGE = `Usage: verdikta-attest <command> [options]

The command-line tool of Verdikta stake attestation. A hunter proves a bug in a
staked version of someone's code with a runnable test, discloses it to the maker
first, and has the Verdikta arbiters judge it after the fix window: check to appeal.
A maker lists and stakes a version of their code: its first steps are under maker.

Commands:
${Object.entries(COMMANDS).map(([name, about]) => `  ${name.padEnd(8)}${about}`).join('\n')}

  check <claim-dir> (--listing <id> | --listing-archive <file>) [--no-pack] [--remote-runner]
                     run it before committing: nothing leaves this machine, and it is the only place some
                     failures show. commit does not ask for it
                     --no-pack prints status and codes only: no pack, and nothing else that can quote the proof
                     a folder with none of a claim's files is refused, with no forecast: it says nothing of a claim
                     on a listing that names documents (stake.documents), check shows the documents tier the runner
                     built: the maker's statement of what the code must do. Documents never widen the scope
  commit <claim-dir> --listing <id> [--late] [--yes] [--restart] [--accept-unread-pin]
                     on a folder with no commit signed yet, without --yes it prints the terms, the price and how
                     many claims on the listing are open ahead of yours, and sends nothing
                     --late files a late claim, on a listing that takes no commit any more: its stake has rolled
                     forward, or closed after it opened, or its maker holds it. A late claim is judged and recorded,
                     and pays no award. It costs what a commit costs; the bond is forfeited on INVALID, unless
                     the INVALID is narrow, and the prepay is spent on the evaluation. The wrong kind for the
                     listing is refused, with or without --late, before anything is pinned or sent. Once a folder
                     holds a late claim, prepared or signed, a later run goes on with that one, with --late or
                     without it; --late changes nothing in a folder that holds a signed commit. The price it
                     signs is the price its terms named. With --late, or in a folder prepared for a late claim,
                     a prepared folder whose two hashes already have a claim on the chain, a commit's or a late
                     claim's, has that claim disclosed, --yes or not, as a signed one is. --restart does not
                     start a late claim over: a changed one goes in a new folder
  reveal <claim-dir> [--retrigger] [--yes]
                     pins the plaintext and pays any top-up the live fee needs; prints it, and sends only with --yes
                     --retrigger pays the top-up to send a failed round again; prints it, and sends only with --yes
  status <claim-dir|claim-id> [--wait] [--max-wait-ms <n>]
                     a round with no verdict reads as one as soon as the aggregator is done with it, before
                     anyone finalizes it; a round whose jury is not drawn yet waits (claim draws it, as anyone may,
                     and the site's keeper does): the listing's jury timeout runs from the draw, and a round left undrawn
                     can only be cancelled, its prepay to the aggregator's arbiter pool (about 8,191 blocks after the
                     request if its seed was never stored, a day after it if it was)
                     --wait stops after 15 minutes at most (exit 4 if the claim is still pending): run it again
                     the reveal deadline is the chain's, and status says when a release moved it
                     claims on a listing reveal in commit order: status names the earlier claim yours waits for
  claim <claim-dir|claim-id> [--waive-appeal]
                     sends whatever is due: drawJury for a round still to be drawn, finalize, settle, withdraw
                     --waive-appeal settles your own INVALID before anyone else may, which waives its appeal
                     on a settled claim, claim and status say who sent the settle (this run, the hunter's own
                     address or another), its transaction and block, and what its Settled event paid and left owed
  appeal <claim-dir|claim-id> [--yes]
                     pays the live dispute fee for one round of the dispute panel; prints it, and sends only with --yes
  keep <verb> [<claim-dir|claim-id>] [--once] [--listing <id>] [--interval-ms <n>]
                     one call, sent only when its dry run passes now; anyone may send each, and none of them
                     moves funds by its caller. They are what the site's keeper sends, for when it does not:
                       keep expire <claim-dir|claim-id>        expires a claim nobody can advance any more
                       keep confirm <claim-dir|claim-id>       starts the dispute panel's confirmation, from the escrow
                       keep recover <claim-dir|claim-id>       returns a finished round's unspent prepay to its funder
                       keep close-commits <claim-dir|claim-id> closes the open round's commit phase at the aggregator
                       keep promote <claim-dir|claim-id>       promotes the open round; the aggregator pays its caller
                       keep settle-round <claim-dir|claim-id>  settles the open round at the aggregator, past its deadline
                       keep withdraw-rewards [--listing <id>]  collects this wallet's credit at the aggregator
                       keep watch [--once] [--listing <id>] [--interval-ms <n>]
                     keep watch is the site's keeper, run by you from the chain alone: it looks at every claim
                     that is not over, sends the call due on each when its dry run passes (finalize, confirm,
                     settle, expire, the jury's draw, and the round's close-commits, promote and settle-round),
                     and looks again every 15 s (--interval-ms) until Ctrl-C. --once looks one time; --listing
                     keeps it to one listing's claims. It settles a claim only from the time anyone may, so it
                     never waives an appeal, your own included, and it sends nothing that is a party's to
                     decide (no reveal, appeal, dispute, payment or withdrawal). It keeps no file
  maker <verb> <listing-dir> [--yes] [--wait] [--send-again] [--own-keeper] [--max-wait-ms <n>] [--site <url>] [--escrow-wei <n>] [--expect-paid-until <s>] [--amount-wei <n>] [--nth <n>] [--successor <listing-dir>] [--claim <id>] [--expect-head <id>] [--statement <file>] [--max-fee-wei <n>]
                     a maker's verbs. Another verb's option is a usage error; of the options every command
                     takes (below), keygen reads only --json, since it needs no wallet, chain or site:
                       maker keygen <listing-dir>
                     makes the folder's disclosure key pair. The private half goes to a file only you can read,
                     <listing-dir>/.verdikta-listing/disclosure-key.txt, in age-keygen's format; it is never printed
                     and never replaced. It prints the public half in both its forms: put the age form (age1…) in
                     the draft, as stake.disclosureKey
                       maker request <listing-dir> [--yes] [--wait] [--send-again] [--max-wait-ms <n>] [--site <url>]
                     asks the site to build and sign a listing of the draft. A draft whose disclosure key is not
                     the folder's is refused. Without --yes it prints what it would sign and send, and stops. With
                     it: the site must name this chain and contract, the wallet signs only a sign-in message this
                     tool has built itself, the signed request is saved before it is sent, and the answer is saved:
                     the validation report, both archive CIDs, the arguments of list() and the baseline scan.
                     It says whether those arguments are the draft's, by the rule the listing page uses, and
                     where they differ; it sends nothing to the chain.
                     --wait follows the build for up to --max-wait-ms (15 minutes at most; it is the whole run's
                     time, the chain's first answers included); a build not over yet is exit 4, and a run again
                     goes on from the saved id. A refused or failed request is said by the site's code and issues,
                     exit 1, and the folder can ask again. If a request's answer never arrived and the site
                     then refuses it, the site may have taken it: the folder keeps a mark, and request sends
                     another, a second build, only with --send-again, which a folder with no such mark refuses
                       maker open <listing-dir> [--yes] [--wait] [--max-wait-ms <n>] [--escrow-wei <n>]
                     lists the ready request's version and pays its opening fund(). It refuses arguments of
                     list() that are not the draft's. It prints the terms, the listing fee read live, the escrow
                     (the top award, or --escrow-wei) and the total, and sends nothing without --yes. With it, it
                     sends list(), waits until that block is final (about 20 minutes on Base), then signs and
                     sends the opening fund(). Each payment is signed once and saved before it is sent, in
                     <listing-dir>/.verdikta-listing/payments.json, and a second one is signed only when the first
                     is settled in a final block and paid nothing: no run again and no replaced block pays twice,
                     at any listing fee. Nothing new is signed while a transaction of the wallet is not final.
                     Without --wait a run that waits for a final block ends with exit 4: run it again; --wait
                     looks again for up to --max-wait-ms (30 minutes at most)
                       maker status <listing-dir>
                     where the folder's listing stands, at the newest block and at the finalized one: its state,
                     hold, escrow, what it owes, its paid period, its claims pending, the wallet's withdrawable
                     amount and the folder's payments with their fates, and the command for each step it takes
                     now. It reads only, and needs no wallet key
                     The verbs below act on the folder's listing. Each prints what it does and costs and sends
                     nothing without --yes, and each is done only once what it did is in a final block: until
                     then it ends with exit 4, and the same command run again goes on, sending nothing twice.
                     --wait looks again for up to --max-wait-ms (30 minutes at most)
                       maker renew <listing-dir> [--yes] [--wait] [--max-wait-ms <n>] [--expect-paid-until <s>]
                     pays the listing fee, read live, for another paid period of 30 days. --expect-paid-until is
                     the end of the paid period it extends, which its terms print: a run without it prints the
                     terms and sends nothing, and a run whose value the listing no longer has is refused
                       maker top-up <listing-dir> [--yes] [--wait] [--max-wait-ms <n>] [--amount-wei <n>] [--nth <n>]
                     sends --amount-wei into an Open, a Depleted or a Rolled listing: what it owes hunters first,
                     the rest to its escrow. --nth is which top-up of the listing this is, counted by the folder,
                     which its terms print (1 for the first): a run without it prints the terms and sends nothing
                     Both are payments on the rule maker open's are on, in the same payments.json: decided at the
                     finalized block, signed once and saved before they are sent, never paid twice. The same
                     command pays once; another renewal or top-up is another command, with its own terms
                       maker hold <listing-dir> [--yes] [--wait] [--max-wait-ms <n>]
                     stops new commits on the listing, for a fix: one-way, it ends in a roll forward or a close.
                     Push the fix only once it says the hold is final
                       maker roll-forward <listing-dir> [--yes] [--wait] [--max-wait-ms <n>] [--successor <listing-dir>]
                     rolls the stake forward to the listing of the folder --successor, the fixed version's, which
                     must be Open, this wallet's, of the same repository at another commit and on no hold
                       maker close <listing-dir> [--yes] [--wait] [--max-wait-ms <n>]
                     ends the listing and returns its escrow: refused while a claim is pending or an award owed
                       maker withdraw <listing-dir> [--yes] [--wait] [--max-wait-ms <n>]
                     pays this wallet what the contract holds for it. Each of the last four sends nothing while
                     a transaction of the wallet is not mined (WALLET_BUSY, exit 4)
                       maker read <listing-dir> [--claim <id>]
                     reads a disclosed proof as the site's check page does, in its order: this folder's key is the
                     listing's, the ciphertext from the gateway (a minute, 64 mebibytes), its sha256, the
                     decryption, the archive's sha256. It prints no byte of the proof: the archive and its members
                     go to <listing-dir>/.verdikta-listing/, readable by you alone, as claim-<id>-<file>. Exit 1 for
                     a bad or an unavailable disclosure, which it says by the step that failed. It needs the gateway
                     and the folder's disclosure key file, and no wallet key
                       maker flag <listing-dir> [--yes] [--wait] [--max-wait-ms <n>] [--claim <id>]
                     flags a disclosure that this folder's maker read found bad or unavailable, inside the grace
                       maker release <listing-dir> [--yes] [--wait] [--max-wait-ms <n>] [--claim <id>] [--expect-head <id>]
                     ends a claim's fix window now. --expect-head is the head of the listing's queue its terms
                     print: whether the hunter may reveal at once depends on it, and a run whose head moved is refused
                       maker dispute <listing-dir> [--yes] [--wait] [--own-keeper] [--max-wait-ms <n>] [--site <url>] [--claim <id>] [--statement <file>] [--max-fee-wei <n>]
                     disputes a judged valid outcome: the statement (UTF-8, at most 4096 bytes) is pinned through
                     the site, its CID checked against its bytes, and the live dispute fee paid once, on the rule of
                     the payments above. --max-fee-wei is the most you agree to pay, which its terms print: without
                     it, or without --yes, nothing is pinned or paid. Refused while the site's keeper does not drive
                     rounds (GET /api/status: keeper.enabled, keeper.rounds, keeper.error). With --own-keeper the site
                     is not asked at all: the statement is pinned with this tool's pin target (VERDIKTA_PIN_BACKEND)
                     and read back through the gateway, and the round's steps after the dispute are yours to send
                     (claim <claim-id> and keep), or your own keeper's
                       maker due <listing-dir> [--wait] [--max-wait-ms <n>]
                     what is due, and until when, on a listing folder or on each listing folder in a folder:
                     the opening, a renewal (from three days before the paid period ends), a top-up, a close,
                     and for each claim in the listing's queue, read from the chain: a read, a flag, the fix
                     window's decision, a dispute; what each claim waits for otherwise; and the wallet's
                     withdrawal. Each with its command. It reads only, and needs no wallet key. Exit 6 when
                     something is due, 0 when nothing is, 1 when a folder could not be read and nothing is due.
                     --wait looks again until something is due, for up to --max-wait-ms (30 minutes at most)

A claim folder holds finding.json, report.md, poc.patch and optionally fix.patch. commit keeps its
files in <claim-dir>/.verdikta-claim/: back that folder up, since losing its keys forfeits the bond.
A run that stops can be run again: it goes on from what was saved, and never pays twice.

A listing folder holds the maker's draft: code_review.json, and known_issues.json, allowlist.json,
deployment_proof.json and jury_class.json when the listing has them. The maker's verbs keep their files in
<listing-dir>/.verdikta-listing/: the disclosure key, the request and the site's answer, the report,
the scan and the arguments of list(). Back that folder up: the private half of the disclosure key is
in it and nowhere else, and without it no proof a hunter discloses to the listing can be read. A
maker's run that stops can be run again too: it goes on from the folder, and never sends a second
request for a draft whose request is under way or ready; and after a request whose answer was lost,
it sends again only when told to.

One folder holds one listing: once it has a request, under way or ready, a changed draft is refused
there. A new version of the code is a new listing folder, with its own draft and a key of its own
from maker keygen, or with the same key, copied there without printing it. These make the tool's
folder new (they stop if it is there, so no key is ever written over) and have git ignore it before
the key is in it:
  mkdir -p <new-dir> && mkdir -m 700 <new-dir>/.verdikta-listing && echo '*' > <new-dir>/.verdikta-listing/.gitignore \\
    && cp -p <listing-dir>/.verdikta-listing/disclosure-key.txt <new-dir>/.verdikta-listing/

Writing report.md:
${CONSEQUENCE}
${wrap(REQUIREMENT)}
check warns, and refuses nothing, when report.md has no such section; commit says so again.

Exit codes:
  0  done
  1  refused or failed (check: its forecast short of a pass; maker request: the site refused the draft or its build;
     maker read: a disclosure that is bad or unavailable)
  2  usage error (maker request: also --send-again with nothing to send again)
  3  it needs --yes or --waive-appeal: read what it printed, then run it again with that flag
  4  still pending (a transaction, status --wait out of time, maker request's build, or a maker verb's final block): run the same command again
  5  status --wait: the claim's round ended with no verdict, finalized or not yet: read what it printed
  6  maker due: something is due for the maker: read what it printed

Options:
  --json             Print the result as JSON
  --key-file <path>  The wallet key, in a file only you can read
  --rpc-url <url>    The chain's RPC (or VERDIKTA_RPC_URL; default Base Sepolia's public RPC)
  --contract <addr>  The StakeAttestation address (or VERDIKTA_CONTRACT)
  --gateway <url>    An IPFS gateway (or VERDIKTA_IPFS_GATEWAY)
  -h, --help         Show this help
  -v, --version      Print the version

Each command takes what its own line above shows, and --json, --key-file, --rpc-url, --contract and
--gateway. A flag is the bare word, and an option's value follows it or an = (--listing 7, --listing=7).
A flag with a value (--yes=false too) is a usage error, and so is a flag or an option on a command that
does not take it: nothing is read or sent.

Environment:
  VERDIKTA_WALLET_KEY          The wallet key, instead of --key-file. Never pass a key as an argument.
  VERDIKTA_SITE_URL            The site maker request and maker dispute ask, instead of --site (default https://verifiers.verdikta.org)
  VERDIKTA_PIN_BACKEND         kubo, filebase or pinata
  VERDIKTA_PIN_URL             The pin target's base URL
  VERDIKTA_PIN_TOKEN           Its token (filebase, pinata)
  CODE_RUNNER_URL              The code-runner check uses, on this machine
  CODE_RUNNER_TOKEN            Its token
  VERDIKTA_DEV_BUILDER_KEYS    Builder dev keys to accept, comma separated (Base Sepolia and local nodes)
  VERDIKTA_CONFIRMATIONS       Blocks a commit must have before the ciphertext is pinned (default 2)
  VERDIKTA_MAX_FEE_GWEI        The most a transaction offers per gas, in gwei (default 50). A fee above it
                               is refused before anything is signed; each transaction's maximum fee is printed.

Base Sepolia and local nodes only, for now.
`;

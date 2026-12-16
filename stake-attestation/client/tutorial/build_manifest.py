#!/usr/bin/env python3
# LOCAL, NEVER COMMITTED: copies the tutorial captures (set A: the specs' own screenshots at 2x; set B: the maker's
# flow) with their boxes to the video's folder and writes manifest.json there.
import json, os, re, shutil, struct, sys

CLIENT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
A = os.path.join(CLIENT, 'test-results', 'screenshots')
B = os.path.join(CLIENT, 'test-results', 'tutorial-flow')
OUT = sys.argv[1]
COMMIT = sys.argv[2]
MAKER = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8'

def size(p):
    b = open(p, 'rb').read(32)
    return struct.unpack('>II', b[16:24])

def meta(n):
    return json.load(open(os.path.join(A, n + '.meta.json')))

def ids(m):
    h3 = ' '.join(m['h3'])
    c = re.search(r'Claim (\d+) on listing (\d+)', h3)
    r = re.search(r'#/(?:fund|claim|check)/(\d+)', m['route'])
    return {'claim': c.group(1) if c else None, 'listing': c.group(2) if c else None, 'id': r.group(1) if r else None}

NOW = 'no wallet connected (the header shows the "Connect wallet" button)'
MK = "the maker's wallet connected"
MASK = "the private key field is covered by the test helper's magenta mask"

def states():
    s = {}
    m = meta('home'); s['home'] = f'The home page (#/), {NOW}: the hero "Code with a stake behind it" with the buttons "See the feed" and "List a version", three points (escrow on-chain, judged by the arbiter network, a public record), the note that the record is not a guarantee, and "How it works" with the four "For makers" steps (List a version, Fund and open, Show the badge, Answer claims) and the four "For hunters" steps.'
    m = meta('feed'); l = re.search(r'Listing (\d+)', ' '.join(m['h3'])).group(1)
    s['feed'] = f'The card of listing {l} on the "Feed" page (#/feed), {NOW}: labels "under-staked, invited", "Staker named by the repository: yes", the artifact (https://github.com/acme/vault at its commit) and hash, escrow remaining 2 ETH, hunter bond 0.02 ETH, lowest class counted MEDIUM, claims so far 0, days open 0, the award table (LOW 0, MEDIUM 0.1, HIGH 0.4, CRITICAL 2 ETH), windows, opened and fee-paid-until times, declared value at risk 1,250,000 USD, environment image, scope, documents, the disclosure key in both forms, the other listings of the repository, and the links to the record and the listing page.'
    i = ids(meta('check-match')); s['check-match'] = f'The "Check a disclosure" page (#/check/{i["id"]}) for claim {i["claim"]} on listing {i["listing"]}, {NOW}, after "Fetch and check": the claim summary, all five steps "yes", the verdict "The disclosed copy is the committed archive. Nothing to flag." and the button "Save the decrypted archive"; {MASK}.'
    i = ids(meta('check-bad-disclosure')); s['check-bad-disclosure'] = f'The "Check a disclosure" page (#/check/{i["id"]}) for claim {i["claim"]} on listing {i["listing"]}, {NOW}, after "Fetch and check" on a copy that is not the committed archive: key, fetch, ciphertext hash and decrypt "yes", "Archive hash matches the commitment: no", the red verdict "The disclosed copy is not the committed archive: the decrypted archive hashes to …, not …" and the button "Flag a bad disclosure"; {MASK}.'
    i = ids(meta('check-flagged')); s['check-flagged'] = f'The same check page (#/check/{i["id"]}, claim {i["claim"]} on listing {i["listing"]}) with {MK}, after "Flag a bad disclosure" was sent: the failed archive-hash step and red verdict, "Flagged as a bad disclosure: yes" in the summary, and the green line "Flagged on-chain (transaction 0x…). The record shows the flag; the arbiters\' check at reveal decides."; no flag button; {MASK}.'
    i = ids(meta('check-grace-over')); s['check-grace-over'] = f'The "Check a disclosure" page (#/check/{i["id"]}) for claim {i["claim"]} on listing {i["listing"]}, {NOW}, checked after the disclosure grace ended: "Archive hash matches the commitment: no", the red verdict, no flag button, and the hint "The disclosure grace ended at …: a flag is no longer possible."; {MASK}.'
    i = ids(meta('claim-release')); s['claim-release'] = f'Claim {i["claim"]}\'s page (#/claim/{i["id"]}) on listing {i["listing"]}, {NOW}: state "committed", disclosed, inside its fix window, and the "Release" panel with the button "Release the claim" and, under it, the red refusal "Only the listing\'s maker ({MAKER}) can do this; your wallet is 0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65." left by the spec\'s attempt from another account (flow-09-claim-disclosed.png is the same state without it, maker connected).'
    i = ids(meta('claim-appeal-window')); s['claim-appeal-window'] = f'Claim {i["claim"]}\'s page (#/claim/{i["id"]}) on listing {i["listing"]}, {NOW}: state "judged", Outcome INVALID, the "Appeal window" row "The hunter may appeal this INVALID to the dispute panel until …, paying the live dispute fee.", "Narrow INVALID: yes: its valid mass is at least the listing\'s floor, so the bond comes back if this verdict settles", not settled, and the hint that until then only the hunter may settle it; no maker action is offered.'
    i = ids(meta('claim-confirmed')); s['claim-confirmed'] = f'Claim {i["claim"]}\'s page (#/claim/{i["id"]}) on listing {i["listing"]} (a listing whose confirmation size is 0), {NOW}: state "settled", Outcome HIGH, "Dispute-panel round: the confirmation: the dispute panel gave the same outcome", "Confirmation: the dispute panel confirmed the outcome.", Paid 0.4 ETH, Bond "returned to the hunter".'
    s['disclosure-key-shown-once'] = f'The "Disclosure key" section of the "List a version" form (#/list) right after "Generate a disclosure key in this browser", {NOW}: the public key, the line with both forms of the key, the "Private key" field under the test helper\'s magenta mask, the warning "Shown once. It is never sent to the server or anywhere else…" and the buttons "Download the key file" and "I have saved the private key" (flow-03-key-generated.png is the same panel with the field shown or masked in grey).'
    i = ids(meta('dispute-pending'))
    m = meta('dispute-panel'); s['dispute-panel'] = f'The "Dispute" panel of claim {m["route"].split("/")[-1]}\'s page, judged MEDIUM and inside its dispute window, {NOW}: the intro "You may dispute a valid verdict once, until …", "Escalation prepay: 0.0006 ETH, the dispute panel\'s maxTotalFee read from the chain…", a statement typed in the box (95 of 4096 bytes) and the enabled button "Pin the statement and dispute, paying 0.0006 ETH".'
    s['dispute-pending'] = f'Claim {i["claim"]}\'s page (#/claim/{i["id"]}) on listing {i["listing"]} with {MK}, right after the dispute was sent: state "disputed, dispute evaluation requested", Outcome MEDIUM, "Dispute: dispute pending", "Dispute-panel round: the maker\'s dispute: its round is open", "Statement pinned: <CID>", "Disputed (transaction 0x…). The dispute panel\'s evaluation is requested." and the pending card "The claim was disputed at … Waiting for its verdict: this page reads the chain every 5 seconds for up to 15 minutes."'
    i = ids(meta('pending-timed-out')); s['pending-timed-out'] = f'Claim {i["claim"]}\'s page (#/claim/{i["id"]}) on listing {i["listing"]}, {NOW}: state "revealed, evaluation requested" and the pending card after 15 minutes with no verdict: "No verdict was recorded in 15 minutes of checking. The arbiters may still be working, or the round may end without a verdict; either is recorded on-chain when it happens. This page has stopped checking." with the button "Check again".'
    m = meta('listing-validated'); s['listing-validated'] = f'The "List a version" page (#/list) once validated, {MK}: "Validation: ready to list", the "Validation report" (Builder status: accepted, each step ok, signed with a development key), "Baseline scan: finished" with "Sign in with your wallet to read the scan", and the "Ready to list" card (archive CIDs, record key, terms with "Invited hunters: 1", "Known issues: 1", "Declared value at risk: 1250000 USD") with the button "List on-chain".'
    s['listing-open'] = f'The same "List a version" page (#/list) after list() and fund() were sent from the maker\'s wallet: the validation report and scan cards, and under "Ready to list" the lines "Listing N created (transaction 0x…)." and "Listing N is open until … (transaction 0x…)."'
    s['listing-refused-by-server'] = f'The alert the "List a version" form (#/list) shows when the server refuses the request, {MK}: "The server refused the listing", "Nothing was built. Fix these and validate again:", and the issue "SPEC_INVALID /spec/stake/awards/HIGH: STAKE_AWARDS_NOT_MONOTONE: HIGH pays less than the class below it; awards must not decrease with severity".'
    s['listing-refused-by-builder'] = f'The "List a version" page (#/list) for a deployed-contract listing the builder refused, {MK}: "Validation: refused by the builder", the "Validation report" (Builder status: refused, "Deployed code matched to the repository: failed", "Why the builder refused" naming BYTECODE_MISMATCH), "Baseline scan: not run: the listing was not issued", no "List on-chain", and the button "Edit and validate again".'
    i = ids(meta('listing-funded-from-its-page')); s['listing-funded-from-its-page'] = f'Listing {i["id"]}\'s own page (#/fund/{i["id"]}) with {MK}, right after "Fund and open" was sent from this page: the warning "Before you send a proof", the summary with the state pill "open" and its terms (the test stack\'s confirmation size prints as a 78-digit number), the green line "Listing {i["id"]} is open until … (transaction 0x…)." and the "Close" panel still saying "Escrow that comes back: 0 ETH." from the read before funding; the claims, top-up and renew panels are not drawn until the page is read again.'
    i = ids(meta('listing-disclosure-key')); s['listing-disclosure-key'] = f'The summary card of listing {i["id"]}\'s page (#/fund/{i["id"]}), {NOW}: maker, state "open", listing archive CID, the disclosure key as its age recipient and as the on-chain bytes32 with copy buttons and the note that they are one key in two encodings, then the terms (awards, bond, windows, open to every hunter, known issues, narrow INVALID band, confirmation size).'
    s['listing-other-listings'] = f'The "Other listings of this repository" card of listing {i["id"]}\'s page (#/fund/{i["id"]}), {NOW}: the intro that each listing is a stake on one version, then one line per other listing of https://github.com/acme/vault ("Listing N at <commit>: open"), each a link to that listing\'s page.'
    i = ids(meta('listing-top-up')); s['listing-top-up'] = f'The "Top up the escrow" panel on a depleted listing\'s page (#/fund/{i["id"]}), {NOW}: "Escrow now: 0 ETH. Top award: 2 ETH.", "Owed to hunters: 0.4 ETH. A top-up pays this first.", the warning that the listing is depleted and reopens with 2.4 ETH or more, the amount 1 typed, "Of this, 0.4 ETH goes to hunters who are owed it and 0.6 ETH to the escrow, which will then hold 0.6 ETH." and the button "Top up, paying 1 ETH".'
    i = ids(meta('listing-renew')); s['listing-renew'] = f'The "Renew" panel on listing {i["id"]}\'s page (#/fund/{i["id"]}) with {MK}, right after a renewal: the intro, "The listing fee is paid until …" (30 days later than before), the green line "Renewed (transaction 0x…). The listing fee is paid until …", "Listing fee for 30 more days: 0.01 ETH" and the button "Renew for 30 days, paying 0.01 ETH".'
    i = ids(meta('listing-close')); s['listing-close'] = f'The "Close" panel on listing {i["id"]}\'s page (#/fund/{i["id"]}), {NOW}, after its first step: the intro on what closing does, "Escrow that comes back: 2 ETH.", and the two buttons "Close listing {i["id"]} and take back 2 ETH" and "Keep it open".'
    i = ids(meta('listing-withdraw')); s['listing-withdraw'] = f'The "Withdraw" panel on a listing page (#/fund/{i["id"]}) with the fee recipient\'s wallet connected (0x90F79bf6EB2c4f870365E785982E1f101E93b906): the intro on what the contract holds for a wallet, "The contract holds 0.08 ETH for 0x90F7…b906." and the button "Withdraw 0.08 ETH".'
    s['listing-scan'] = f'The "Baseline scan" card on the "List a version" page (#/list) after the maker\'s wallet signed in to read it: "Baseline scan: finished", the notice that it is for the maker only, scan status, the tools, the files in scope, and the findings list (for example "semgrep verdikta.solidity.tx-origin-auth (error), src/Vault.sol line 12: …"); the findings are the test stack\'s stand-in scan.'
    i = ids(meta('roll-forward')); s['roll-forward'] = f'The "Roll forward" panel on listing {i["id"]}\'s page (#/fund/{i["id"]}), {NOW}: the intro, the "Successor listing" select showing "Listing 17: <commit>, escrow 2 ETH, open since …", picked among the maker\'s other open listings of the repository, and the button "Roll forward to listing 17".'
    m = meta('project-refused'); s['project-refused'] = f'The "List a version" page (#/list) for a listing refused before any build, {MK}: "Validation: refused by the builder", the red line "Refused: NO_PROOF_FILE: The listed commit has no file at .verdikta/stake-control.json…", "Baseline scan: not run: the listing was not issued" and the button "Edit and validate again".'
    s['project-contract-form'] = f'The "The deployment\'s signature" panel of the "List a version" form (#/list) for a deployed-contract listing, {NOW}: the intro, the button "Show the message to sign", "The message to sign" (Verdikta stake attestation: control of a deployment, naming the maker and the artifact hash), the button "Sign with the connected wallet", "Signer address" and "Signature (0x hex)" filled by it (here a wallet that is not the deployment\'s owner, which the server then refuses), and the empty "Creation transaction hash (a deployer only)" field.'
    m = meta('project-contract-yes'); l = re.search(r'Listing (\d+)', m['targetText']).group(1)
    s['project-contract-yes'] = f'The card of listing {l} (a deployed-contract listing) on its record page ({m["route"][:20]}…), {MK}: state "open", label "staked", escrow, bond, award table, "Staker named by the repository: yes" with what it rests on (the proof file, commit, ref and the git commands to check it) and "Staker controls the deployment: yes" with the owner\'s signature, the block it was read at and the cast commands to check it.'
    m = meta('project-repository'); l = re.search(r'Listing (\d+)', m['targetText']).group(1)
    s['project-repository'] = f'The card of listing {l} on its record page ({m["route"][:20]}…), {NOW}: state "open", label "staked", escrow remaining 2 ETH, hunter bond 0.02 ETH, the award table, and "Staker named by the repository: yes" with "What it rests on": the file .verdikta/stake-control.json at the listed commit, the address it names, the branch refs/heads/main, when it was last checked, and the git commands to check it yourself.'
    s['project-record-replay'] = f'The "Not counted" section of the same record page, {NOW}: the intro that these listings are on-chain but have no valid builder signature or no proof from the project, then the replayed listing with its maker (0x15d3…6A65), state, and why it does not count (the proof file names another address); no amount is shown.'
    s['project-badge'] = f'The "Badge" panel of that record page, {NOW}: the intro "The badge shows the live state of the stake on this hash…", the badge image, and its Markdown and HTML embed codes with copy buttons.'
    m = meta('record-badge'); s['record-badge'] = f'The "Badge" panel of a record page ({m["route"][:20]}…), {NOW}: the intro, the live badge image, and the Markdown and HTML embed codes with copy buttons.'
    m = meta('project-fork'); s['project-fork'] = f'The "Artifact" card of a record page ({m["route"][:20]}…), {NOW}: kind repository, the artifact hash, repository and commit, "Fork: The host\'s API says this repository is a fork of https://github.com/acme/vault." with the note that a plain copy pushed elsewhere cannot be detected, and the counts of listings that count.'
    i = ids(meta('project-no-commit-offer')); s['project-no-commit-offer'] = f'The "Commits" card on a not-counted listing\'s page (#/fund/{i["id"]}), {NOW}: "This site offers no commit on this listing: The file at .verdikta/stake-control.json in the listed commit names another address than this listing\'s maker."'
    i = ids(meta('project-warning')); s['project-warning'] = f'The warning every listing page carries, here on #/fund/{i["id"]}, {NOW}: "Before you send a proof", that a committed proof is encrypted to the staker\'s disclosure key so the staker reads it first, and that the code may exist elsewhere in forks, copies and other deployments.'
    m = meta('record-page'); s['record-page'] = f'A whole record page ({m["route"][:20]}…), {NOW}: "Record" with the sections Artifact, the "Before you send a proof" warning, Stakes (each listing\'s card), History (claims, verdicts by outcome, disputes), Valid findings, Lineage and Found later, Bad-disclosure flags, Badge, and "What a record says, and what it does not".'
    m = meta('record-integrity'); s['record-integrity'] = f'A whole record page ({m["route"][:20]}…), {NOW}, for a version with claims that failed integrity: the same sections as record-page.png, with History counting "Claims that failed integrity" by check, apart from the other duplicates.'
    l = re.search(r'Listing (\d+)', meta('record-integrity-listing')['targetText']).group(1)
    s['record-integrity-listing'] = f'The card of listing {l} on that record page, {NOW}: state "open", label "under-staked", escrow remaining 5 ETH, bond, award table, "Staker named by the repository: yes" with what it rests on, and the listing\'s own counts of claims that failed integrity.'
    s['record-integrity-history'] = f'The "History" card of that record page, {NOW}: claims committed 6, judged 6, pending 0, disputes filed 0, verdicts by outcome (INVALID 1, DUPLICATE 5), "Claims that failed integrity: 2" with the checks that failed and how many claims name each, other duplicates, and the neutral note on what a failed check means.'
    m = meta('record-safeguards'); s['record-safeguards'] = f'A whole record page ({m["route"][:20]}…), {NOW}, for a listing made with a 25-point narrow INVALID floor and confirmation size 0: History counts one narrow INVALID (bond returned) and one confirmation round ("same outcome 1"), the listing card states its floor and "0: every counted award waits for the dispute panel", and the valid HIGH finding names "the confirmation: the dispute panel gave the same outcome".'
    return s

def copy_boxes(src, dst):
    # An element capture's PNG starts at the element's page rect floored to whole CSS pixels (Playwright's
    # enclosingIntRect), so the helper's boxes, relative to the element's exact top-left, are moved by that
    # fraction: the numbers written are relative to the PNG's top-left. The "target" entry stays the element's page rect.
    import math
    bs = json.load(open(src))
    if bs and bs[0]['tag'] == 'target':
        t = bs[0]
        fx = t['x'] - math.floor(t['x'] + 1e-3)
        fy = t['y'] - math.floor(t['y'] + 1e-3)
        for b in bs[1:]:
            b['x'] = round(b['x'] + fx, 2)
            b['y'] = round(b['y'] + fy, 2)
    json.dump(bs, open(dst, 'w'), indent=1, ensure_ascii=False)
    open(dst, 'a').write('\n')

def main():
    os.makedirs(OUT, exist_ok=True)
    out = []
    sa = states()
    skip = lambda n: n.endswith('-dark') or n.endswith('-phone') or n.startswith('phone-')
    names = sorted(f[:-4] for f in os.listdir(A) if f.endswith('.png') and not skip(f[:-4]))
    missing = [n for n in names if n not in sa]
    assert not missing, missing
    for n in names:
        m = meta(n)
        shutil.copyfile(os.path.join(A, n + '.png'), os.path.join(OUT, n + '.png'))
        copy_boxes(os.path.join(A, n + '.boxes.json'), os.path.join(OUT, n + '.boxes.json'))
        w, h = size(os.path.join(OUT, n + '.png'))
        out.append({'file': n + '.png', 'width': w, 'height': h, 'route': m['route'], 'state': sa[n], 'set': 'A', 'kind': m['kind'], 'boxes': n + '.boxes.json', 'walletRole': m['walletRole']})
    for e in json.load(open(os.path.join(B, 'flow-manifest.json'))):
        n = e['file'][:-4]
        shutil.copyfile(os.path.join(B, n + '.png'), os.path.join(OUT, n + '.png'))
        copy_boxes(os.path.join(B, n + '.boxes.json'), os.path.join(OUT, n + '.boxes.json'))
        w, h = size(os.path.join(OUT, n + '.png'))
        row = {'file': e['file'], 'width': w, 'height': h, 'route': e['route'], 'state': e['state'], 'set': 'B', 'kind': e['kind'], 'boxes': n + '.boxes.json', 'walletRole': e['walletRole']}
        if e.get('note'): row['note'] = e['note']
        out.append(row)
    out.sort(key=lambda r: (r['set'], r['file']))
    json.dump(out, open(os.path.join(OUT, 'manifest.json'), 'w'), indent=1, ensure_ascii=False)
    open(os.path.join(OUT, 'manifest.json'), 'a').write('\n')
    print(len(out), 'files;', sum(1 for r in out if r['set'] == 'A'), 'in set A,', sum(1 for r in out if r['set'] == 'B'), 'in set B; source commit', COMMIT)

main()

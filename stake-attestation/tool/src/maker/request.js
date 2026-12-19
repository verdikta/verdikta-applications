// maker request (node P50): the listing page's request, from a folder. The site builds the listing's environment and
// signs it, which takes minutes to hours, and a process can stop anywhere on the way. The rules that make that
// harmless:
//
//   - The draft's disclosure key is the folder's, or nothing is asked of anyone (folder.js heldDraft).
//   - Nothing is signed or sent without `acknowledge` (--yes): the run says what it would do, and stops.
//   - Before anything is signed, the site's status names this tool's chain and contract, and the sign-in message is
//     one the tool built itself (site.js).
//   - The signed request is saved before it is sent, and its id as soon as the site answers. A run again sends those
//     same bytes with that same sign-in, which the site takes once, or goes on from the saved id: one signature
//     never starts two builds, and a draft with a request under way or ready gets no second one. The signed request
//     is forgotten only on a definite no: any other answer may mean the site took it. And when the site says no to
//     a request that was tried before with no answer, it may have taken it then: the folder keeps a mark, saved
//     before anything is removed and kept until a new request is saved over it, and no other request goes out from
//     the folder unless the run is told to (--send-again).
//   - A request the site refuses, or a build that fails, is said by the site's code and issues, and the folder is as
//     it was before it asked: no request and no state file, so it can request again once the draft is changed.
//   - One folder holds one listing: while a request is saved, under way or ready, a changed draft is refused, so no
//     request of another draft can replace it or take its files with it.
//
// The baseline scan is the maker's alone: the site hands it out for a second sign-in, read-scan, held the same way.
import { AbiCoder, getAddress, isAddress, keccak256 } from 'ethers';
import { DEFAULT_LISTING_CLASS } from '@verdikta/stake-attestation-shared/class-presets';
import { isCidShaped } from '@verdikta/stake-attestation-shared/execution-evidence';

import { within } from '../context.js';
import { fail } from '../errors.js';
import { heldDraft, listDiffers, loadListingState, readBytes, readSaved, requestBody, requestDigest, saveJson } from './folder.js';
import { CALL_TIMEOUT_MS, codeOf, holdSiteToChain, signIn, siteCall } from './site.js';

const LIST_ACTION = 'list-version';
/** A ready listing's scan in this state was not run and has nothing to read; in any other it has, or is asked again. */
const NO_SCAN = 'not_run';
const HASH = /^0x[0-9a-fA-F]{64}$/;
export const REQUEST_WAIT_MAX_MS = 15 * 60 * 1000;
const POLL_MS = 5000;
/** What a request leaves in the folder beside its state: forgotten with it, so no answer outlives its request. */
const ANSWER_FILES = Object.freeze(['request.json', 'view.json', 'validation-report.json', 'list.json', 'scan.json']);
const ID = /^[0-9a-f]{32}$/;

const text = (v) => (typeof v === 'string' ? v : '');
/** A value as JSON with every object's keys in order: two saved values are the same when this text is. */
/**
 * Whether a ready view is a whole answer, and this wallet's: every argument list() takes (the contract's own encoding
 * of the call says so), both archive CIDs, the artifact hash and the accepted report for them. Only such a one is saved.
 */
/**
 * The contract's artifactHashOf (StakeAttestation.sol), which is pure: keccak256(abi.encode(uint8 kind, repo,
 * baseCommit)) for a repository, with the chain id (uint64) and the address after them for a deployed contract.
 */
export function artifactHashOf(a) {
  const coder = AbiCoder.defaultAbiCoder();
  return keccak256(Number(a.kind) === 0 ? coder.encode(['uint8', 'string', 'string'], [0, a.repo, a.baseCommit]) : coder.encode(['uint8', 'string', 'string', 'uint64', 'address'], [a.kind, a.repo, a.baseCommit, a.chainId, a.addr]));
}

function whole(ctx, view, maker) {
  // a view that says it is not ready is not a ready answer, whatever else it holds
  if (view?.status !== 'ready') return false;
  try {
    ctx.encode('list', [view.list.params, view.list.listingCid, view.list.disputeCid, view.list.knownIssueIds]);
    // the hash it names is the hash of the artifact those arguments name, as the contract will compute it
    // (written as the site's record routes take a hash: 0x and 64 hex digits, in either case)
    if (!HASH.test(text(view.artifactHash)) || view.artifactHash.toLowerCase() !== artifactHashOf(view.list.params.artifact)) return false;
  } catch {
    return false;
  }
  // the accepted report is this wallet's, for the repository and the commit of those arguments, as the site holds its own
  const { artifact } = view.list.params;
  const report = view.validationReport;
  const mine = (address) => text(address).toLowerCase() === maker.toLowerCase();
  return isCidShaped(view.list.listingCid) && isCidShaped(view.list.disputeCid) && mine(view.maker)
    && report?.status === 'accepted' && mine(report.control?.maker) && report.control.repo === artifact.repo && report.control.commit === artifact.baseCommit;
}

/**
 * The folder's view.json when it is a whole ready answer with an id of the site's form, for the wallet it names (this
 * one's or another's: a folder restored without its state may be run with another wallet, and that answer is no less
 * the folder's); else null.
 */
function wholeSaved(ctx, ws) {
  let view = null;
  try {
    view = readSaved(ws, 'view.json');
  } catch (err) {
    if (err.code !== 'SAVED_ANSWER_CHANGED') throw err; // missing or spoiled: no answer; unreadable stops the run
  }
  return view && ID.test(text(view.id)) && isAddress(text(view.maker)) && whole(ctx, view, view.maker) ? view : null;
}

/**
 * A scan's answer for request `id`, over (done or error) and in one of the server's two forms: the builder's
 * document, with its own outcome (ok or error) and its findings, or no document and the error that says why. Null
 * for anything else: nothing else is saved as a scan or read back as one, and what is saved names its request.
 */
function scanOf(j, id) {
  if (!j || typeof j !== 'object' || j.id !== id || !['done', 'error'].includes(j.status)) return null;
  if (j.scan && ['ok', 'error'].includes(j.scan.status) && Array.isArray(j.scan.findings)) return { id, status: j.status, scan: j.scan, error: null };
  const code = !j.scan && j.error && typeof j.error === 'object' ? codeOf(j.error.code, '') : '';
  return code ? { id, status: j.status, scan: null, error: { code, detail: text(j.error.detail) } } : null;
}
const canon = (v) => JSON.stringify(v, (_k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));
/**
 * The saved answer of a ready request, held together before anything is said or signed on it: view.json is this
 * request's, says ready and is whole for this wallet, and list.json and validation-report.json are what it holds, in any
 * order of keys. What maker open reads (node P57).
 * @throws {ToolError} SAVED_ANSWER_CHANGED
 */
export function readyAnswer(ctx, ws, req, maker) {
  const view = readSaved(ws, 'view.json');
  if (view.id !== req.id) throw fail('SAVED_ANSWER_CHANGED', 'view.json is the answer to another request.');
  if (!whole(ctx, view, maker)) throw fail('SAVED_ANSWER_CHANGED', 'view.json is not a whole answer for this wallet.');
  for (const [name, part] of [['list.json', view.list], ['validation-report.json', view.validationReport]]) {
    if (canon(readSaved(ws, name)) !== canon(part)) throw fail('SAVED_ANSWER_CHANGED', `${name} is not what view.json holds.`);
  }
  return { view, list: view.list };
}

/** An issue as the site wrote it, cut to what is printed: a code, where, and the site's sentence. */
const issue = (i, where) => ({ code: codeOf(i?.code), path: text(where ?? i?.path), detail: text(i?.detail) });

/** What a refusal or a failure says: the site's code, and each issue it names. */
function refusalOf(view) {
  if (view.status === 'error') return { code: codeOf(view.error?.code, 'ERROR'), issues: [issue(view.error, '')] };
  const reported = Array.isArray(view.validationReport?.refusals) ? view.validationReport.refusals.map((r) => issue(r, text(r?.step))) : [];
  const issues = view.refusal ? [issue(view.refusal, ''), ...reported] : reported;
  return { code: issues[0]?.code ?? 'REFUSED', issues };
}

/** The request, said before it is signed: who asks, what for, where it goes. */
const requestNotice = (ctx, body, key) => [
  `This asks ${ctx.site} to build and sign a listing of ${text(body.spec.repo)} at ${text(body.spec.baseCommit)}, with ${body.maker} as its maker.`,
  `Disclosure key: ${key.recipient} (${key.bytes32}), this folder's. Hunters encrypt their proofs to it.`,
  `Invited hunters: ${body.allowlist.length || 'none, so every hunter may commit'}. Known issues: ${body.knownIssues?.length ?? 0}.`,
  `Jury class: ${body.juryClass ?? `${DEFAULT_LISTING_CLASS}, as the site gives a request that names none`}.`,
  'It signs a sign-in message for this request with the wallet, and a second one to read the baseline scan. A sign-in message is not a transaction: it costs nothing and moves no funds. Nothing goes to the chain.',
].join('\n');

const SCAN_SIGN_IN = 'Reading the baseline scan takes a sign-in message signed with the wallet, which costs nothing and moves no funds.';

/** What a run with --yes would do from the folder's stage: a new request, the saved one sent again, or a build followed. */
function stageNotice(ctx, req, body, key, unanswered) {
  if (req?.stage === 'ready') return `The listing is ready and saved. Its baseline scan is not read yet. ${SCAN_SIGN_IN}`;
  if (req?.stage === 'sent') return `This folder's request ${req.id} is with ${ctx.site}: this follows its build, signs nothing new for it, and then reads the baseline scan. ${SCAN_SIGN_IN} Nothing goes to the chain.`;
  if (req?.stage === 'signed') return `This folder holds a request signed by a run that stopped before the site's answer reached it: this sends those same bytes with that same sign-in, signs nothing new for it, follows the build and reads the baseline scan. ${SCAN_SIGN_IN} Nothing goes to the chain.`;
  return `${requestNotice(ctx, body, key)}${unanswered ? '\nAn earlier request for this draft may have been taken: this one would be a second build.' : ''}`;
}

export async function runRequest(ctx, { listingDir, acknowledge = false, wait = false, maxWaitMs = REQUEST_WAIT_MAX_MS, sendAgain = false }) {
  // with `wait`, the time given is the whole run's, from here: the chain's answers are part of it
  const until = ctx.now() + Math.min(REQUEST_WAIT_MAX_MS, maxWaitMs);
  const maker = await ctx.hunterAddress();
  const { ws, key, draft } = heldDraft(ctx, listingDir);
  if (wait) await within(ctx.ensureChain(), Math.max(1, until - ctx.now()), () => fail('RPC_UNAVAILABLE', 'The time given to wait is over.'));
  else await ctx.ensureChain();
  const body = requestBody(draft, maker);
  const digest = requestDigest(body);

  return ws.withLock(async () => {
    const state = loadListingState(ctx, ws, maker);
    const save = (request) => {
      state.request = request;
      ws.saveState(state);
    };
    /**
     * No request is saved any more, and none of its files, an answer half saved included: the folder is as it was
     * before it asked. The state goes first, so a stop on the way leaves files with no request, never the reverse.
     */
    const forget = () => {
      for (const name of ['state.json', ...ANSWER_FILES]) ws.remove(name);
      state.request = null;
    };
    /**
     * The mark of a request that was tried with no answer and then refused: it may have been taken. It is saved over
     * the state in one step, before anything of that request is removed, so no stop on the way leaves a folder that
     * would ask anew by itself.
     */
    const mark = () => {
      save(req = { digest, site: ctx.site, stage: 'unanswered' });
      for (const name of ANSWER_FILES) ws.remove(name);
    };
    let req = state.request;
    if (req && req.site !== ctx.site) throw fail('STATE_MISMATCH', `Its request was sent to ${req.site}.`);
    // A request the site took has an id of its form, and only such an id is ever saved: one that is not (or none, at a
    // stage that has one) is a state.json this tool did not write. Refused as it is, before the site is asked anything
    // on it and before anything is removed: a site answers 404 for an id of no request at all.
    if (req && (['sent', 'ready'].includes(req.stage) || req.id !== undefined) && !ID.test(text(req.id))) throw fail('STATE_INVALID', 'Its request id is not one the site gives.');
    // A whole ready answer in the folder is the end of a request, and only a state at sent with that answer's id, or at
    // ready, leads to it (a ready state holds its answer to its own id below, as it did). Any other (a state.json
    // restored from an older backup, or none) is older than the answer: a run on it would replay a spent sign-in, ask
    // anew or follow another id, and each of those ends by removing the answer, the only copy once the site has
    // forgotten the request. Refused, before anything is asked or removed.
    const stray = req?.stage === 'ready' ? null : wholeSaved(ctx, ws);
    if (stray && stray.maker.toLowerCase() !== maker.toLowerCase()) {
      throw fail('SAVED_ANSWER_CHANGED', `view.json is the whole answer to request ${stray.id} for the wallet ${getAddress(stray.maker)}, not this one: every file was kept. Run with that wallet, or request the listing from a new folder.`);
    }
    if (stray && !(req?.stage === 'sent' && stray.id === req.id)) {
      throw fail('SAVED_ANSWER_CHANGED', `view.json is the whole answer to request ${stray.id}, which this folder's state does not lead to: every file was kept. Restore state.json from the same backup as the answer, or request the listing from a new folder.`);
    }
    // With that mark the tool cannot know whether a build is under way, so it sends no other request from this
    // folder unless it is told to (--send-again), and none for another draft: one folder holds one listing.
    const unanswered = req?.stage === 'unanswered';
    if (unanswered && req.digest !== digest) throw fail('REQUEST_UNANSWERED', 'The draft has changed since, and one folder holds one listing: request the changed draft from a new listing folder, or restore the draft and run request with --send-again.');
    if (req && req.digest !== digest) throw fail('DRAFT_CHANGED');
    if (unanswered && sendAgain !== true) throw fail('REQUEST_UNANSWERED', 'A new request for this draft is a second build, counted against the maker wherever the site keeps a limit on builds: to send one all the same, run request with --send-again.');
    // --send-again is for that mark, and for going on with the request it made: with neither, there is nothing to send again
    if (sendAgain === true && !unanswered && req?.again !== true) throw fail('NOTHING_TO_SEND_AGAIN');
    let last = 'pending'; // the build's status as the site last gave it
    const result = (status, extra = {}) => ({ id: req?.id ?? null, site: ctx.site, maker, status: text(status), pending: false, ...extra });
    /**
     * The saved answer of a ready request, held together before anything is said or signed on it: it is this
     * request's, and list.json, which a sender reads, is the arguments the site answered, CIDs and all.
     */
    const answer = ({ complete = false } = {}) => {
      const view = readSaved(ws, 'view.json');
      if (view.id !== req.id) throw fail('SAVED_ANSWER_CHANGED', 'view.json is the answer to another request.');
      if (!whole(ctx, view, maker)) throw fail('SAVED_ANSWER_CHANGED', 'view.json is not a whole answer for this wallet.');
      // The two files made from the view are what it holds. With `complete`, after a stop that came before they were
      // written, one that is not there is made from it, once every one that is there has been held to it.
      const parts = [['list.json', view.list], ['validation-report.json', view.validationReport]];
      const unwritten = parts.filter(([name]) => complete && readBytes(ws, name) === null);
      for (const [name, part] of parts) {
        if (!unwritten.some(([made]) => made === name) && canon(readSaved(ws, name)) !== canon(part)) throw fail('SAVED_ANSWER_CHANGED', `${name} is not what view.json holds.`);
      }
      for (const [name, part] of unwritten) saveJson(ws, name, part);
      return { view, list: view.list };
    };
    /** The folder's saved scan, if it is this request's; a file that is gone, spoiled or another's is no scan. */
    const savedScan = () => {
      const raw = readBytes(ws, 'scan.json');
      try {
        return scanOf(JSON.parse(raw), req.id);
      } catch {
        return null;
      }
    };
    const done = () => {
      const { view, list } = answer();
      // the page's check, on every ready answer: said here and acted on by whatever sends list(), never by this verb
      const differs = listDiffers(draft, list);
      // the scan ran only if the site says done and its document says ok: any other is said as failed, with its code
      const scan = req.scan === 'saved' ? savedScan() : null;
      const ran = scan?.status === 'done' && scan.scan?.status === 'ok';
      const said = { scan: req.scan, scanStatus: scan ? (ran ? 'ok' : 'error') : null, scanError: scan && !ran ? codeOf((scan.scan?.error ?? scan.error)?.code, '') || null : null, findings: scan?.scan ? scan.scan.findings.length : null };
      return result('ready', { artifactHash: view.artifactHash, listingCid: list.listingCid, disputeCid: list.disputeCid, listMatches: differs.length === 0, listDiffers: differs, report: text(view.validationReport?.status) || null, ...said });
    };
    /**
     * A draft the site will not build, by either route: its code and its issues, and nothing left saved. But for the
     * mark, when a request for the draft was tried before or went unanswered: what the site takes for a valid draft
     * is its setting and can change, so a no now says nothing of that one.
     */
    const invalid = (answer, uncertain) => {
      if (uncertain) mark();
      else forget();
      return result('invalid', { code: codeOf(answer.json.error), issues: (Array.isArray(answer.json.issues) ? answer.json.issues : []).map((i) => issue(i)), ...(uncertain ? { unanswered: true } : {}) });
    };
    // A whole answer in the folder is this request's answer, whatever a stop left the state at: one saved just before
    // the state was is taken from the folder, with nothing asked of a site that may have forgotten the request.
    if (req?.stage === 'sent') {
      let saved = null;
      try {
        saved = readSaved(ws, 'view.json');
      } catch (err) {
        if (err.code !== 'SAVED_ANSWER_CHANGED') throw err;
      }
      // Only a folder with no whole view of this request goes on following the build. With one, the view is saved
      // first and the two files made from it after, so a stop between them left a view to make them from.
      const found = saved?.id === req.id && whole(ctx, saved, maker);
      if (found) save(req = { ...req, stage: 'ready', scan: answer({ complete: true }).view.scan?.status === NO_SCAN ? NO_SCAN : 'unread' });
    }
    if (req?.stage === 'ready') {
      answer();
      // the scan's file says whether it is in the folder, whatever a stop left the state at; one that is gone is read again
      const scan = savedScan() ? 'saved' : req.scan === 'saved' ? 'unread' : req.scan;
      if (scan !== req.scan) save(req = { ...req, scan });
      if (req.scan !== 'unread') return done();
    }
    if (!acknowledge) {
      ctx.notice(stageNotice(ctx, req, body, key, unanswered));
      throw fail('NEEDS_ACKNOWLEDGEMENT');
    }
    // Only a run with its --yes removes anything: files with no request, which a stop while one was forgotten or
    // marked left. The mark itself stays until the new request is saved over it.
    if (!req || unanswered) for (const name of ANSWER_FILES) ws.remove(name);
    /**
     * A call to the site. With `wait`, the time given is the whole run's: no call is started once it is over, and each
     * has what is left of it. `expired` on its error says the end of that time cut it short, which is the wait running
     * out; a call over its own time, or failing, is the site's. A call with `own` time is never cut short by the wait:
     * the request itself, whose answer must not be lost to a clock.
     */
    /** Throws once the time given is over: before each call, and just before the wallet signs anything. */
    const inTime = () => {
      if (wait && ctx.now() >= until) throw Object.assign(fail('SITE_UNAVAILABLE', 'The time given to wait is over.'), { expired: true });
    };
    const call = async (name, o = {}, via = siteCall, own = false) => {
      if (!own) inTime();
      const left = until - ctx.now();
      try {
        return await via(ctx, name, { ...o, ...(wait && !own ? { timeoutMs: left } : {}) });
      } catch (err) {
        throw Object.assign(err, { expired: wait && !own && err.timedOut === true && left < CALL_TIMEOUT_MS });
      }
    };
    /** A 404 that is the site's own word for a request it no longer has; any other 404 is the site's failure. */
    const gone = (answer) => {
      if (answer.status === 404 && answer.json.error !== 'LISTING_NOT_FOUND') throw fail('SITE_UNAVAILABLE', `It answered 404, ${codeOf(answer.json.error)}, which is not its word for a request it has forgotten.`);
      return answer.status === 404;
    };
    // Every run that goes on from here signs or sends something: first, the site is this deployment's.
    try {
      await call('status', {}, (c, _name, o) => holdSiteToChain(c, o));
    } catch (err) {
      // a run that only follows a build it has sent is still following it when its time runs out here
      if (err.expired && req?.stage === 'sent') return result(last, { pending: true });
      // And a listing that is ready and saved is ready still when the site cannot be asked, for its time or the
      // run's: what the folder holds is said, with the scan unread for the next run. A site that answers for
      // another chain or contract is a wrong setting, and is said as at any other stage.
      if (req?.stage === 'ready' && err.code === 'SITE_UNAVAILABLE') return done();
      throw err;
    }

    // The request: signed here, or saved by a run that stopped before the site's answer reached the folder.
    if (!req || unanswered) {
      const asked = await call('challenge', { body });
      if (asked.status === 400) return invalid(asked, unanswered);
      if (asked.status !== 200) throw fail('SITE_REFUSED', `${codeOf(asked.json.error, `HTTP ${asked.status}`)}. Nothing was signed.`);
      const auth = await signIn(ctx, asked.json, { action: LIST_ACTION, resource: `list-request:${digest}`, hold: inTime });
      saveJson(ws, 'request.json', body);
      save(req = { digest, site: ctx.site, stage: 'signed', auth, ...(unanswered ? { again: true } : {}) });
      await ctx.step('request:signed');
    }
    if (req.stage === 'signed') {
      // the request the wallet signed for: the draft's digest is the saved one's, so this body is those bytes, with
      // or without the file that recorded them, and the sign-in is the saved one, never a new one
      if (readBytes(ws, 'request.json') === null) saveJson(ws, 'request.json', body);
      // That it may have reached the site is saved just before it goes. The time given is looked at once that note
      // is saved, with nothing between that look and the send: if it has run out, nothing is sent and the note is
      // taken back. A no to a request never tried before, in a folder with no mark, is a plain no; any other no
      // may come after a request that was taken.
      const untried = req;
      const first = req.tried !== true && req.again !== true;
      if (req.tried !== true) save(req = { ...req, tried: true });
      try {
        inTime();
      } catch (err) {
        if (req !== untried) save(req = untried);
        throw err;
      }
      const sent = await call('submit', { body: { ...body, auth: req.auth } }, siteCall, true);
      if (sent.status === 202 && ID.test(text(sent.json.id))) {
        last = text(sent.json.status) || last;
        save(req = { digest, site: req.site, stage: 'sent', id: sent.json.id, ...(req.again ? { again: true } : {}) });
        await ctx.step('request:sent');
      } else if (sent.status >= 400 && sent.status < 500) {
        // a definite no: the draft is refused, the sign-in is spent, or the site takes no request now
        if (sent.status === 400) return invalid(sent, !first);
        const refused = sent.status === 401 || sent.status === 403;
        if (first) forget();
        else mark();
        const then = first ? 'It was tried this once, so no request was taken: run request again to send a new one.'
          : 'A request for this draft was tried before with no answer, and may have been taken then: if so, that build cannot be followed from here. The folder keeps a mark of this, and request sends another for this draft only with --send-again.';
        throw fail(refused ? 'REQUEST_NOT_TAKEN' : 'SITE_REFUSED', `${codeOf(sent.json.error, `HTTP ${sent.status}`)}. ${then}`);
      } else {
        // neither a yes with an id nor a no: the site may have taken it, so the signed request stays saved
        throw fail('SITE_UNAVAILABLE', `It answered ${sent.status}${codeOf(sent.json.error, '') && `, ${codeOf(sent.json.error)},`} to the request, with no id to follow.`);
      }
    }

    // The build: followed by its id until it is over. Without `wait` that is one look. With it, the time given is the
    // whole run's: no look is started once it is over, each look has what is left of it, and a build that is not over
    // by then is said as still pending, with the last status the site gave.
    if (req.stage === 'sent') {
      const poll = ctx.pollMs ?? POLL_MS;
      for (;;) {
        let got;
        try {
          got = await call('view', { id: req.id });
        } catch (err) {
          if (err.expired) return result(last, { pending: true });
          throw err;
        }
        if (gone(got)) {
          forget();
          throw fail('LISTING_LOST', `Request ${req.id}.`);
        }
        if (got.status !== 200) throw fail('SITE_UNAVAILABLE', `${codeOf(got.json.error, `HTTP ${got.status}`)}.`);
        const view = got.json;
        // an answer about another request says nothing of this one: it is neither saved nor taken for a refusal
        if (view.id !== req.id) throw fail('SITE_UNAVAILABLE', `It answered request ${req.id} with another request's listing.`);
        if (view.status === 'refused' || view.status === 'error') {
          const said = result(view.status, refusalOf(view));
          forget();
          return said;
        }
        if (view.status === 'ready') {
          // saved only whole: an answer short of any part leaves the request as it was
          if (!whole(ctx, view, maker)) throw fail('SITE_UNAVAILABLE', 'Its ready listing lacks arguments list() can take for this wallet, an archive CID, the artifact hash or the accepted report.');
          saveJson(ws, 'view.json', view);
          saveJson(ws, 'validation-report.json', view.validationReport);
          saveJson(ws, 'list.json', view.list);
          save(req = { ...req, stage: 'ready', scan: view.scan?.status === NO_SCAN ? NO_SCAN : 'unread' });
          await ctx.step('request:ready');
          break;
        }
        // not over: another look only if its wait fits in what is left of this run's time
        last = text(view.status) || last;
        if (!wait || ctx.now() + poll >= until) return result(last, { pending: true });
        await ctx.sleep(poll);
      }
    }

    // The scan, for this wallet alone. When the run's time is over before it is read, the listing is ready all the
    // same, and the scan stays unread for the next run: nothing is signed for it past that time.
    if (req.scan === 'unread') {
      let asked;
      let got = null;
      try {
        asked = await call('scanChallenge', { id: req.id });
        if (asked.status === 200) got = await call('scan', { id: req.id, body: await signIn(ctx, asked.json, { action: 'read-scan', resource: `listing:${req.id}`, hold: inTime }) });
      } catch (err) {
        if (!err.expired) throw err;
      }
      if (!asked || (asked.status === 200 && !got)) return done();
      if (gone(asked) || (got && gone(got))) {
        // the site forgot the request (it keeps them in memory): the listing is saved here, and its scan is gone
        save(req = { ...req, scan: 'lost' });
        return done();
      }
      if (asked.status !== 200) throw fail('SITE_REFUSED', `${codeOf(asked.json.error, `HTTP ${asked.status}`)}. The listing is saved; its scan was not read.`);
      if (got.status !== 200) throw fail('SITE_REFUSED', `${codeOf(got.json.error, `HTTP ${got.status}`)}. The listing is saved; its scan was not read.`);
      const scan = scanOf(got.json, req.id);
      if (!scan) throw fail('SITE_UNAVAILABLE', 'Its answer is not this request\'s scan: another request\'s, or neither a document with its findings nor an error with its code. The listing is saved; its scan was not read.');
      saveJson(ws, 'scan.json', scan);
      save(req = { ...req, scan: 'saved' });
      await ctx.step('request:scan-saved');
    }
    return done();
  });
}

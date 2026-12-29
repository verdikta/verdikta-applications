// StakeAttestationGuide.nextStep(claimId): the call due on a claim now, as a transaction anyone
// may send, or what the claim waits for (dispatcher TODO, next iteration, item 15). Tested by
// following it: a stranger with nothing but the guide's answer sends each call as it stands, and
// the claim reaches its end. At every look two properties are checked:
//   sound:    a call the guide names passes when sent now, by a stranger;
//   complete: when the guide names a wait, none of the calls a keeper sends passes.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time, mine } = require("@nomicfoundation/hardhat-network-helpers");
const H = require("./helpers/claims");

const { ZeroAddress } = ethers;
const { ClaimState, Outcome, V, params, atCommit, freshCommit, deploy, deployDefaults, openListing, claimAs, commitAs, revealedClaim, disputeAs, appealAs } = H;
const Phase = { Draw: 1n, Beacons: 2n, Commit: 3n, Closing: 4n, Reveal: 5n };
const fresh = (overrides = {}) => params({ artifact: atCommit(freshCommit()), ...overrides });
// A round as the guide walks it on the default jury (6 seats, 5 commits needed): the fifth commit
// closes the commit phase by itself, so no CLOSE_COMMITS is due. WIDE leaves a seat spare (4
// needed, closed by the fifth), so four commits wait for T+ and then for closeCommits.
const ROUND = ["DRAW", "AWAIT_ORACLE", "PROMOTE", "AWAIT_ORACLE", "FINALIZE"];
const WIDE = { K: 6, M: 4, N: 3, P: 2, timeout: 900 };
const wide = () => { const p = fresh(); p.oracle = { ...p.oracle, jury: WIDE }; return p; };
const passes = async (signer, tx) => { try { await signer.call(tx); return true; } catch { return false; } };

async function withGuide(base) {
  const f = await base();
  const guide = await (await ethers.getContractFactory("StakeAttestationGuide")).deploy(f.sa.target);
  return { ...f, guide };
}
const plain = () => withGuide(deploy);
const confirming = () => withGuide(deployDefaults);

/** One look: the guide's answer, with the two properties checked. */
async function look(f, claimId) {
  const { sa, guide, other } = f;
  const st = await guide.nextStep(claimId);
  const agg = new ethers.Contract(await sa.aggregatorOf((await sa.getClaim(claimId)).listingId), f.aggregator.interface, other);
  const round = await sa.openRound(claimId);
  if (st.target !== ZeroAddress) {
    expect(await passes(other, { to: st.target, data: st.data, value: st.value }), `${st.action} passes as sent`).to.equal(true);
    expect([sa.target, agg.target]).to.include(st.target);
    expect(st.value).to.equal(0n);
    if (st.deadline !== 0n) expect(st.deadline).to.be.at.least(BigInt(await time.latest()));
  } else {
    expect(st.data).to.equal("0x");
    for (const name of ["finalize", "confirm", "settle", "expire", "drawJury"]) {
      expect(await passes(other, { to: sa.target, data: sa.interface.encodeFunctionData(name, [claimId]) }), `${st.action}: ${name} would pass`).to.equal(false);
    }
    if (round.requestId !== ethers.ZeroHash) {
      for (const name of ["closeCommits", "promote"]) {
        expect(await passes(other, { to: agg.target, data: agg.interface.encodeFunctionData(name, [round.requestId]) }), `${st.action}: ${name} would pass`).to.equal(false);
      }
    }
  }
  return { st, agg, round };
}

/**
 * Follow the guide to DONE. A stranger sends each call; the arbiters are played on the mock
 * (`vector`: what the jury reveals; null: nobody commits); a wait for a party is `onWait`'s to
 * use (return true when it acted), else time moves to the wait's deadline.
 * @returns the actions, in order, without repeats of a wait
 */
async function follow(f, claimId, { vector = V.HIGH, onWait = null } = {}) {
  const trace = [];
  for (let i = 0; i < 60; i++) {
    const { st, agg, round } = await look(f, claimId);
    if (trace[trace.length - 1] !== st.action) trace.push(st.action);
    if (st.action === "DONE") return trace;
    if (st.target !== ZeroAddress) {
      await (await f.other.sendTransaction({ to: st.target, data: st.data, value: st.value, gasLimit: 15_000_000 })).wait();
      continue;
    }
    if (st.action === "AWAIT_ORACLE") {
      const info = await H.roundInfo(agg, round.requestId);
      const jury = await agg.getJury(round.requestId);
      if (info.phase === Phase.Draw || info.phase === Phase.Closing) await mine(2);
      else if (info.phase === Phase.Beacons) await agg.scriptBeacons(round.requestId, 2, false);
      else if (info.phase === Phase.Commit) {
        if (vector === null) await time.increaseTo(info.deadline + 1n);
        else if (info.commits < jury.M) await agg.scriptCommits(round.requestId, jury.M);
        else await time.increaseTo(info.windowEnd + 1n);
      } else if (info.phase === Phase.Reveal) {
        await agg.scriptReveals(round.requestId, Array(Number(jury.N)).fill(vector.map(BigInt)), "bafkreihjustificationcidxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx");
      } else throw new Error(`AWAIT_ORACLE in phase ${info.phase}`);
      continue;
    }
    if (onWait && (await onWait(st))) continue;
    expect(st.deadline, `${st.action} names when it ends`).to.not.equal(0n);
    await time.increaseTo(st.deadline);
  }
  throw new Error(`not done: ${trace.join(" > ")}`);
}

describe("StakeAttestationGuide: nextStep", function () {
  it("is bound to one deployment, holds nothing, and refuses an unknown claim as the contract does", async function () {
    const { sa, guide } = await loadFixture(plain);
    expect(await guide.host()).to.equal(sa.target);
    await expect(guide.nextStep(1)).to.be.revertedWith("bad claimId");
    await expect((await ethers.getContractFactory("StakeAttestationGuide")).deploy(ZeroAddress)).to.be.revertedWith("no contract");
  });

  it("a valid claim: draw, close the commits, promote, finalize, then settle when the dispute window ends", async function () {
    const f = await loadFixture(plain);
    const { sa, guide, maker, hunter, aggregator } = f;
    const id = await openListing(sa, maker, fresh());
    const { claimId, requestId } = await revealedClaim(sa, hunter, id);
    await mine(2);
    // the fields of a call to the contract, and of one to the aggregator
    const draw = await guide.nextStep(claimId);
    const info = await H.roundInfo(aggregator, requestId);
    expect([...draw]).to.deep.equal(["DRAW", sa.target, sa.interface.encodeFunctionData("drawJury", [claimId]), 0n, info.requestTime + 86400n]);
    const trace = await follow(f, claimId, { vector: V.HIGH, onWait: async (st) => {
      // judged: the window's end is the lens's settleableAt
      expect(st.action).to.equal("AWAIT_WINDOW");
      expect(st.deadline).to.equal(await sa.settleableAt(claimId));
      return false;
    } });
    expect(trace).to.deep.equal([...ROUND, "AWAIT_WINDOW", "SETTLE", "DONE"]);
    const c = await sa.getClaim(claimId);
    expect([c.state, c.outcome]).to.deep.equal([ClaimState.Settled, Outcome.HIGH]);
  });

  it("CLOSE_COMMITS and PROMOTE are calls to the aggregator, with the round's deadline", async function () {
    const f = await loadFixture(plain);
    const { sa, guide, maker, hunter, aggregator } = f;
    const id = await openListing(sa, maker, wide());
    const { claimId, requestId } = await revealedClaim(sa, hunter, id);
    await H.drawAs(sa, aggregator, claimId);
    await aggregator.scriptCommits(requestId, 4);                              // M of them: the phase stays open until T+
    expect((await guide.nextStep(claimId)).action).to.equal("AWAIT_ORACLE");
    const info = await H.roundInfo(aggregator, requestId);
    await time.increaseTo(info.windowEnd + 1n);
    expect([...(await guide.nextStep(claimId))]).to.deep.equal(
      ["CLOSE_COMMITS", aggregator.target, aggregator.interface.encodeFunctionData("closeCommits", [requestId]), 0n, info.deadline]);
    await aggregator.closeCommits(requestId);
    expect((await guide.nextStep(claimId)).action).to.equal("AWAIT_ORACLE");      // two blocks to the seed
    await mine(2);
    expect([...(await guide.nextStep(claimId))]).to.deep.equal(
      ["PROMOTE", aggregator.target, aggregator.interface.encodeFunctionData("promote", [requestId]), 0n, info.deadline]);
      // and followed from here, the round ends as any other
    expect(await follow(f, claimId, { vector: V.LOW })).to.deep.equal(["PROMOTE", "AWAIT_ORACLE", "FINALIZE", "AWAIT_WINDOW", "SETTLE", "DONE"]);
  });

  it("a jury with a spare seat: the commits needed are in, T+ passes, and CLOSE_COMMITS is due", async function () {
    const f = await loadFixture(plain);
    const { sa, maker, hunter } = f;
    const id = await openListing(sa, maker, wide());
    const { claimId } = await revealedClaim(sa, hunter, id);
    await mine(2);
    expect(await follow(f, claimId, { vector: V.CRITICAL })).to.deep.equal(
      ["DRAW", "AWAIT_ORACLE", "CLOSE_COMMITS", "AWAIT_ORACLE", "PROMOTE", "AWAIT_ORACLE", "FINALIZE", "AWAIT_WINDOW", "SETTLE", "DONE"]);
  });

  it("a listing keeps its aggregator: the round's calls go to the one it was listed with", async function () {
    const f = await loadFixture(plain);
    const { sa, owner, maker, hunter, aggregator } = f;
    const id = await openListing(sa, maker, fresh());
    const second = await (await ethers.getContractFactory("MockVerdiktaAggregator")).deploy();
    await sa.connect(owner).setVerdikta(second.target);
    await time.increase(2 * 86400 + 1);
    expect(await sa.verdikta()).to.equal(second.target);
    const { claimId } = await revealedClaim(sa, hunter, id);
    const targets = new Set();
    const send = f.other.sendTransaction.bind(f.other);
    f.other.sendTransaction = async (tx) => { targets.add(tx.to); return send(tx); };
    try { await follow(f, claimId); } finally { f.other.sendTransaction = send; }
    expect([...targets].sort()).to.deep.equal([sa.target, aggregator.target].sort());
  });

  it("a claim never disclosed, and one never revealed: the hunter's move until its deadline, then EXPIRE", async function () {
    const f = await loadFixture(plain);
    const { sa, guide, maker, hunters } = f;
    const id = await openListing(sa, maker, fresh());
    const a = await commitAs(sa, hunters[0], id);
    const wait = await guide.nextStep(a.claimId);
    expect([wait.action, wait.target, wait.deadline]).to.deep.equal(["AWAIT_HUNTER", ZeroAddress, (await sa.claimTimes(a.claimId)).discloseDeadline]);
    expect(await follow(f, a.claimId)).to.deep.equal(["AWAIT_HUNTER", "EXPIRE", "DONE"]);
    const b = await claimAs(sa, hunters[1], id);
    expect((await guide.nextStep(b.claimId)).deadline).to.equal((await sa.claimTimes(b.claimId)).revealDeadline);
    expect(await follow(f, b.claimId)).to.deep.equal(["AWAIT_HUNTER", "EXPIRE", "DONE"]);
    expect((await sa.getClaim(b.claimId)).state).to.equal(ClaimState.Expired);
  });

  it("a disclosed claim behind an unresolved earlier one: the reveal deadline is not known yet, and nothing is due", async function () {
    const f = await loadFixture(plain);
    const { sa, guide, maker, hunters } = f;
    const id = await openListing(sa, maker, fresh());
    await claimAs(sa, hunters[0], id);
    const b = await claimAs(sa, hunters[1], id);
    const { st } = await look(f, b.claimId);
    expect([st.action, st.deadline]).to.deep.equal(["AWAIT_HUNTER", 0n]);
  });

  it("a round nobody commits to: FINALIZE past its deadline, the hunter's re-trigger window, then EXPIRE", async function () {
    const f = await loadFixture(plain);
    const { sa, maker, hunter } = f;
    const id = await openListing(sa, maker, fresh());
    const { claimId } = await revealedClaim(sa, hunter, id);
    await mine(2);
    const trace = await follow(f, claimId, { vector: null, onWait: async (st) => {
      expect(st.action).to.equal("AWAIT_HUNTER");
      expect(st.deadline).to.equal(await sa.retriggerDeadline(claimId));
      return false;
    } });
    expect(trace).to.deep.equal(["DRAW", "AWAIT_ORACLE", "FINALIZE", "AWAIT_HUNTER", "EXPIRE", "DONE"]);
  });

  it("a round never drawn: FINALIZE once it can only be cancelled", async function () {
    const f = await loadFixture(plain);
    const { sa, guide, maker, hunter } = f;
    const id = await openListing(sa, maker, fresh());
    const { claimId } = await revealedClaim(sa, hunter, id);
    await mine(2);
    expect((await guide.nextStep(claimId)).action).to.equal("DRAW");
    await time.increase(86400 + 1);
    await mine(8200);
    const { st } = await look(f, claimId);
    expect(st.action).to.equal("FINALIZE");
    await f.other.sendTransaction({ to: st.target, data: st.data });
    expect((await sa.getClaim(claimId)).state).to.equal(ClaimState.RoundFailed);
  });

  it("the maker's dispute: its panel round is followed like the claim's, then SETTLE at once", async function () {
    const f = await loadFixture(plain);
    const { sa, maker, hunter } = f;
    const id = await openListing(sa, maker, fresh());
    const { claimId } = await revealedClaim(sa, hunter, id);
    await mine(2);
    let disputed = false;
    const trace = await follow(f, claimId, { vector: V.HIGH, onWait: async (st) => {
      if (st.action !== "AWAIT_WINDOW" || disputed) return false;
      await disputeAs(sa, maker, claimId);
      await mine(2);
      disputed = true;
      return true;
    } });
    expect(trace).to.deep.equal([...ROUND, "AWAIT_WINDOW", ...ROUND, "SETTLE", "DONE"]);
  });

  it("the hunter's appeal of an INVALID: followed to its panel's verdict", async function () {
    const f = await loadFixture(plain);
    const { sa, maker, hunter } = f;
    const id = await openListing(sa, maker, fresh());
    const { claimId } = await revealedClaim(sa, hunter, id);
    await mine(2);
    let appealed = false;
    const trace = await follow(f, claimId, { vector: V.INVALID, onWait: async (st) => {
      if (st.action !== "AWAIT_WINDOW" || appealed) return false;
      await appealAs(sa, hunter, claimId);
      await mine(2);
      appealed = true;
      return true;
    } });
    expect(trace.slice(-3)).to.deep.equal(["FINALIZE", "SETTLE", "DONE"]);
    expect(trace.filter((a) => a === "FINALIZE").length).to.equal(2);
  });

  it("an award that awaits its confirmation: CONFIRM when the dispute window ends, its round, then SETTLE", async function () {
    const f = await loadFixture(confirming);
    const { sa, guide, maker, hunter } = f;
    const id = await openListing(sa, maker, fresh());
    const { claimId } = await revealedClaim(sa, hunter, id);
    await mine(2);
    const seen = [];
    const trace = await follow(f, claimId, { vector: V.HIGH, onWait: async (st) => {
      if (st.action !== "AWAIT_WINDOW") return false;
      const w = await sa.confirmWindow(claimId);
      seen.push([st.deadline, w.deadline]);
      await time.increaseTo(w.opensAt);                                       // the confirmation opens before anyone may settle
      const confirm = await guide.nextStep(claimId);
      expect([...confirm]).to.deep.equal(["CONFIRM", sa.target, sa.interface.encodeFunctionData("confirm", [claimId]), 0n, w.deadline]);
      await mine(1);
      return true;
    } });
    expect(seen[0][0]).to.equal(seen[0][1]);                                   // while it waits, anyone may settle only at the confirmation deadline
    expect(trace).to.deep.equal([...ROUND, "AWAIT_WINDOW", "CONFIRM", "AWAIT_ORACLE", ...ROUND, "SETTLE", "DONE"]);
    expect((await sa.getClaim(claimId)).state).to.equal(ClaimState.Settled);
  });

  it("a confirmation the escrow cannot pay for is not named: the claim waits for its deadline, then SETTLE", async function () {
    const f = await loadFixture(confirming);
    const { sa, maker, hunter } = f;
    const id = await openListing(sa, maker, fresh());
    const { claimId } = await revealedClaim(sa, hunter, id);
    await mine(2);
    // the aggregator's price rises past what the listing's escrow holds
    const trace = await follow(f, claimId, { vector: V.HIGH, onWait: async (st) => {
      if (st.action === "AWAIT_WINDOW") await f.aggregator.setMaxOracleFee(ethers.parseEther("1000"));
      return false;
    } });
    expect(trace.includes("CONFIRM")).to.equal(false);
    expect(trace.slice(-3)).to.deep.equal(["AWAIT_WINDOW", "SETTLE", "DONE"]);
  });

  it("a listing with beacons: the first DRAW starts the stage, the second draws once the values are in", async function () {
    const f = await loadFixture(plain);
    const { sa, maker, hunter } = f;
    const p = fresh();
    p.oracle = { ...p.oracle, withBeacons: true };
    const id = await openListing(sa, maker, p);
    const { claimId } = await revealedClaim(sa, hunter, id);
    await mine(2);
    const trace = await follow(f, claimId, { vector: V.MEDIUM });
    expect(trace.slice(0, 4)).to.deep.equal(["DRAW", "AWAIT_ORACLE", "DRAW", "AWAIT_ORACLE"]);
    expect(trace.slice(-2)).to.deep.equal(["SETTLE", "DONE"]);
  });
});

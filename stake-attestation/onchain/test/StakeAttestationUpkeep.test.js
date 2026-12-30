// StakeAttestationUpkeep: advance(claimId), the list of open claims, and checkUpkeep /
// performUpkeep (dispatcher TODO, next iteration, item 15). Tested by using nothing else: a
// stranger who sends only advance, and a keeper who sends only what checkUpkeep names, bring
// claims to their end. Parties and arbiters are played beside them.
const fs = require("fs");
const path = require("path");
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time, mine } = require("@nomicfoundation/hardhat-network-helpers");
const H = require("./helpers/claims");

const { ZeroAddress, AbiCoder } = ethers;
const { ClaimState, V, params, atCommit, freshCommit, deploy, deployDefaults, openListing, claimAs, commitAs, revealedClaim } = H;
const Phase = { Draw: 1n, Beacons: 2n, Commit: 3n, Closing: 4n, Reveal: 5n };
const fresh = (overrides = {}) => params({ artifact: atCommit(freshCommit()), ...overrides });
const WIDE = { K: 6, M: 4, N: 3, P: 2, timeout: 900 };
const wide = () => { const p = fresh(); p.oracle = { ...p.oracle, jury: WIDE }; return p; };
const coder = AbiCoder.defaultAbiCoder();
const checkData = (payee, offset = 0, limit = ethers.MaxUint256) => coder.encode(["address", "uint256", "uint256"], [payee, offset, limit]);
const STEP = 1n, TIDY = 2n;
const decode = (performData) => {
  const [kind, payee, args] = coder.decode(["uint8", "address", "bytes"], performData);
  return kind === STEP ? { kind, payee, claimId: coder.decode(["uint256"], args)[0] }
    : { kind, payee, take: coder.decode(["uint256", "uint256[]"], args)[0], drop: [...coder.decode(["uint256", "uint256[]"], args)[1]] };
};
const nothingDue = async (upkeep, promise, label) => {
  try { await promise; } catch (e) {
    const err = upkeep.interface.parseError(e.data ?? e.info?.error?.data);
    expect(err.name).to.equal("NothingDue");
    if (label) expect(err.args[0]).to.equal(label);
    return err.args[0];
  }
  throw new Error("did not revert");
};

async function withUpkeep(base) {
  const f = await base();
  const guide = await (await ethers.getContractFactory("StakeAttestationGuide")).deploy(f.sa.target);
  const upkeep = await (await ethers.getContractFactory("StakeAttestationUpkeep")).deploy(guide.target);
  return { ...f, guide, upkeep };
}
const plain = () => withUpkeep(deploy);
const confirming = () => withUpkeep(deployDefaults);

/** Play what is not a keeper's: the arbiters of the claim's open round, or time to the wait's end. */
async function playWait(f, claimId, st, vector) {
  const { sa } = f;
  if (st.action === "AWAIT_ORACLE") {
    const agg = new ethers.Contract(await sa.aggregatorOf((await sa.getClaim(claimId)).listingId), f.aggregator.interface, f.other);
    const round = await sa.openRound(claimId);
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
    return;
  }
  expect(st.deadline, `${st.action} names when it ends`).to.not.equal(0n);
  // a claim that awaits its confirmation: the confirmation opens before anyone may settle
  const w = st.action === "AWAIT_WINDOW" ? await sa.confirmWindow(claimId) : { deadline: 0n };
  await time.increaseTo(w.deadline !== 0n && BigInt(await time.latest()) < w.opensAt ? w.opensAt : st.deadline);
}

/** A stranger sends advance(claimId) and nothing else until the claim is done. Returns the steps sent. */
async function advanceToEnd(f, claimId, { vector = V.HIGH, payee = null } = {}) {
  const { guide, upkeep, other } = f;
  const sent = [];
  for (let i = 0; i < 60; i++) {
    const st = await guide.nextStep(claimId);
    if (st.action === "DONE") return sent;
    const step = await upkeep.stepOf(claimId);
    expect([step.action, step.target, step.data]).to.deep.equal([st.action, st.target, st.data]);
    if (!step.due) {
      await nothingDue(upkeep, upkeep.connect(other).advance.staticCall(claimId), st.action);
      await playWait(f, claimId, st, vector);
      continue;
    }
    const tx = payee ? upkeep.connect(other).advanceTo(claimId, payee, { gasLimit: 15_000_000 }) : upkeep.connect(other).advance(claimId, { gasLimit: 15_000_000 });
    await expect(tx).to.emit(upkeep, "Advanced");
    sent.push(st.action);
  }
  throw new Error(`not done: ${sent.join(" > ")}`);
}

/** A keeper sends only what checkUpkeep names, until every claim in `claims` is done. */
async function keepToEnd(f, claims, { vector = V.HIGH, data = "0x" } = {}) {
  const { guide, upkeep, other } = f;
  const sent = [];
  for (let i = 0; i < 200; i++) {
    const [needed, performData] = await upkeep.checkUpkeep(data);
    if (needed) {
      const d = decode(performData);
      await (await upkeep.connect(other).performUpkeep(performData, { gasLimit: 15_000_000 })).wait();
      sent.push(d.kind === STEP ? `${d.claimId}` : "tidy");
      continue;
    }
    let open = 0;
    for (const claimId of claims) {
      const st = await guide.nextStep(claimId);
      if (st.action === "DONE") continue;
      open++;
      await playWait(f, claimId, st, vector);
      break;                                                   // one wait at a time: look again
    }
    if (open === 0) return sent;
  }
  throw new Error(`not done after: ${sent.join(" ")}`);
}

describe("StakeAttestationUpkeep", function () {
  describe("advance(claimId)", function () {
    it("is bound to one deployment through its guide, starts empty, and takes no deposit", async function () {
      const { sa, guide, upkeep, other } = await loadFixture(plain);
      expect([await upkeep.host(), await upkeep.guide()]).to.deep.equal([sa.target, guide.target]);
      expect([await upkeep.cursor(), await upkeep.openCount(), await upkeep.backlog()]).to.deep.equal([1n, 0n, 0n]);
      await expect((await ethers.getContractFactory("StakeAttestationUpkeep")).deploy(other.address)).to.be.revertedWith("no guide");
      await expect(other.sendTransaction({ to: upkeep.target, value: 1n })).to.be.revertedWith("no deposits");
      await expect(upkeep.advance(1)).to.be.revertedWith("bad claimId");
    });

    it("a stranger who sends nothing but advance brings a valid claim to its settlement", async function () {
      const f = await loadFixture(plain);
      const { sa, maker, hunter, upkeep } = f;
      const id = await openListing(sa, maker, wide());
      const { claimId } = await revealedClaim(sa, hunter, id);
      await mine(2);
      expect(await advanceToEnd(f, claimId, { vector: V.CRITICAL })).to.deep.equal(["DRAW", "CLOSE_COMMITS", "PROMOTE", "FINALIZE", "SETTLE"]);
      expect((await sa.getClaim(claimId)).state).to.equal(ClaimState.Settled);
      expect(await ethers.provider.getBalance(upkeep.target)).to.equal(0n);
    });

    it("promote's reward is passed on: to the caller, or to the payee named, and none stays here", async function () {
      const f = await loadFixture(plain);
      const { sa, maker, hunter, upkeep, aggregator, other } = f;
      const id = await openListing(sa, maker, fresh());
      const { claimId, requestId } = await revealedClaim(sa, hunter, id);
      await H.drawAs(sa, aggregator, claimId);
      const jury = await aggregator.getJury(requestId);
      await aggregator.scriptCommits(requestId, jury.K);
      await mine(2);
      expect((await upkeep.stepOf(claimId)).action).to.equal("PROMOTE");
      const payee = ethers.Wallet.createRandom().address;
      const rc = await (await upkeep.connect(other).advanceTo(claimId, payee)).wait();
      const reward = H.eventsOf(upkeep, rc, "Advanced")[0].args.reward;
      expect(reward).to.be.gt(0n);
      expect(await ethers.provider.getBalance(payee)).to.equal(reward);
      expect([await ethers.provider.getBalance(upkeep.target), await aggregator.ethOwed(upkeep.target)]).to.deep.equal([0n, 0n]);

      // the caller itself, on a second claim's promote
      const b = await revealedClaim(sa, f.hunters[1], await openListing(sa, maker, fresh()));
      await H.drawAs(sa, aggregator, b.claimId);
      await aggregator.scriptCommits(b.requestId, jury.K);
      await mine(2);
      const before = await ethers.provider.getBalance(other.address);
      const rc2 = await (await upkeep.connect(other).advance(b.claimId)).wait();
      expect(await ethers.provider.getBalance(other.address)).to.equal(before + reward - rc2.gasUsed * rc2.gasPrice);
    });

    it("a payee that refuses ETH stops its own call only; an aggregator that cannot pay out does not stop the step", async function () {
      const f = await loadFixture(plain);
      const { sa, maker, hunter, upkeep, aggregator, other } = f;
      const id = await openListing(sa, maker, fresh());
      const { claimId, requestId } = await revealedClaim(sa, hunter, id);
      await H.drawAs(sa, aggregator, claimId);
      await aggregator.scriptCommits(requestId, (await aggregator.getJury(requestId)).K);
      await mine(2);
      const refuser = await (await ethers.getContractFactory("MockRejectingHunter")).deploy();
      await refuser.setRejecting(true);
      await expect(upkeep.connect(other).advanceTo(claimId, refuser.target)).to.be.revertedWithCustomError(upkeep, "RewardNotAccepted");
      await aggregator.setWithdrawBroken(true);
      const payee = ethers.Wallet.createRandom().address;
      await expect(upkeep.connect(other).advanceTo(claimId, payee)).to.emit(upkeep, "Advanced").withArgs(claimId, "PROMOTE", payee, 0n);
      expect((await H.roundInfo(aggregator, requestId)).phase).to.equal(Phase.Reveal);
      expect(await aggregator.ethOwed(upkeep.target)).to.be.gt(0n);             // left at the aggregator, for the next reward
    });

    it("a payee that calls back in while it is paid is refused, and is paid all the same", async function () {
      const f = await loadFixture(plain);
      const { sa, maker, hunter, hunters, upkeep, aggregator, other } = f;
      const a = await revealedClaim(sa, hunter, await openListing(sa, maker, fresh()));
      const b = await revealedClaim(sa, hunters[1], await openListing(sa, maker, fresh()));
      await mine(2);
      await H.drawAs(sa, aggregator, a.claimId);
      await aggregator.scriptCommits(a.requestId, (await aggregator.getJury(a.requestId)).K);
      await mine(2);
      const payee = await (await ethers.getContractFactory("MockReentrantRecipient")).deploy();
      await payee.setAttack(upkeep.target, upkeep.interface.encodeFunctionData("advance", [b.claimId]));   // a draw is due there
      expect((await upkeep.stepOf(b.claimId)).due).to.equal(true);
      await upkeep.connect(other).advanceTo(a.claimId, payee.target);
      expect([await payee.attempted(), await payee.attackOk()]).to.deep.equal([true, false]);
      expect(await payee.attackReasonHash()).to.equal(ethers.keccak256(new ethers.Interface(["function Error(string)"]).encodeFunctionData("Error", ["reentered"])));
      expect(await ethers.provider.getBalance(payee.target)).to.be.gt(0n);
      expect((await upkeep.stepOf(b.claimId)).action).to.equal("DRAW");            // untouched
    });

    it("never sends a party's move: a claim that waits for its hunter or its window reverts with what it waits for", async function () {
      const f = await loadFixture(plain);
      const { sa, maker, hunters, upkeep } = f;
      const id = await openListing(sa, maker, fresh());
      const a = await commitAs(sa, hunters[0], id);
      await nothingDue(upkeep, upkeep.advance.staticCall(a.claimId), "AWAIT_HUNTER");
      expect(await advanceToEnd(f, a.claimId)).to.deep.equal(["EXPIRE"]);
      // an INVALID is settled only when its appeal window has ended: the appeal is not waived
      const b = await revealedClaim(sa, hunters[1], await openListing(sa, maker, fresh()));
      await mine(2);
      const sent = await advanceToEnd(f, b.claimId, { vector: V.INVALID });
      expect(sent.slice(-2)).to.deep.equal(["FINALIZE", "SETTLE"]);
    });

    it("a confirmation is sent inside its window, and not in its last 300 s", async function () {
      const f = await loadFixture(confirming);
      const { sa, maker, hunter, upkeep, guide, aggregator } = f;
      const id = await openListing(sa, maker, fresh());
      const { claimId, requestId } = await revealedClaim(sa, hunter, id);
      await H.judgeAs(sa, aggregator, f.other, claimId, V.HIGH);
      expect(requestId).to.not.equal(ethers.ZeroHash);
      const w = await sa.confirmWindow(claimId);
      await time.increaseTo(w.deadline - 300n);
      expect((await guide.nextStep(claimId)).action).to.equal("CONFIRM");
      expect((await upkeep.stepOf(claimId)).due).to.equal(false);
      await nothingDue(upkeep, upkeep.advance.staticCall(claimId), "CONFIRM");
      const g = await loadFixture(confirming);
      const id2 = await openListing(g.sa, g.maker, fresh());
      const c2 = await revealedClaim(g.sa, g.hunter, id2);
      await mine(2);
      const sent = await advanceToEnd(g, c2.claimId);
      expect(sent).to.deep.equal(["DRAW", "PROMOTE", "FINALIZE", "CONFIRM", "DRAW", "PROMOTE", "FINALIZE", "SETTLE"]);
    });
  });

  describe("the list of open claims", function () {
    it("tidy takes claims in by sequence, passes over finished ones, and drops only what is finished", async function () {
      const f = await loadFixture(plain);
      const { sa, maker, hunters, upkeep, other } = f;
      const id = await openListing(sa, maker, fresh());
      const a = await commitAs(sa, hunters[0], id);                              // claim 1: will expire
      await advanceToEnd(f, a.claimId);
      const b = await commitAs(sa, hunters[1], id);                              // claim 2, 3: open
      const c = await commitAs(sa, hunters[2], id);
      expect(await upkeep.backlog()).to.equal(3n);
      await expect(upkeep.connect(other).tidy(2, [])).to.emit(upkeep, "Tidied").withArgs(3n, 2n, 0n);
      expect([...(await upkeep.openIds(0, 10))]).to.deep.equal([b.claimId]);     // claim 1 was finished already
      await upkeep.connect(other).tidy(10, []);
      expect([...(await upkeep.openIds(0, 10))]).to.deep.equal([b.claimId, c.claimId]);
      expect([await upkeep.cursor(), await upkeep.backlog()]).to.deep.equal([4n, 0n]);
      // an open claim cannot be dropped, nor a position past the end
      await upkeep.connect(other).tidy(0, [5, 1, 0]);
      expect(await upkeep.openCount()).to.equal(2n);
      await advanceToEnd(f, b.claimId);
      await expect(upkeep.connect(other).tidy(0, [1, 0])).to.emit(upkeep, "Tidied").withArgs(4n, 0n, 1n);
      expect([...(await upkeep.openIds(0, 10))]).to.deep.equal([c.claimId]);
      expect([...(await upkeep.openIds(1, 10))]).to.deep.equal([]);
      expect([...(await upkeep.openIds(0, 0))]).to.deep.equal([]);
    });

    it("a keeper who sends only what checkUpkeep names brings several claims on two listings to their end", async function () {
      const f = await loadFixture(plain);
      const { sa, maker, hunters, upkeep } = f;
      const one = await openListing(sa, maker, fresh());
      const two = await openListing(sa, maker, wide());
      const claims = [];
      claims.push((await revealedClaim(sa, hunters[0], one)).claimId);
      claims.push((await revealedClaim(sa, hunters[1], two)).claimId);
      claims.push((await commitAs(sa, hunters[2], two)).claimId);                // never disclosed: expires
      await mine(2);
      const [needed, performData] = await upkeep.checkUpkeep("0x");
      expect(needed).to.equal(true);
      expect(decode(performData)).to.deep.include({ kind: STEP, payee: ZeroAddress });   // found before any tidy: not listed yet
      const sent = await keepToEnd(f, claims);
      // the first claim is judged and settled; while its dispute window ran, the second's round
      // passed its deadline (finalized as failed, then expired), and the third was never disclosed
      const states = [];
      for (const claimId of claims) states.push((await sa.getClaim(claimId)).state);
      expect(states).to.deep.equal([ClaimState.Settled, ClaimState.Expired, ClaimState.Expired]);
      expect(sent.join(" ")).to.equal("1 2 1 1 1 2 3 2");
      expect((await upkeep.checkUpkeep("0x"))[0]).to.equal(false);
    });

    it("checkUpkeep asks for a tidy once 8 claims wait or 8 listed ones are finished, and the tidy does both", async function () {
      const f = await loadFixture(plain);
      const { sa, maker, hunters, upkeep, other } = f;
      const id = await openListing(sa, maker, fresh());
      const claims = [];
      for (let i = 0; i < 7; i++) claims.push((await commitAs(sa, hunters[i % hunters.length], id)).claimId);
      expect((await upkeep.checkUpkeep("0x"))[0]).to.equal(false);               // 7 waiting, nothing due
      claims.push((await commitAs(sa, hunters[7 % hunters.length], id)).claimId);
      let [needed, performData] = await upkeep.checkUpkeep("0x");
      expect([needed, decode(performData).kind, decode(performData).take]).to.deep.equal([true, TIDY, 8n]);
      await upkeep.connect(other).performUpkeep(performData);
      expect([await upkeep.openCount(), await upkeep.backlog()]).to.deep.equal([8n, 0n]);
      // all eight expire (the keeper sends each EXPIRE), and the finished ones are then dropped
      const sent = await keepToEnd(f, claims);
      expect(sent.filter((s) => s !== "tidy").length).to.equal(8);
      expect(sent[sent.length - 1]).to.equal("tidy");
      expect(await upkeep.openCount()).to.equal(0n);
    });

    it("checkData names the payee and the part of the list: the reward goes there whoever sends performUpkeep", async function () {
      const f = await loadFixture(plain);
      const { sa, maker, hunters, upkeep, aggregator, other } = f;
      const id = await openListing(sa, maker, fresh());
      const a = await commitAs(sa, hunters[0], id);
      const b = await revealedClaim(sa, hunters[1], await openListing(sa, maker, fresh()));
      await upkeep.tidy(10, []);
      await H.drawAs(sa, aggregator, b.claimId);
      await aggregator.scriptCommits(b.requestId, (await aggregator.getJury(b.requestId)).K);
      await mine(2);
      const payee = ethers.Wallet.createRandom().address;
      // the first position holds the committed claim (nothing due); the second the promote
      expect((await upkeep.checkUpkeep(checkData(payee, 0, 1)))[0]).to.equal(false);
      expect((await upkeep.checkUpkeep(checkData(payee, 2, 5)))[0]).to.equal(false);
      const [needed, performData] = await upkeep.checkUpkeep(checkData(payee, 1, 1));
      expect([needed, decode(performData).payee, decode(performData).claimId]).to.deep.equal([true, payee, b.claimId]);
      await upkeep.connect(other).performUpkeep(performData);
      expect(await ethers.provider.getBalance(payee)).to.be.gt(0n);
      // performUpkeep trusts no data: a step that is not due is not sent
      await nothingDue(upkeep, upkeep.performUpkeep.staticCall(coder.encode(["uint8", "address", "bytes"], [1, payee, coder.encode(["uint256"], [a.claimId])])), "AWAIT_HUNTER");
    });
  });

  it("OpenWork.sol is the same file in both applications", function () {
    const other = path.join(__dirname, "..", "..", "..", "example-bounty-program", "onchain", "contracts", "OpenWork.sol");
    if (!fs.existsSync(other)) this.skip();
    expect(fs.readFileSync(other, "utf8")).to.equal(fs.readFileSync(path.join(__dirname, "..", "contracts", "OpenWork.sol"), "utf8"));
  });
});

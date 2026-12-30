// BountyUpkeep: advance(bountyId), the list of open bounties, and checkUpkeep / performUpkeep
// (dispatcher TODO, next iteration, item 15). Tested by using nothing else: a stranger who sends
// only advance, and a keeper who sends only what checkUpkeep names, bring bounties to their end.
// Hunters, creators and arbiters are played beside them.
const fs = require("fs");
const path = require("path");
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time, mine } = require("@nomicfoundation/hardhat-network-helpers");
const { mergedAbi } = require("../deploy/helpers");

const { ZeroAddress, MaxUint256, AbiCoder } = ethers;
const coder = AbiCoder.defaultAbiCoder();
const EVAL_CID = "QmEvaLuationPackageCidForTheUpkeepTests11111111";
const HUNTER_CID = "QmHunterWorkCidForTheUpkeepTests222222222222222";
const BOUNTY = ethers.parseEther("1");
const FEE = ethers.parseEther("0.00002");
const BOND = ethers.parseEther("0.005");
const JUST = "QmJustificationV2";
const HOUR = 3600;
const SMALL = { K: 6, M: 5, N: 4, P: 3, timeout: 900 };
const MEDIUM = { K: 8, M: 5, N: 4, P: 3, timeout: 900 };          // a spare seat: CLOSE_COMMITS is due after T+
const yes = [100_000n, 900_000n], no = [600_000n, 400_000n];
const mix = (n, passing) => Array.from({ length: n }, (_, i) => (i < passing ? yes : no));
const Status = { Open: 0n, Awarded: 1n, Closed: 2n };
const Sub = { PendingVerdikta: 1n, Failed: 2n, PassedPaid: 3n, AwaitingRerun: 6n };
const STEP = 1n, TIDY = 2n;
const checkData = (payee, offset = 0, limit = MaxUint256) => coder.encode(["address", "uint256", "uint256"], [payee, offset, limit]);
const decode = (performData) => {
  const [kind, payee, args] = coder.decode(["uint8", "address", "bytes"], performData);
  if (kind === STEP) { const [bountyId, submissionId] = coder.decode(["uint256", "uint256"], args); return { kind, payee, bountyId, submissionId }; }
  const [take, drop] = coder.decode(["uint256", "uint256[]"], args);
  return { kind, payee, take, drop: [...drop] };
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

async function fixture() {
  const [owner, creator, hunter, hunter2, other] = await ethers.getSigners();
  const agg = await (await ethers.getContractFactory("MockVerdiktaAggregator")).deploy();
  const deployed = await (await ethers.getContractFactory("BountyEscrow")).deploy(agg.target);
  const escrow = new ethers.Contract(deployed.target, mergedAbi(), owner);
  const upkeep = await (await ethers.getContractFactory("BountyUpkeep")).deploy(escrow.target);
  return { escrow, agg, upkeep, owner, creator, hunter, hunter2, other };
}

async function createBounty(f, o = {}) {
  const deadline = o.deadline ?? (await time.latest()) + 7 * 24 * HOUR;
  const p = {
    evaluationCid: EVAL_CID, requestedClass: 128, threshold: 70, submissionDeadline: deadline, targetHunter: ZeroAddress,
    creatorDeterminationPayment: BOUNTY, arbiterDeterminationPayment: BOUNTY, creatorAssessmentWindowSize: o.windowSize ?? 0,
    oracle: { maxOracleFee: FEE, alpha: 500, estimatedBaseCost: 0, maxFeeBasedScaling: 1, minOracleFee: 0n, withBeacons: o.withBeacons ?? false },
    jury: o.jury ?? SMALL, quota: 3, forfeitLine: 2, bond: BOND, outcomes: 2,
  };
  const rc = await (await f.escrow.connect(f.creator).createBounty(p, { value: BOUNTY })).wait();
  return rc.logs.find((l) => l.fragment && l.fragment.name === "BountyCreated").args.bountyId;
}

async function submit(f, bountyId, who = f.hunter) {
  const submissionId = (await f.escrow.getBounty(bountyId)).submissions;
  await f.escrow.connect(who).submitAndStart(bountyId, EVAL_CID, HUNTER_CID, { value: await f.escrow.startValue(bountyId) });
  return { submissionId, aggId: (await f.escrow.getSubmission(bountyId, submissionId)).verdiktaAggId };
}

/** Play the arbiters of a round that waits for them: `reveals` (null: nobody commits, the round dies). */
async function playOracle(f, aggId, reveals) {
  const { agg } = f;
  const info = await agg.getRoundInfo(aggId);
  const [phase, deadline, windowEnd, commits] = [info[0], info[8], info[9], info[10]];
  const jury = await agg.getJury(aggId);
  if (phase === 1n || phase === 4n) await mine(2);
  else if (phase === 2n) await agg.scriptBeacons(aggId, 2, false);
  else if (phase === 3n) {
    if (reveals === null) await time.increaseTo(deadline + 1n);
    else if (commits < jury.M) await agg.scriptCommits(aggId, jury.M);
    else await time.increaseTo(windowEnd + 1n);
  } else if (phase === 5n) await agg.scriptReveals(aggId, reveals, JUST);
  else throw new Error(`AWAIT_ORACLE in phase ${phase}`);
}

/** A stranger sends advance(bountyId) until the submission is resolved. Returns the steps sent. */
async function advanceUntilResolved(f, bountyId, submissionId, reveals) {
  const { escrow, upkeep, other } = f;
  const sent = [];
  for (let i = 0; i < 40; i++) {
    const s = await escrow.getSubmission(bountyId, submissionId);
    if (s.status !== Sub.PendingVerdikta) return sent;
    const step = await upkeep.stepOf(bountyId);
    const lens = await escrow.nextStep(bountyId, submissionId);
    if (!step.due) {
      expect(lens.action).to.equal("AWAIT_ORACLE");
      await nothingDue(upkeep, upkeep.connect(other).advance.staticCall(bountyId), "AWAIT_ORACLE");
      await playOracle(f, s.verdiktaAggId, reveals);
      continue;
    }
    // with another submission pending, the step may be that one's: it is sent all the same
    if (step.submissionId === submissionId) expect([step.action, step.target, step.data]).to.deep.equal([lens.action, lens.target, lens.data]);
    await expect(upkeep.connect(other).advance(bountyId, { gasLimit: 15_000_000 })).to.emit(upkeep, "Advanced");
    sent.push(step.action);
  }
  throw new Error(`not resolved: ${sent.join(" > ")}`);
}

describe("BountyUpkeep", function () {
  describe("advance(bountyId)", function () {
    it("is bound to one escrow, starts empty, and takes no deposit", async function () {
      const { escrow, upkeep, other } = await loadFixture(fixture);
      expect(await upkeep.escrow()).to.equal(escrow.target);
      expect([await upkeep.cursor(), await upkeep.openCount(), await upkeep.backlog()]).to.deep.equal([0n, 0n, 0n]);
      await expect((await ethers.getContractFactory("BountyUpkeep")).deploy(other.address)).to.be.revertedWith("no escrow");
      await expect(other.sendTransaction({ to: upkeep.target, value: 1n })).to.be.revertedWith("no deposits");
      await expect(upkeep.advance(0)).to.be.reverted;                            // no such bounty
    });

    it("a stranger who sends nothing but advance brings a passing submission to its payout", async function () {
      const f = await loadFixture(fixture);
      const { escrow, upkeep, hunter } = f;
      const bountyId = await createBounty(f, { jury: MEDIUM });
      await nothingDue(upkeep, upkeep.advance.staticCall(bountyId), "IDLE");      // open, nothing submitted
      const { submissionId } = await submit(f, bountyId);
      const before = await ethers.provider.getBalance(hunter.address);
      expect(await advanceUntilResolved(f, bountyId, submissionId, mix(4, 4))).to.deep.equal(["DRAW", "CLOSE_COMMITS", "PROMOTE", "FINALIZE"]);
      expect((await escrow.getSubmission(bountyId, submissionId)).status).to.equal(Sub.PassedPaid);
      expect((await escrow.getBounty(bountyId)).status).to.equal(Status.Awarded);
      expect(await ethers.provider.getBalance(hunter.address)).to.be.gt(before + BOUNTY);   // the payout, the bond and the leftover
      expect(await ethers.provider.getBalance(upkeep.target)).to.equal(0n);
    });

    it("promote's reward is passed on to the caller or the payee named; the draw's stays the funder's", async function () {
      const f = await loadFixture(fixture);
      const { escrow, upkeep, agg, other } = f;
      const bountyId = await createBounty(f);
      const { submissionId, aggId } = await submit(f, bountyId);
      await mine(2);
      const drawPayee = ethers.Wallet.createRandom().address;
      await expect(upkeep.connect(other).advanceTo(bountyId, drawPayee)).to.emit(upkeep, "Advanced").withArgs(bountyId, submissionId, "DRAW", drawPayee, 0n);
      expect(await ethers.provider.getBalance(drawPayee)).to.equal(0n);
      await agg.scriptCommits(aggId, 5);
      await mine(2);
      const payee = ethers.Wallet.createRandom().address;
      await expect(upkeep.connect(other).advanceSubmission(bountyId, submissionId, payee))
        .to.emit(upkeep, "Advanced").withArgs(bountyId, submissionId, "PROMOTE", payee, FEE);
      expect(await ethers.provider.getBalance(payee)).to.equal(FEE);
      expect([await ethers.provider.getBalance(upkeep.target), await agg.ethOwed(upkeep.target)]).to.deep.equal([0n, 0n]);
      // advanceSubmission with no payee pays its caller
      const b2 = await createBounty(f);
      const s2 = await submit(f, b2);
      await mine(2);
      await upkeep.advance(b2);
      await agg.scriptCommits(s2.aggId, 5);
      await mine(2);
      const before = await ethers.provider.getBalance(other.address);
      const rc = await (await upkeep.connect(other).advanceSubmission(b2, s2.submissionId, ZeroAddress)).wait();
      expect(await ethers.provider.getBalance(other.address)).to.equal(before + FEE - rc.gasUsed * rc.gasPrice);
    });

    it("a payee that refuses ETH stops its own call only; an aggregator that cannot pay out does not stop the step", async function () {
      const f = await loadFixture(fixture);
      const { upkeep, agg, other } = f;
      const bountyId = await createBounty(f);
      const { submissionId, aggId } = await submit(f, bountyId);
      await mine(2);
      await upkeep.advance(bountyId);
      await agg.scriptCommits(aggId, 5);
      await mine(2);
      const refuser = await (await ethers.getContractFactory("MockRejectingHunter")).deploy();
      await refuser.setRejecting(true);
      await expect(upkeep.connect(other).advanceTo(bountyId, refuser.target)).to.be.revertedWithCustomError(upkeep, "RewardNotAccepted");
      await agg.setWithdrawBroken(true);
      const payee = ethers.Wallet.createRandom().address;
      await expect(upkeep.connect(other).advanceTo(bountyId, payee)).to.emit(upkeep, "Advanced").withArgs(bountyId, submissionId, "PROMOTE", payee, 0n);
      expect((await agg.getRoundInfo(aggId))[0]).to.equal(5n);
      expect(await agg.ethOwed(upkeep.target)).to.equal(FEE);                     // left at the aggregator, for the next reward
    });

    it("a payee that calls back in while it is paid is refused, and is paid all the same", async function () {
      const f = await loadFixture(fixture);
      const { upkeep, agg, other } = f;
      const a = await createBounty(f);
      const b = await createBounty(f);
      const sa = await submit(f, a);
      await submit(f, b);
      await mine(2);
      await upkeep.advance(a);
      await agg.scriptCommits(sa.aggId, 5);
      await mine(2);
      const payee = await (await ethers.getContractFactory("MockReentrantRecipient")).deploy();
      await payee.setAttack(upkeep.target, upkeep.interface.encodeFunctionData("advance", [b]));   // a draw is due there
      expect((await upkeep.stepOf(b)).due).to.equal(true);
      await upkeep.connect(other).advanceTo(a, payee.target);
      expect([await payee.attempted(), await payee.attackOk()]).to.deep.equal([true, false]);
      expect(await payee.attackReasonHash()).to.equal(ethers.keccak256(new ethers.Interface(["function Error(string)"]).encodeFunctionData("Error", ["reentered"])));
      expect(await ethers.provider.getBalance(payee.target)).to.equal(FEE);
      expect((await upkeep.stepOf(b)).action).to.equal("DRAW");                    // untouched
    });

    it("a dead round is closed, the re-run is left to its hunter, and its window's end is expired", async function () {
      const f = await loadFixture(fixture);
      const { escrow, upkeep, hunter } = f;
      const bountyId = await createBounty(f);
      const { submissionId } = await submit(f, bountyId);
      await mine(2);
      expect(await advanceUntilResolved(f, bountyId, submissionId, null)).to.deep.equal(["DRAW", "CLOSE_FAILED"]);
      expect((await escrow.getSubmission(bountyId, submissionId)).status).to.equal(Sub.AwaitingRerun);
      // RERUN is the hunter's: named by the lens, never sent from here
      expect((await escrow.nextStep(bountyId, submissionId)).action).to.equal("RERUN");
      expect((await upkeep.stepOfSubmission(bountyId, submissionId)).due).to.equal(false);
      await nothingDue(upkeep, upkeep.advance.staticCall(bountyId), "RERUN");
      await nothingDue(upkeep, upkeep.advanceSubmission.staticCall(bountyId, submissionId, ZeroAddress), "RERUN");
      await time.increaseTo((await escrow.getSubmission(bountyId, submissionId)).rerunDeadline + 1n);
      const before = await ethers.provider.getBalance(hunter.address);
      await expect(upkeep.advance(bountyId)).to.emit(upkeep, "Advanced").withArgs(bountyId, submissionId, "EXPIRE_RERUN", f.owner.address, 0n);
      expect(await ethers.provider.getBalance(hunter.address)).to.equal(before + BOND);
      expect((await escrow.getSubmission(bountyId, submissionId)).status).to.equal(Sub.Failed);
    });

    it("an expired bounty with nothing pending is closed, and the creator gets it back; one still pending is not", async function () {
      const f = await loadFixture(fixture);
      const { escrow, upkeep, creator } = f;
      const deadline = (await time.latest()) + 2 * HOUR;
      const bountyId = await createBounty(f, { deadline });
      const { submissionId } = await submit(f, bountyId);
      await mine(2);
      await upkeep.advance(bountyId);                                            // DRAW
      await time.increaseTo(deadline + 1);
      // past the deadline, the round still pending: the round's step comes first
      expect((await upkeep.stepOf(bountyId)).action).to.equal("CLOSE_FAILED");
      await upkeep.advance(bountyId);                                            // no re-run after the deadline: failed for good
      expect((await escrow.getSubmission(bountyId, submissionId)).status).to.equal(Sub.Failed);
      const before = await ethers.provider.getBalance(creator.address);
      const step = await upkeep.stepOf(bountyId);
      expect([step.due, step.submissionId, step.action, step.target, step.data]).to.deep.equal(
        [true, MaxUint256, "CLOSE_EXPIRED", escrow.target, escrow.interface.encodeFunctionData("closeExpiredBounty", [bountyId])]);
      await expect(upkeep.advance(bountyId)).to.emit(escrow, "BountyClosed");
      expect(await ethers.provider.getBalance(creator.address)).to.equal(before + BOUNTY);
      expect((await escrow.getBounty(bountyId)).status).to.equal(Status.Closed);
      await nothingDue(upkeep, upkeep.advance.staticCall(bountyId), "IDLE");
    });

    it("two submissions pending: the first one with a step due is advanced, whichever it is", async function () {
      const f = await loadFixture(fixture);
      const { escrow, upkeep, agg, hunter2 } = f;
      const bountyId = await createBounty(f);
      const a = await submit(f, bountyId);
      const b = await submit(f, bountyId, hunter2);
      await mine(2);
      await upkeep.advance(bountyId);                                            // DRAW for the first
      const step = await upkeep.stepOf(bountyId);
      expect([step.submissionId, step.action]).to.deep.equal([b.submissionId, "DRAW"]);   // the first now waits for its jurors
      await upkeep.advance(bountyId);
      expect((await agg.getRoundInfo(b.aggId))[0]).to.equal(3n);
      await nothingDue(upkeep, upkeep.advance.staticCall(bountyId), "AWAIT_ORACLE");
      expect((await escrow.pendingSubmissionIds(bountyId)).length).to.equal(2);
    });
  });

  describe("the list of open bounties", function () {
    it("tidy takes bounties in by sequence, passes over finished ones, and drops only what is finished", async function () {
      const f = await loadFixture(fixture);
      const { upkeep, other } = f;
      const deadline = (await time.latest()) + HOUR;
      const a = await createBounty(f, { deadline });                             // bounty 0: closed below
      await time.increaseTo(deadline + 1);
      await upkeep.advance(a);
      const b = await createBounty(f);
      const c = await createBounty(f);
      expect(await upkeep.backlog()).to.equal(3n);
      await expect(upkeep.connect(other).tidy(2, [])).to.emit(upkeep, "Tidied").withArgs(2n, 2n, 0n);
      expect([...(await upkeep.openIds(0, 10))]).to.deep.equal([b]);              // bounty 0 was finished already
      await upkeep.tidy(10, []);
      expect([...(await upkeep.openIds(0, 10))]).to.deep.equal([b, c]);
      await upkeep.tidy(0, [5, 1, 0]);                                           // open bounties are not dropped
      expect(await upkeep.openCount()).to.equal(2n);
      expect([...(await upkeep.openIds(1, 10))]).to.deep.equal([c]);
      expect([...(await upkeep.openIds(2, 10))]).to.deep.equal([]);
    });

    it("an awarded bounty stays listed while another submission of it is pending, and is finished after", async function () {
      const f = await loadFixture(fixture);
      const { escrow, upkeep, hunter2 } = f;
      const bountyId = await createBounty(f);
      const a = await submit(f, bountyId);
      const b = await submit(f, bountyId, hunter2);
      await upkeep.tidy(10, []);
      await mine(2);
      await advanceUntilResolved(f, bountyId, a.submissionId, mix(4, 4));
      expect((await escrow.getBounty(bountyId)).status).to.equal(Status.Awarded);
      await upkeep.tidy(0, [0]);
      expect(await upkeep.openCount()).to.equal(1n);                             // the second submission is still pending
      await advanceUntilResolved(f, bountyId, b.submissionId, mix(4, 4));
      await upkeep.tidy(0, [0]);
      expect(await upkeep.openCount()).to.equal(0n);
    });

    it("a keeper who sends only what checkUpkeep names brings several bounties to their end", async function () {
      const f = await loadFixture(fixture);
      const { escrow, upkeep, other, hunter2 } = f;
      const deadline = (await time.latest()) + 6 * HOUR;
      const one = await createBounty(f, { deadline, jury: MEDIUM });
      const two = await createBounty(f, { deadline, withBeacons: true });
      const three = await createBounty(f, { deadline });                         // nobody submits: closed at the deadline
      const subs = [[one, (await submit(f, one)).submissionId, mix(4, 4)], [two, (await submit(f, two, hunter2)).submissionId, mix(4, 0)]];
      await mine(2);
      const first = await upkeep.checkUpkeep("0x");
      expect(first[0]).to.equal(true);                                           // found though nothing is listed yet
      expect(decode(first[1])).to.deep.include({ kind: STEP, payee: ZeroAddress, bountyId: one });
      const sent = [];
      for (let i = 0; i < 100; i++) {
        const [needed, performData] = await upkeep.checkUpkeep("0x");
        if (needed) {
          const d = decode(performData);
          await (await upkeep.connect(other).performUpkeep(performData, { gasLimit: 15_000_000 })).wait();
          sent.push(d.kind === STEP ? `${d.bountyId}` : "tidy");
          continue;
        }
        const waiting = [];
        for (const [b, s, reveals] of subs) {
          const sub = await escrow.getSubmission(b, s);
          if (sub.status === Sub.PendingVerdikta) waiting.push([sub.verdiktaAggId, reveals]);
        }
        if (waiting.length) { await playOracle(f, ...waiting[0]); continue; }
        if (BigInt(await time.latest()) <= BigInt(deadline)) { await time.increaseTo(deadline + 1); continue; }
        break;
      }
      const statuses = [];
      for (const b of [one, two, three]) statuses.push((await escrow.getBounty(b)).status);
      // one is paid; two hard-fails (the bond goes to the creator) and is closed at the deadline, as three is
      expect(statuses).to.deep.equal([Status.Awarded, Status.Closed, Status.Closed]);
      expect(sent.filter((s) => s === "0").length).to.equal(4);                  // draw, close commits, promote, finalize
      expect(sent.filter((s) => s === "1").length).to.equal(5);                  // two draws, promote, finalize, close
      expect(sent.filter((s) => s === "2").length).to.equal(1);                  // close
      expect((await upkeep.checkUpkeep("0x"))[0]).to.equal(false);
    });

    it("checkUpkeep asks for a tidy once 8 bounties wait or 8 listed ones are finished, and the tidy does both", async function () {
      const f = await loadFixture(fixture);
      const { upkeep, other } = f;
      const deadline = (await time.latest()) + HOUR;
      for (let i = 0; i < 7; i++) await createBounty(f, { deadline });
      expect((await upkeep.checkUpkeep("0x"))[0]).to.equal(false);
      await createBounty(f, { deadline });
      let [needed, performData] = await upkeep.checkUpkeep("0x");
      expect([needed, decode(performData).kind, decode(performData).take, decode(performData).drop]).to.deep.equal([true, TIDY, 8n, []]);
      await upkeep.connect(other).performUpkeep(performData);
      expect([await upkeep.openCount(), await upkeep.backlog()]).to.deep.equal([8n, 0n]);
      await time.increaseTo(deadline + 1);
      for (let i = 0; i < 8; i++) {
        [needed, performData] = await upkeep.checkUpkeep("0x");
        expect(decode(performData).kind).to.equal(STEP);
        await upkeep.connect(other).performUpkeep(performData);                  // CLOSE_EXPIRED, one bounty a call
      }
      [needed, performData] = await upkeep.checkUpkeep("0x");
      expect([needed, decode(performData).kind, decode(performData).drop]).to.deep.equal([true, TIDY, [7n, 6n, 5n, 4n, 3n, 2n, 1n, 0n]]);
      await expect(upkeep.connect(other).performUpkeep(performData)).to.emit(upkeep, "Tidied").withArgs(8n, 0n, 8n);
      expect(await upkeep.openCount()).to.equal(0n);
      expect((await upkeep.checkUpkeep("0x"))[0]).to.equal(false);
    });

    it("checkData names the payee and the part of the list; performUpkeep sends nothing that is not due", async function () {
      const f = await loadFixture(fixture);
      const { upkeep, agg, other } = f;
      const a = await createBounty(f);
      const b = await createBounty(f);
      const { submissionId, aggId } = await submit(f, b);
      await upkeep.tidy(10, []);
      await mine(2);
      await upkeep.advance(b);
      await agg.scriptCommits(aggId, 5);
      await mine(2);
      const payee = ethers.Wallet.createRandom().address;
      expect((await upkeep.checkUpkeep(checkData(payee, 0, 1)))[0]).to.equal(false);   // the first position: nothing submitted
      expect((await upkeep.checkUpkeep(checkData(payee, 2, 5)))[0]).to.equal(false);
      const [needed, performData] = await upkeep.checkUpkeep(checkData(payee, 1, 1));
      expect([needed, decode(performData).payee, decode(performData).bountyId, decode(performData).submissionId]).to.deep.equal([true, payee, b, submissionId]);
      await upkeep.connect(other).performUpkeep(performData);
      expect(await ethers.provider.getBalance(payee)).to.equal(FEE);
      const stale = coder.encode(["uint8", "address", "bytes"], [1, payee, coder.encode(["uint256", "uint256"], [a, MaxUint256])]);
      await nothingDue(upkeep, upkeep.performUpkeep.staticCall(stale), "IDLE");
      await nothingDue(upkeep, upkeep.performUpkeep.staticCall(performData), "AWAIT_ORACLE");   // the promote was sent: not again
    });
  });

  it("OpenWork.sol is the same file in both applications", function () {
    const other = path.join(__dirname, "..", "..", "..", "stake-attestation", "onchain", "contracts", "OpenWork.sol");
    if (!fs.existsSync(other)) this.skip();
    expect(fs.readFileSync(other, "utf8")).to.equal(fs.readFileSync(path.join(__dirname, "..", "contracts", "OpenWork.sol"), "utf8"));
  });
});

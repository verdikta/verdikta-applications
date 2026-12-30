// BountyUpkeep against the REAL v2 aggregator, keeper and escrow: a keeper that sends nothing but
// what the upkeep's checkUpkeep names (performUpkeep) drives three bounties to their end, and a
// 50-seat draw is sent through advance to measure what the extra call costs against the cap.
// The hunters start and then do nothing; no website code runs. Part of the integration suite:
// npm run test:integration (from onchain/).
const { ethers } = require("hardhat");
const { expect } = require("chai");
const { time, mine } = require("@nomicfoundation/hardhat-network-helpers");
const fs = require("fs");
const path = require("path");
const INTEG = path.join(__dirname, "..");
const H = require("./helpers");
const { RoundDriver } = require("./round");

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const mkCid = (label) => { let out = "Qm", h = 11; for (let i = 0; out.length < 46; i++) { h = (h * 31 + (label.charCodeAt(i % label.length) || 0) + i) >>> 0; out += B58[h % B58.length]; } return out; };
const CLS = 128, BOUNTY = ethers.parseEther("1"), FEE = ethers.parseEther("0.00002"), BOND = ethers.parseEther("0.005");
const PASS = 900_000n, FAIL = 400_000n, SMALL = { K: 6, M: 5, N: 4, P: 3, timeout: 900 };
const JUMBO = { K: 50, M: 38, N: 27, P: 17, timeout: 900 };
const TX_GAS_CAP = 16_777_216n;
const coder = ethers.AbiCoder.defaultAbiCoder();
function mergedAbi() {
  const rd = (n) => JSON.parse(fs.readFileSync(path.join(INTEG, ".artifacts", ".contracts", "apps", `${n}.sol`, `${n}.json`))).abi;
  const key = (f) => `${f.type}:${f.name || ""}(${(f.inputs || []).map((i) => i.internalType || i.type).join(",")})`;
  const e = rd("BountyEscrow"), seen = new Set(e.map(key));
  return [...e, ...rd("BountyEscrowLens").filter((f) => f.type === "function" && !seen.has(key(f)))];
}

describe("BountyUpkeep (advance, checkUpkeep, performUpkeep) against the real v2 contracts", function () {
  let core, agg, beacons, escrow, upkeep, arbs, deployer, creator, hunter, keeperAcct;

  before(async () => {
    [deployer, creator, hunter, , keeperAcct] = await ethers.getSigners();
    core = await H.deployCore({ withAggregator: false });
    const aggLib = await (await ethers.getContractFactory("AggregatorLib")).deploy();
    const scoring = await (await ethers.getContractFactory("ScoringLib")).deploy();
    const F = await ethers.getContractFactory("ReputationAggregator", { libraries: { AggregatorLib: aggLib.target, ScoringLib: scoring.target } });
    agg = await F.deploy(core.link.target, core.keeper.target);
    beacons = await (await ethers.getContractFactory("JuryBeacons")).deploy(core.keeper.target);
    await core.keeper.setApproved(agg.target, true);
    await core.keeper.setApproved(beacons.target, true);
    await beacons.setApproved(agg.target, true);
    await agg.setContracts(core.keeper.target, beacons.target);
    await agg.setLimits(50, 7200, 155);
    arbs = await H.registerArbiters(core, 26, { cls: CLS });
    arbs = arbs.concat(await H.registerArbiters(core, 64, { cls: CLS + 1 }));
    await H.installHistory();
    const d = await (await ethers.getContractFactory("BountyEscrow")).deploy(agg.target);
    escrow = new ethers.Contract(d.target, mergedAbi(), deployer);
    upkeep = await (await ethers.getContractFactory("BountyUpkeep")).deploy(escrow.target);
  });

  async function open(plan, cls = CLS) {
    const p = { evaluationCid: mkCid("eval" + plan.name), requestedClass: cls, threshold: 70, submissionDeadline: (await time.latest()) + 7 * 24 * 3600, targetHunter: ethers.ZeroAddress,
      creatorDeterminationPayment: BOUNTY, arbiterDeterminationPayment: BOUNTY, creatorAssessmentWindowSize: 0,
      oracle: { maxOracleFee: FEE, alpha: 500, estimatedBaseCost: 0, maxFeeBasedScaling: 1, minOracleFee: 0n, withBeacons: false }, jury: plan.jury || SMALL, quota: plan.quota || 3, forfeitLine: plan.forfeitLine || 2, bond: BOND, outcomes: 2 };
    const rc = await (await escrow.connect(creator).createBounty(p, { value: BOUNTY })).wait();
    const b = rc.logs.map((l) => { try { return escrow.interface.parseLog(l); } catch { return null; } }).find((x) => x && x.name === "BountyCreated").args.bountyId;
    const s = (await escrow.getBounty(b)).submissions;
    await escrow.connect(hunter).submitAndStart(b, p.evaluationCid, mkCid("work" + plan.name), { value: await escrow.startValue(b) });
    const sub = await escrow.getSubmission(b, s);
    return { plan, b, s, round: { aggId: sub.verdiktaAggId, slots: {}, drv: new RoundDriver({ agg, keeper: core.keeper, beacons, link: core.link }, arbs, hunter) } };
  }

  it("three bounties reach their end through performUpkeep alone; what each step costs through it", async () => {
    const plans = [{ name: "A pass, 8 seats and exactly M = 5 commits (needs CLOSE_COMMITS after T+)", commits: 5, pw: 3, jury: { K: 8, M: 5, N: 4, P: 3, timeout: 900 } }, { name: "B too few commits (needs CLOSE_FAILED, then EXPIRE_RERUN)", commits: 2, pw: 0 }, { name: "C pass, all K commit", commits: 6, pw: 4 }];
    const subs = [];
    for (const plan of plans) subs.push(await open(plan));
    const find = (b, s) => subs.find((x) => x.b === b && x.s === s);

    async function arbitersReact(e) {
      const x = find(e.b, e.s), R = x.round, drv = R.drv;
      if (e.act === "DRAW") {
        R.rcpt = e.rc;
        for (const q of await drv._mapRequests(e.rc)) R.slots[q.slot] = { ...q, commitReq: q.req };
        await drv.answerAll(R);
        const slots = Object.keys(R.slots).map(Number).sort((a, b) => a - b).slice(0, x.plan.commits);
        for (const sl of slots) await drv.commit(R, sl, x.plan.pw ? [1_000_000n - PASS, PASS] : [1_000_000n - FAIL, FAIL]);
      } else if (e.act === "PROMOTE") {
        for (const q of await drv._mapRequests(e.rc)) R.slots[q.slot].revealReq = q.req;
        for (const sl of drv.promotedSlots(R).slice(0, 4)) await drv.reveal(R, sl);
      }
    }

    const payee = ethers.Wallet.createRandom().address;
    const checkData = coder.encode(["address", "uint256", "uint256"], [payee, 0, ethers.MaxUint256]);
    const timeline = [], gas = {};
    let idle = 0, rewards = 0n;
    for (let i = 0; i < 400; i++) {
      await mine(1);
      const [needed, performData] = await upkeep.checkUpkeep(checkData);
      if (needed) {
        idle = 0;
        const [kind, , args] = coder.decode(["uint8", "address", "bytes"], performData);
        // what the same step costs when sent directly, estimated on the same state
        let direct = null;
        if (kind === 1n) {
          const [b, s] = coder.decode(["uint256", "uint256"], args);
          const st = s === ethers.MaxUint256 ? await upkeep.stepOf(b) : await upkeep.stepOfSubmission(b, s);
          direct = await keeperAcct.estimateGas({ to: st.target, data: st.data });
        }
        const est = await upkeep.connect(keeperAcct).performUpkeep.estimateGas(performData);
        const rc = await (await upkeep.connect(keeperAcct).performUpkeep(performData, { gasLimit: est + est / 4n })).wait();
        const ev = rc.logs.map((l) => { try { return upkeep.interface.parseLog(l); } catch { return null; } }).find((x) => x && x.name === "Advanced");
        if (!ev) { timeline.push("tidy"); continue; }
        const e = { act: ev.args.action, b: ev.args.bountyId, s: ev.args.submissionId, rc };
        rewards += ev.args.reward;
        (gas[e.act] ||= []).push({ through: rc.gasUsed, direct });
        timeline.push(`${e.act}(b${e.b},s${e.s === ethers.MaxUint256 ? "-" : e.s})`);
        await arbitersReact(e);
      } else if (++idle > 2) { await time.increase(170); timeline.push("…time passes"); }
      let pending = 0;
      for (const x of subs) pending += (await escrow.pendingSubmissionIds(x.b)).length;
      if (pending === 0) break;
    }
    console.log("timeline:", timeline.join(" | ").replace(/(\| …time passes )+/g, "| …time passes "));
    console.table(Object.entries(gas).map(([act, rows]) => ({
      step: act, sent: rows.length,
      "gas through performUpkeep": rows.map((r) => r.through.toString()).join(", "),
      "estimate when sent directly": rows.map((r) => r.direct.toString()).join(", "),
    })));

    const st = async (x) => Number((await escrow.getSubmission(x.b, x.s)).status);
    expect([await st(subs[0]), await st(subs[1]), await st(subs[2])]).to.deep.equal([3, 2, 3]);   // paid, failed, paid
    for (const x of subs) expect((await escrow.pendingSubmissionIds(x.b)).length).to.equal(0);
    expect(Object.keys(gas).sort()).to.deep.equal(["CLOSE_COMMITS", "CLOSE_FAILED", "DRAW", "EXPIRE_RERUN", "FINALIZE", "PROMOTE"]);
    // both promote rewards reached the payee the upkeep was registered with, and none stays behind
    expect(rewards).to.be.greaterThan(0n);
    expect(await ethers.provider.getBalance(payee)).to.equal(rewards);
    expect([await ethers.provider.getBalance(upkeep.target), await agg.ethOwed(upkeep.target)]).to.deep.equal([0n, 0n]);
    // bounty B is still open (its only submission failed): it stays listed until its deadline
    await upkeep.tidy(10, []);
    expect([...(await upkeep.openIds(0, 10))]).to.deep.equal([subs[1].b]);
  });

  it("a 50-seat draw through advance fits under the per-transaction cap; what the extra call costs", async () => {
    const x = await open({ name: "jumbo", jury: JUMBO, quota: 18, forfeitLine: 12 }, CLS + 1);
    await mine(2);
    const step = await upkeep.stepOfSubmission(x.b, x.s);
    expect(step.action).to.equal("DRAW");
    const direct = await keeperAcct.estimateGas({ to: step.target, data: step.data });
    const est = await upkeep.connect(keeperAcct).advance.estimateGas(x.b);
    const rc = await (await upkeep.connect(keeperAcct).advance(x.b, { gasLimit: TX_GAS_CAP })).wait();
    console.log(`50-seat draw: ${rc.gasUsed} gas through advance (estimate ${est}), ${direct} estimated when sent directly, cap ${TX_GAS_CAP}`);
    expect((await agg.getRoundInfo(x.round.aggId))[0]).to.equal(3n);          // drawn: the commit phase
    expect(est).to.be.lessThan(TX_GAS_CAP);
  });
});

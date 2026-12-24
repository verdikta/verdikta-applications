// A third party that reads only contract views (scripts/chain-keeper.js) drives three bounties to their
// end against the REAL v2 aggregator, keeper and escrow. The hunters start and then do nothing; no website
// code runs. Part of the integration suite: npm run test:integration (from onchain/).
const { ethers } = require("hardhat");
const { expect } = require("chai");
const { time, mine } = require("@nomicfoundation/hardhat-network-helpers");
const fs = require("fs");
const path = require("path");
const INTEG = path.join(__dirname, "..");
const H = require("./helpers");
const { RoundDriver } = require("./round");
const { ChainKeeper } = require("../../scripts/chain-keeper");

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const mkCid = (label) => { let out = "Qm", h = 11; for (let i = 0; out.length < 46; i++) { h = (h * 31 + (label.charCodeAt(i % label.length) || 0) + i) >>> 0; out += B58[h % B58.length]; } return out; };
const CLS = 128, BOUNTY = ethers.parseEther("1"), FEE = ethers.parseEther("0.00002"), BOND = ethers.parseEther("0.005");
const PASS = 900_000n, FAIL = 400_000n, SMALL = { K: 6, M: 5, N: 4, P: 3, timeout: 900 };
function mergedAbi() {
  const rd = (n) => JSON.parse(fs.readFileSync(path.join(INTEG, ".artifacts", ".contracts", "apps", `${n}.sol`, `${n}.json`))).abi;
  const key = (f) => `${f.type}:${f.name || ""}(${(f.inputs || []).map((i) => i.internalType || i.type).join(",")})`;
  const e = rd("BountyEscrow"), seen = new Set(e.map(key));
  return [...e, ...rd("BountyEscrowLens").filter((f) => f.type === "function" && !seen.has(key(f)))];
}

describe("chain-only keeper (scripts/chain-keeper.js) against the real v2 contracts", function () {
  it("three bounties reach their end with no website code; what the keeper spends and earns", async () => {
    const [deployer, creator, hunter, , keeperAcct] = await ethers.getSigners();
    const core = await H.deployCore({ withAggregator: false });
    const aggLib = await (await ethers.getContractFactory("AggregatorLib")).deploy();
    const scoring = await (await ethers.getContractFactory("ScoringLib")).deploy();
    const F = await ethers.getContractFactory("ReputationAggregator", { libraries: { AggregatorLib: aggLib.target, ScoringLib: scoring.target } });
    const agg = await F.deploy(core.link.target, core.keeper.target);
    const beacons = await (await ethers.getContractFactory("JuryBeacons")).deploy(core.keeper.target);
    await core.keeper.setApproved(agg.target, true);
    await core.keeper.setApproved(beacons.target, true);
    await beacons.setApproved(agg.target, true);
    await agg.setContracts(core.keeper.target, beacons.target);
    await agg.setLimits(50, 7200, 155);
    const arbs = await H.registerArbiters(core, 26, { cls: CLS });
    await H.installHistory();
    const d = await (await ethers.getContractFactory("BountyEscrow")).deploy(agg.target);
    const escrow = new ethers.Contract(d.target, mergedAbi(), deployer);

    // --- creators and hunters act directly on the contract, then go away
    const plans = [{ name: "A pass, 8 seats and exactly M = 5 commits (needs CLOSE_COMMITS after T+)", commits: 5, pw: 3, jury: { K: 8, M: 5, N: 4, P: 3, timeout: 900 } }, { name: "B too few commits (needs CLOSE_FAILED, then EXPIRE_RERUN)", commits: 2, pw: 0 }, { name: "C pass, all K commit", commits: 6, pw: 4 }];
    const subs = [];
    for (const plan of plans) {
      const p = { evaluationCid: mkCid("eval" + plan.name), requestedClass: CLS, threshold: 70, submissionDeadline: (await time.latest()) + 7 * 24 * 3600, targetHunter: ethers.ZeroAddress,
        creatorDeterminationPayment: BOUNTY, arbiterDeterminationPayment: BOUNTY, creatorAssessmentWindowSize: 0,
        oracle: { maxOracleFee: FEE, alpha: 500, estimatedBaseCost: 0, maxFeeBasedScaling: 1, minOracleFee: 0n, withBeacons: false }, jury: plan.jury || SMALL, quota: 3, forfeitLine: 2, bond: BOND, outcomes: 2 };
      const rc = await (await escrow.connect(creator).createBounty(p, { value: BOUNTY })).wait();
      const b = rc.logs.map((l) => { try { return escrow.interface.parseLog(l); } catch { return null; } }).find((x) => x && x.name === "BountyCreated").args.bountyId;
      const s = (await escrow.getBounty(b)).submissions;
      await escrow.connect(hunter).submitAndStart(b, p.evaluationCid, mkCid("work" + plan.name), { value: await escrow.startValue(b) });
      const sub = await escrow.getSubmission(b, s);
      subs.push({ plan, b, s, round: { aggId: sub.verdiktaAggId, slots: {}, drv: new RoundDriver({ agg, keeper: core.keeper, beacons, link: core.link }, arbs, hunter) } });
    }
    const find = (b, s) => subs.find((x) => x.b === BigInt(b) && x.s === BigInt(s));

    // --- the arbiters: they react only to what lands on chain
    async function arbitersReact(sent) {
      for (const e of sent) {
        const x = find(e.b, e.s), R = x.round, drv = R.drv;
        if (e.act === "DRAW") {
          R.rcpt = e.rc;
          for (const q of await drv._mapRequests(e.rc)) R.slots[q.slot] = { ...q, commitReq: q.req };
          await drv.answerAll(R);
          const slots = Object.keys(R.slots).map(Number).sort((a, b) => a - b).slice(0, x.plan.commits);
          // enough FUND votes among whichever M are promoted: everyone votes PASS when the plan passes
          for (const sl of slots) await drv.commit(R, sl, x.plan.pw ? [1_000_000n - PASS, PASS] : [1_000_000n - FAIL, FAIL]);
        } else if (e.act === "PROMOTE") {
          for (const q of await drv._mapRequests(e.rc)) R.slots[q.slot].revealReq = q.req;
          for (const sl of drv.promotedSlots(R).slice(0, 4)) await drv.reveal(R, sl);
        }
      }
    }

    // --- the keeper: an account that never saw the website, the creator or the hunter
    // The default rule first (the site keeper's): a passing result is its hunter's to finalize. Checked at the end.
    const cautious = new ChainKeeper(escrow, agg, keeperAcct, { finalizeAfterMs: 0 });
    const keeper = new ChainKeeper(escrow, agg, keeperAcct, { finalizeAfterMs: 0, finalizePasses: true });
    const bal0 = await ethers.provider.getBalance(keeperAcct.address);
    const timeline = [];
    let idle = 0;
    for (let i = 0; i < 400; i++) {
      await mine(1);
      // every other pass is the cautious keeper's: it moves rounds along but never finalizes a pass
      const sent = await (i % 2 ? keeper : cautious).pass();
      if (sent.length) { idle = 0; timeline.push(sent.map((e) => `${e.act}(b${e.b},s${e.s})`).join(" ")); await arbitersReact(sent); }
      else if (++idle > 2) { await time.increase(170); timeline.push("…time passes"); }
      let open = 0;
      for (const x of subs) open += (await escrow.pendingSubmissionIds(x.b)).length;
      if (open === 0) break;
    }
    const st = async (x) => Number((await escrow.getSubmission(x.b, x.s)).status);
    const out = [];
    for (const x of subs) out.push({ bounty: x.plan.name, status: await st(x), pending: (await escrow.pendingSubmissionIds(x.b)).length });
    console.table(out);
    console.log("timeline:", timeline.join(" | ").replace(/(\| …time passes )+/g, "| …time passes "));
    const spent = bal0 - (await ethers.provider.getBalance(keeperAcct.address));
    const earned = await agg.ethOwed(keeperAcct.address);
    console.log("keeper:", JSON.stringify({ passes: keeper.stats.passes, viewCalls: keeper.stats.reads, sent: keeper.stats.sent, gasUsed: keeper.stats.gasUsed.toString(), earnedWei: earned.toString(), failed: keeper.stats.failed }, null, 0));
    console.log("view calls per pass with 3 bounties:", (keeper.stats.reads / keeper.stats.passes).toFixed(1), "| spent wei at the local gas price:", spent.toString());

    expect(await st(subs[0])).to.equal(3);   // passed and paid
    expect(await st(subs[2])).to.equal(3);
    for (const x of subs) expect((await escrow.pendingSubmissionIds(x.b)).length).to.equal(0);
    expect(cautious.stats.sent.FINALIZE || 0).to.equal(0);                 // both passes were left to the hunter
    expect(cautious.stats.skipped.finalize_left_to_hunter).to.be.greaterThan(0);
    expect(keeper.stats.sent.FINALIZE).to.equal(2);
    expect((keeper.stats.sent.CLOSE_COMMITS || 0) + (cautious.stats.sent.CLOSE_COMMITS || 0)).to.equal(1);
    expect(keeper.stats.failed.concat(cautious.stats.failed)).to.deep.equal([]);
    // the promote rewards are the sender's, and withdrawable
    expect(earned).to.be.greaterThan(0n);
    expect(await keeper.withdrawRewards()).to.equal(earned);
    expect(await agg.ethOwed(keeperAcct.address)).to.equal(0n);
  });
});

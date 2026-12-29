// The owner-set aggregator (2026-12-29). The aggregator was fixed at deployment; the owner can now
// name another for NEW listings (setVerdikta), in force VERDIKTA_DELAY (2 days) later. A listing
// keeps the aggregator it was listed with for its whole life (aggregatorOf): its claims, their
// re-triggers, the maker's disputes, appeals and confirmations all run there, and the lens's fee
// and round views read there. One EvaluationWallet implementation serves every aggregator: a
// wallet is given its aggregator when its round starts.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const H = require("./helpers/claims");

const { ZeroAddress, ZeroHash } = ethers;
const {
  Outcome, ClaimState, DAY, V, FEE, ORACLE, QUOTE, quote,
  atCommit, freshCommit, params, deploy, eventsOf, blockTime,
  listAs, openListing, revealedClaim, claimAs, revealAs, judgeAs, disputeAs, judgeDisputeAs, afterDisputeWindow,
} = H;

const DELAY = 2n * DAY;
const fresh = (overrides = {}) => params({ artifact: atCommit(freshCommit()), ...overrides });

// deploy + a second mock aggregator, told apart from the first by its price: a bonus factor of
// SECOND_F tenths where the first has QUOTE.F, so a round of the same listing costs more there
const SECOND_F = 20n;
const SECOND_QUOTE = { ...QUOTE, F: SECOND_F };
async function two() {
  const f = await deploy();
  const second = await (await ethers.getContractFactory("MockVerdiktaAggregator")).deploy();
  await second.setBonusFactor(SECOND_F);
  return { ...f, first: f.aggregator, second };
}

/** setVerdikta by the owner; returns the time the change takes effect. */
async function name(sa, owner, aggregator) {
  const rc = await (await sa.connect(owner).setVerdikta(aggregator.target)).wait();
  return (await blockTime(rc)) + DELAY;
}

/** Whether `aggregator` knows the request (a round it never got has request block 0). */
const knows = async (aggregator, requestId) => (await H.roundInfo(aggregator, requestId)).requestBlock !== 0n;

describe("StakeAttestation: the owner-set aggregator", function () {
  describe("as deployed", function () {
    it("the constructor's aggregator is in force at once, and nothing is pending", async function () {
      const { sa, first } = await loadFixture(two);
      expect(await sa.verdikta()).to.equal(first.target);
      expect(await sa.nextVerdikta()).to.equal(first.target);
      expect(await sa.nextVerdiktaFrom()).to.equal(0n);
      expect(await sa.VERDIKTA_DELAY()).to.equal(DELAY);
      expect(await sa.aggregatorOf(1)).to.equal(ZeroAddress, "no listing yet");
    });

    it("the lens answers the same at its own address: the aggregators are the contract's storage", async function () {
      const { sa, first, second, owner, maker } = await loadFixture(two);
      const lens = new ethers.Contract(await sa.lens(), H.mergedAbi("StakeAttestation"), owner);
      await listAs(sa, maker, fresh());
      const from = await name(sa, owner, second);
      expect(await lens.verdikta()).to.equal(first.target);
      expect(await lens.nextVerdikta()).to.equal(second.target);
      expect(await lens.nextVerdiktaFrom()).to.equal(from);
      expect(await lens.VERDIKTA_DELAY()).to.equal(DELAY);
      await time.increaseTo(from);
      expect(await lens.verdikta()).to.equal(second.target);
    });
  });

  describe("setVerdikta()", function () {
    it("is the owner's alone", async function () {
      const { sa, second, maker, other } = await loadFixture(two);
      for (const who of [maker, other]) {
        await expect(sa.connect(who).setVerdikta(second.target))
          .to.be.revertedWithCustomError(sa, "OwnableUnauthorizedAccount").withArgs(who.address);
      }
    });

    it("refuses an address that is no aggregator: the zero address, a wallet, a contract that does not answer maxOracleFee()", async function () {
      const { sa, owner, other } = await loadFixture(two);
      const notOne = await (await ethers.getContractFactory("MockRejectingHunter")).deploy();
      for (const a of [ZeroAddress, other.address, notOne.target]) {
        await expect(sa.connect(owner).setVerdikta(a)).to.be.reverted;
      }
      expect(await sa.nextVerdiktaFrom()).to.equal(0n, "nothing was named");
    });

    it("emits VerdiktaSet(current, next, from), and the named aggregator takes over exactly at `from`, 2 days on", async function () {
      const { sa, first, second, owner } = await loadFixture(two);
      const tx = await sa.connect(owner).setVerdikta(second.target);
      const rc = await tx.wait();
      const from = (await blockTime(rc)) + DELAY;
      await expect(tx).to.emit(sa, "VerdiktaSet").withArgs(first.target, second.target, from);
      expect(await sa.nextVerdikta()).to.equal(second.target);
      expect(await sa.nextVerdiktaFrom()).to.equal(from);
      expect(await sa.verdikta()).to.equal(first.target, "not yet");

      await time.increaseTo(from - 1n);
      expect(await sa.verdikta()).to.equal(first.target, "one second before");
      await time.increaseTo(from);
      expect(await sa.verdikta()).to.equal(second.target, "at the second");
    });

    it("a listing made inside the delay takes the aggregator still in force; one made after takes the new one", async function () {
      const { sa, first, second, owner, maker } = await loadFixture(two);
      const before = await listAs(sa, maker, fresh());
      const from = await name(sa, owner, second);
      const during = await listAs(sa, maker, fresh());
      await time.increaseTo(from);
      const after = await listAs(sa, maker, fresh());
      expect(await sa.aggregatorOf(before)).to.equal(first.target);
      expect(await sa.aggregatorOf(during)).to.equal(first.target);
      expect(await sa.aggregatorOf(after)).to.equal(second.target);
    });

    it("naming the aggregator in force withdraws a change that has not taken effect", async function () {
      const { sa, first, second, owner, maker } = await loadFixture(two);
      const from = await name(sa, owner, second);
      await expect(sa.connect(owner).setVerdikta(first.target)).to.emit(sa, "VerdiktaSet");
      await time.increaseTo(from + DELAY + 1n);
      expect(await sa.verdikta()).to.equal(first.target, "the first change never took effect");
      expect(await sa.aggregatorOf(await listAs(sa, maker, fresh()))).to.equal(first.target);
    });

    it("a second name inside the delay replaces the first and starts its own 2 days", async function () {
      const { sa, first, second, owner } = await loadFixture(two);
      const third = await (await ethers.getContractFactory("MockVerdiktaAggregator")).deploy();
      const from1 = await name(sa, owner, second);
      await time.increaseTo(from1 - 10n);
      const tx = await sa.connect(owner).setVerdikta(third.target);
      const from2 = (await blockTime(await tx.wait())) + DELAY;
      await expect(tx).to.emit(sa, "VerdiktaSet").withArgs(first.target, third.target, from2);
      await time.increaseTo(from1 + 10n);
      expect(await sa.verdikta()).to.equal(first.target, "the replaced name never took effect");
      await time.increaseTo(from2);
      expect(await sa.verdikta()).to.equal(third.target);
    });

    it("a change after an earlier one took effect starts from the earlier one's aggregator", async function () {
      const { sa, first, second, owner } = await loadFixture(two);
      await time.increaseTo(await name(sa, owner, second));
      const tx = await sa.connect(owner).setVerdikta(first.target);
      const from = (await blockTime(await tx.wait())) + DELAY;
      await expect(tx).to.emit(sa, "VerdiktaSet").withArgs(second.target, first.target, from);
      expect(await sa.verdikta()).to.equal(second.target, "the second stays in force for the delay");
      await time.increaseTo(from);
      expect(await sa.verdikta()).to.equal(first.target);
    });

    it("list() checks a listing's oracle settings against the aggregator it will run on", async function () {
      const { sa, second, owner, maker } = await loadFixture(two);
      // a fee ceiling below the default listing's dispute fee (0.0002 ETH), which the first's 0.0004 ETH allows
      await second.setMaxOracleFee(ethers.parseEther("0.00015"));
      await listAs(sa, maker, fresh()); // fine on the first
      const from = await name(sa, owner, second);
      await listAs(sa, maker, fresh()); // and inside the delay, still the first
      await time.increaseTo(from);
      await expect(sa.connect(maker).list(fresh(), H.LISTING_CID, H.DISPUTE_CID, []))
        .to.be.revertedWith("dispute oracle fee above ceiling");
      await listAs(sa, maker, fresh({ oracle: { ...ORACLE, disputeMaxOracleFee: ethers.parseEther("0.00015") } }));
    });
  });

  describe("a listing keeps its aggregator", function () {
    it("a claim made after the switch, on a listing made before it, runs its round and its dispute on the listing's aggregator", async function () {
      const { sa, first, second, owner, maker, hunter, other } = await loadFixture(two);
      const old = await openListing(sa, maker, fresh());
      await time.increaseTo(await name(sa, owner, second));
      expect(await sa.verdikta()).to.equal(second.target);

      // the price is the listing's aggregator's, not the new one's
      expect(await sa.commitPrice(old)).to.equal(H.BOND + FEE);

      const { claimId, requestId } = await revealedClaim(sa, hunter, old);
      expect(requestId).to.not.equal(ZeroHash);
      expect(await knows(first, requestId)).to.equal(true, "the request went to the listing's aggregator");
      expect(await knows(second, requestId)).to.equal(false, "and not to the one new listings take");
      const c = await sa.getClaim(claimId);
      const wallet = await ethers.getContractAt("EvaluationWallet", c.evalWallet);
      expect(await wallet.verdikta()).to.equal(first.target);
      const open = await sa.openRound(claimId);
      expect(open.requestId).to.equal(requestId);
      expect(open.phase).to.equal(H.Phase.Draw, "openRound reads the round where it is");

      // the verdict is read from the listing's aggregator
      await judgeAs(sa, first, other, claimId, V.HIGH);
      expect((await sa.getClaim(claimId)).outcome).to.equal(Outcome.HIGH);

      // and the maker's dispute goes there too, at that aggregator's price
      expect(await sa.disputeFee(old)).to.equal(H.DISPUTE_FEE);
      const d = await disputeAs(sa, maker, claimId);
      expect(await knows(first, d.requestId)).to.equal(true);
      expect(await knows(second, d.requestId)).to.equal(false);
      expect(await (await ethers.getContractAt("EvaluationWallet", d.wallet)).verdikta()).to.equal(first.target);
      await judgeDisputeAs(sa, first, other, claimId, V.HIGH);
      await sa.settle(claimId);
      expect((await sa.getClaim(claimId)).state).to.equal(ClaimState.Settled);
    });

    it("a claim in flight across the switch finishes where it started", async function () {
      const { sa, first, second, owner, maker, hunter, other } = await loadFixture(two);
      const id = await openListing(sa, maker, fresh());
      const { claimId, requestId } = await revealedClaim(sa, hunter, id);
      const from = await name(sa, owner, second); // named while the round is open
      await H.drawAs(sa, first, claimId);
      await first.scriptResult(requestId, V.MEDIUM.map(BigInt), H.JUSTIFICATION);
      await time.increaseTo(from); // read only after the switch took effect
      expect(await sa.verdikta()).to.equal(second.target);
      await expect(sa.connect(other).finalize(claimId)).to.emit(sa, "Judged");
      expect((await sa.getClaim(claimId)).outcome).to.equal(Outcome.MEDIUM);
      await afterDisputeWindow(sa, claimId);
      await sa.settle(claimId);
      expect((await sa.getClaim(claimId)).state).to.equal(ClaimState.Settled);
    });

    it("a listing made after the switch runs on the new aggregator, at its price, beside an old listing on the old one", async function () {
      const { sa, first, second, owner, maker, hunter, hunters, other } = await loadFixture(two);
      const old = await openListing(sa, maker, fresh());
      await time.increaseTo(await name(sa, owner, second));
      const neu = await openListing(sa, maker, fresh());

      // the second aggregator's bonus factor makes each of the listing's rounds dearer there
      const live = quote(ORACLE.maxOracleFee, { q: SECOND_QUOTE });
      const dispute = quote(ORACLE.disputeMaxOracleFee, { q: SECOND_QUOTE });
      expect(live).to.be.greaterThan(FEE);
      expect(await sa.commitPrice(neu)).to.equal(H.BOND + live);
      expect(await sa.disputeFee(neu)).to.equal(dispute);
      expect(await sa.commitPrice(old)).to.equal(H.BOND + FEE, "the old listing still reads the old aggregator");
      expect(await sa.disputeFee(old)).to.equal(H.DISPUTE_FEE);
      // the per-juror ceiling is read from each listing's aggregator too
      await second.setMaxOracleFee(ethers.parseEther("0.00016"));
      expect((await sa.jurorFees(neu)).disputeRound).to.equal(ethers.parseEther("0.00016"), "clamped to the new aggregator's ceiling");
      expect((await sa.jurorFees(old)).disputeRound).to.equal(ORACLE.disputeMaxOracleFee);
      await second.setMaxOracleFee(ethers.parseEther("0.0004"));
      expect(await sa.juryProblem(neu)).to.equal("");
      await second.setLimits(3, 3600); // a jury limit below the listing's K, at the new aggregator only
      expect(await sa.juryProblem(neu)).to.equal("K above maxJury");
      expect(await sa.juryProblem(old)).to.equal("");
      await second.setLimits(Number(await first.maxJury()), Number(await first.maxTimeout()));

      const a = await revealedClaim(sa, hunter, neu);
      const b = await revealedClaim(sa, hunters[1], old);
      // two mocks number their requests alike, so the ids say nothing here: each round's wallet names
      // the aggregator it went to, and each verdict below is scripted at one aggregator only
      const walletOf = async (claimId) => ethers.getContractAt("EvaluationWallet", (await sa.getClaim(claimId)).evalWallet);
      expect(await (await walletOf(a.claimId)).verdikta()).to.equal(second.target);
      expect(await (await walletOf(b.claimId)).verdikta()).to.equal(first.target);

      await judgeAs(sa, second, other, a.claimId, V.LOW);
      await judgeAs(sa, first, other, b.claimId, V.CRITICAL);
      expect((await sa.getClaim(a.claimId)).outcome).to.equal(Outcome.LOW);
      expect((await sa.getClaim(b.claimId)).outcome).to.equal(Outcome.CRITICAL);
    });

    it("a claim committed before the switch and revealed after it still reveals to the listing's aggregator", async function () {
      const { sa, first, second, owner, maker, hunter } = await loadFixture(two);
      const id = await openListing(sa, maker, fresh({ revealWindow: 30n * DAY }));
      const { claimId } = await claimAs(sa, hunter, id);
      await time.increaseTo(await name(sa, owner, second));
      const { requestId } = await revealAs(sa, hunter, claimId);
      expect(requestId).to.not.equal(ZeroHash);
      expect([await knows(first, requestId), await knows(second, requestId)]).to.deep.equal([true, false]);
    });

    it("one wallet implementation serves both aggregators: the clones' code does not change with the switch", async function () {
      const { sa, second, owner, maker, hunter, hunters } = await loadFixture(two);
      const implementation = await sa.walletImplementation();
      const codehash = await sa.walletCodehash();
      const old = await openListing(sa, maker, fresh());
      const a = await revealedClaim(sa, hunter, old);
      await time.increaseTo(await name(sa, owner, second));
      const neu = await openListing(sa, maker, fresh());
      const b = await revealedClaim(sa, hunters[1], neu);
      expect(await sa.walletImplementation()).to.equal(implementation);
      expect(await sa.walletCodehash()).to.equal(codehash);
      const wa = (await sa.getClaim(a.claimId)).evalWallet;
      const wb = (await sa.getClaim(b.claimId)).evalWallet;
      expect(ethers.keccak256(await ethers.provider.getCode(wa))).to.equal(codehash);
      expect(ethers.keccak256(await ethers.provider.getCode(wb))).to.equal(codehash);
      expect(await (await ethers.getContractAt("EvaluationWallet", wb)).verdikta()).to.equal(second.target);
    });
  });

  it("the Listed listings' events and the contract's other state are untouched by a switch", async function () {
    const { sa, second, owner, maker } = await loadFixture(two);
    const id = await openListing(sa, maker, fresh());
    const before = await sa.getListing(id);
    const rc = await (await sa.connect(owner).setVerdikta(second.target)).wait();
    expect(eventsOf(sa, rc, "VerdiktaSet")).to.have.length(1);
    expect(rc.logs).to.have.length(1);
    await time.increase(DELAY);
    expect((await sa.getListing(id)).toObject(true)).to.deep.equal(before.toObject(true));
  });

  // The gas guidance beside it (dispatcher TODO item 15): what a caller without the site or the tool
  // sends a call with. The figures are the tool's own (tool/test/gasFor.test.js holds it to them).
  describe("gasFor(selector)", function () {
    it("a call that starts a round gets the contract's SUBMISSION_GAS_NEEDED and its own work as a floor; drawJury the larger cap; every other call the light one", async function () {
      const { sa } = await loadFixture(two);
      const of = async (name) => [...(await sa.gasFor(sa.interface.getFunction(name).selector))];
      const needed = await sa.SUBMISSION_GAS_NEEDED();
      expect(needed).to.equal(10_258_730n);
      for (const name of ["reveal", "retrigger", "appeal", "confirm"]) {
        expect(await of(name), name).to.deep.equal([needed + 1_750_000n, 10_000n, 15_000_000n]);
      }
      expect(await of("dispute")).to.deep.equal([needed + 2_000_000n, 10_000n, 15_000_000n]);
      expect(await of("drawJury")).to.deep.equal([0n, 10_000n, 15_000_000n]);
      for (const name of ["commit", "lateClaim", "disclose", "finalize", "settle", "expire", "recoverLeftoverEth", "list", "fund", "withdraw", "setVerdikta"]) {
        expect(await of(name), name).to.deep.equal([0n, 10_000n, 3_000_000n]);
      }
      expect([...(await sa.gasFor("0x12345678"))]).to.deep.equal([0n, 10_000n, 3_000_000n]);
      // every floor is under its cap, and the cap under the chain's per-transaction limit (2^24)
      expect(needed + 2_000_000n).to.be.lessThan(15_000_000n);
      expect(15_000_000n).to.be.lessThan(2n ** 24n);
    });

    it("a reveal sent with exactly its floor succeeds", async function () {
      const { sa, maker, hunter } = await loadFixture(two);
      const id = await openListing(sa, maker, fresh());
      const { claimId } = await claimAs(sa, hunter, id);
      const [floor] = await sa.gasFor(sa.interface.getFunction("reveal").selector);
      const top = await sa.revealTopUp(claimId);
      await expect(sa.connect(hunter).reveal(claimId, H.BCID, H.CK, H.EK, { value: top, gasLimit: floor })).to.emit(sa, "EvaluationRequested");
    });
  });
});

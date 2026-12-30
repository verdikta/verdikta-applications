#!/usr/bin/env node
// A read-only check of a StakeAttestation deployment against the build of the checkout that deployed it (README,
// "Deploying"): run it from that checkout, after deploy_testnet.sh or deploy_mainnet.sh, before a site is pointed at
// the contract.
//
//   node scripts/verify-deployment.js [--deployment deployments/84532-base_sepolia.json]
//
// It reads the deployment JSON deploy/01_deploy_stake_attestation.js wrote and the compiler's output in
// artifacts/build-info (npx hardhat compile), fetches the code at each of the five addresses, and compares it with the
// compiled deployed bytecode, leaving out only the bytes the compiler says differ per deployment: linked library
// addresses, immutables, and a library's own address. Then it reads the contract's settings and holds them to the
// constructor arguments the record names, checks that the aggregator is a v2 ReputationAggregator (it answers
// maxOracleFee() and the v2 quote, maxTotalFee(fee, floor, withBeacons, K, P), for the Small jury, as the deploy
// script asked before it deployed), that there is no listing and no claim yet, and that deploymentBlock is the
// creating transaction's block (the indexer's SA_FROM_BLOCK). It sends nothing.
//
// The endpoint is SA_RPC_URL from the environment, else the network's public one; it is never printed, since a
// provider's URL can carry its key. Exit 0: every check passed; 1: a check failed, each one named; 2: a usage error.
// It is plain ethers, no Hardhat: it runs wherever onchain's dependencies are installed.
const fs = require("node:fs");
const path = require("node:path");
const { JsonRpcProvider, Network, Contract, getAddress } = require("ethers");

const ONCHAIN = path.join(__dirname, "..");
const PUBLIC_RPC = { 84532: "https://sepolia.base.org", 8453: "https://mainnet.base.org" };
const LIBRARIES = ["ClaimLogic", "RecordLogic"];
// What the contract was built from: the deployment record's names for the five addresses, and each one's source name.
const CONTRACTS = [
  ["ClaimLogic", "ClaimLogic", { library: true }],
  ["RecordLogic", "RecordLogic", { library: true }],
  ["StakeAttestation", "StakeAttestation", {}],
  ["StakeAttestationLens", "StakeAttestationLens", {}],
  ["EvaluationWalletImplementation", "EvaluationWallet", {}],
];
const SA_ABI = [
  "function verdikta() view returns (address)",
  "function owner() view returns (address)",
  "function feeRecipient() view returns (address)",
  "function listingFeeWei() view returns (uint256)",
  "function lens() view returns (address)",
  "function walletImplementation() view returns (address)",
  "function listingCount() view returns (uint256)",
  "function claimCount() view returns (uint256)",
];
const AGGREGATOR_ABI = [
  "function maxOracleFee() view returns (uint256)",
  "function maxTotalFee(uint256 maxFee, uint256 minFee, bool withBeacons, uint8 K, uint8 P) view returns (uint256)",
];

function usage(message) {
  console.error(`${message}\nusage: node scripts/verify-deployment.js [--deployment deployments/84532-base_sepolia.json]`);
  process.exit(2);
}

function parseArgs(argv) {
  const out = { deployment: path.join(ONCHAIN, "deployments", "84532-base_sepolia.json") };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--deployment" && argv[i + 1]) out.deployment = path.resolve(argv[++i]);
    else usage(`unknown argument ${argv[i]}`);
  }
  return out;
}

/** Every contract under contracts/ in the build's output, by name: its deployed bytecode and the ranges that vary. */
function compiledContracts(dir = path.join(ONCHAIN, "artifacts", "build-info")) {
  if (!fs.existsSync(dir)) usage(`no ${path.relative(process.cwd(), dir)}: run npx hardhat compile in this checkout first`);
  const out = {};
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith(".json"))) {
    const info = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
    for (const [file, contracts] of Object.entries(info.output?.contracts ?? {})) {
      if (!file.startsWith("contracts/")) continue;
      for (const [name, c] of Object.entries(contracts)) out[name] = c.evm.deployedBytecode;
    }
  }
  return out;
}

/**
 * Whether `onChain` (hex, no 0x) is `deployed`'s object outside the per-deployment ranges: link references,
 * immutables, and for a library the PUSH20 of its own address right after the first byte. Returns { same, detail }.
 */
function sameCode(onChain, deployed, { library = false } = {}) {
  const object = deployed.object.replace(/^0x/, "").toLowerCase();
  const chain = onChain.replace(/^0x/, "").toLowerCase();
  if (chain.length !== object.length) return { same: false, detail: `${chain.length / 2} bytes on chain, ${object.length / 2} compiled` };
  const masks = [];
  for (const libs of Object.values(deployed.linkReferences ?? {})) for (const refs of Object.values(libs)) masks.push(...refs);
  for (const refs of Object.values(deployed.immutableReferences ?? {})) masks.push(...refs);
  if (library) masks.push({ start: 1, length: 20 });
  const a = chain.split("");
  const b = object.split("");
  for (const { start, length } of masks) for (let i = start * 2; i < (start + length) * 2; i++) { a[i] = "0"; b[i] = "0"; }
  const same = a.join("") === b.join("");
  return { same, detail: `${chain.length / 2} bytes, ${same ? "equal to" : "NOT equal to"} the build outside ${masks.length} per-deployment ranges` };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(args.deployment)) usage(`no deployment record at ${args.deployment}`);
  const dep = JSON.parse(fs.readFileSync(args.deployment, "utf8"));
  const rpc = process.env.SA_RPC_URL || PUBLIC_RPC[dep.chainId];
  if (!rpc) usage(`set SA_RPC_URL: no public endpoint is known for chain ${dep.chainId}`);
  const provider = new JsonRpcProvider(rpc, Network.from(dep.chainId), { staticNetwork: true });
  const compiled = compiledContracts();

  let failed = 0;
  const say = (ok, what) => { if (!ok) failed += 1; console.log(`${ok ? "ok  " : "FAIL"} ${what}`); };
  const eq = (x, y) => String(x).toLowerCase() === String(y).toLowerCase();

  console.log(`deployment record: ${dep.network} ${dep.chainId}, block ${dep.deploymentBlock}, deployer ${dep.deployer}, at ${dep.deployedAt}`);
  say(Number((await provider.getNetwork()).chainId) === Number(dep.chainId), `the endpoint is chain ${dep.chainId}`);
  say(LIBRARIES.every((n) => eq(dep.libraries?.[n], dep.contracts?.[n])), "the record's linked libraries are the libraries it deployed");

  for (const [key, name, opts] of CONTRACTS) {
    const address = dep.contracts?.[key];
    if (!compiled[name]) { say(false, `${name}: not in this checkout's build`); continue; }
    const code = await provider.getCode(address);
    if (code === "0x") { say(false, `${name} ${address}: no code`); continue; }
    const { same, detail } = sameCode(code, compiled[name], opts);
    say(same, `${name} ${address}: ${detail}`);
  }

  const sa = new Contract(dep.contracts.StakeAttestation, SA_ABI, provider);
  const [aggregator, owner, feeRecipient, fee] = dep.constructorArgs;
  // the aggregator new listings take: the constructor's, until the owner names another (setVerdikta), which then
  // differs here by design (each listing's own is aggregatorOf(listingId))
  const current = await sa.verdikta();
  say(eq(current, aggregator), eq(current, aggregator) ? `aggregator ${aggregator}` : `aggregator ${aggregator}: new listings now take ${current} (expected only if the owner named it with setVerdikta since deployment)`);
  say(eq(await sa.owner(), owner), `owner ${owner}`);
  say(eq(await sa.feeRecipient(), feeRecipient), `fee recipient ${feeRecipient}`);
  say(eq(await sa.listingFeeWei(), fee), `listing fee ${fee} wei`);
  say(eq(await sa.lens(), dep.contracts.StakeAttestationLens), `lens ${dep.contracts.StakeAttestationLens}`);
  say(eq(await sa.walletImplementation(), dep.contracts.EvaluationWalletImplementation), `wallet implementation ${dep.contracts.EvaluationWalletImplementation}`);
  // the guide (nextStep) is a contract of its own: a record from before it has none, which is said and is no failure
  if (dep.contracts.StakeAttestationGuide) {
    const guide = new Contract(dep.contracts.StakeAttestationGuide, ["function host() view returns (address)"], provider);
    say(eq(await guide.host(), dep.contracts.StakeAttestation), `guide ${dep.contracts.StakeAttestationGuide} is bound to this contract`);
  } else console.log("  (no StakeAttestationGuide in this record: deployed before the guide existed)");
  // the upkeep (advance, the list of open claims) likewise
  if (dep.contracts.StakeAttestationUpkeep) {
    const upkeep = new Contract(dep.contracts.StakeAttestationUpkeep, ["function host() view returns (address)", "function guide() view returns (address)"], provider);
    say(eq(await upkeep.host(), dep.contracts.StakeAttestation), `upkeep ${dep.contracts.StakeAttestationUpkeep} is bound to this contract`);
    say(eq(await upkeep.guide(), dep.contracts.StakeAttestationGuide), "the upkeep reads the recorded guide");
  } else console.log("  (no StakeAttestationUpkeep in this record: deployed before the upkeep existed)");
  say(eq(getAddress(aggregator), dep.contracts.VerdiktaAggregator), "the record's aggregator is the constructor's");
  say((await sa.listingCount()) === 0n, "no listing yet");
  say((await sa.claimCount()) === 0n, "no claim yet");

  const agg = new Contract(aggregator, AGGREGATOR_ABI, provider);
  try {
    const ceiling = await agg.maxOracleFee();
    const quote = await agg.maxTotalFee(ceiling, 0, false, 6, 3);
    say(quote > 0n, `the aggregator is a v2 ReputationAggregator: maxOracleFee ${ceiling} wei, the Small jury's quote ${quote} wei`);
  } catch (e) {
    say(false, `the aggregator does not answer the v2 maxTotalFee(fee, floor, withBeacons, K, P): ${e.shortMessage || e.message}`);
  }

  const receipt = await provider.getTransactionReceipt(dep.transactions.StakeAttestation);
  say(receipt !== null && receipt.blockNumber === Number(dep.deploymentBlock), `deployment block ${dep.deploymentBlock} is the creating transaction's (SA_FROM_BLOCK)`);
  say(receipt !== null && eq(receipt.contractAddress, dep.contracts.StakeAttestation), "that transaction created the contract");

  console.log(failed ? `\n${failed} check(s) FAILED` : "\nall checks passed");
  return failed ? 1 : 0;
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }, (e) => { console.error(e.shortMessage || e.message); process.exitCode = 1; });
}

module.exports = { sameCode, compiledContracts };

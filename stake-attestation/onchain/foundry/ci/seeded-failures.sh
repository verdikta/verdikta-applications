#!/usr/bin/env bash
# Each check of the Foundry build, shown failing on one seeded difference (issue #252).
#
# A check that cannot fail holds nothing. Every seed here is made in a temporary copy, which the check is
# pointed at; nothing in the checkout changes. The script fails unless each check exits with the code its seed
# should give. The checks themselves must pass on the checkout first: CI runs each as a step before this one.
#
#   bash stake-attestation/onchain/foundry/ci/seeded-failures.sh [--rebuild]
#
# Run after `forge build` at the repository root and `npm ci && npx hardhat compile` in stake-attestation/onchain.
# --rebuild also builds the contracts twice more with another optimizer run count (forge, in a scratch out
# folder) and holds the bytecode comparison to its answer for each: about two cold builds of the contracts.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
onchain="$(cd "$here/../.." && pwd)"
root="$(cd "$onchain/../.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

expect() { # expect EXIT WHAT COMMAND...: the command must exit EXIT; its first findings are shown
  local want="$1" what="$2" rc=0
  shift 2
  "$@" > "$tmp/output.txt" 2>&1 || rc=$?
  if [ "$rc" != "$want" ]; then
    cat "$tmp/output.txt"
    echo "FAIL: $what: exit $rc, expected $want"
    exit 1
  fi
  echo "ok (exit $rc): $what"
  grep -E '^(PROBLEM|DIFFERENT)' "$tmp/output.txt" | head -2 | cut -c1-220 | sed 's/^/      /' || true
}

# One byte of a vendored file.
cp -R "$onchain/foundry/lib" "$tmp/lib"
printf ' ' >> "$tmp/lib/@openzeppelin/contracts/access/Ownable.sol"
expect 1 "one byte added to a vendored file" node "$here/check-vendored-sources.js" --lib "$tmp/lib"

# One function of an interface: taken out of the file, then out of the contract's ABI as Hardhat built it.
cp -R "$onchain/foundry/test/base/interfaces" "$tmp/interfaces"
grep -v 'function hold(' "$onchain/foundry/test/base/interfaces/IStakeAttestation.sol" > "$tmp/interfaces/IStakeAttestation.sol"
if cmp -s "$onchain/foundry/test/base/interfaces/IStakeAttestation.sol" "$tmp/interfaces/IStakeAttestation.sol"; then echo "FAIL: the seed changed nothing in the interface"; exit 1; fi
expect 1 "an interface file without one of its contract's functions" node "$here/interfaces.js" --dir "$tmp/interfaces"
cp -R "$onchain/artifacts" "$tmp/artifacts-abi"
node -e '
  const fs = require("fs");
  const file = process.argv[1];
  const artifact = JSON.parse(fs.readFileSync(file, "utf8"));
  const before = artifact.abi.length;
  artifact.abi = artifact.abi.filter((e) => !(e.type === "function" && e.name === "hold"));
  if (artifact.abi.length !== before - 1) throw new Error("the seed removed no function");
  fs.writeFileSync(file, JSON.stringify(artifact));
' "$tmp/artifacts-abi/contracts/StakeAttestation.sol/StakeAttestation.json"
expect 1 "a contract whose ABI lacks a function its interface declares" node "$here/interfaces.js" --hardhat "$tmp/artifacts-abi"

# One forbidden import.
cat > "$tmp/Seeded.t.sol" <<'SOL'
// SPDX-License-Identifier: MIT
pragma solidity 0.8.23;

import {StakeAttestationBase} from "./base/StakeAttestationBase.sol";
import {StakeAttestation} from "../../contracts/StakeAttestation.sol";

contract SeededTest is StakeAttestationBase {
    function test_seeded() public view {
        assertEq(StakeAttestation(payable(address(sa))).owner(), owner);
    }
}
SOL
expect 1 "a test that imports StakeAttestation.sol" node "$here/check-test-imports.js" --with "$tmp/Seeded.t.sol"

# One byte of runtime code: Hardhat's artifact of StakeAttestation with its first opcode changed.
cp -R "$onchain/artifacts" "$tmp/artifacts-code"
node -e '
  const fs = require("fs");
  const file = process.argv[1];
  const artifact = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!artifact.deployedBytecode.startsWith("0x60")) throw new Error("the runtime code does not start with a PUSH1");
  artifact.deployedBytecode = "0x61" + artifact.deployedBytecode.slice(4);
  fs.writeFileSync(file, JSON.stringify(artifact));
' "$tmp/artifacts-code/contracts/StakeAttestation.sol/StakeAttestation.json"
expect 1 "one byte of StakeAttestation's runtime code changed" node "$here/compare-bytecode.js" --hardhat "$tmp/artifacts-code"

if [ "${1:-}" = "--rebuild" ]; then
  rebuilt() { # rebuilt RUNS EXIT WHAT
    ( cd "$root" && FOUNDRY_OPTIMIZER_RUNS="$1" FOUNDRY_OUT="$tmp/runs-$1/out" FOUNDRY_CACHE_PATH="$tmp/runs-$1/cache" forge build --skip test > "$tmp/build.txt" 2>&1 ) || { cat "$tmp/build.txt"; echo "FAIL: forge build with $1 optimizer runs"; exit 1; }
    expect "$2" "$3" node "$here/compare-bytecode.js" --forge-out "$tmp/runs-$1/out"
  }
  rebuilt 1000 1 "forge's build with 1000 optimizer runs: other runtime code"
  rebuilt 201 2 "forge's build with 201 optimizer runs: the same code here, and not Hardhat's settings"
fi

echo "OK: every check fails on its seeded difference"

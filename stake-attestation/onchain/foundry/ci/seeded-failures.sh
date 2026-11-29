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

expect() { # expect EXIT REASON WHAT COMMAND...: the command must exit EXIT and print a line matching REASON
  local want="$1" reason="$2" what="$3" rc=0
  shift 3
  "$@" > "$tmp/output.txt" 2>&1 || rc=$?
  if [ "$rc" != "$want" ] || ! grep -Eq -- "$reason" "$tmp/output.txt"; then
    cat "$tmp/output.txt"
    echo "FAIL: $what: exit $rc, expected $want with a line matching: $reason"
    exit 1
  fi
  echo "ok (exit $rc): $what"
  grep -E -- "$reason" "$tmp/output.txt" | head -1 | cut -c1-220 | sed 's/^/      /'
}

# One byte of a vendored file.
cp -R "$onchain/foundry/lib" "$tmp/lib"
printf ' ' >> "$tmp/lib/@openzeppelin/contracts/access/Ownable.sol"
expect 1 "^PROBLEM: @openzeppelin/contracts/access/Ownable.sol: sha256 " "one byte added to a vendored file" node "$here/check-vendored-sources.js" --lib "$tmp/lib"

# One function of an interface: taken out of the file, then out of the contract's ABI as Hardhat built it.
cp -R "$onchain/foundry/test/base/interfaces" "$tmp/interfaces"
grep -v 'function hold(' "$onchain/foundry/test/base/interfaces/IStakeAttestation.sol" > "$tmp/interfaces/IStakeAttestation.sol"
if cmp -s "$onchain/foundry/test/base/interfaces/IStakeAttestation.sol" "$tmp/interfaces/IStakeAttestation.sol"; then echo "FAIL: the seed changed nothing in the interface"; exit 1; fi
expect 1 "^PROBLEM: IStakeAttestation.sol is not what this script makes" "an interface file without one of its contract's functions" node "$here/interfaces.js" --dir "$tmp/interfaces"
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
expect 1 "^PROBLEM: IStakeAttestation.sol declares function hold\(uint256\), which StakeAttestation's ABI \(Hardhat\) lacks" "a contract whose ABI lacks a function its interface declares" node "$here/interfaces.js" --hardhat "$tmp/artifacts-abi"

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
expect 1 "^PROBLEM: a contract's source is imported: .*Seeded.t.sol -> .*contracts/StakeAttestation.sol" "a test that imports StakeAttestation.sol" node "$here/check-test-imports.js" --with "$tmp/Seeded.t.sol"

# forge-std's deal, its label a string that goes on over a line's end with a parenthesis in it: with a token in
# front it writes the token's storage and is refused; with two arguments it gives ETH and passes.
written() { # written FILE CALL
  printf '%s\n' '// SPDX-License-Identifier: MIT' 'pragma solidity 0.8.23;' 'import {StakeAttestationBase} from "./base/StakeAttestationBase.sol";' \
    'contract WrittenTest is StakeAttestationBase {' '    function test_written() public {' "        $2" '    }' '}' > "$tmp/$1"
}
written Token.t.sol 'deal(address(sa), makeAddr("a)\
b"), 1);'
expect 1 "^PROBLEM: .*Token.t.sol .*: deal with a token$" "a test that writes a token's storage" node "$here/check-test-imports.js" --with "$tmp/Token.t.sol"
written Eth.t.sol 'deal(makeAddr("a)\
b"), 1 ether);'
expect 0 "^OK: no test imports" "the same label on the deal that gives ETH" node "$here/check-test-imports.js" --with "$tmp/Eth.t.sol"

# One byte of runtime code: Hardhat's artifact of StakeAttestation with its first opcode changed, so the length,
# the settings and every reference's position stay what they were.
cp -R "$onchain/artifacts" "$tmp/artifacts-code"
node -e '
  const fs = require("fs");
  const artifact = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  if (!artifact.deployedBytecode.startsWith("0x60")) throw new Error("the runtime code does not start with a PUSH1");
  artifact.deployedBytecode = "0x61" + artifact.deployedBytecode.slice(4);
  fs.writeFileSync(process.argv[1], JSON.stringify(artifact));
' "$tmp/artifacts-code/contracts/StakeAttestation.sol/StakeAttestation.json"
expect 1 "^DIFFERENT StakeAttestation: .* the code differs from byte 0; the immutable and link positions are the same;" "one byte of StakeAttestation's runtime code changed" node "$here/compare-bytecode.js" --hardhat "$tmp/artifacts-code"

if [ "${1:-}" = "--rebuild" ]; then
  rebuilt() { # rebuilt RUNS EXIT REASON WHAT
    ( cd "$root" && FOUNDRY_OPTIMIZER_RUNS="$1" FOUNDRY_OUT="$tmp/runs-$1/out" FOUNDRY_CACHE_PATH="$tmp/runs-$1/cache" forge build --skip test > "$tmp/build.txt" 2>&1 ) || { cat "$tmp/build.txt"; echo "FAIL: forge build with $1 optimizer runs"; exit 1; }
    expect "$2" "$3" "$4" node "$here/compare-bytecode.js" --forge-out "$tmp/runs-$1/out"
  }
  rebuilt 1000 1 "^DIFFERENT StakeAttestation: " "forge's build with 1000 optimizer runs: other runtime code"
  # Exit 2 is also an artifact that could not be read. The seed's own answer: every contract SAME, and one problem
  # for each of the six, its optimizer setting.
  rebuilt 201 2 "^FAIL: the runtime code is equal, with 6 problem\(s\)$" "forge's build with 201 optimizer runs: the same code here, and not Hardhat's settings"
  if [ "$(grep -c '^PROBLEM: [A-Za-z]*: forge.s optimizer is {"enabled":true,"runs":201}$' "$tmp/output.txt")" != 6 ]; then cat "$tmp/output.txt"; echo "FAIL: the 201-run build's problems are not the six optimizer settings"; exit 1; fi
fi

echo "OK: every check fails on its seeded difference"

#!/usr/bin/env bash
# Four checks of the Foundry build, each shown failing on seeded differences (issue #252):
# check-vendored-sources.js (offline, --installed, and a git source of --upstream), interfaces.js,
# check-test-imports.js and compare-bytecode.js. Not seeded: time-builds.js, the npm source of --upstream, the
# workflow's draft and fuzz-seed steps, and shared/test/repo/foundry.test.js.
#
# A check that cannot fail holds nothing. Every seed here is made in a temporary copy, which the check is
# pointed at; nothing in the checkout changes. The script fails unless each check exits with the code its seed
# should give, and prints the line that names it. The checks themselves must pass on the checkout first: CI
# runs each as a step before this one.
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
# The temporary folder, removed on exit. mktemp alone on its line: if it fails the script stops here, before
# the trap exists. Then its real path (check-test-imports.js reads no --with file through a link). A folder is
# registered for removal only if it is a folder, is empty at that moment, as one mktemp just made is, and is
# neither the working directory nor the repository.
tmp="$(mktemp -d)"
tmp="$(cd "$tmp" && pwd -P)"
if [ -z "$tmp" ] || [ ! -d "$tmp" ] || [ -n "$(ls -A "$tmp" 2>&1)" ] || [ "$tmp" = "$(pwd -P)" ] || [ "$tmp" = "$(cd "$root" && pwd -P)" ]; then echo "FAIL: no temporary folder of this script's own ($tmp)"; exit 1; fi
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

# The same file with its record in vendored.json rewritten to match: a new hash alone, then with a `from` that
# climbs out of the installed package to the file itself, then listed under another source.
relisted() { # relisted NAME EDIT: a copy of lib; EDIT is JavaScript over f, Ownable.sol's entry
  cp -R "$onchain/foundry/lib" "$tmp/$1"
  node -e '
    const fs = require("fs"), path = require("path"), [lib, onchain, edit] = process.argv.slice(1);
    const manifest = JSON.parse(fs.readFileSync(path.join(lib, "vendored.json"), "utf8"));
    const f = manifest.files.find((x) => x.path === "@openzeppelin/contracts/access/Ownable.sol"), file = path.join(lib, f.path);
    const changed = () => { fs.appendFileSync(file, " "); f.sha256 = "0x" + require("crypto").createHash("sha256").update(fs.readFileSync(file)).digest("hex"); };
    eval(edit);
    fs.writeFileSync(path.join(lib, "vendored.json"), JSON.stringify(manifest));
  ' "$tmp/$1" "$onchain" "$2"
}
relisted lib-hash 'changed()'
expect 1 "^PROBLEM: @openzeppelin/contracts/access/Ownable.sol differs from the installed " "a vendored file changed, with its new hash recorded" node "$here/check-vendored-sources.js" --lib "$tmp/lib-hash" --installed
relisted lib-from 'changed(); f.from = "package/" + path.relative(path.join(onchain, "node_modules/@openzeppelin/contracts"), file)'
expect 1 "^PROBLEM: @openzeppelin/contracts/access/Ownable.sol: source openzeppelin, from package/\.\./" "the same, with a from that climbs out to the file itself" node "$here/check-vendored-sources.js" --lib "$tmp/lib-from" --installed
relisted lib-source 'f.source = "forge-std"; f.from = "src/access/Ownable.sol"'
expect 1 "^PROBLEM: @openzeppelin/contracts/access/Ownable.sol: source forge-std, from src/" "a file listed under another source than its folder's" node "$here/check-vendored-sources.js" --lib "$tmp/lib-source"
relisted lib-notice 'fs.rmSync(path.join(lib, "@openzeppelin/contracts/LICENSE")); manifest.files = manifest.files.filter((x) => x.source !== "openzeppelin-license"); manifest.sources = manifest.sources.filter((x) => x.id !== "openzeppelin-license")'
expect 1 "^PROBLEM: @openzeppelin/contracts/LICENSE: " "a licence gone with its entry and its source" node "$here/check-vendored-sources.js" --lib "$tmp/lib-notice"
relisted lib-release 'manifest.sources.find((x) => x.id === "openzeppelin-license").tag = "v5.3.0"'
expect 1 "^PROBLEM: openzeppelin-license: tag v5.3.0, " "a licence listed at another release's tag than the locked package's" node "$here/check-vendored-sources.js" --lib "$tmp/lib-release"
relisted lib-named 'manifest.sources.push({ id: "constructor", kind: "git" })'
expect 1 "^PROBLEM: constructor: not a source this script names" "a source the script does not name, with the name of something every object has" node "$here/check-vendored-sources.js" --lib "$tmp/lib-named"

# A release name that is a branch upstream, not a tag: a local repository stands for forge-std's, holding the
# vendored files in one commit under a branch of the tag's name, and then under the tag itself.
tag="$(node -e '
  const fs = require("fs"), path = require("path");
  const [lib, to, upstream] = process.argv.slice(1);
  const manifest = JSON.parse(fs.readFileSync(path.join(lib, "vendored.json"), "utf8"));
  manifest.sources = manifest.sources.filter((s) => s.id === "forge-std");
  manifest.files = manifest.files.filter((f) => f.source === "forge-std");
  const repo = path.join(upstream, path.basename(manifest.sources[0].repository) + ".git");
  for (const f of manifest.files) for (const copy of [path.join(to, f.path), path.join(repo, f.from)]) {
    fs.mkdirSync(path.dirname(copy), { recursive: true });
    fs.copyFileSync(path.join(lib, f.path), copy);
  }
  const git = (...a) => require("child_process").execFileSync("git", ["-C", repo, "-c", "user.name=seed", "-c", "user.email=seed@example.invalid", "-c", "commit.gpgsign=false", ...a]).toString().trim();
  git("init", "-q", "-b", manifest.sources[0].tag); git("add", "-A"); git("commit", "-q", "-m", "seed");
  manifest.sources[0].commit = git("rev-parse", "HEAD");
  fs.writeFileSync(path.join(to, "vendored.json"), JSON.stringify(manifest));
  console.log(manifest.sources[0].tag);
' "$onchain/foundry/lib" "$tmp/lib-tag" "$tmp/upstream")"
expect 1 "^PROBLEM: forge-std: file://.*/upstream/forge-std.git has no tag $tag\$" "a branch upstream with the release's name, and no tag" node "$here/check-vendored-sources.js" --lib "$tmp/lib-tag" --upstream --git-from "file://$tmp/upstream"
git -C "$tmp/upstream/forge-std.git" -c tag.gpgsign=false tag "$tag"
expect 0 "^forge-std: file://.*/upstream/forge-std.git $tag \([0-9a-f]{40}\), [0-9]+ files\$" "the same commit under the tag itself" node "$here/check-vendored-sources.js" --lib "$tmp/lib-tag" --upstream --git-from "file://$tmp/upstream"

# One function of an interface: taken out of the file, then out of the contract's ABI as Hardhat built it.
cp -R "$onchain/foundry/test/base/interfaces" "$tmp/interfaces"
grep -v 'function hold(' "$onchain/foundry/test/base/interfaces/IStakeAttestation.sol" > "$tmp/interfaces/IStakeAttestation.sol"
if cmp -s "$onchain/foundry/test/base/interfaces/IStakeAttestation.sol" "$tmp/interfaces/IStakeAttestation.sol"; then echo "FAIL: the seed changed nothing in the interface"; exit 1; fi
expect 1 "^PROBLEM: IStakeAttestation.sol is not what this script makes" "an interface file without one of its contract's functions" node "$here/interfaces.js" --dir "$tmp/interfaces"
cp -R "$onchain/foundry/test/base/interfaces" "$tmp/interfaces-more"
printf '%s\n' '// SPDX-License-Identifier: MIT' 'pragma solidity 0.8.23;' 'interface IMore { function more() external; }' > "$tmp/interfaces-more/IMore.sol"
expect 1 "^PROBLEM: IMore.sol is in the interfaces folder and this script does not make it" "an interface file the script does not make" node "$here/interfaces.js" --dir "$tmp/interfaces-more"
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
expect 1 "^PROBLEM: .*Token.t.sol has a spelling this check refuses: deal with a token$" "a test that writes a token's storage" node "$here/check-test-imports.js" --with "$tmp/Token.t.sol"
written Eth.t.sol 'deal(makeAddr("a)\
b"), 1 ether);'
expect 0 "^OK: no test imports" "the same label on the deal that gives ETH" node "$here/check-test-imports.js" --with "$tmp/Eth.t.sol"

# The cheatcode contract by another name than vm, and vm as a value: each refused, as the same kind of problem.
while IFS='|' read -r name spelling call; do
  written "$name.t.sol" "$call"
  expect 1 "^PROBLEM: .*$name.t.sol has a spelling this check refuses: the cheatcode contract other than as vm\.<an allowed name>\(: $spelling\$" "the cheatcode contract reached as: $spelling" node "$here/check-test-imports.js" --with "$tmp/$name.t.sol"
done <<'CASES'
Constant|StdConstants|StdConstants.VM.setEvmVersion("berlin");
Alias|vm as a value|Vm other = vm; other.setEvmVersion("berlin");
Cast|VM_ADDRESS|Vm(VM_ADDRESS).setEvmVersion("berlin");
Safe|vmSafe|vmSafe.setEnv("A", "b");
Literal|its address|VmSafe(0x7109709ecfa91a80626ff3989d68f67f5b1dd12d).getEvmVersion();
Derived|the string its address is derived from|address(uint160(uint256(keccak256("hevm cheat code")))).call("");
CASES

# The word import in an assertion's message is not an import: this file imports the base and nothing else.
written Messages.t.sol 'assertTrue(true, "import failed"); assertTrue(true, "next check");'
expect 0 "^OK: no test imports" "two assertion messages, one with the word import" node "$here/check-test-imports.js" --with "$tmp/Messages.t.sol"

# A line that ends at a carriage return: solc ends the comment there, and what follows is code.
printf '// SPDX-License-Identifier: MIT\npragma solidity 0.8.23;\n// a note\rimport {StakeAttestation} from "../../contracts/StakeAttestation.sol";\n' > "$tmp/CrImport.t.sol"
expect 1 "^PROBLEM: .*CrImport.t.sol has a line end that is not LF" "an import after a comment that ends at a carriage return" node "$here/check-test-imports.js" --with "$tmp/CrImport.t.sol"
written CrWrite.t.sol "$(printf '// a note\rvm.etch(address(sa), hex"00");')"
expect 1 "^PROBLEM: .*CrWrite.t.sol has a line end that is not LF" "a write after a comment that ends at a carriage return" node "$here/check-test-imports.js" --with "$tmp/CrWrite.t.sol"

# Symbolic links, in a copy of what the check reads: one under the test folder, to the contracts; one in a
# vendored folder, where the import's own path names no contract; and one in contracts/interfaces to a file of
# the test folder, whose own import solc resolves from the link's folder, to StakeAttestation.sol. Then an
# import whose path has an escape: solc reads \x2f as a slash, and the file of that very name is another.
tree="$tmp/tree/stake-attestation/onchain"
mkdir -p "$tree/foundry/ci"; cp "$root/foundry.toml" "$tmp/tree/"; cp -R "$onchain/contracts" "$tree/contracts"
cp -R "$onchain/foundry/lib" "$onchain/foundry/test" "$tree/foundry/"; cp -R "$here/probe" "$tree/foundry/ci/probe"
linked() { printf '// SPDX-License-Identifier: MIT\npragma solidity 0.8.23;\nimport {StakeAttestation} from "%s";\n' "$1" > "$tree/foundry/test/Linked.t.sol"; }
ln -s ../../contracts "$tree/foundry/test/again"; linked ./again/StakeAttestation.sol
expect 1 "^PROBLEM: .*foundry/test/again is a symbolic link" "a link under the test folder to the contracts" node "$here/check-test-imports.js" --root "$tmp/tree"
rm "$tree/foundry/test/again"; ln -s ../../../contracts "$tree/foundry/lib/forge-std/again"; linked forge-std/again/StakeAttestation.sol
expect 1 "^PROBLEM: an import through a symbolic link: .*Linked.t.sol -> .*lib/forge-std/again/StakeAttestation.sol\$" "an import through a link in a vendored folder" node "$here/check-test-imports.js" --root "$tmp/tree"
rm "$tree/foundry/lib/forge-std/again"; mkdir "$tree/foundry/test/a"
printf '// SPDX-License-Identifier: MIT\npragma solidity 0.8.23;\ninterface StakeAttestation {}\n' | tee "$tree/foundry/test/StakeAttestation.sol" > "$tree/foundry/test/"'..\x2f..\x2fcontracts\x2fStakeAttestation.sol'
printf '// SPDX-License-Identifier: MIT\npragma solidity 0.8.23;\nimport {StakeAttestation} from "../StakeAttestation.sol";\n' > "$tree/foundry/test/a/R.sol"
ln -s ../../foundry/test/a/R.sol "$tree/contracts/interfaces/R.sol"; linked ../../contracts/interfaces/R.sol
expect 1 "^PROBLEM: an import through a symbolic link: .*Linked.t.sol -> .*contracts/interfaces/R.sol\$" "a link in contracts/interfaces to a test file that imports ../StakeAttestation.sol" node "$here/check-test-imports.js" --root "$tmp/tree"
rm "$tree/contracts/interfaces/R.sol"; linked './..\x2f..\x2fcontracts\x2fStakeAttestation.sol'
expect 1 "^PROBLEM: an import path with a backslash, in .*Linked.t.sol: " "an import path that names StakeAttestation.sol with escapes" node "$here/check-test-imports.js" --root "$tmp/tree"

# A link where the check starts: the test folder itself, a probe, the file given with --with. Each is refused
# before anything is listed or read through it: a link to nothing is named, not an error, and a link to
# something is the one problem, whatever it leads to (the test folder here still has the import above).
mv "$tree/foundry/test" "$tree/foundry/test-real"; ln -s nowhere "$tree/foundry/test"
expect 1 "^PROBLEM: .*foundry/test is a symbolic link" "the test folder as a link to nothing" node "$here/check-test-imports.js" --root "$tmp/tree"
ln -sfn test-real "$tree/foundry/test"
expect 1 "^FAIL: 1 problem\(s\)\$" "the test folder as a link to a folder of tests: nothing in it is read" node "$here/check-test-imports.js" --root "$tmp/tree"
rm "$tree/foundry/test"; mv "$tree/foundry/test-real" "$tree/foundry/test"; rm "$tree/foundry/test/Linked.t.sol"
ln -s nowhere.sol "$tree/foundry/ci/probe/Gone.t.sol"
expect 1 "^PROBLEM: .*foundry/ci/probe/Gone.t.sol is a symbolic link" "a probe that is a link to nothing" node "$here/check-test-imports.js" --root "$tmp/tree"
ln -sfn ../../../contracts/StakeAttestation.sol "$tree/foundry/ci/probe/Gone.t.sol"
expect 1 "^FAIL: 1 problem\(s\)\$" "a probe that is a link to StakeAttestation.sol: it is not read" node "$here/check-test-imports.js" --root "$tmp/tree"
rm "$tree/foundry/ci/probe/Gone.t.sol"; mv "$tmp/tree/foundry.toml" "$tmp/tree/real.toml"; ln -s real.toml "$tmp/tree/foundry.toml"
expect 1 "^PROBLEM: foundry.toml is a symbolic link" "foundry.toml as a link: its include paths are not read through it" node "$here/check-test-imports.js" --root "$tmp/tree"
ln -s "$onchain/contracts/StakeAttestation.sol" "$tmp/With.t.sol"
expect 1 "^FAIL: 1 problem\(s\)\$" "a --with file that is a link to StakeAttestation.sol: it is not read" node "$here/check-test-imports.js" --with "$tmp/With.t.sol"
mkdir "$tmp/named"; cp "$tmp/Seeded.t.sol" "$tmp/named/Seeded.t.sol"; cp "$tmp/Seeded.t.sol" "$tmp/named/ProofProbe.t.sol"; ln -s named "$tmp/through"
expect 1 "^PROBLEM: .*/through is a symbolic link" "a --with file in a folder reached through a link" node "$here/check-test-imports.js" --with "$tmp/through/Seeded.t.sol"
expect 1 "^PROBLEM: --with .*/named/\.\./named/Seeded.t.sol: a path with \.\. " "a --with path with .. in it, which could step back over a link" node "$here/check-test-imports.js" --with "$tmp/named/../named/Seeded.t.sol"
expect 1 "^PROBLEM: .*named/ProofProbe.t.sol and .*ci/probe/ProofProbe.t.sol would both stand at " "a --with file with the probe's name: neither is read for the other" node "$here/check-test-imports.js" --with "$tmp/named/ProofProbe.t.sol"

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

echo "OK: each seeded difference fails its check, with its own line"

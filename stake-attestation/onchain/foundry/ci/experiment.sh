#!/usr/bin/env bash
# TEMPORARY (P48 diagnosis, round 3; a later commit removes it). On forge v1.8.5 a built tree that is moved builds
# cold, and its cache file's `remappings` name the old folder. Is that the cause? A project with no remapping,
# moved; one with a remapping, moved; and this repository's tree laid out so that it needs none, moved, then
# given a proof's test file, as the arbiters' runner does (measured only: nothing here is adopted).
#   bash stake-attestation/onchain/foundry/ci/experiment.sh <variant>
set -uo pipefail

V="$1"
ROOT="$(cd "$(dirname "$0")/../../../.." && pwd)"
T="${RUNNER_TEMP:-/tmp}/p48-exp-$V"
rm -rf "$T"; mkdir -p "$T"

# build DIR LABEL: forge build with the compilers' trace, one RESULT line, the reasons it gave, the cache's remappings
build() {
  local dir="$1" label="$2" rc=0 t took cache
  t=$(date +%s%N)
  ( cd "$dir" && RUST_LOG=foundry_compilers=trace NO_COLOR=1 forge build > "$T/$label.out" 2> "$T/$label.trace" ) || rc=$?
  took=$(( ($(date +%s%N) - t) / 1000000 ))
  echo "RESULT $V/$label: exit $rc; $took ms; $(grep -hE 'Compiling|No files changed|Nothing to compile|finished in' "$T/$label.out" | tr '\n' ';')"
  echo "  reasons: $(sed 's/\x1b\[[0-9;]*m//g' "$T/$label.trace" | grep -ohE 'return=Err\("[^"]*"\)|cache invalidated' | sort | uniq -c | sort -rn | head -5 | tr '\n' ';')"
  if [ "$rc" != 0 ]; then sed 's/\x1b\[[0-9;]*m//g' "$T/$label.trace" | grep -vE '^[0-9]{4}-[0-9]{2}-[0-9]{2}T' | grep -v '^\s*$' | head -15 | cut -c1-300 | sed 's/^/    /'; fi
  cache=$(find "$dir" -name solidity-files-cache.json | head -1)
  if [ -n "$cache" ]; then jq -c '{remappings, preprocessed}' "$cache" | cut -c1-500 | sed 's/^/  cache: /'; fi
  rm -f "$T/$label.trace"
}

mini() { # mini DIR REMAPPED: a two-file project, the second file imported relatively or through a remapping
  mkdir -p "$1/src" "$1/lib/dep"
  printf '%s\n' '// SPDX-License-Identifier: MIT' 'pragma solidity 0.8.23;' 'library Dep { function one() internal pure returns (uint256) { return 1; } }' > "$1/lib/dep/Dep.sol"
  local import='../lib/dep/Dep.sol' remappings='[]'
  if [ "$2" = yes ]; then import='dep/Dep.sol'; remappings='["dep/=lib/dep/"]'; fi
  printf '%s\n' '// SPDX-License-Identifier: MIT' 'pragma solidity 0.8.23;' "import {Dep} from \"$import\";" 'contract Counter { function get() external pure returns (uint256) { return Dep.one(); } }' > "$1/src/Counter.sol"
  printf '%s\n' '[profile.default]' 'src = "src"' 'out = "out"' 'libs = ["lib"]' 'solc_version = "0.8.23"' 'auto_detect_solc = false' 'auto_detect_remappings = false' "remappings = $remappings" 'dynamic_test_linking = false' > "$1/foundry.toml"
}

forge --version | head -1
case "$V" in
  mini-noremap|mini-remap)
    mini "$T/a" "$([ "$V" = mini-remap ] && echo yes || echo no)"
    build "$T/a" first
    build "$T/a" again
    mv "$T/a" "$T/b"
    build "$T/b" moved
    ;;
  noremap-layout)
    # This repository's tree with the vendored files where an include path finds them, and no remapping:
    # lib/@openzeppelin/contracts/..., lib/forge-std/... (forge-std's src/ one level up).
    D="$T/repo"; mkdir -p "$D"
    git -C "$ROOT" archive HEAD foundry.toml stake-attestation/onchain/contracts stake-attestation/onchain/foundry/lib stake-attestation/onchain/foundry/test | tar -x -C "$D"
    L="$D/stake-attestation/onchain/foundry/lib"
    mkdir -p "$L/@openzeppelin" && mv "$L/openzeppelin-contracts" "$L/@openzeppelin/contracts"
    mv "$L/forge-std/src" "$L/forge-std-src" && rm -rf "$L/forge-std" && mv "$L/forge-std-src" "$L/forge-std"
    rm -f "$D/stake-attestation/onchain/foundry/test/VendoredFiles.t.sol" # it reads vendored.json's paths, which this layout moves
    python3 - "$D/foundry.toml" <<'PY'
import re, sys
p = sys.argv[1]; s = open(p).read()
s = re.sub(r'remappings = \[[^\]]*\]', 'remappings = []\ninclude_paths = ["stake-attestation/onchain/foundry/lib"]', s)
open(p, 'w').write(s)
PY
    grep -nE '^(remappings|include_paths|libs|auto_detect_remappings|dynamic_test_linking)' "$D/foundry.toml"
    build "$D" first
    build "$D" again
    ( cd "$D" && forge test 2>&1 | grep -E 'tests passed|FAIL|Error' | head -5 | sed 's/^/  test: /' )
    W="$T/sandbox/work"; mkdir -p "$T/sandbox"; mv "$D" "$W"
    build "$W" moved
    cp "$ROOT/stake-attestation/onchain/foundry/ci/probe/ProofProbe.t.sol" "$W/stake-attestation/onchain/foundry/test/ProofProbe.t.sol"
    build "$W" moved-then-proof
    ( cd "$W" && forge test --match-path 'stake-attestation/onchain/foundry/test/ProofProbe.t.sol' 2>&1 | grep -E 'tests passed|FAIL|Error' | head -5 | sed 's/^/  test: /' )
    ;;
  *) echo "unknown variant $V"; exit 1 ;;
esac
echo "done: $V"

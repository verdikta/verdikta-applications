#!/usr/bin/env bash
# TEMPORARY (P48 diagnosis; a later commit removes it). On forge v1.8.5: what makes a build after one new test
# file compile every contract again, and what makes a build on a copied tree cold. One variant per CI job.
# Round 2: every step restores the built tree at the path it was built at, unless the step is the move itself.
#   bash stake-attestation/onchain/foundry/ci/experiment.sh <variant>
set -uo pipefail

V="$1"
ROOT="$(cd "$(dirname "$0")/../../../.." && pwd)"
T="${RUNNER_TEMP:-/tmp}/p48-exp-$V"
rm -rf "$T"; mkdir -p "$T/logs"
PATHS="foundry.toml stake-attestation/onchain/contracts stake-attestation/onchain/foundry/lib stake-attestation/onchain/foundry/test"
WATCH="StakeAttestation ClaimLogic RecordLogic StakeAttestationLens EvaluationWallet MockVerdiktaAggregator"
OUT=stake-attestation/onchain/foundry/out
CACHE=stake-attestation/onchain/foundry/cache/solidity-files-cache.json
TESTS=stake-attestation/onchain/foundry/test
SEED=0x76657264696b7461
D="$T/repo"

fresh() { rm -rf "$1"; mkdir -p "$1"; git -C "$ROOT" archive HEAD $PATHS | tar -x -C "$1"; }

# build DIR LABEL [env arguments...]: forge build with the compilers' trace, one RESULT line and the reasons it gave
build() {
  local dir="$1" label="$2" rc=0 t took rewritten="" c f
  shift 2
  touch "$T/marker"; sleep 1.1
  t=$(date +%s%N)
  ( cd "$dir" && env "$@" RUST_LOG=foundry_compilers=trace NO_COLOR=1 forge build > "$T/logs/$label.out" 2> "$T/logs/$label.trace" ) || rc=$?
  took=$(( ($(date +%s%N) - t) / 1000000 ))
  for c in $WATCH; do f="$dir/$OUT/$c.sol/$c.json"; if [ -e "$f" ] && [ "$f" -nt "$T/marker" ]; then rewritten="$rewritten $c"; fi; done
  sed 's/\x1b\[[0-9;]*m//g' "$T/logs/$label.trace" > "$T/logs/$label.all"
  echo "RESULT $V/$label: exit $rc; $took ms; $(grep -hE 'Compiling|No files changed|Nothing to compile|finished in' "$T/logs/$label.out" | tr '\n' ';'); rewritten:${rewritten:- none}"
  echo "  reasons: $(grep -ohE 'return=Err\("[^"]*"\)|cache invalidated|removing dirty profile|adding new profile' "$T/logs/$label.all" | sort | uniq -c | sort -rn | head -8 | tr '\n' ';')"
  if [ "$rc" != 0 ]; then echo "  forge's error:"; grep -vE '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z +(TRACE|DEBUG|INFO|WARN)' "$T/logs/$label.all" | grep -v '^\s*$' | head -25 | cut -c1-300 | sed 's/^/    /'; fi
  grep -E 'dirty|missing|invalidat|profile|preprocess|mock|is_missing|is_dirty' "$T/logs/$label.all" | grep -v 'Source::read' | cut -c1-420 | head -300 > "$T/logs/$label.reasons.txt"
  rm -f "$T/logs/$label.trace" "$T/logs/$label.all"
}

meta() { jq -c '{remappings, preprocessed, preprocessor_version, preprocessor_source_units, mocks, files: (.files | length)}' "$1" | cut -c1-900 | sed 's/^/  meta: /'; }

# cachediff BEFORE AFTER: what of forge's cache file changed
cachediff() {
  jq -cn --slurpfile a "$1" --slurpfile b "$2" '
    $a[0] as $x | $b[0] as $y |
    { topLevelChanged: [ ($x | keys[]) as $k | select($k != "files" and $x[$k] != $y[$k]) | $k ],
      files: [($x.files | length), ($y.files | length)],
      added: [ $y.files | keys[] | select($x.files[.] == null) ],
      removed: [ $x.files | keys[] | select($y.files[.] == null) ],
      entriesChangedByField: ([ $x.files | to_entries[] | .key as $f | .value as $v | select($y.files[$f] != null) | ($v | keys[]) as $k | select($v[$k] != $y.files[$f][$k]) | $k ] | group_by(.) | map({ (.[0]): length }) | add) }' | cut -c1-1200 | sed 's/^/  cache: /'
}

# step DIR LABEL SETUP_COMMAND [env arguments...]: the built tree restored in DIR, one change, one build
step() {
  local dir="$1" label="$2" setup="$3"
  shift 3
  rm -rf "$dir"; mkdir -p "$dir"; tar -xpf "$T/built.tar" -C "$dir"
  cp "$dir/$CACHE" "$T/before.json"
  ( cd "$dir" && eval "$setup" )
  build "$dir" "$label" "$@"
  cachediff "$T/before.json" "$dir/$CACHE"
}

probe_base="cp '$ROOT/stake-attestation/onchain/foundry/ci/probe/ProofProbe.t.sol' $TESTS/ProofProbe.t.sol"
probe_std="printf '%s\n' '// SPDX-License-Identifier: MIT' 'pragma solidity 0.8.23;' 'import {Test} from \"forge-std/Test.sol\";' 'contract TrivialTest is Test { function test_one() public pure { assertEq(uint256(1), uint256(1)); } }' > $TESTS/Trivial.t.sol"
probe_plain="printf '%s\n' '// SPDX-License-Identifier: MIT' 'pragma solidity 0.8.23;' 'contract PlainTest { function test_ok() public pure {} }' > $TESTS/Plain.t.sol"
touch_test="printf '\n// a comment\n' >> $TESTS/Hold.t.sol"
rewrite="git -C '$ROOT' archive HEAD $PATHS | tar -x -m -C ."

# first CONFIG_COMMAND: a fresh copy with one foundry.toml change (or `true`), built cold, kept as built.tar
first() {
  fresh "$D"; ( cd "$D" && eval "$1" )
  echo "--- foundry.toml of $V"; grep -vE '^#|^$' "$D/foundry.toml" | tr '\n' '|' | cut -c1-900; echo
  build "$D" cold; meta "$D/$CACHE"
  tar -cpf "$T/built.tar" -C "$D" .
}

# q1: at the path the tree was built at, what a new or a changed test file costs
q1() {
  step "$D" nochange "true"
  step "$D" probe-base "$probe_base"; meta "$D/$CACHE"
  step "$D" probe-forgestd "$probe_std"
  step "$D" probe-plain "$probe_plain"
  step "$D" touch-test "$touch_test"
  step "$D" remove-test "rm $TESTS/Hold.t.sol"
}

forge --version | head -1
case "$V" in
  q1-default) first "true"; q1 ;;
  q1-nodtl) first "sed -i 's/^via_ir = true\$/via_ir = true\ndynamic_test_linking = false/' foundry.toml"; q1; step "$T/moved" moved "true"; meta "$T/moved/$CACHE" ;;
  q1-noskip) first "sed -i '/^skip = /d' foundry.toml"; q1 ;;
  q1-sparse) first "sed -i 's/^via_ir = true\$/via_ir = true\nsparse_mode = true/' foundry.toml"; q1 ;;
  q1-lintdefault) first "sed -i '/^\[lint\]\$/,\$d' foundry.toml"; q1 ;;
  q1-probefirst)
    fresh "$D"; ( cd "$D" && eval "$probe_base" ); build "$D" cold; meta "$D/$CACHE"; tar -cpf "$T/built.tar" -C "$D" .
    step "$D" nochange "true"
    step "$D" second-new-file "$probe_std"
    ;;
  q2-env)
    # At the path the tree was built at: the runner's environment (code-runner/src/forge.js), one variable at a
    # time, and the tracked files written again.
    first "true"
    step "$D" nochange "true"
    step "$D" rewritten "$rewrite"
    step "$D" env-FOUNDRY_SOLC "true" "FOUNDRY_SOLC=0.8.23"
    step "$D" env-FOUNDRY_EXTERNAL_COMPILERS "true" "FOUNDRY_EXTERNAL_COMPILERS=[]"
    step "$D" env-FOUNDRY_CONFIG "true" "FOUNDRY_CONFIG=foundry.toml"
    step "$D" env-FOUNDRY_FUZZ_SEED "true" "FOUNDRY_FUZZ_SEED=$SEED"
    step "$D" env-CI-TZ-LANG "true" "TZ=UTC" "LANG=C.UTF-8" "CI=true" "PYTHONHASHSEED=0"
    step "$D" runner-all "$rewrite" -i "PATH=$PATH" "HOME=$HOME" "TZ=UTC" "LANG=C.UTF-8" "CI=true" "PYTHONHASHSEED=0" "FOUNDRY_CONFIG=foundry.toml" "FOUNDRY_SOLC=0.8.23" "FOUNDRY_EXTERNAL_COMPILERS=[]" "FOUNDRY_FUZZ_SEED=$SEED"
    ;;
  q2-moved)
    # The move alone, and what of the cache file names the place.
    first "true"
    step "$T/moved" moved "true"; meta "$T/moved/$CACHE"
    # The tree moved, and the old path left as a symbolic link to the new place.
    rm -rf "$D" "$T/linked"; mkdir -p "$T/linked"; tar -xpf "$T/built.tar" -C "$T/linked"; ln -s "$T/linked" "$D"
    cp "$T/linked/$CACHE" "$T/before.json"; build "$D" moved-old-path-is-a-link; cachediff "$T/before.json" "$T/linked/$CACHE"
    ;;
  testprofile)
    # An experiment to measure only: the tests built without viaIR, the contracts as they are.
    first "sed -i 's|^via_ir = true\$|via_ir = true\nadditional_compiler_profiles = [{ name = \"tests\", via_ir = false }]\ncompilation_restrictions = [{ paths = \"stake-attestation/onchain/foundry/test/**\", via_ir = false }, { paths = \"stake-attestation/onchain/foundry/lib/forge-std/**\", via_ir = false }]|' foundry.toml"
    q1
    ( cd "$D" && forge test 2>&1 | tail -12 | cut -c1-240 | sed 's/^/  test: /' )
    ;;
  *) echo "unknown variant $V"; exit 1 ;;
esac
echo "done: $V"

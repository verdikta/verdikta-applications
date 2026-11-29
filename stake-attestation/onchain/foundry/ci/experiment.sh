#!/usr/bin/env bash
# TEMPORARY (P48 diagnosis; a later commit removes it). On forge v1.8.5: what makes a build after one new test
# file compile every contract again, and what makes a build on a copied tree cold. One variant per CI job.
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
SOLC=0.8.23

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
  echo "RESULT $V/$label: exit $rc; $took ms; $(grep -m1 -E 'Compiling|No files changed|Nothing to compile' "$T/logs/$label.out" "$T/logs/$label.trace" | head -1 | sed 's/^[^:]*://'); rewritten:${rewritten:- none}"
  cat "$T/logs/$label.out" "$T/logs/$label.trace" | sed 's/\x1b\[[0-9;]*m//g' > "$T/logs/$label.all"
  echo "  reasons: $(grep -ohE 'return=Err\("[^"]*"\)|cache invalidated|removing dirty profile|adding new profile|invalidate_cache=[a-z]+' "$T/logs/$label.all" | sort | uniq -c | sort -rn | head -8 | tr '\n' ';')"
  grep -E 'dirty|missing|invalidat|profile|No files changed|Compiling|preprocess|mock|sparse|filter' "$T/logs/$label.all" | cut -c1-400 | head -400 > "$T/logs/$label.reasons.txt"
  rm -f "$T/logs/$label.trace" "$T/logs/$label.all"
}

# cachediff BEFORE AFTER: what of forge's cache file changed
cachediff() {
  jq -cn --slurpfile a "$1" --slurpfile b "$2" '
    $a[0] as $x | $b[0] as $y |
    { topLevelChanged: [ ($x | keys[]) as $k | select($k != "files" and $x[$k] != $y[$k]) | $k ],
      files: [($x.files | length), ($y.files | length)],
      added: [ $y.files | keys[] | select($x.files[.] == null) ],
      removed: [ $x.files | keys[] | select($y.files[.] == null) ],
      entriesChangedByField: ([ $x.files | to_entries[] | .key as $f | .value as $v | select($y.files[$f] != null) | ($v | keys[]) as $k | select($v[$k] != $y.files[$f][$k]) | $k ] | group_by(.) | map({ (.[0]): length }) | add) }' | cut -c1-1500 | sed 's/^/  cache: /'
}

# sub BUILT_TAR DIR LABEL SETUP_COMMAND [env arguments...]: a fresh copy of a built tree, one change, one build
sub() {
  local tarball="$1" dir="$2" label="$3" setup="$4"
  shift 4
  rm -rf "$dir"; mkdir -p "$dir"; tar -xpf "$tarball" -C "$dir"
  cp "$dir/$CACHE" "$T/before.json"
  ( cd "$dir" && eval "$setup" )
  build "$dir" "$label" "$@"
  cachediff "$T/before.json" "$dir/$CACHE"
}

probe_base="cp '$ROOT/stake-attestation/onchain/foundry/ci/probe/ProofProbe.t.sol' $TESTS/ProofProbe.t.sol"
probe_std="printf '%s\n' '// SPDX-License-Identifier: MIT' 'pragma solidity 0.8.23;' 'import {Test} from \"forge-std/Test.sol\";' 'contract TrivialTest is Test { function test_one() public pure { assertEq(uint256(1), uint256(1)); } }' > $TESTS/Trivial.t.sol"
probe_plain="printf '%s\n' '// SPDX-License-Identifier: MIT' 'pragma solidity 0.8.23;' 'contract PlainTest { function test_ok() public pure {} }' > $TESTS/Plain.t.sol"
touch_test="printf '\n// a comment\n' >> $TESTS/Hold.t.sol"

forge --version | head -1
D="$T/repo"

config_variant() { # config_variant SED_OR_APPEND_COMMAND: a fresh copy with one foundry.toml change, built cold, then two probes
  fresh "$D"; ( cd "$D" && eval "$1" ); echo "--- foundry.toml of $V"; grep -vE '^#|^$' "$D/foundry.toml"
  build "$D" cold
  tar -cpf "$T/built.tar" -C "$D" .
  sub "$T/built.tar" "$T/w" nochange "true"
  sub "$T/built.tar" "$T/w" probe-base "$probe_base"
  sub "$T/built.tar" "$T/w" probe-forgestd "$probe_std"
}

case "$V" in
  base)
    fresh "$D"; build "$D" cold; tar -cpf "$T/built.tar" -C "$D" .
    echo "--- the cache file's top-level keys, and one entry"; jq -c 'keys' "$D/$CACHE"; jq -c '{paths, profiles: (.profiles | keys), preprocessed, mocks}' "$D/$CACHE" | cut -c1-600
    jq -c '.files["stake-attestation/onchain/contracts/EvaluationWallet.sol"]' "$D/$CACHE" | cut -c1-900
    sub "$T/built.tar" "$T/w" nochange "true"
    sub "$T/built.tar" "$T/w" probe-base "$probe_base"
    sub "$T/built.tar" "$T/w" probe-forgestd "$probe_std"
    sub "$T/built.tar" "$T/w" probe-plain "$probe_plain"
    sub "$T/built.tar" "$T/w" touch-test "$touch_test"
    ;;
  noskip) config_variant "sed -i '/^skip = /d' foundry.toml" ;;
  sparse) config_variant "sed -i 's/^via_ir = true\$/via_ir = true\nsparse_mode = true/' foundry.toml" ;;
  dtl) config_variant "sed -i 's/^via_ir = true\$/via_ir = true\ndynamic_test_linking = true/' foundry.toml" ;;
  lintdefault) config_variant "sed -i '/^\[lint\]\$/,\$d' foundry.toml" ;;
  nofsperm) config_variant "sed -i '/^fs_permissions = /d' foundry.toml" ;;
  testprofile)
    # An experiment to measure only: the tests built without viaIR, the contracts as they are.
    config_variant "sed -i 's|^via_ir = true\$|via_ir = true\nadditional_compiler_profiles = [{ name = \"tests\", via_ir = false }]\ncompilation_restrictions = [{ paths = \"stake-attestation/onchain/foundry/test/**\", via_ir = false }, { paths = \"stake-attestation/onchain/foundry/lib/forge-std/**\", via_ir = false }]|' foundry.toml"
    ;;
  probefirst)
    fresh "$D"; ( cd "$D" && eval "$probe_base" ); build "$D" cold; tar -cpf "$T/built.tar" -C "$D" .
    sub "$T/built.tar" "$T/w" nochange "true"
    sub "$T/built.tar" "$T/w" second-new-file "$probe_std"
    ;;
  sandbox)
    # The runner's steps, one at a time: the tree built in one place (the image's /repo), copied to another
    # (/work), its tracked files written again, forge run with the runner's environment (code-runner/src/forge.js).
    R="$T/image/repo"; W="$T/sandbox/work"
    fresh "$R"; build "$R" cold; tar -cpf "$T/built.tar" -C "$R" .
    ls -d "$HOME/.svm" "$HOME/.local/share/svm" 2>/dev/null
    rewrite="git -C '$ROOT' archive HEAD $PATHS | tar -x -m -C ."
    sub "$T/built.tar" "$R" same-path "true"
    sub "$T/built.tar" "$W" moved "true"
    sub "$T/built.tar" "$W" moved-rewritten "$rewrite"
    sub "$T/built.tar" "$W" moved-rewritten-git "$rewrite; git init -q . && git add -A . >/dev/null 2>&1 && git -c user.name=x -c user.email=x@example.invalid commit -q -m x"
    sub "$T/built.tar" "$W" env-FOUNDRY_SOLC "true" "FOUNDRY_SOLC=$SOLC"
    sub "$T/built.tar" "$W" env-FOUNDRY_EXTERNAL_COMPILERS "true" "FOUNDRY_EXTERNAL_COMPILERS=[]"
    sub "$T/built.tar" "$W" env-FOUNDRY_CONFIG "true" "FOUNDRY_CONFIG=foundry.toml"
    sub "$T/built.tar" "$W" env-FOUNDRY_FUZZ_SEED "true" "FOUNDRY_FUZZ_SEED=$SEED"
    sub "$T/built.tar" "$W" env-CI-TZ-LANG "true" "TZ=UTC" "LANG=C.UTF-8" "CI=true" "PYTHONHASHSEED=0"
    sub "$T/built.tar" "$W" runner-all "$rewrite" -i "PATH=$PATH" "HOME=$HOME" "TZ=UTC" "LANG=C.UTF-8" "CI=true" "PYTHONHASHSEED=0" "XDG_DATA_HOME=${XDG_DATA_HOME:-$HOME/.local/share}" "FOUNDRY_CONFIG=foundry.toml" "FOUNDRY_SOLC=$SOLC" "FOUNDRY_EXTERNAL_COMPILERS=[]" "FOUNDRY_FUZZ_SEED=$SEED"
    ;;
  seed)
    # The seed listing (verdikta-arbiter at its draft's commit): is its build warm on a copied tree, as the runner runs it?
    WATCH="ArbiterOperator"; OUT=arbiter-operator/foundry/out; CACHE=arbiter-operator/foundry/cache/solidity-files-cache.json; SOLC=0.8.19
    R="$T/image/repo"; W="$T/sandbox/work"; C="$T/clone"
    git init -q "$C" && git -C "$C" fetch -q --depth 1 https://github.com/verdikta/verdikta-arbiter.git c5264e4b6ab5f088098d43ca4619fd74cf6148ab && git -C "$C" checkout -q FETCH_HEAD
    rm -rf "$R"; mkdir -p "$R"; git -C "$C" archive HEAD | tar -x -C "$R"
    build "$R" cold; tar -cpf "$T/built.tar" -C "$R" .
    rewrite="git -C '$C' archive HEAD | tar -x -m -C ."
    sub "$T/built.tar" "$R" same-path "true"
    sub "$T/built.tar" "$W" moved-rewritten "$rewrite"
    sub "$T/built.tar" "$W" runner-all "$rewrite" -i "PATH=$PATH" "HOME=$HOME" "TZ=UTC" "LANG=C.UTF-8" "CI=true" "PYTHONHASHSEED=0" "XDG_DATA_HOME=${XDG_DATA_HOME:-$HOME/.local/share}" "FOUNDRY_CONFIG=foundry.toml" "FOUNDRY_SOLC=$SOLC" "FOUNDRY_EXTERNAL_COMPILERS=[]" "FOUNDRY_FUZZ_SEED=$SEED"
    ;;
  *) echo "unknown variant $V"; exit 1 ;;
esac
echo "done: $V"

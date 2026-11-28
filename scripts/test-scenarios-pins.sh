#!/usr/bin/env bash
# The scenario lane builds its runner and arm only from the sibling revisions
# .github/sibling-repos pins (scripts/scenarios.sh `build`).
#
# A scratch workspace holds a copy of the real scripts/scenarios.sh and
# .github/sibling-repos, beside scratch DemoVideoScript and
# DemoVideoScript-WebDriverIO git checkouts; the pins are rewritten to their
# first commits. The runner is a prebuilt stand-in named by DVS_BIN (the build's
# own option), so nothing is compiled. It requires:
#   1. at the pins, `build` succeeds and stages the arm;
#   2. DemoVideoScript one commit off its pin: `build` exits 3 naming it and its pin;
#   3. the same for DemoVideoScript-WebDriverIO;
#   4. CONTROL: with DVS_ROOT naming the off-pin checkout, `build` goes ahead
#      with a warning (so 2 is the check refusing, not the build failing);
#   5. with CT_SCENARIO_BUILD elsewhere, `lane` runs the arm staged there: the
#      lane the runner is handed names that build directory's arm, not the
#      checkout's ./build (whose arm may be any older one).
# SCENARIOS_SH=<path> runs the checks against another copy of the script.
# Each check is a condition string that check() evaluates later, so its
# variables are quoted on purpose.
# shellcheck disable=SC2016
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
script="${SCENARIOS_SH:-${here}/scripts/scenarios.sh}"
ws="$(mktemp -d)"
trap 'rm -rf "${ws}"' EXIT
fail=0
check() { if eval "$2"; then echo "  ok   $1"; else echo "  FAIL $1"; fail=1; fi; }

g() { git -C "$1" -c user.name=t -c user.email=t@t -c commit.gpgsign=false "${@:2}"; }
mk() { # mk <dir> <file>: a git checkout with one commit holding <file>
	mkdir -p "$1/$(dirname "$2")"; echo one >"$1/$2"; g "$1" init -q; g "$1" add -A; g "$1" commit -qm one
}
ext="${ws}/ext"
mkdir -p "${ws}/codetracer" "${ext}/scripts" "${ext}/.github" "${ext}/node_modules/webdriverio" "${ext}/node_modules/wdio-vscode-service"
cp "${script}" "${ext}/scripts/scenarios.sh"
mk "${ws}/DemoVideoScript" src/dvs.nim
mk "${ws}/DemoVideoScript-WebDriverIO" src/main.ts
printf 'DemoVideoScript=%s\nDemoVideoScript-WebDriverIO=%s\n' \
	"$(g "${ws}/DemoVideoScript" rev-parse HEAD)" "$(g "${ws}/DemoVideoScript-WebDriverIO" rev-parse HEAD)" \
	>"${ext}/.github/sibling-repos"
# the runner: records what it was asked to run
printf '#!/bin/sh\n[ "$1" = lane ] && cp "$2" "%s/lane-ran.yaml"\nexit 0\n' "${ws}" >"${ws}/dvs-stand-in"
chmod +x "${ws}/dvs-stand-in"
build() { (cd "${ext}" && env -u DVS_ROOT -u DVS_WEBDRIVERIO_ROOT DVS_BIN="${ws}/dvs-stand-in" "$@" bash scripts/scenarios.sh build) >"${ws}/out" 2>&1; }
advance() { echo two >>"$1/$2"; g "$1" commit -qam two; }
back() { g "$1" checkout -q HEAD~1; }

rc=0; build || rc=$?
[ ${rc} = 0 ] || cat "${ws}/out"
check "at the pins, build succeeds" '[ ${rc} = 0 ]'
check "and stages the arm" '[ -f "${ext}/build/scenario-arm/src/main.ts" ]'

advance "${ws}/DemoVideoScript" src/dvs.nim
rc=0; build || rc=$?
check "DemoVideoScript off its pin: build exits 3" '[ ${rc} = 3 ]'
check "naming the sibling and its pin" 'grep -q "DemoVideoScript at .* pins" "${ws}/out"'

rc=0; build DVS_ROOT="${ws}/DemoVideoScript" || rc=$?
check "CONTROL: DVS_ROOT naming it overrides, with a warning" '[ ${rc} = 0 ] && grep -q WARNING "${ws}/out"'
back "${ws}/DemoVideoScript"

advance "${ws}/DemoVideoScript-WebDriverIO" src/main.ts
rc=0; build || rc=$?
check "DemoVideoScript-WebDriverIO off its pin: build exits 3" '[ ${rc} = 3 ]'
back "${ws}/DemoVideoScript-WebDriverIO"

# what `lane` checks it has before it runs
mkdir -p "${ext}/media" "${ext}/out" "${ext}/test/scenarios/lanes"
touch "${ext}/media/vscode_panel.js" "${ext}/media/vscode_host.js" "${ext}/out/extension.js" "${ws}/stage"
cp "${here}/test/scenarios/lanes/vscode.lane.yaml" "${ext}/test/scenarios/lanes/"
rc=0; (cd "${ext}" && env -u DVS_ROOT -u DVS_WEBDRIVERIO_ROOT DVS_BIN="${ws}/dvs-stand-in" \
	CT_SCENARIO_STAGE="${ws}/stage" CT_SCENARIO_BUILD="${ws}/elsewhere" bash scripts/scenarios.sh lane) >"${ws}/out" 2>&1 || rc=$?
[ ${rc} = 0 ] || cat "${ws}/out"
check "lane: the runner runs the arm staged in CT_SCENARIO_BUILD" \
	'grep -q "^backend: .*${ws}/elsewhere/scenario-arm/src/main.ts" "${ws}/lane-ran.yaml"'

[ "${fail}" = 0 ] && echo "scenario pins: ok"
exit "${fail}"

#!/usr/bin/env bash
# scripts/scenarios.sh — CodeTracer's scenarios on VS Code: build the runner
# and stage the arm, lint the scenarios, run the lane or one scenario.
#
#   scripts/scenarios.sh build [runner|arm…] the runner (dvs) and the staged arm
#   scripts/scenarios.sh lint               every scenario against the pack
#   scripts/scenarios.sh lane               the vscode lane (needs a display)
#   scripts/scenarios.sh run <scenario.yaml> [dvs run args…]
#
# The scenarios are under test/scenarios/ and run with the extension's
# WebDriverIO binding (test/scenarios/codetracer-binding.ts). What they run
# with comes from the sibling checkouts:
#
#   ../codetracer                   the pack (src/tests/scenarios/pack), `ct`,
#                                   the replay server and `ct-scenario-stage`
#                                   (CODETRACER_DIR)
#   ../DemoVideoScript              the format, the linter and the one runner
#                                   (DVS_ROOT)
#   ../DemoVideoScript-WebDriverIO  the arm (DVS_WEBDRIVERIO_ROOT)
#
# The runner and the arm must be at the revisions the TEST lock pins:
# test/scenarios/siblings/repro.lock, a project of its own nested here (its
# repro.nim says why, and how to move a pin). CI clones them from it. `build`
# refuses a checkout at another revision, or with uncommitted changes, and
# compiles and stages nothing; `lint`, `lane` and `run` rebuild a runner or arm
# built from one. CT_SCENARIOS_ALLOW_OFF_PIN=1 builds against such a checkout
# on purpose, and says so loudly.
#
# The arm is staged under build/scenario-arm beside a link to this
# repository's WebDriverIO (node_modules, from `npm ci`), so the arm and the
# binding's launch (wdio-vscode-service) drive one WebDriverIO. The runner is
# built with `nim` (DemoVideoScript's or codetracer's dev shell has it; this
# repository's does not). DVS_BIN names a runner built elsewhere instead; its
# revision cannot be checked, so it is used only with
# CT_SCENARIOS_ALLOW_OFF_PIN=1. CT_SCENARIO_PACK names another pack file (a
# pack change not landed in codetracer yet).
#
# A scenario's stage records its program with the recorder `ct record` uses
# (codetracer's dev shell provides them, or .ct-bin on PATH), and VS Code is
# the dev shell's (VSCODE_INSIDERS_EXECUTABLE, with CHROMEDRIVER_PATH).
#
# Recordings of runs go under build/scenario-runs/<scenario>/<backend>/<run-id>/
# (kept on failure; `--record always` keeps passing ones too): read the run's
# manifest.json first, then failure/observation.json and failure/surface.*.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${root}"
ws="$(cd "${root}/.." && pwd)"
S=test/scenarios
build_dir="${CT_SCENARIO_BUILD:-${root}/build}"
bin="${build_dir}/bin"
ct_dir="$(cd "${CODETRACER_DIR:-${ws}/codetracer}" && pwd)"
dvs_root="${DVS_ROOT:-${ws}/DemoVideoScript}"
arm_root="${DVS_WEBDRIVERIO_ROOT:-${ws}/DemoVideoScript-WebDriverIO}"
pack="${CT_SCENARIO_PACK:-${ct_dir}/src/tests/scenarios/pack/codetracer.pack.yaml}"
backend="cmd:node ${build_dir}/scenario-arm/src/main.ts --binding ${root}/${S}/codetracer-binding.ts"
# One read of VS Code's surface descends into every panel's webview; on a
# loaded host that outlasts the runner's default 30 s per backend call.
export DVS_BACKEND_TIMEOUT_MS="${DVS_BACKEND_TIMEOUT_MS:-120000}"

require() {
	local what="$1" path="$2"
	if [ ! -e "${path}" ]; then
		echo "scenarios: ${what} is missing at ${path}" >&2
		exit 2
	fi
}

# Each sibling the runner is built from, and the arm is staged from, must be at
# the revision the test lock pins. Before the lock the lane built whatever
# checkout sat beside this repository, so a scenario result could not be tied
# to a runner or arm revision, and a change in either could break the lane
# without anything noticing. A built part records the revisions it came from
# (a `.siblings` stamp beside it), which `lint`, `lane` and `run` check before
# using it.
test_lock="${root}/test/scenarios/siblings/repro.lock"
off_pin_allowed() { [ "${CT_SCENARIOS_ALLOW_OFF_PIN:-}" = 1 ]; }

# pin_of <name>: the revision the test lock pins <name> at; empty when it pins
# none. The entries are written by `repro lock refresh` in one shape:
# `{ name = "<name>", coord_kind = "vcs", url = "…", revision = "<sha>", … }`.
pin_of() {
	[ -f "${test_lock}" ] || return 0
	grep -o "name = \"$1\", coord_kind = \"vcs\", url = \"[^\"]*\", revision = \"[0-9a-f]*\"" "${test_lock}" |
		sed 's/.*revision = "//; s/"$//' | head -n 1 || true
}

# revision_of <dir>: the commit checked out at <dir>, suffixed `+dirty` when
# tracked files differ from it (a build from such a tree is not the commit);
# "unknown" when <dir> is not a git checkout.
revision_of() {
	local head
	head="$(git -C "$1" rev-parse HEAD 2>/dev/null)" || {
		echo unknown
		return 0
	}
	if [ -n "$(git -C "$1" status --porcelain --untracked-files=no 2>/dev/null)" ]; then
		echo "${head}+dirty"
	else
		echo "${head}"
	fi
}

# refuse_off_pin <name> <dir>: exit 3 when <dir> is not at <name>'s pin, unless
# CT_SCENARIOS_ALLOW_OFF_PIN=1 (then warn loudly and go on). A lock that pins
# no <name> refuses even then: the check must not pass by having nothing to
# compare against.
refuse_off_pin() {
	local name="$1" dir="$2" pinned rev
	pinned="$(pin_of "${name}")"
	if [ -z "${pinned}" ]; then
		echo "scenarios: the test lock (test/scenarios/siblings/repro.lock) pins no ${name}, so the lane cannot tell which ${name} it runs" >&2
		echo "  run \`repro lock refresh .\` in test/scenarios/siblings with ${name} checked out beside this repository" >&2
		exit 3
	fi
	rev="$(revision_of "${dir}")"
	[ "${rev}" != "${pinned}" ] || return 0
	if off_pin_allowed; then
		{
			echo "scenarios: ================================================================"
			echo "scenarios: WARNING: building against ${name} OFF ITS PIN"
			echo "scenarios:   checkout:  ${dir} at ${rev:0:11}${rev#"${rev:0:40}"}"
			echo "scenarios:   test lock: ${name} at ${pinned:0:11}"
			echo "scenarios:   (CT_SCENARIOS_ALLOW_OFF_PIN=1). These runs do not show the pinned ${name}."
			echo "scenarios: ================================================================"
		} >&2
		return 0
	fi
	echo "scenarios: ${dir} is at ${rev:0:11}${rev#"${rev:0:40}"}, but the test lock (test/scenarios/siblings/repro.lock) pins ${name} at ${pinned:0:11}" >&2
	echo "  check it out at the pin (git -C ${dir} checkout --detach ${pinned}), or set CT_SCENARIOS_ALLOW_OFF_PIN=1 to build against it on purpose" >&2
	exit 3
}

# The sibling each part is built from: "<name> <dir>".
sibling_of() {
	case "$1" in
	runner) echo "DemoVideoScript ${dvs_root}" ;;
	arm) echo "DemoVideoScript-WebDriverIO ${arm_root}" ;;
	esac
}

# output_of <part> / stamp_of <part>: what building <part> makes, and the file
# that records the revision it was made from.
output_of() {
	case "$1" in
	runner) echo "${bin}/dvs" ;;
	arm) echo "${build_dir}/scenario-arm/src/main.ts" ;;
	esac
}
stamp_of() {
	case "$1" in
	runner) echo "${bin}/.siblings-runner" ;;
	arm) echo "${build_dir}/scenario-arm/.siblings-arm" ;;
	esac
}

# check_part <part>: refuse to build <part> from an off-pin sibling. A runner
# named by DVS_BIN was built elsewhere, from a revision nothing records, so it
# needs the opt-out.
check_part() {
	local name dir
	read -r name dir < <(sibling_of "$1")
	if [ "$1" = runner ] && [ -n "${DVS_BIN:-}" ]; then
		if ! off_pin_allowed; then
			echo "scenarios: DVS_BIN names a runner built elsewhere (${DVS_BIN}), whose DemoVideoScript revision cannot be checked against the test lock" >&2
			echo "  unset DVS_BIN to build the runner from ${dir}, or set CT_SCENARIOS_ALLOW_OFF_PIN=1 to use it on purpose" >&2
			exit 3
		fi
		echo "scenarios: warning: using the runner DVS_BIN names (${DVS_BIN}); its revision is not checked (CT_SCENARIOS_ALLOW_OFF_PIN=1)" >&2
		return 0
	fi
	refuse_off_pin "${name}" "${dir}"
}

# stamp_part <part>: record the revision <part> was just built from.
stamp_part() {
	local name dir rev stamp
	read -r name dir < <(sibling_of "$1")
	rev="$(revision_of "${dir}")"
	[ "$1" = runner ] && [ -n "${DVS_BIN:-}" ] && rev=unknown
	stamp="$(stamp_of "$1")"
	mkdir -p "$(dirname "${stamp}")"
	echo "${name} ${rev}" >"${stamp}"
}

# built_on_pin <part>: <part> was built, from the revision the test lock pins
# now (or off it, when that is allowed).
built_on_pin() {
	local stamp name rev pinned
	stamp="$(stamp_of "$1")"
	[ -e "$(output_of "$1")" ] && [ -f "${stamp}" ] || return 1
	read -r name rev <"${stamp}" || return 1
	pinned="$(pin_of "${name}")"
	if [ "${rev}" != "${pinned}" ] && ! off_pin_allowed; then
		echo "scenarios: the ${1} was built from ${name} ${rev:0:11}, the test lock pins ${pinned:0:11}: rebuilding it" >&2
		return 1
	fi
}

build_runner() {
	mkdir -p "${bin}"
	if [ -n "${DVS_BIN:-}" ]; then
		require "the runner named by DVS_BIN" "${DVS_BIN}"
		ln -sfn "${DVS_BIN}" "${bin}/dvs"
	elif command -v nim >/dev/null 2>&1; then
		rm -f "${bin}/dvs"
		nim c --hints:off -d:release --path:"${dvs_root}/src" \
			--nimcache:"${build_dir}/nimcache/scenario-dvs" -o:"${bin}/dvs" "${dvs_root}/src/dvs.nim"
	else
		echo "scenarios: building the runner needs nim (DemoVideoScript's dev shell), or DVS_BIN" >&2
		exit 2
	fi
	stamp_part runner
}

build_arm() {
	mkdir -p "${build_dir}/scenario-arm/node_modules"
	ln -sfn "${root}/node_modules/webdriverio" "${build_dir}/scenario-arm/node_modules/webdriverio"
	rm -rf "${build_dir}/scenario-arm/src"
	cp -r "${arm_root}/src" "${build_dir}/scenario-arm/src"
	printf '{ "type": "module", "private": true }\n' >"${build_dir}/scenario-arm/package.json"
	stamp_part arm
}

# build [part…]: the runner and the arm (or the parts named). Every part's
# sibling is checked before anything is compiled or staged, so a refusal
# leaves the previous build as it was.
build() {
	local parts=("$@") part
	[ "${#parts[@]}" -gt 0 ] || parts=(runner arm)
	for part in "${parts[@]}"; do
		case "${part}" in
		runner)
			[ -n "${DVS_BIN:-}" ] || require "DemoVideoScript" "${dvs_root}/src/dvs.nim"
			;;
		arm)
			require "DemoVideoScript-WebDriverIO" "${arm_root}/src/main.ts"
			require "webdriverio (node_modules: npm ci)" "${root}/node_modules/webdriverio"
			require "wdio-vscode-service (node_modules: npm ci)" "${root}/node_modules/wdio-vscode-service"
			;;
		*)
			echo "scenarios: unknown part '${part}' (runner, arm)" >&2
			exit 64
			;;
		esac
		check_part "${part}"
	done
	for part in "${parts[@]}"; do
		"build_${part}"
	done
}

# ensure_built <part…>: every part named, built on its pin.
ensure_built() {
	local part
	for part in "$@"; do
		built_on_pin "${part}" || build "${part}"
	done
}

# The extension's panels and the replay server it runs: `just build` (or the
# media built from ../codetracer), and `ct` with its replay server.
check_runtime() {
	require "the panels' bundle (just build)" "${root}/media/vscode_panel.js"
	require "the extension's host bundle (just build)" "${root}/media/vscode_host.js"
	require "the extension (npm run compile:ts)" "${root}/out/extension.js"
	require "ct-scenario-stage (codetracer: just scenario-build)" \
		"${CT_SCENARIO_STAGE:-${ct_dir}/build/bin/ct-scenario-stage}"
}

case "${1:-}" in
build)
	shift
	build "$@"
	;;
lint)
	ensure_built runner
	mapfile -t files < <(find "${S}" -name '*.yaml' -not -path '*/lanes/*' | sort)
	set +e
	"${bin}/dvs" lint "${files[@]}" --pack "${pack}"
	rc=$?
	set -e
	echo "scenarios: linted ${#files[@]} scenario(s), exit ${rc}"
	# Warnings (ordinals, timing) are allowed; an error fails.
	[ "${rc}" -le 1 ]
	;;
lane)
	ensure_built runner arm
	check_runtime
	lane="${S}/lanes/vscode.lane.yaml"
	if [ -n "${CT_SCENARIO_PACK:-}" ] || [ -n "${CODETRACER_DIR:-}" ]; then
		# The lane names the sibling's pack by a relative path: write a copy
		# whose pack and scenarios are absolute.
		mkdir -p "${build_dir}/scenario-lanes"
		python3 - "${lane}" "${pack}" "${build_dir}/scenario-lanes/vscode.lane.yaml" <<'PY'
import os, re, sys
src, pack, out = sys.argv[1:]
base = os.path.dirname(os.path.abspath(src))
lines = []
for line in open(src):
    if line.startswith("pack:"):
        line = f"pack: {pack}\n"
    else:
        m = re.match(r"^(\s*-\s+)(\S+\.yaml)\s*$", line)
        if m:
            line = f"{m.group(1)}{os.path.normpath(os.path.join(base, m.group(2)))}\n"
    lines.append(line)
open(out, "w").writelines(lines)
PY
		lane="${build_dir}/scenario-lanes/vscode.lane.yaml"
	fi
	"${bin}/dvs" lane "${lane}" --build "${build_dir}"
	;;
run)
	scenario="${2:?usage: scenarios.sh run <scenario.yaml> [dvs run args]}"
	shift 2
	ensure_built runner arm
	check_runtime
	"${bin}/dvs" run "${scenario}" --pack "${pack}" --backend "${backend}" --build "${build_dir}" "$@"
	;;
*)
	sed -n '2,44p' "$0"
	exit 64
	;;
esac

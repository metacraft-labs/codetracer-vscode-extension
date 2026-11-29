#!/usr/bin/env bash
# =============================================================================
# Contract: `scripts/scenarios.sh` builds the scenario runner and stages the
# WebDriverIO arm only from the sibling revisions the test lock
# (test/scenarios/siblings/repro.lock) pins, and does not run a runner or arm
# built from any other.
#
#   bash scripts/scenarios-sibling-pin-test.sh
#
# WHY THIS FILE EXISTS
#   The lane used to build whatever ../DemoVideoScript and
#   ../DemoVideoScript-WebDriverIO were checked out beside the extension, at
#   any revision, so a vscode scenario result could not be tied to a runner
#   or arm revision and a change in either could break the lane unnoticed.
#
# WHAT IT DOES
#   Copies the real `scenarios.sh` into a scratch workspace whose test lock
#   pins scratch DemoVideoScript and DemoVideoScript-WebDriverIO git checkouts
#   at their first commit, with a `nim` on PATH that writes a stand-in runner
#   wherever `-o:` says (the stand-in records that it ran). No mock replaces
#   the script itself, git, or the lock format: the stand-ins are only the
#   compiler and the runner, which would need the real Nim toolchain and a
#   display. It then requires:
#     1. at the pins, `build` builds the runner, stages the arm and records
#        the revision each came from;
#     2. DemoVideoScript one commit off its pin: `build` exits 3 naming it and
#        its pin, and compiles and stages nothing;
#     3. the arm one commit off its pin: the same, naming the arm;
#     4. the arm at its pin with an uncommitted change: refused too;
#     5. CONTROL: with CT_SCENARIOS_ALLOW_OFF_PIN=1 the off-pin build of 2
#        goes ahead with a loud warning and records the off-pin revision (so
#        2 is the check refusing, not the build failing);
#     6. `lint` with that off-pin runner and the opt-out unset rebuilds it,
#        which refuses, and the off-pin runner does not run;
#     7. back at the pin, `lint` rebuilds the runner from the pin and runs it;
#     8. `run` with an arm staged off its pin rebuilds it, which refuses, and
#        the runner does not run;
#     9. a runner named by DVS_BIN (revision unknown) is refused without the
#        opt-out, and nothing runs;
#    10. a test lock that pins no DemoVideoScript-WebDriverIO refuses `build`;
#    11. in this repository, every DemoVideoScript action ci.yml uses is at
#        the revision the real test lock pins DemoVideoScript at (a hand-kept
#        copy of the pin that nothing else checks).
#   SCENARIOS_SH=<path> runs the same checks against another copy of the
#   script: against the `scenarios.sh` before the pin check
#   (`git show d4fd7de:scripts/scenarios.sh`), the off-pin builds of 2 and 3
#   go ahead and nothing records what a build used.
# =============================================================================
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
script="${SCENARIOS_SH:-${here}/scenarios.sh}"
scratch="$(mktemp -d)"
trap '[ -n "${KEEP_SCRATCH:-}" ] || rm -rf "${scratch}"' EXIT

ws="${scratch}/ws"
root="${ws}/ext"
mkdir -p "${root}/scripts" "${root}/test/scenarios/siblings" "${root}/test/scenarios/lanes" \
	"${root}/node_modules/webdriverio" "${root}/node_modules/wdio-vscode-service" \
	"${ws}/codetracer/src/tests/scenarios/pack" "${scratch}/tools"
cp "${script}" "${root}/scripts/scenarios.sh"
echo 'name: one' >"${root}/test/scenarios/one.yaml"
# What `run`'s check_runtime requires; the stand-in runner never reads them.
mkdir -p "${root}/media" "${root}/out" "${ws}/codetracer/build/bin"
touch "${root}/media/vscode_panel.js" "${root}/media/vscode_host.js" "${root}/out/extension.js" \
	"${ws}/codetracer/build/bin/ct-scenario-stage"

git_in() { git -C "$1" -c user.name=t -c user.email=t@example.invalid -c commit.gpgsign=false "${@:2}"; }

# sibling_repo <name> <file>: a scratch checkout with two commits, left at the
# first; prints "<first> <second>".
sibling_repo() {
	local repo="${ws}/$1"
	mkdir -p "$(dirname "${repo}/$2")"
	git init -q "${repo}"
	echo "// $1 pinned" >"${repo}/$2"
	git_in "${repo}" add -A
	git_in "${repo}" commit -q -m pinned
	local first second
	first="$(git -C "${repo}" rev-parse HEAD)"
	echo "// $1 later" >"${repo}/$2"
	git_in "${repo}" commit -q -am later
	second="$(git -C "${repo}" rev-parse HEAD)"
	git_in "${repo}" checkout -q --detach "${first}"
	echo "${first} ${second}"
}
read -r dvs_pinned dvs_later < <(sibling_repo DemoVideoScript src/dvs.nim)
read -r arm_pinned arm_later < <(sibling_repo DemoVideoScript-WebDriverIO src/main.ts)
dvs_repo="${ws}/DemoVideoScript"
arm_repo="${ws}/DemoVideoScript-WebDriverIO"

# The lock entries in the shape `repro lock refresh` writes them.
lock_entry() {
	printf '{ name = "%s", coord_kind = "vcs", url = "https://example.invalid/%s", revision = "%s", integrity = "git-sha1:%s", version = "" }' \
		"$1" "$1" "$2" "$2"
}
# write_lock [no-arm]: the test lock; `no-arm` leaves the arm unpinned.
write_lock() {
	local entries=("$(lock_entry DemoVideoScript "${dvs_pinned}")")
	[ "${1:-}" = no-arm ] || entries+=("$(lock_entry DemoVideoScript-WebDriverIO "${arm_pinned}")")
	local IFS=,
	printf 'schema = "reprobuild.solved-graph-lock.v3"\ndeps = [%s]\n' "${entries[*]}" \
		>"${root}/test/scenarios/siblings/repro.lock"
}
write_lock

# `nim c ... -o:<out> <src>`: a stand-in runner at <out>; it records each run.
compiles="${scratch}/compiles.log"
runs="${scratch}/runs.log"
cat >"${scratch}/tools/nim" <<EOF
#!/usr/bin/env bash
out=""
for a in "\$@"; do case "\$a" in -o:*) out="\${a#-o:}" ;; esac; done
echo "\$out" >>"${compiles}"
mkdir -p "\$(dirname "\$out")"
printf '#!/usr/bin/env bash\necho "\$0 \$*" >>%q\n' "${runs}" >"\$out"
chmod +x "\$out"
EOF
chmod +x "${scratch}/tools/nim"
export PATH="${scratch}/tools:${PATH}"
unset CT_SCENARIOS_ALLOW_OFF_PIN DVS_ROOT DVS_WEBDRIVERIO_ROOT DVS_BIN CT_SCENARIO_BUILD \
	CT_SCENARIO_PACK CODETRACER_DIR CT_SCENARIO_STAGE

failures=0
fail() {
	echo "FAIL: $*" >&2
	failures=$((failures + 1))
}
count() { [ -f "$1" ] && wc -l <"$1" || echo 0; }
staged() { cat "${root}/build/scenario-arm/src/main.ts" 2>/dev/null || echo none; }
sh_() { (cd "${root}" && bash scripts/scenarios.sh "$@"); }
# refused <n> <log> <name> <pin>: the run exited 3 naming <name> and its pin.
refused() {
	[ "$2" -eq 3 ] || fail "$1: exited $2, not 3: $(cat "$3")"
	grep -q "pins $4 at ${5:0:11}" "$3" || fail "$1: the refusal does not name $4 and its pin: $(cat "$3")"
}

# 1. At the pins.
if sh_ build >"${scratch}/1.log" 2>&1; then
	grep -qx "DemoVideoScript ${dvs_pinned}" "${root}/build/bin/.siblings-runner" 2>/dev/null ||
		fail "1: the build did not record DemoVideoScript ${dvs_pinned:0:11}"
	grep -qx "DemoVideoScript-WebDriverIO ${arm_pinned}" "${root}/build/scenario-arm/.siblings-arm" 2>/dev/null ||
		fail "1: the build did not record DemoVideoScript-WebDriverIO ${arm_pinned:0:11}"
	[ "$(staged)" = "// DemoVideoScript-WebDriverIO pinned" ] || fail "1: the pinned arm was not staged"
else
	fail "1: building at the pins failed: $(cat "${scratch}/1.log")"
fi

# 2. The runner's sibling off its pin.
git_in "${dvs_repo}" checkout -q --detach "${dvs_later}"
before="$(count "${compiles}")"
set +e
sh_ build >"${scratch}/2.log" 2>&1
rc=$?
set -e
refused 2 "${rc}" "${scratch}/2.log" DemoVideoScript "${dvs_pinned}"
[ "$(count "${compiles}")" = "${before}" ] || fail "2: the off-pin build compiled something"
git_in "${dvs_repo}" checkout -q --detach "${dvs_pinned}"

# 3. The arm off its pin.
git_in "${arm_repo}" checkout -q --detach "${arm_later}"
before="$(count "${compiles}")"
set +e
sh_ build >"${scratch}/3.log" 2>&1
rc=$?
set -e
refused 3 "${rc}" "${scratch}/3.log" DemoVideoScript-WebDriverIO "${arm_pinned}"
[ "$(count "${compiles}")" = "${before}" ] || fail "3: the off-pin build compiled something"
[ "$(staged)" = "// DemoVideoScript-WebDriverIO pinned" ] || fail "3: the off-pin arm was staged: $(staged)"
git_in "${arm_repo}" checkout -q --detach "${arm_pinned}"

# 4. The arm at its pin, with an uncommitted change: not the pinned arm.
echo "// uncommitted" >"${arm_repo}/src/main.ts"
set +e
sh_ build arm >"${scratch}/4.log" 2>&1
rc=$?
set -e
refused 4 "${rc}" "${scratch}/4.log" DemoVideoScript-WebDriverIO "${arm_pinned}"
[ "$(staged)" = "// DemoVideoScript-WebDriverIO pinned" ] || fail "4: the modified arm was staged: $(staged)"
git -C "${arm_repo}" checkout -q -- src/main.ts

# 5. CONTROL: the opt-out builds against the off-pin runner sibling.
git_in "${dvs_repo}" checkout -q --detach "${dvs_later}"
if CT_SCENARIOS_ALLOW_OFF_PIN=1 sh_ build runner >"${scratch}/5.log" 2>&1; then
	grep -q "WARNING: building against DemoVideoScript OFF ITS PIN" "${scratch}/5.log" ||
		fail "5: the opt-out build did not warn: $(cat "${scratch}/5.log")"
	grep -qx "DemoVideoScript ${dvs_later}" "${root}/build/bin/.siblings-runner" ||
		fail "5: the opt-out build did not record ${dvs_later:0:11}"
else
	fail "5: the opt-out build failed: $(cat "${scratch}/5.log")"
fi

# 6. `lint` with the off-pin runner and no opt-out.
before="$(count "${runs}")"
set +e
sh_ lint >"${scratch}/6.log" 2>&1
rc=$?
set -e
refused 6 "${rc}" "${scratch}/6.log" DemoVideoScript "${dvs_pinned}"
[ "$(count "${runs}")" = "${before}" ] || fail "6: the off-pin runner ran"

# 7. Back at the pin, `lint` rebuilds the runner and runs it.
git_in "${dvs_repo}" checkout -q --detach "${dvs_pinned}"
before="$(count "${runs}")"
if sh_ lint >"${scratch}/7.log" 2>&1; then
	grep -qx "DemoVideoScript ${dvs_pinned}" "${root}/build/bin/.siblings-runner" ||
		fail "7: lint did not rebuild the runner from the pin"
	if [ "$(count "${runs}")" != "$((before + 1))" ] || ! grep -q "/dvs lint " "${runs}"; then
		fail "7: the rebuilt runner did not run: $(cat "${runs}" 2>/dev/null)"
	fi
else
	fail "7: lint at the pin failed: $(cat "${scratch}/7.log")"
fi

# 8. `run` with an arm staged off its pin (under the opt-out), then without it.
git_in "${arm_repo}" checkout -q --detach "${arm_later}"
CT_SCENARIOS_ALLOW_OFF_PIN=1 sh_ build arm >"${scratch}/8a.log" 2>&1 ||
	fail "8: staging the off-pin arm under the opt-out failed: $(cat "${scratch}/8a.log")"
before="$(count "${runs}")"
set +e
sh_ run test/scenarios/one.yaml >"${scratch}/8.log" 2>&1
rc=$?
set -e
refused 8 "${rc}" "${scratch}/8.log" DemoVideoScript-WebDriverIO "${arm_pinned}"
[ "$(count "${runs}")" = "${before}" ] || fail "8: the runner ran with the off-pin arm"
git_in "${arm_repo}" checkout -q --detach "${arm_pinned}"

# 9. A runner named by DVS_BIN, whose revision nothing records.
prebuilt="${scratch}/prebuilt-dvs"
printf '#!/usr/bin/env bash\necho "prebuilt $*" >>%q\n' "${runs}" >"${prebuilt}"
chmod +x "${prebuilt}"
before="$(count "${runs}")"
set +e
DVS_BIN="${prebuilt}" sh_ build runner >"${scratch}/9.log" 2>&1
rc=$?
set -e
[ "${rc}" -eq 3 ] || fail "9: a DVS_BIN runner without the opt-out exited ${rc}, not 3: $(cat "${scratch}/9.log")"
grep -q "DVS_BIN names a runner built elsewhere" "${scratch}/9.log" ||
	fail "9: the refusal does not say why DVS_BIN is refused: $(cat "${scratch}/9.log")"
[ "$(readlink "${root}/build/bin/dvs" 2>/dev/null)" != "${prebuilt}" ] || fail "9: the DVS_BIN runner was linked in"
[ "$(count "${runs}")" = "${before}" ] || fail "9: something ran"

# 10. A lock that pins no arm.
write_lock no-arm
set +e
sh_ build >"${scratch}/10.log" 2>&1
rc=$?
set -e
[ "${rc}" -eq 3 ] || fail "10: build under a lock that pins no arm exited ${rc}, not 3"
grep -q "pins no DemoVideoScript-WebDriverIO" "${scratch}/10.log" ||
	fail "10: the refusal does not say the lock pins no arm: $(cat "${scratch}/10.log")"
write_lock

# 11. The workflow's copies of the DemoVideoScript pin.
repo_root="$(cd "${here}/.." && pwd)"
real_lock="${repo_root}/test/scenarios/siblings/repro.lock"
real_pin="$(grep -o 'name = "DemoVideoScript", coord_kind = "vcs", url = "[^"]*", revision = "[0-9a-f]*"' "${real_lock}" 2>/dev/null |
	sed 's/.*revision = "//; s/"$//' | head -n 1 || true)"
if [ -z "${real_pin}" ]; then
	fail "11: ${real_lock} pins no DemoVideoScript"
else
	uses="$(grep -o 'metacraft-labs/DemoVideoScript/[^@ ]*@[0-9a-zA-Z._-]*' "${repo_root}/.github/workflows/ci.yml" || true)"
	[ -n "${uses}" ] || fail "11: ci.yml uses no DemoVideoScript action (the lane's failed runs are not uploaded)"
	while read -r use; do
		[ -n "${use}" ] || continue
		[ "${use##*@}" = "${real_pin}" ] ||
			fail "11: ci.yml uses ${use}, but the test lock pins DemoVideoScript at ${real_pin}"
	done <<<"${uses}"
fi

if [ "${failures}" -ne 0 ]; then
	echo "scenarios-sibling-pin-test: ${failures} check(s) failed" >&2
	exit 1
fi
echo "scenarios-sibling-pin-test: ok"

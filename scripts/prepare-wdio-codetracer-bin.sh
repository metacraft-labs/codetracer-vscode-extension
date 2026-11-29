#!/usr/bin/env bash
# Prepare CodeTracer binaries and VS Code workspace settings for WDIO tests.

set -euo pipefail

fail() {
	echo "FAIL: $*" >&2
	exit 1
}

canonical_dir() {
	local path="$1"
	[ -d "$path" ] || return 1
	(cd "$path" >/dev/null 2>&1 && pwd -P)
}

canonical_file() {
	local path="$1"
	local dir
	local base
	dir="$(cd "$(dirname "$path")" >/dev/null 2>&1 && pwd -P)" || return 1
	base="$(basename "$path")"
	[ -e "$dir/$base" ] || return 1
	printf '%s/%s\n' "$dir" "$base"
}

is_executable_file() {
	local path="$1"
	[ -n "$path" ] && [ -f "$path" ] && [ -x "$path" ]
}

resolve_explicit_binary() {
	local env_name="$1"
	local value="${!env_name:-}"

	if [ -z "$value" ]; then
		return 1
	fi
	if ! is_executable_file "$value"; then
		fail "$env_name does not point to an executable file: $value"
	fi
	canonical_file "$value" || fail "Could not resolve $env_name path: $value"
}

resolve_first_candidate() {
	local label="$1"
	shift
	local candidate
	local checked=()

	for candidate in "$@"; do
		checked+=("$candidate")
		if is_executable_file "$candidate"; then
			canonical_file "$candidate" || fail "Could not resolve $label path: $candidate"
			return 0
		fi
	done

	printf 'FAIL: %s binary not found. Checked:\n' "$label" >&2
	printf '  %s\n' "${checked[@]}" >&2
	exit 1
}

find_first_candidate() {
	shift
	local candidate

	for candidate in "$@"; do
		if is_executable_file "$candidate"; then
			canonical_file "$candidate" || fail "Could not resolve candidate path: $candidate"
			return 0
		fi
	done

	return 1
}

# Run a command in a sibling's development environment. A shell command given
# to it must be a plain `bash -c`, not a login shell: a NixOS login shell
# resets PATH to the system profile when started from a systemd service (the
# CI runner), discarding the environment `repro exec` set up (see
# CT_RECORD_SCRIPT in record-test-traces.sh).
run_in_repo_env() {
	local repo="$1"
	shift
	(
		cd "$repo"
		repro exec . -- "$@"
	)
}

# What the last failed `binary_starts` printed, for the failure message.
BINARY_START_OUTPUT=""

# Succeed when <binary> starts: it runs <probe-arg> (its cheapest command,
# such as `--version`) and exits 0. A present, executable file is not enough.
# A sibling's build output names its libraries by absolute path (a Nix store
# RUNPATH), so a garbage collection can remove a library while the binary
# stays executable, and then the dynamic loader refuses to start it (exit 127,
# "error while loading shared libraries"). The probe has to run the binary:
# that is the only check that makes the loader resolve every library.
binary_starts() {
	local binary="$1"
	local probe_arg="$2"

	BINARY_START_OUTPUT=""
	[ -f "$binary" ] && [ -x "$binary" ] || {
		BINARY_START_OUTPUT="not an executable file"
		return 1
	}
	if BINARY_START_OUTPUT="$("$binary" "$probe_arg" 2>&1 </dev/null)"; then
		return 0
	else
		BINARY_START_OUTPUT="exit $?: $(printf '%s\n' "$BINARY_START_OUTPUT" | tail -n 3)"
		return 1
	fi
}

# ensure_sibling_binary_starts <label> <repo> <binary> <probe-arg> -- <build command...>
#
# Leave <binary> in a state where it starts, or fail naming it. A binary that
# is missing, or present but unable to start (see `binary_starts`), is built
# once with <build command> in <repo>'s own development environment; the
# rebuild links it against that environment's current libraries. When the
# rebuilt binary still cannot start, preparing the WDIO binaries fails here,
# rather than letting every test that needs it fail later at its first use.
ensure_sibling_binary_starts() {
	local label="$1"
	local repo="$2"
	local binary="$3"
	local probe_arg="$4"
	shift 4
	[ "${1:-}" = "--" ] || fail "ensure_sibling_binary_starts: expected -- before the build command"
	shift

	if binary_starts "$binary" "$probe_arg"; then
		return 0
	fi
	if [ -e "$binary" ]; then
		echo "$label at $binary cannot start ($binary $probe_arg: $BINARY_START_OUTPUT); rebuilding it with repro exec -- $* in $repo ..." >&2
	else
		echo "$label binary missing; building it with repro exec -- $* in $repo ..." >&2
	fi
	run_in_repo_env "$repo" "$@"
	binary_starts "$binary" "$probe_arg" ||
		fail "$label still cannot start after 'repro exec -- $*' in $repo: $binary $probe_arg: $BINARY_START_OUTPUT"
}

ensure_codetracer_runtime_assets() {
	local src_config="$CODETRACER_REPO/src/config"
	local build_config="$CODETRACER_REPO/src/build-debug/config"

	if [ ! -d "$src_config" ]; then
		fail "CodeTracer source config directory not found: $src_config"
	fi
	if [ ! -d "$CODETRACER_REPO/src/build-debug" ]; then
		return 0
	fi
	if [ -f "$build_config/default_config.yaml" ]; then
		return 0
	fi

	echo "CodeTracer debug config assets missing; copying src/config into build-debug/config ..." >&2
	mkdir -p "$build_config"
	cp -R "$src_config/." "$build_config/"
}

ensure_python_recorder_installed() {
	local recorder_repo="$CODETRACER_REPO/../codetracer-python-recorder"
	local python="$CODETRACER_REPO/.python-recorder-venv/bin/python"
	local venv="$CODETRACER_REPO/.python-recorder-venv"

	[ -d "$recorder_repo/codetracer-python-recorder" ] || return 0
	[ -x "$python" ] || return 0

	if "$python" -c 'import codetracer_python_recorder' >/dev/null 2>&1; then
		return 0
	fi

	echo "Installing codetracer_python_recorder into CodeTracer venv with sibling dev shell ..." >&2
	run_in_repo_env "$recorder_repo" bash -c \
		'export VIRTUAL_ENV="$1"; export PYO3_PYTHON="$2"; export PATH="$1/bin:$PATH"; exec maturin develop --manifest-path codetracer-python-recorder/Cargo.toml --features integration-test' \
		bash "$venv" "$python"

	"$python" -c 'import codetracer_python_recorder' >/dev/null 2>&1 ||
		fail "codetracer_python_recorder is still not importable from $python after maturin develop"
}

ensure_python_recorder_shim() {
	local recorder="$CODETRACER_REPO/.python-recorder-venv/bin/codetracer-python-recorder"
	local python="$CODETRACER_REPO/.python-recorder-venv/bin/python"

	if [ -x "$recorder" ]; then
		mkdir -p "$REPO_ROOT/.ct-bin"
		replace_symlink "$recorder" "$REPO_ROOT/.ct-bin/codetracer-python-recorder"
	fi
	if [ -x "$python" ]; then
		mkdir -p "$REPO_ROOT/.ct-bin"
		replace_symlink "$python" "$REPO_ROOT/.ct-bin/python"
		replace_symlink "$python" "$REPO_ROOT/.ct-bin/python3"
	fi
}

ensure_beam_recorder_built() {
	local recorder_repo="$CODETRACER_REPO/../codetracer-beam-recorder"

	[ -d "$recorder_repo" ] || return 0
	# A packaged (release) build that starts is as good as the debug one.
	if binary_starts "$recorder_repo/target/release/codetracer-beam-recorder" --version; then
		return 0
	fi
	ensure_sibling_binary_starts codetracer-beam-recorder "$recorder_repo" \
		"$recorder_repo/target/debug/codetracer-beam-recorder" --version -- just build
}

ensure_mcr_recorder_shim() {
	local recorder_repo="$CODETRACER_REPO/../codetracer-native-recorder"
	local mcr="$recorder_repo/ct_cli/ct_cli"

	[ -d "$recorder_repo" ] || return 0
	ensure_sibling_binary_starts ct-mcr "$recorder_repo" "$mcr" --help -- just build-ct-mcr
	mkdir -p "$REPO_ROOT/.ct-bin"
	replace_symlink "$mcr" "$REPO_ROOT/.ct-bin/ct-mcr"
}

ensure_nim_compiler_shim() {
	local nim_repo="$CODETRACER_REPO/../codetracer-nim"
	local nim_exe=""

	[ -d "$nim_repo" ] || return 0
	if [ -x "$nim_repo/bin/nim" ]; then
		nim_exe="$nim_repo/bin/nim"
	elif command -v repro >/dev/null 2>&1 && { [ -f "$nim_repo/repro.nim" ] || [ -f "$nim_repo/.envrc" ]; }; then
		nim_exe="$(run_in_repo_env "$nim_repo" bash -c 'command -v nim' 2>/dev/null || true)"
	fi

	if [ -n "$nim_exe" ] && [ -x "$nim_exe" ]; then
		mkdir -p "$REPO_ROOT/.ct-bin"
		replace_symlink "$nim_exe" "$REPO_ROOT/.ct-bin/nim"
	fi
}

# Write .ct-bin/codetracer-js-recorder as a wrapper running the sibling's
# locally built CLI ($1). An earlier run may have left a symlink there to the
# sibling's nix package (result/bin/...); once that result link is gone the
# symlink dangles, and a redirect writes through it into the missing
# directory and fails. The old entry is removed first, so the wrapper is
# always a regular file of this repository's .ct-bin.
write_js_recorder_wrapper() {
	local local_bin="$1"
	local wrapper="$REPO_ROOT/.ct-bin/codetracer-js-recorder"

	rm -f "$wrapper"
	cat >"$wrapper" <<EOF
#!/usr/bin/env bash
exec node "$local_bin" "\$@"
EOF
	chmod +x "$wrapper"
}

ensure_js_recorder_shim() {
	local recorder_repo="$CODETRACER_REPO/../codetracer-js-recorder"
	local package_bin="$recorder_repo/result/bin/codetracer-js-recorder"
	local local_bin="$recorder_repo/packages/cli/dist/index.js"
	local native_addon="$recorder_repo/crates/recorder_native/index.node"

	[ -d "$recorder_repo" ] || return 0
	mkdir -p "$REPO_ROOT/.ct-bin"

	if [ -x "$package_bin" ]; then
		replace_symlink "$package_bin" "$REPO_ROOT/.ct-bin/codetracer-js-recorder"
		return 0
	fi

	if [ -f "$local_bin" ] && [ -f "$native_addon" ]; then
		write_js_recorder_wrapper "$local_bin"
		return 0
	fi

	if [ -f "$recorder_repo/flake.nix" ]; then
		echo "codetracer-js-recorder package missing; building sibling JS recorder package with nix ..." >&2
		if ! run_in_repo_env "$recorder_repo" nix build .#default; then
			echo "codetracer-js-recorder nix package build failed; falling back to local native build ..." >&2
		fi
		if [ -x "$package_bin" ]; then
			replace_symlink "$package_bin" "$REPO_ROOT/.ct-bin/codetracer-js-recorder"
			return 0
		fi
	fi

	if [ ! -f "$local_bin" ] || [ ! -f "$native_addon" ]; then
		echo "codetracer-js-recorder CLI missing; building sibling JS recorder with repro exec ..." >&2
		run_in_repo_env "$recorder_repo" bash -c '
			if [ ! -d node_modules ]; then
				npm install
			fi
			cd crates/recorder_native
			cargo build --release
			ext=so
			case "$(uname -s)" in Darwin) ext=dylib ;; esac
			cp "target/release/libcodetracer_js_recorder_native.$ext" index.node
			cd ../..
			npm run build
		'
	fi

	if [ -f "$local_bin" ] && [ -f "$native_addon" ]; then
		write_js_recorder_wrapper "$local_bin"
	fi
}

ensure_ruby_recorder_shim() {
	local recorder_repo="$CODETRACER_REPO/../codetracer-ruby-recorder"
	local gem_dir="$recorder_repo/gems/codetracer-ruby-recorder"
	local source_bin="$gem_dir/bin/codetracer-ruby-recorder"
	# The native tracer the source shim loads (lib/codetracer/native.rb
	# requires it from here, named with Ruby's DLEXT: `.so` on Linux,
	# `.bundle` on macOS); it exists only once the sibling's `just build`
	# (build-extension) has run.
	local native_ext="$gem_dir/ext/native_tracer/target/release/codetracer_ruby_recorder"
	local package_bin

	[ -d "$recorder_repo" ] || return 0
	mkdir -p "$REPO_ROOT/.ct-bin"

	# A packaged recorder (`nix build .#codetracer-ruby-recorder`) carries its
	# native tracer. `result` is nix's default out-link; CI's wdio-integration
	# job builds with `-o result-ruby-recorder` (.github/workflows/ci.yml), and
	# must not have that package replaced by the source shim below.
	for package_bin in \
		"$recorder_repo/result/bin/codetracer-ruby-recorder" \
		"$recorder_repo/result-ruby-recorder/bin/codetracer-ruby-recorder"; do
		if [ -x "$package_bin" ]; then
			replace_symlink "$package_bin" "$REPO_ROOT/.ct-bin/codetracer-ruby-recorder"
			return 0
		fi
	done

	if [ ! -x "$source_bin" ]; then
		return 0
	fi

	# The source shim is a checked-in, always-executable Ruby script, so its
	# presence says nothing about whether it can record: without the native
	# tracer `ct record` of a Ruby program fails with "native tracer
	# unavailable". Build the extension the way the sibling defines it.
	if [ ! -f "$native_ext.so" ] && [ ! -f "$native_ext.bundle" ]; then
		echo "codetracer-ruby-recorder native tracer missing; building sibling recorder with repro exec ..." >&2
		run_in_repo_env "$recorder_repo" just build
	fi
	if [ ! -f "$native_ext.so" ] && [ ! -f "$native_ext.bundle" ]; then
		fail "codetracer-ruby-recorder native tracer is still missing after 'just build': $native_ext.{so,bundle}"
	fi

	replace_symlink "$source_bin" "$REPO_ROOT/.ct-bin/codetracer-ruby-recorder"
}

ensure_native_replay_shim() {
	local backend_repo="$CODETRACER_REPO/../codetracer-native-backend"
	local replay="$backend_repo/target/debug/ct-native-replay"

	[ -d "$backend_repo" ] || return 0
	ensure_sibling_binary_starts ct-native-replay "$backend_repo" "$replay" --version -- just build
	mkdir -p "$REPO_ROOT/.ct-bin"
	replace_symlink "$replay" "$REPO_ROOT/.ct-bin/ct-native-replay"
	replace_symlink "$replay" "$REPO_ROOT/.ct-bin/ct-rr-support"
	ensure_native_replay_tools "$backend_repo/target/debug"
}

# The debuggers ct-native-replay drives an RR recording with, from the native
# backend's dev shell (its shellHook links them into target/debug). It finds
# `rr` beside itself, but looks `dlv` (Go recordings) and `gdb` up on PATH, so
# they are linked into .ct-bin, which the WDIO runs put first on PATH. CI's
# wdio-integration job does the same in its "Symlink replay tools" step.
ensure_native_replay_tools() {
	local tools_dir="$1"
	local tool

	for tool in rr dlv gdb; do
		if [ -x "$tools_dir/$tool" ]; then
			replace_symlink "$tools_dir/$tool" "$REPO_ROOT/.ct-bin/$tool"
		fi
	done
}

ensure_native_recorder_shim() {
	local recorder_repo="$CODETRACER_REPO/../codetracer-native-recorder"
	local mcr="$recorder_repo/ct_cli/ct_cli"

	[ -d "$recorder_repo" ] || return 0
	ensure_sibling_binary_starts codetracer-native-recorder "$recorder_repo" "$mcr" --help -- just build-ct-mcr
	mkdir -p "$REPO_ROOT/.ct-bin"
	replace_symlink "$mcr" "$REPO_ROOT/.ct-bin/codetracer-native-recorder"
}

build_codetracer_if_needed() {
	local ct_ready=0
	local dap_ready=0

	if [ -n "${CODETRACER_CT_PATH:-}" ]; then
		resolve_explicit_binary CODETRACER_CT_PATH >/dev/null
		ct_ready=1
	elif find_first_candidate \
		"ct" \
		"$CODETRACER_REPO/result/bin/ct" \
		"$CODETRACER_REPO/src/build-debug/bin/ct" >/dev/null; then
		ct_ready=1
	fi

	if [ -n "${CODETRACER_DB_BACKEND_PATH:-}" ]; then
		resolve_explicit_binary CODETRACER_DB_BACKEND_PATH >/dev/null
		dap_ready=1
	elif find_first_candidate \
		"DAP backend" \
		"$CODETRACER_REPO/result/bin/db-backend" \
		"$CODETRACER_REPO/result/bin/replay-server" \
		"$CODETRACER_REPO/result-db-backend/bin/replay-server" \
		"$CODETRACER_REPO/result-db-backend/bin/db-backend" \
		"$CODETRACER_REPO/src/db-backend/target/debug/db-backend" \
		"$CODETRACER_REPO/src/db-backend/target/debug/replay-server" \
		"$CODETRACER_REPO/src/build-debug/bin/db-backend" \
		"$CODETRACER_REPO/src/build-debug/bin/replay-server" >/dev/null; then
		dap_ready=1
	fi

	if [ "$ct_ready" = 1 ] && [ "$dap_ready" = 1 ]; then
		return 0
	fi

	echo "CodeTracer binaries missing; building sibling codetracer with repro exec ..." >&2
	if ! command -v repro >/dev/null 2>&1; then
		fail "repro is required to build sibling codetracer for WDIO fixtures"
	fi
	(
		cd "$CODETRACER_REPO"
		repro exec . -- just build-once
	)
}

resolve_ct_binary() {
	if [ -n "${CODETRACER_CT_PATH:-}" ]; then
		resolve_explicit_binary CODETRACER_CT_PATH
		return 0
	fi

	resolve_first_candidate \
		"ct" \
		"$CODETRACER_REPO/result/bin/ct" \
		"$CODETRACER_REPO/src/build-debug/bin/ct"
}

resolve_dap_backend_binary() {
	if [ -n "${CODETRACER_DB_BACKEND_PATH:-}" ]; then
		resolve_explicit_binary CODETRACER_DB_BACKEND_PATH
		return 0
	fi

	resolve_first_candidate \
		"DAP backend" \
		"$CODETRACER_REPO/result/bin/db-backend" \
		"$CODETRACER_REPO/result/bin/replay-server" \
		"$CODETRACER_REPO/result-db-backend/bin/replay-server" \
		"$CODETRACER_REPO/result-db-backend/bin/db-backend" \
		"$CODETRACER_REPO/src/db-backend/target/debug/db-backend" \
		"$CODETRACER_REPO/src/db-backend/target/debug/replay-server" \
		"$CODETRACER_REPO/src/build-debug/bin/db-backend" \
		"$CODETRACER_REPO/src/build-debug/bin/replay-server"
}

resolve_mcr_emulator_library() {
	local candidate

	for candidate in \
		"$CODETRACER_REPO/src/build-debug/bin/libmcr_emulator.so" \
		"$CODETRACER_REPO/src/build-debug/bin/libmcr_emulator.dylib" \
		"$CODETRACER_REPO/src/db-backend/target/debug/libmcr_emulator.so" \
		"$CODETRACER_REPO/src/db-backend/target/debug/libmcr_emulator.dylib"; do
		if [ -f "$candidate" ]; then
			canonical_file "$candidate"
			return 0
		fi
	done

	find "$CODETRACER_REPO/src/db-backend/target/debug/build" \
		-type f \( -name 'libmcr_emulator.so' -o -name 'libmcr_emulator.dylib' \) \
		-printf '%T@ %p\n' 2>/dev/null \
		| sort -nr \
		| awk 'NR == 1 { $1 = ""; sub(/^ /, ""); print; }'
}

resolve_codetracer_root() {
	local env_name
	local value
	local root

	for env_name in CODETRACER_PATH CODETRACER_DIR CODETRACER_ROOT; do
		value="${!env_name:-}"
		if [ -n "$value" ]; then
			root="$(canonical_dir "$value")" || fail "$env_name does not point to a directory: $value"
			if [ ! -d "$root/src" ]; then
				fail "$env_name does not look like a CodeTracer repo: $root"
			fi
			printf '%s\n' "$root"
			return 0
		fi
	done

	local old_quiet="${DETECT_SIBLINGS_QUIET-__unset__}"
	export DETECT_SIBLINGS_QUIET=1
	# shellcheck source=detect-siblings.sh
	source "$SCRIPT_DIR/detect-siblings.sh" "$REPO_ROOT"
	if [ "$old_quiet" = "__unset__" ]; then
		unset DETECT_SIBLINGS_QUIET
	else
		export DETECT_SIBLINGS_QUIET="$old_quiet"
	fi

	if [ -n "${CODETRACER_PATH:-}" ]; then
		root="$(canonical_dir "$CODETRACER_PATH")" || fail "CODETRACER_PATH from detect-siblings.sh is not a directory: $CODETRACER_PATH"
		printf '%s\n' "$root"
		return 0
	fi

	fail "CodeTracer repo not found. Set CODETRACER_PATH, CODETRACER_DIR, or CODETRACER_ROOT."
}

replace_symlink() {
	local source="$1"
	local target="$2"

	if [ -e "$target" ] || [ -L "$target" ]; then
		if [ -d "$target" ] && [ ! -L "$target" ]; then
			fail "Refusing to replace directory: $target"
		fi
		rm -f "$target"
	fi
	ln -s "$source" "$target"
}

write_workspace_settings() {
	local settings_dir="$REPO_ROOT/test/wdio/projects/stylus-test/.vscode"
	local settings_file="$settings_dir/settings.json"
	local runnable_path="$REPO_ROOT/.ct-bin/ct"
	local rr_worker_path="$REPO_ROOT/.ct-bin/ct-native-replay"
	local rr_exe_path

	rr_exe_path="$(command -v rr 2>/dev/null || true)"

	mkdir -p "$settings_dir"
	command -v node >/dev/null 2>&1 || fail "node is required to write $settings_file"
	SETTINGS_FILE="$settings_file" RUNNABLE_PATH="$runnable_path" RR_WORKER_PATH="$rr_worker_path" RR_EXE_PATH="$rr_exe_path" node <<'NODE'
const fs = require('fs');

const settingsFile = process.env.SETTINGS_FILE;
const runnablePath = process.env.RUNNABLE_PATH;
const rrWorkerPath = process.env.RR_WORKER_PATH;
const rrExePath = process.env.RR_EXE_PATH;
let settings = {};

try {
  if (fs.existsSync(settingsFile)) {
    const text = fs.readFileSync(settingsFile, 'utf8').trim();
    settings = text ? JSON.parse(text) : {};
  }
} catch (error) {
  console.error(`FAIL: could not read ${settingsFile}: ${error.message}`);
  process.exit(1);
}

settings['codetracer.runnablePath'] = runnablePath;
if (rrWorkerPath && fs.existsSync(rrWorkerPath)) {
  settings['codetracer.rrWorkerPath'] = rrWorkerPath;
}
if (rrExePath && fs.existsSync(rrExePath)) {
  settings['codetracer.rrExePath'] = rrExePath;
}

fs.writeFileSync(settingsFile, `${JSON.stringify(settings, null, 2)}\n`);
NODE
}

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd -P)"
CODETRACER_REPO="$(resolve_codetracer_root)"

# With a component argument, build and link only that sibling binary and stop.
# CI's wdio-integration job builds these two first, each in a step of its own
# started right after its Git credential is refreshed, because each fetches
# over Git (.github/workflows/ci.yml, "GITHUB CREDENTIALS"); the full run that
# follows then finds them built. Without an argument, prepare everything.
case "${1:-}" in
"") ;;
ct-mcr)
	ensure_mcr_recorder_shim
	ensure_native_recorder_shim
	exit 0
	;;
native-replay)
	ensure_native_replay_shim
	exit 0
	;;
*)
	fail "unknown component '$1' (expected ct-mcr or native-replay, or no argument for everything)"
	;;
esac

build_codetracer_if_needed
ensure_codetracer_runtime_assets
ensure_python_recorder_installed
ensure_python_recorder_shim
ensure_beam_recorder_built

CT_BINARY="$(resolve_ct_binary)"
DAP_BACKEND_BINARY="$(resolve_dap_backend_binary)"

mkdir -p "$REPO_ROOT/.ct-bin"
replace_symlink "$CT_BINARY" "$REPO_ROOT/.ct-bin/ct"
replace_symlink "$DAP_BACKEND_BINARY" "$REPO_ROOT/.ct-bin/db-backend"
replace_symlink "$DAP_BACKEND_BINARY" "$REPO_ROOT/.ct-bin/replay-server"
MCR_EMULATOR_LIB="$(resolve_mcr_emulator_library || true)"
if [ -n "$MCR_EMULATOR_LIB" ]; then
	replace_symlink "$MCR_EMULATOR_LIB" "$REPO_ROOT/.ct-bin/$(basename "$MCR_EMULATOR_LIB")"
fi
ensure_mcr_recorder_shim
ensure_nim_compiler_shim
ensure_js_recorder_shim
ensure_ruby_recorder_shim
ensure_native_replay_shim
ensure_native_recorder_shim
write_workspace_settings

echo "CodeTracer WDIO setup:"
echo "  ct:         $CT_BINARY"
echo "  db-backend: $DAP_BACKEND_BINARY"
if [ -n "${MCR_EMULATOR_LIB:-}" ]; then
	echo "  mcr lib:    $MCR_EMULATOR_LIB"
fi
echo "  bin dir:    $REPO_ROOT/.ct-bin"

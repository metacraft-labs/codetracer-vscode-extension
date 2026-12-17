import * as vscode from "vscode";
import * as cp from "child_process";
import * as fs from "fs";
import * as path from "path";
import { nimTrace, NimTraceAction } from "./sessionHost";
import { tracePayloadPath } from "./tracePayload";

/**
 * Tracing Nim's compile-time code from the editor: the macro call, or the
 * `static:` block / constant, under the caret, traced by codetracer-nim's
 * nimsuggest and opened as a CodeTracer debug session of its own — a trace
 * of compile-time code is a second recording beside the first, never a
 * replacement of it (codetracer `viewmodels/nim_tracing_vm`).
 *
 * What the caret offers, the query typed to nimsuggest and what its answer
 * means are decided by the session host (the shared `NimTracingVM`, the one
 * the terminal and GPUI use); this module only runs the tool, as theirs
 * (`host/native_nim_tracer`) does:
 *
 *   * nimsuggest `--v3 --stdin` on the file (the trace queries are protocol
 *     3's: without `--v3` it reads them and answers nothing), with a cache of
 *     its own beside the recording's folder, so a run writes nothing into
 *     the project or the user's Nim cache;
 *   * ended once its answer is in: it does not always honour `quit`;
 *   * the recording moved into a folder of its own with the Nim sources it
 *     steps through under `files/<absolute path>`, where the replay reads a
 *     recording's sources (the compiler records paths, not text).
 */

const TIMEOUT_MS = 300_000;

/** The trace-enabled nimsuggest: `CODETRACER_NIMSUGGEST`, the
 *  `codetracer.nimsuggestPath` setting, else `nimsuggest` on the PATH. */
function findNimsuggest(): string | undefined {
  const fromEnv = process.env.CODETRACER_NIMSUGGEST?.trim();
  if (fromEnv) {
    return fs.existsSync(fromEnv) ? fromEnv : undefined;
  }
  const configured = vscode.workspace.getConfiguration("codetracer").get<string>("nimsuggestPath")?.trim();
  if (configured) {
    return fs.existsSync(configured) ? configured : undefined;
  }
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    const candidate = path.join(dir, "nimsuggest");
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // not here
    }
  }
  return undefined;
}

/** `<file>-<action>` under `root`, and `-2`, `-3` … beside an earlier one. */
function freshFolder(root: string, source: string, action: NimTraceAction): string {
  const base = path.join(root, `${path.basename(source, path.extname(source))}-${action}`);
  let folder = base;
  for (let n = 2; fs.existsSync(folder) || fs.existsSync(`${folder}.nimcache`); n++) {
    folder = `${base}-${n}`;
  }
  return folder;
}

/** The Nim sources beside `source` (it included), copied to the recording's
 *  `files/` payload (`tracePayloadPath`). A file that cannot be read is left
 *  out: the replay then reads it from the path the trace records. Failing to
 *  write a copy into `folder`, which this extension just created, is an error
 *  and is thrown: swallowing it once hid that no source was bundled at all on
 *  Windows, where the payload path still held the drive (`files\C:\…`). */
export function bundleNimTraceSources(folder: string, source: string): void {
  const dir = path.dirname(path.resolve(source));
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name);
    if (!/\.nims?$/i.test(name)) {
      continue;
    }
    let text: Buffer;
    try {
      if (!fs.statSync(file).isFile()) {
        continue;
      }
      text = fs.readFileSync(file);
    } catch {
      // Gone or unreadable since the directory was listed: left out.
      continue;
    }
    const target = tracePayloadPath(folder, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  }
}

function moveFile(from: string, to: string): void {
  try {
    fs.renameSync(from, to);
  } catch {
    fs.copyFileSync(from, to);
    fs.rmSync(from, { force: true });
  }
}

/** Run nimsuggest on `request`: its output, once it answered or exited. */
function runNimsuggest(tool: string, file: string, cache: string, command: string): Promise<{ output: string; error?: string }> {
  return new Promise((resolve) => {
    let output = "";
    let settled = false;
    const child = cp.spawn(tool, ["--v3", "--stdin", `--nimcache:${cache}`, file], {
      cwd: path.dirname(file),
      stdio: ["pipe", "pipe", "pipe"],
    });
    const finish = (error?: string) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      try {
        child.kill("SIGTERM");
      } catch {
        // gone
      }
      resolve({ output, error });
    };
    const timer = setTimeout(
      () => finish(`the compiler did not finish within ${TIMEOUT_MS / 1000} s`),
      TIMEOUT_MS
    );
    const take = (chunk: Buffer) => {
      output += chunk.toString("utf-8");
      // The answer is in, and the recording (when there is one) is closed
      // before nimsuggest prints it.
      if (nimTrace.answered(output)) {
        finish();
      }
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    child.on("error", (e) => finish(`could not start ${tool}: ${e.message}`));
    child.on("exit", () => finish());
    child.stdin.on("error", () => {
      // nimsuggest closed its input: its exit settles the run
    });
    child.stdin.write(`${command}\nquit\n`);
  });
}

export type NimTraceOutcome =
  | { ok: true; folder: string; message: string }
  | { ok: false; message: string };

/**
 * Trace `action` at the caret of `editor` into a new recording folder under
 * `root`. Resolves with the folder, or why there is none.
 */
export async function traceNimAtCaret(
  root: string,
  editor: vscode.TextEditor,
  action: NimTraceAction
): Promise<NimTraceOutcome> {
  const file = editor.document.uri.fsPath;
  const caret = editor.selection.active;
  const started = nimTrace.begin(action, file, caret.line + 1, caret.character + 1, editor.document.getText());
  if (!started.ok) {
    return { ok: false, message: started.message };
  }
  const tool = findNimsuggest();
  if (!tool) {
    return {
      ok: false,
      message: nimTrace.fail(true, "nimsuggest is not available: no trace-enabled nimsuggest on the PATH (set CODETRACER_NIMSUGGEST)"),
    };
  }
  fs.mkdirSync(root, { recursive: true });
  const folder = freshFolder(root, file, action);
  const cache = `${folder}.nimcache`;
  fs.mkdirSync(folder, { recursive: true });
  try {
    const run = await runNimsuggest(tool, file, cache, started.command);
    if (run.error) {
      fs.rmSync(folder, { recursive: true, force: true });
      return { ok: false, message: nimTrace.fail(false, run.error) };
    }
    const settled = nimTrace.settle(run.output, (p) => fs.existsSync(p));
    if (!settled.tracePath) {
      fs.rmSync(folder, { recursive: true, force: true });
      return { ok: false, message: settled.message };
    }
    const target = path.join(folder, "trace.ct");
    if (path.resolve(settled.tracePath) !== target) {
      moveFile(settled.tracePath, target);
    }
    bundleNimTraceSources(folder, file);
    return { ok: true, folder, message: settled.message };
  } finally {
    fs.rmSync(cache, { recursive: true, force: true });
  }
}

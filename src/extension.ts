/// <reference path="../vscode.proposed.editorInsets.d.ts" />
import * as vscode from "vscode";
import {
  initPanels,
  disposePanels,
  disposeCommands,
  addTracepoint,
  addLoopPosition,
  openPanel,
  registerPanelCommands,
  registerPanelSerializers,
} from "./initPanels";
import * as sessionHost from "./sessionHost";
import { traceNimAtCaret } from "./nimTrace";
import { activePanels } from "./panelManager";
import {
  MarketingListener,
  makeVsCodeDispatcher,
  reconcileMarketingListener,
  DEFAULT_MARKETING_PORT,
} from "./marketing_listener";
import { CollabManager } from "./collabManager";
import type { CollabStateSnapshot } from "./collabClient";
import * as utils from "./utils";
import * as os from "os";
import * as fs from "fs";
import { access, readFile, readdir, stat } from "fs/promises";
import * as path from 'path';
import { readCtfsTrace } from "./ctfs";
import {
  DapVsCodeApi,
  newDapVsCodeApi,
  ctSourceLineJump,
  CtJumpBehaviour,
  LoadMode,
  getRecentTraces,
  getRecentTransactions,
  getTransactionTrace,
  getCurrentTrace,
  getFlowList,
  TraceInfo,
  TransactionInfo,
} from "./ct_vscode.js";

let extensionContext: vscode.ExtensionContext | undefined;
let collabManager: CollabManager | undefined;
let hostWired = false;
let flowInsetPath: string | undefined;
const flowInsets = new Map<number, vscode.WebviewEditorInset>();
let ctStarted = false;
let adapterFactoryDisposable: vscode.Disposable | undefined;
let pendingLaunchPanels = false;
let panelsInitialized = false;
/** Sessions of type `codetracer-debug` that VS Code currently hosts. */
const liveCtSessions = new Map<string, vscode.DebugSession>();
/** In-flight `startDebugging` calls for CodeTracer, including Trace Macro. */
let pendingCtStarts = 0;
/** Incremented when the user stops CodeTracer so a start that finishes later does not revive it. */
let ctStopGeneration = 0;
let marketingListenerDisposable: vscode.Disposable | undefined;

// CtEventKind values are defined in codetracer's src/common/ct_event.nim.
// IMPORTANT: Keep these in sync with the Nim enum. CtUpdateExpansion (64) and
// CtUpdateExpansionResponse (65) were added after this file was originally written,
// shifting InternalLastCompleteMove from 64 to 66.
const enum CtEventKind {
  CtCompleteMove = 8,
  CtLoadFlow = 56,
  CtUpdatedFlow = 57,
  InternalLastCompleteMove = 66,
}

const FLOW_DECORATION_MAX_VALUES_PER_LINE = 10;
const FLOW_DECORATION_MAX_TEXT_LENGTH = 180;

type FlowLineValue = sessionHost.FlowLine;
type FlowLoopSlider = sessionHost.FlowLoop;

let flowDecorationType: vscode.TextEditorDecorationType | undefined;
const flowLineValuesByPath = new Map<string, FlowLineValue[]>();
const flowLoopSlidersByPath = new Map<string, FlowLoopSlider[]>();

interface TraceMetadata {
  workdir?: string;
  program?: string;
  args?: string[];
}

function ensureFlowDecorationType(): vscode.TextEditorDecorationType {
  if (!flowDecorationType) {
    flowDecorationType = vscode.window.createTextEditorDecorationType({
      after: {
        margin: "0 0 0 1rem",
        color: new vscode.ThemeColor("editorCodeLens.foreground"),
        fontStyle: "italic",
        backgroundColor: "rgba(128, 128, 128, 0.25)",
      },
    });
  }
  return flowDecorationType;
}

function normalizeFlowPath(rawPath?: string): string | undefined {
  if (!rawPath) {
    return undefined;
  }
  if (rawPath.startsWith("file://")) {
    return vscode.Uri.parse(rawPath).fsPath;
  }
  return path.normalize(rawPath);
}

function sanitizeDecorationText(text: string): string {
  const trimmed = text.replace(/\s+/g, " ").trim();
  if (trimmed.length <= FLOW_DECORATION_MAX_TEXT_LENGTH) {
    return trimmed;
  }
  return `${trimmed.slice(0, FLOW_DECORATION_MAX_TEXT_LENGTH - 3)}...`;
}

function applyFlowDecorationsForEditor(editor: vscode.TextEditor | undefined): void {
  if (!editor) {
    return;
  }

  const pathKey = normalizeFlowPath(editor.document.uri.fsPath);
  if (!pathKey) {
    return;
  }

  const lineValues = flowLineValuesByPath.get(pathKey);
  const decorationType = ensureFlowDecorationType();
  if (!lineValues || lineValues.length === 0) {
    editor.setDecorations(decorationType, []);
    return;
  }

  const lineCount = editor.document.lineCount;
  const decorations: vscode.DecorationOptions[] = [];
  for (const entry of lineValues) {
    const lineIndex = entry.line - 1; // Flow uses 1-based line numbers.
    if (lineIndex < 0 || lineIndex >= lineCount) {
      continue;
    }
    const text = sanitizeDecorationText(entry.text);
    if (!text) {
      continue;
    }
    const lineEnd = editor.document.lineAt(lineIndex).range.end;
    decorations.push({
      range: new vscode.Range(lineEnd, lineEnd),
      renderOptions: {
        after: {
          contentText: `  ${text}`,
        },
      },
    });
  }

  editor.setDecorations(decorationType, decorations);
}

function clearFlowDecorations(editor?: vscode.TextEditor): void {
  if (!flowDecorationType) {
    flowLineValuesByPath.clear();
    flowLoopSlidersByPath.clear();
    return;
  }
  if (editor) {
    editor.setDecorations(flowDecorationType, []);
  } else {
    for (const visibleEditor of vscode.window.visibleTextEditors) {
      visibleEditor.setDecorations(flowDecorationType, []);
    }
  }
  flowLineValuesByPath.clear();
  flowLoopSlidersByPath.clear();
}

function clearFlowInset(): void {
  for (const [, inset] of flowInsets) {
    inset.dispose();
  }
  flowInsets.clear();
  flowInsetPath = undefined;
}

function syncFlowInsetForEditor(
  context: vscode.ExtensionContext,
  editor: vscode.TextEditor | undefined
): void {
  if (!editor) {
    clearFlowInset();
    return;
  }

  const pathKey = normalizeFlowPath(editor.document.uri.fsPath);
  if (!pathKey) {
    clearFlowInset();
    return;
  }

  if (flowInsetPath && flowInsetPath !== pathKey) {
    clearFlowInset();
  }

  const sliders = flowLoopSlidersByPath.get(pathKey);
  if (!Array.isArray(sliders) || sliders.length === 0) {
    if (flowInsetPath === pathKey) {
      clearFlowInset();
    }
    return;
  }

  // Pin inset to the active loop line from shared loop metadata.
  const targetSlider = sliders.find((slider) => slider.locationInside) ?? sliders[0];
  const line = Math.max(0, targetSlider.line);
  const targetLine = Math.max(0, line - 1);

  if (flowInsets.has(line) && flowInsetPath === pathKey) {
    return;
  }

  clearFlowInset();
  const inset = addLoopPosition(context, editor, targetLine);
  flowInsets.set(line, inset);
  flowInsetPath = pathKey;
}

/**
 * Draw the flow the host's session holds (`FlowVM`, fed by the stop loader):
 * values after each line, and the loop control in an inset on the loop the
 * debugger is in. Shared-DOM-Front-Ends D9: fed from the host's ViewModels,
 * never computed here.
 */
function registerHostFlowDecorations(context: vscode.ExtensionContext): void {
  sessionHost.onFlowLines((filePath, lines, loops) => {
    flowLineValuesByPath.clear();
    flowLoopSlidersByPath.clear();
    const pathKey = normalizeFlowPath(filePath);
    if (pathKey) {
      if (lines.length > 0) {
        flowLineValuesByPath.set(pathKey, lines.slice(0, 1000));
      }
      if (loops.length > 0) {
        flowLoopSlidersByPath.set(pathKey, loops);
      }
    }
    for (const editor of vscode.window.visibleTextEditors) {
      applyFlowDecorationsForEditor(editor);
    }
    syncFlowInsetForEditor(context, vscode.window.activeTextEditor);
  });
}

/**
 * The expression an editor gesture names: the selected text when there is a
 * selection, otherwise the word under the cursor; `""` when neither has text.
 * Shared by "Add to Scratchpad" and "Show Value Origin".
 */
function editorExpression(editor: vscode.TextEditor): string {
  const selection = editor.selection;
  let expression = "";
  if (!selection.isEmpty) {
    expression = editor.document.getText(selection).trim();
  }
  if (expression.length === 0) {
    const wordRange = editor.document.getWordRangeAtPosition(selection.active);
    if (wordRange) {
      expression = editor.document.getText(wordRange).trim();
    }
  }
  return expression;
}

/**
 * Resolve the expression to query for "Show Value Origin" from the active
 * editor. Uses `editorExpression`, as `ct-vscode.addToScratchpad` does:
 *
 *   1. If the user has a non-empty selection, use the selected text verbatim
 *      (this is the path the `editor/context` menu entry takes when the
 *      `editorHasSelection` clause matches).
 *   2. Otherwise fall back to the word range under the cursor — the same
 *      thing VS Code's "F2 to rename" / "Ctrl+click" features use, so the
 *      gesture matches user expectation.
 *   3. If neither resolves, return `undefined` so the caller can decide
 *      whether to bail or forward an empty payload (the side-panel itself
 *      will then prompt for an expression).
 */
function resolveValueOriginExpression(
  editor: vscode.TextEditor | undefined
): { expression: string; location: { path: string; line: number; column: number } } | undefined {
  if (!editor) {
    return undefined;
  }

  const selection = editor.selection;
  const expression = editorExpression(editor);
  if (expression.length === 0) {
    return undefined;
  }

  // Use 1-based line numbers to match the convention used everywhere in the
  // CodeTracer DAP protocol (see `ctSourceLineJump`'s `selection.active.line + 1`).
  return {
    expression,
    location: {
      path: editor.document.uri.fsPath,
      line: selection.active.line + 1,
      column: selection.active.character + 1,
    },
  };
}

function inferValueOriginExpressionFromLine(
  editor: vscode.TextEditor | undefined
): { expression: string; location: { path: string; line: number; column: number } } | undefined {
  if (!editor) {
    return undefined;
  }

  const lines = editor.document.getText().split(/\r?\n/);
  const patterns: RegExp[] = [
    /\bprint\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)/,
    /\bconsole\.log\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)/,
    /\bputs\s+([A-Za-z_][A-Za-z0-9_]*)\b/,
    /\bprintln!\s*\([^)]*,\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)/,
    /\bprintf\s*\([^)]*,\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)/,
  ];

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const line = lines[lineIndex];
    for (const pattern of patterns) {
      const match = line.match(pattern);
      const expression = match?.[1]?.trim();
      if (expression) {
        const column = line.indexOf(expression) + 1;
        return {
          expression,
          location: {
            path: editor.document.uri.fsPath,
            line: lineIndex + 1,
            column: column > 0 ? column : 1,
          },
        };
      }
    }
  }

  return undefined;
}

function shouldUseInferredOriginExpression(
  editor: vscode.TextEditor | undefined,
  resolved: { expression: string; location: { path: string; line: number; column: number } } | undefined
): boolean {
  if (!editor || !resolved) {
    return true;
  }
  if (!editor.selection.isEmpty) {
    return false;
  }
  const line = editor.document.lineAt(editor.selection.active.line).text.trim();
  return line.startsWith("//") || line.startsWith("#") || line.length === 0;
}

type ValueOriginResolvedExpression = {
  expression: string;
  location: { path: string; line: number; column: number };
};

function isResolvedValueOriginExpression(value: unknown): value is ValueOriginResolvedExpression {
  const candidate = value as ValueOriginResolvedExpression;
  return (
    typeof candidate?.expression === "string" &&
    candidate.expression.length > 0 &&
    typeof candidate.location?.path === "string" &&
    typeof candidate.location?.line === "number" &&
    typeof candidate.location?.column === "number"
  );
}

function valueOriginHoverProvider(): vscode.HoverProvider {
  return {
    provideHover(document, position) {
      const range = document.getWordRangeAtPosition(position, /[A-Za-z_][A-Za-z0-9_]*/);
      if (!range) {
        return undefined;
      }
      const expression = document.getText(range).trim();
      if (!expression) {
        return undefined;
      }
      const payload: ValueOriginResolvedExpression = {
        expression,
        location: {
          path: document.uri.fsPath,
          line: position.line + 1,
          column: position.character + 1,
        },
      };
      const args = encodeURIComponent(JSON.stringify([payload]));
      const contents = new vscode.MarkdownString(`[↑ origin](command:ct-vscode.showValueOrigin?${args})`);
      contents.isTrusted = { enabledCommands: ["ct-vscode.showValueOrigin"] };
      return new vscode.Hover(contents, range);
    },
  };
}

/**
 * Handler for `ct-vscode.showValueOrigin` (M6, spec §8.2).
 *
 * Resolves the variable/expression from the active editor, then forwards
 * the request into every embedded CodeTracer panel via the existing
 * `panel.webview.postMessage(...)` bridge. The embedded `StateVM` listens
 * for `command: "showValueOrigin"` and dispatches the actual
 * `ct/originChain` DAP request itself — the extension intentionally does
 * not own that DAP round-trip (no logic duplication between host and
 * embedded panels).
 *
 * Returns the number of panels the message was delivered to, so the test
 * suite can assert the forwarding actually fired even when the embedded
 * panels haven't fully mounted yet.
 */
async function showValueOriginHandler(explicit?: unknown): Promise<number> {
  const editor = vscode.window.activeTextEditor;
  let resolved = isResolvedValueOriginExpression(explicit)
    ? explicit
    : resolveValueOriginExpression(editor);
  if (shouldUseInferredOriginExpression(editor, resolved)) {
    resolved = inferValueOriginExpressionFromLine(editor) ?? resolved;
  }
  // The host's session asks for the chain (`StateVM.onShowOrigin`) and the
  // State pane shows it: the extension draws nothing of its own (spec §8.2).
  const expression = resolved?.expression ?? "";
  if (!sessionHost.showValueOrigin(expression)) {
    console.warn(
      "[CodeTracer] ct-vscode.showValueOrigin: no expression, or no CodeTracer " +
      "debug session to ask. Start a CodeTracer debug session first."
    );
    return 0;
  }
  const context = extensionContext;
  if (context) {
    openPanel(context, "state");
  }
  return 1;
}

/// Candidate file names for an executable, accounting for the Windows `.exe`
/// suffix. The bare name is tried first so POSIX layouts keep working.
function executableCandidates(binaryName: string): string[] {
  if (process.platform === 'win32') {
    // On Windows, prefer the `.exe` variant but also accept extension-less
    // files (some toolchains ship wrapper scripts without an extension).
    return [`${binaryName}.exe`, binaryName];
  }
  return [binaryName];
}

/// Locate a binary by name in the system PATH.
/// Returns the absolute path if found, or undefined otherwise.
///
/// This is implemented purely with `fs` lookups (no shell-out) so it works
/// identically on Windows, macOS and Linux. The Nix dev shell / direnv
/// environment and the Windows `env.ps1` both place the CodeTracer binaries
/// on PATH, so a PATH scan is sufficient.
function findInPath(binaryName: string): string | undefined {
  const pathVar = process.env.PATH ?? '';
  const segments = pathVar.split(path.delimiter).filter(Boolean);
  const names = executableCandidates(binaryName);
  for (const segment of segments) {
    for (const name of names) {
      const candidate = path.join(segment, name);
      try {
        const st = fs.statSync(candidate);
        if (st.isFile()) {
          return candidate;
        }
      } catch {
        // not here; keep scanning
      }
    }
  }
  return undefined;
}

/// Names of the DAP replay server binary, newest first.
///
/// The replay backend was historically called `db-backend`; the Phase 4
/// naming alignment in the codetracer repo renamed the on-disk binary to
/// `replay-server` (see codetracer/src/db-backend/Cargo.toml and
/// src/common/paths.nim `dbBackendExe`). We accept both so the extension
/// works against old and new CodeTracer builds.
const DAP_SERVER_BINARY_NAMES = ['replay-server', 'db-backend'] as const;

/// Locate the directory containing the CodeTracer backend binaries
/// (`replay-server`, `ct`, …).
function getBackendBinPath(context: vscode.ExtensionContext): string {
  // If runnablePath is set (e.g. /path/to/codetracer/src/build-debug/bin/ct),
  // derive the backend bin directory from it — the replay server lives in the
  // same dir.
  const cfg = vscode.workspace.getConfiguration('codetracer');
  const runnablePath = cfg.get<string>('runnablePath')?.trim();
  if (runnablePath) {
    return path.dirname(runnablePath);
  }
  // Try to find the replay server or ct in PATH (set up by direnv / nix dev
  // shells on POSIX, or env.ps1 on Windows).
  for (const name of DAP_SERVER_BINARY_NAMES) {
    const inPath = findInPath(name);
    if (inPath) {
      return path.dirname(inPath);
    }
  }
  const ctInPath = findInPath('ct');
  if (ctInPath) {
    return path.dirname(ctInPath);
  }
  // Fallback: the replay backend `just build` puts beside the extension.
  return path.join(context.extensionPath, 'backend');
}

/// Resolve the absolute path to the DAP replay server executable.
///
/// Looks inside the backend bin directory for `replay-server` (current) or
/// `db-backend` (legacy), trying the platform-specific executable suffixes.
/// Falls back to a `replay-server` path in the bin directory so the
/// DebugAdapterExecutable still produces a meaningful spawn error if the
/// binary is genuinely missing.
function resolveDapServerPath(context: vscode.ExtensionContext): string {
  const binDir = getBackendBinPath(context);
  for (const name of DAP_SERVER_BINARY_NAMES) {
    for (const candidateName of executableCandidates(name)) {
      const candidate = path.join(binDir, candidateName);
      try {
        if (fs.statSync(candidate).isFile()) {
          return candidate;
        }
      } catch {
        // keep looking
      }
    }
    // A `.js` stand-in is started with Node (see createDebugAdapterDescriptor).
    // Native binaries above still win when a real backend is installed.
    const jsCandidate = path.join(binDir, `${name}.js`);
    try {
      if (fs.statSync(jsCandidate).isFile()) {
        return jsCandidate;
      }
    } catch {
      // keep looking
    }
  }
  // Also consult PATH directly — getBackendBinPath may have fallen back to the
  // bundled layout while the binary actually lives elsewhere on PATH.
  for (const name of DAP_SERVER_BINARY_NAMES) {
    const inPath = findInPath(name);
    if (inPath) {
      return inPath;
    }
  }
  // Last resort: a (possibly non-existent) path so the spawn error is clear.
  const fallbackName = process.platform === 'win32'
    ? `${DAP_SERVER_BINARY_NAMES[0]}.exe`
    : DAP_SERVER_BINARY_NAMES[0];
  return path.join(binDir, fallbackName);
}

function makeEnvWithBackend(context: vscode.ExtensionContext): NodeJS.ProcessEnv {
  const backendBin = getBackendBinPath(context);
  const rrEnv = resolveRrEnvironment();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...rrEnv,
    PATH: `${backendBin}${path.delimiter}${process.env.PATH ?? ''}`,
  };

  // Prepend the backend bin dir using the platform PATH delimiter so the
  // replay server can locate its sibling binaries (recorders, rr, ...).
  if (process.platform === 'darwin') {
    env.DYLD_LIBRARY_PATH = `${backendBin}${path.delimiter}${process.env.DYLD_LIBRARY_PATH ?? ''}`;
  } else if (process.platform !== 'win32') {
    env.LD_LIBRARY_PATH = `${backendBin}${path.delimiter}${process.env.LD_LIBRARY_PATH ?? ''}`;
  }
  return env;
}

function normalizeEnv(env: NodeJS.ProcessEnv): { [key: string]: string } {
  const out: { [key: string]: string } = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}

// `findExecutableInPath` was a near-duplicate of `findInPath` that used an
// `X_OK` access check; that check is unreliable for Windows `.exe` files, so
// callers now use `findInPath`, which scans PATH with the correct
// platform-specific executable suffixes.

function resolveRrEnvironment(): NodeJS.ProcessEnv {
  const cfg = vscode.workspace.getConfiguration('codetracer');
  const rrWorkerPath = cfg.get<string>('rrWorkerPath')?.trim() ?? "";
  const rrExePath = cfg.get<string>('rrExePath')?.trim() ?? "";
  const env: NodeJS.ProcessEnv = {};

  if (rrWorkerPath) {
    const rrSupportDir = path.dirname(rrWorkerPath);
    if (!process.env.CT_RR_SUPPORT_BINARIES_PATH) {
      env.CT_RR_SUPPORT_BINARIES_PATH = rrSupportDir;
    }
    if (!rrExePath) {
      const siblingRr = path.join(rrSupportDir, "rr");
      try {
        fs.accessSync(siblingRr, fs.constants.X_OK);
        env.CT_RR_EXE = siblingRr;
      } catch {
        // ignore; will fall back to PATH
      }
    }
  }

  if (rrExePath) {
    env.CT_RR_EXE = rrExePath;
  }

  return env;
}

function hasNargoToml(dirPath: string): boolean {
  return fs.existsSync(path.join(dirPath, "Nargo.toml"));
}

function findNargoRoot(startDir: string, stopDir?: string): string | undefined {
  let current = path.resolve(startDir);
  const stop = stopDir ? path.resolve(stopDir) : undefined;
  while (true) {
    if (hasNargoToml(current)) {
      return current;
    }
    if (stop && current === stop) {
      return undefined;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
}

function findRubyProjectRoot(startDir: string, stopDir?: string): string | undefined {
  let current = path.resolve(startDir);
  const stop = stopDir ? path.resolve(stopDir) : undefined;
  while (true) {
    if (fs.existsSync(path.join(current, "Gemfile"))) {
      return current;
    }
    if (fs.existsSync(path.join(current, "Rakefile"))) {
      return current;
    }
    if (fs.existsSync(path.join(current, "config.ru"))) {
      return current;
    }
    const gemspecs = fs.readdirSync(current).filter((entry: string) => entry.endsWith(".gemspec"));
    if (gemspecs.length > 0) {
      return current;
    }
    if (stop && current === stop) {
      return undefined;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
}

function isRubySourceFile(filePath: string): boolean {
  if (!fs.existsSync(filePath)) {
    return false;
  }
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      return false;
    }
  } catch {
    return false;
  }

  if (filePath.endsWith(".rb")) {
    return true;
  }

  try {
    const content = fs.readFileSync(filePath, "utf8");
    const firstLine = content.split(/\r?\n/, 1)[0] ?? "";
    return firstLine.includes("ruby");
  } catch {
    return false;
  }
}

function isRrSourceFile(filePath: string, languageId: string): boolean {
  if (["c", "cpp", "rust", "nim"].includes(languageId)) {
    return true;
  }
  const ext = path.extname(filePath).toLowerCase();
  return [".c", ".cc", ".cpp", ".cxx", ".rs", ".nim"].includes(ext);
}

/**
 * Detect BEAM-language source files (Elixir + Erlang) for the
 * codetracer-beam-recorder dispatch path. Used by the future "Record current
 * file" command on .ex/.exs/.erl/.hrl files; M15 introduces only the
 * predicate so language detection is consistent with package.json's
 * debuggers.languages registration. Source-of-truth for the recorder pipeline
 * (Mix vs. raw erlc compilation) lives in
 * codetracer-beam-recorder/scripts/prepare-beam-fixtures.sh.
 */
function isBeamSourceFile(filePath: string, languageId: string): boolean {
  if (["elixir", "erlang"].includes(languageId)) {
    return true;
  }
  const ext = path.extname(filePath).toLowerCase();
  return [".ex", ".exs", ".erl", ".hrl"].includes(ext);
}

/**
 * Detect script/file-based languages whose recorders expect the source file
 * path rather than a project directory.  These extensions map to language
 * entries in ct's LANGS table (language_detection.nim) but have no matching
 * detectFolderLang heuristic, so passing a workspace root would result in
 * LangUnknown and a "no trace folder" failure.
 */
function isScriptSourceFile(filePath: string, languageId: string): boolean {
  if (["python", "javascript", "typescript", "shellscript", "php"].includes(languageId)) {
    return true;
  }
  const ext = path.extname(filePath).toLowerCase();
  return [".py", ".js", ".mjs", ".ts", ".sh", ".bash", ".zsh", ".php"].includes(ext);
}

function isRrTraceFolder(traceFolder: string): boolean {
  return fs.existsSync(path.join(traceFolder, "rr"));
}

function findRubyEntryPoint(startDir: string, stopDir: string | undefined, fallbackFile: string): string {
  const root = findRubyProjectRoot(startDir, stopDir) ?? startDir;
  const projectName = path.basename(root);
  const candidates = [
    path.join(root, "bin", "rails"),
    path.join(root, "config.ru"),
    path.join(root, "bin", projectName),
    path.join(root, "main.rb"),
    path.join(root, "app.rb"),
    path.join(root, "lib", `${projectName}.rb`),
  ];

  // Prefer conventional Ruby entrypoints that point to Ruby source.
  for (const candidate of candidates) {
    if (isRubySourceFile(candidate)) {
      return candidate;
    }
  }

  return isRubySourceFile(fallbackFile) ? fallbackFile : fallbackFile;
}

async function runCurrent(codetracerExe: string, isNixOS: boolean): Promise<string | undefined> {
  const trace: TraceInfo | undefined = await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: "Preparing trace file...",
      cancellable: false,
    },
    async () => {
      if (vscode.window.activeTextEditor) {
        const editor = vscode.window.activeTextEditor;
        const filePath = editor.document.uri.fsPath;
        const isNoirFile = editor.document.languageId === "noir" || filePath.endsWith(".nr");
        const isRubyFile = editor.document.languageId === "ruby" || filePath.endsWith(".rb");
        const isRrFile = isRrSourceFile(filePath, editor.document.languageId);
        // BEAM (Elixir/Erlang) source files use the full file path so the
        // recorder can locate the surrounding Mix/rebar3 project. Detection
        // matches the languages registered in package.json.debuggers.languages.
        const isBeamFile = isBeamSourceFile(filePath, editor.document.languageId);
        // Script/file-based languages pass the source file path directly to
        // `ct record` because detectFolderLang does not detect them from a
        // workspace directory. Python: `ct record <script.py>`.
        // JavaScript/TypeScript and shell scripts follow the same pattern.
        const isScriptFile = isScriptSourceFile(filePath, editor.document.languageId);
        const workspaceFolder = vscode.workspace.getWorkspaceFolder(editor.document.uri);
        const workspaceRoot = workspaceFolder?.uri.fsPath;

        const loggedGetCurrentTrace = async (workDir: string): Promise<TraceInfo | undefined> => {
          console.log('[CodeTracer] running ct record: exe =', codetracerExe, 'workDir =', workDir);
          const result = await getCurrentTrace(codetracerExe, workDir, isNixOS);
          console.log('[CodeTracer] ct record result:', result);
          return result;
        };

        if (isRubyFile) {
          const startDir = path.dirname(filePath);
          const entryPoint = findRubyEntryPoint(startDir, workspaceRoot, filePath);
          return await loggedGetCurrentTrace(entryPoint);
        }

        if (!isNoirFile) {
          if (isRrFile) {
            // RR-based recordings need the full source file path.
            return await loggedGetCurrentTrace(filePath);
          }
          if (isBeamFile) {
            // BEAM materialized recordings (Elixir/Erlang) need the file
            // path so prepare-beam-fixtures.sh / Mix can locate the project.
            return await loggedGetCurrentTrace(filePath);
          }
          if (isScriptFile) {
            // Script languages (Python, JS/TS, shell) are detected by file
            // extension; ct record expects the script path, not a workspace dir.
            return await loggedGetCurrentTrace(filePath);
          }
          const rootPath = workspaceRoot ?? vscode.workspace.workspaceFolders?.[0].uri.fsPath;
          if (rootPath) {
            return await loggedGetCurrentTrace(rootPath);
          }
          vscode.window.showErrorMessage("No workspace found for the active file.");
          return;
        }

        const startDir = path.dirname(filePath);

        if (hasNargoToml(startDir)) {
          return await loggedGetCurrentTrace(startDir);
        }

        const action = await vscode.window.showWarningMessage(
          "No Nargo.toml found in the current file's folder. Search parent folders?",
          "Search Upwards", "Cancel"
        );
        if (action !== "Search Upwards") {
          vscode.window.showInformationMessage("Select a Noir file and try again.");
          return;
        }

        const nargoRoot = findNargoRoot(startDir, workspaceRoot);
        if (!nargoRoot) {
          vscode.window.showErrorMessage("No Nargo.toml found in parent folders.");
          return;
        }

        return await loggedGetCurrentTrace(nargoRoot);
      }
      else {
        vscode.window.showErrorMessage("No active text editor!");
      }
    }
  );

  if (trace !== undefined && !trace.outputFolder) {
    vscode.window.showErrorMessage(
      'CodeTracer: recording failed — no trace folder was returned. ' +
      'Open Help → Toggle Developer Tools and check the Console tab for details.'
    );
    return undefined;
  }
  return trace?.outputFolder;
}

async function recordTraceForWorkdir(
  codetracerExe: string,
  workDir: string,
  isNixOS: boolean,
  progressTitle: string
): Promise<TraceInfo | undefined> {
  return await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: progressTitle,
      cancellable: false,
    },
    async () => {
      return await getCurrentTrace(codetracerExe, workDir, isNixOS);
    }
  );
}

async function initPanelsIfNeeded(context: vscode.ExtensionContext): Promise<void> {
  if (panelsInitialized) {
    return;
  }
  // Mark initialised up-front so a second debug-session start while the
  // sequential panel creation is still in flight does not create panels twice.
  panelsInitialized = true;
  await initPanels(context);
}

async function loadFlow() {

}

function resolveTraceFileCopyPath(traceFolder: string, originalPath: string): string {
  const filesRoot = path.join(traceFolder, "files");
  if (path.isAbsolute(originalPath)) {
    const strippedRoot = path.relative(path.parse(originalPath).root, originalPath);
    return path.join(filesRoot, strippedRoot);
  }
  return path.join(filesRoot, originalPath);
}

async function readTraceMetadata(traceFolder: string): Promise<TraceMetadata | undefined> {
  // Trace metadata format: https://github.com/metacraft-labs/CodeTracer/blob/main/libs/runtime_tracing/docs/trace_json_spec.md
  const metadataPath = path.join(traceFolder, "trace_metadata.json");
  try {
    const raw = await readFile(metadataPath, "utf8");
    const parsed = JSON.parse(raw) as TraceMetadata;
    return parsed ?? undefined;
  } catch {
    return undefined;
  }
}

async function readTracePaths(traceFolder: string): Promise<string[]> {
  // Trace paths format: https://github.com/metacraft-labs/CodeTracer/blob/main/libs/runtime_tracing/docs/trace_json_spec.md
  for (const filename of ["trace_paths.json", "paths.json"]) {
    const pathsFile = path.join(traceFolder, filename);
    try {
      const raw = await readFile(pathsFile, "utf8");
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.filter((entry) => typeof entry === "string");
      }
    } catch {
      // try next filename
    }
  }
  return [];
}

/**
 * Heuristic: does a path look like recorder runtime/stdlib source rather
 * than user code? Recorders intern stdlib files (e.g. the Ruby/Python
 * standard library, language runtime) alongside the user's program. When
 * picking a file to surface in the editor we prefer the user's own code.
 */
function looksLikeRuntimeSource(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/").toLowerCase();
  return (
    normalized.includes("/lib/ruby/") ||
    normalized.includes("/site-packages/") ||
    normalized.includes("/lib/python") ||
    normalized.includes("/gems/") ||
    /\/nix\/store\//.test(normalized) ||
    normalized.includes("/runtime/")
  );
}

async function findFirstTraceSourceFile(traceFolder: string): Promise<string | undefined> {
  // Prefer explicit program paths, then trace paths, then any bundled file copy.
  const candidates: string[] = [];

  // Current CTFS-only recorders carry the program in the `.ct`
  // container's binary `meta.dat` and the source file list in its
  // `paths.dat` interning table; the legacy JSON sidecars
  // (trace_metadata.json / trace_paths.json) are no longer written.
  // Read the container first and surface the user's program, then any
  // remaining (non-runtime) source paths it references.
  const ctfsTrace = readCtfsTrace(traceFolder);
  if (ctfsTrace) {
    const ctfsMeta = ctfsTrace.meta;
    if (ctfsMeta.program) {
      const programPath = ctfsMeta.workdir && !path.isAbsolute(ctfsMeta.program)
        ? path.join(ctfsMeta.workdir, ctfsMeta.program)
        : ctfsMeta.program;
      candidates.push(programPath);
    }
    const userPaths = ctfsTrace.paths.filter((p) => !looksLikeRuntimeSource(p));
    const runtimePaths = ctfsTrace.paths.filter((p) => looksLikeRuntimeSource(p));
    candidates.push(...userPaths, ...runtimePaths);
  }

  // Legacy JSON-sidecar traces (trace_metadata.json / trace_paths.json).
  const metadata = await readTraceMetadata(traceFolder);
  if (metadata?.program) {
    const programPath = metadata.workdir && !path.isAbsolute(metadata.program)
      ? path.join(metadata.workdir, metadata.program)
      : metadata.program;
    candidates.push(programPath);
  }

  const tracePaths = await readTracePaths(traceFolder);
  candidates.push(...tracePaths);

  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (!candidate || seen.has(candidate)) {
      continue;
    }
    seen.add(candidate);
    const diskCandidates = path.isAbsolute(candidate)
      ? [candidate]
      : [candidate, `/${candidate}`];
    for (const diskPath of diskCandidates) {
      try {
        const stat = fs.statSync(diskPath);
        if (stat.isFile()) {
          return diskPath;
        }
      } catch {
        // ignore missing files on disk
      }
    }

    const traceCopy = resolveTraceFileCopyPath(traceFolder, candidate);
    try {
      const stat = fs.statSync(traceCopy);
      if (stat.isFile()) {
        return traceCopy;
      }
    } catch {
      // ignore missing trace copies
    }
  }

  // Fall back to any file in the trace bundle if no direct path resolves.
  const filesRoot = path.join(traceFolder, "files");
  const pending: string[] = [filesRoot];
  let visited = 0;
  while (pending.length > 0 && visited < 5000) {
    const current = pending.shift();
    if (!current) {
      continue;
    }
    visited += 1;
    try {
      const entries = await readdir(current, { withFileTypes: true });
      for (const entry of entries) {
        const entryPath = path.join(current, entry.name);
        if (entry.isFile()) {
          // Prefer the real on-disk source file when it exists so the tab URI
          // matches what replay-server reports in stackTrace (avoiding duplicate tabs).
          const relFromFiles = path.relative(filesRoot, entryPath);
          const onDisk = `/${relFromFiles.replace(/^\/+/, "")}`;
          try {
            if (fs.statSync(onDisk).isFile()) {
              return onDisk;
            }
          } catch {
            // fall back to bundled trace copy
          }
          return entryPath;
        }
        if (entry.isDirectory()) {
          pending.push(entryPath);
        }
      }
    } catch {
      // ignore unreadable directories
    }
  }

  return undefined;
}

async function openTraceSourceFile(traceFolder: string): Promise<boolean> {
  // Ensure "Load recent trace" brings up a source file even if no editor is open.
  const candidate = await findFirstTraceSourceFile(traceFolder);
  if (!candidate) {
    return false;
  }
  try {
    const document = await vscode.workspace.openTextDocument(candidate);
    await vscode.window.showTextDocument(document, { preview: true });
    return true;
  } catch {
    return false;
  }
}

function getRecentTracesFromFilesystem(): TraceInfo[] {
  try {
    const storeDir = path.join(os.homedir(), '.local', 'share', 'codetracer');
    return fs.readdirSync(storeDir, { withFileTypes: true })
      .filter(e => e.isDirectory())
      .map(e => {
        const p = path.join(storeDir, e.name);
        let mtime = 0;
        try { mtime = fs.statSync(p).mtimeMs; } catch {}
        return { outputFolder: p, program: e.name, mtime };
      })
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, 10);
  } catch {
    return [];
  }
}

async function pickTraceFolder(codetracerExe: string, isNixOS: boolean): Promise<string | undefined> {
  let recentTraces: TraceInfo[] | undefined = await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: "Loading recent traces...",
      cancellable: false,
    },
    async () => {
      return await getRecentTraces(codetracerExe, isNixOS);
    }
  );
  // TypeScript-side fallback: scan the codetracer store directory directly
  // if the Nim layer returned nothing (e.g. DB migration cleared the index
  // or the require() calls inside the Nim emit block failed in this host).
  if (!recentTraces || recentTraces.length === 0) {
    recentTraces = getRecentTracesFromFilesystem();
  }
  if (!recentTraces || recentTraces.length === 0) {
    vscode.window.showWarningMessage("No recent trace folders found.");
    return;
  }

  const options = recentTraces
    .filter(trace => fs.existsSync(trace.outputFolder))
    .map(trace => {
      const folderName = trace.program;
      return {
        label: folderName,
        description: trace.outputFolder,
        fullPath: trace.outputFolder
      };
    });

  const picked = await vscode.window.showQuickPick(options, {
    placeHolder: "Select a trace folder to use",
    canPickMany: false
  });

  return picked?.fullPath;
}

async function pickTxFolder(codetracerExe: string, isNixOS: boolean): Promise<string | undefined> {
  const recentTransactions: TransactionInfo[] | undefined = await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: "Loading recent transactions...",
      cancellable: false,
    },
    async () => {
      return await getRecentTransactions(codetracerExe, isNixOS);
    }
  );

  if (!recentTransactions || recentTransactions.length === 0) {
    vscode.window.showWarningMessage("No recent transactions found.");
    return;
  }

  const options = recentTransactions
    .map(trace => {
      const folderName = trace.toAddress;
      return {
        label: folderName,
        description: trace.toAddress,
        txHash: trace.txHash
      };
    });

  const picked = await vscode.window.showQuickPick(options, {
    placeHolder: "Select a transaction to use",
    canPickMany: false
  });

  if (picked) {
    let trace: TraceInfo | undefined = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: "Loading trace for transaction...",
        cancellable: false,
      },
      async () => {
        return await getTransactionTrace(codetracerExe, picked.txHash, isNixOS);
      }
    );
    return trace?.outputFolder;
  }

  return undefined;
}

/**
 * Session-owned UI: panels, flow decorations, and the `codetracer:active`
 * context. The adapter factory and panel commands stay registered.
 */
function endCtSessionUi(): void {
  ctStarted = false;
  pendingLaunchPanels = false;
  disposePanels();
  panelsInitialized = false;
  clearFlowDecorations();
  clearFlowInset();
  vscode.commands.executeCommand('setContext', 'codetracer:active', false);
}

function ctSessionsBusy(): boolean {
  // pendingLaunchPanels covers a launch that has resolved configuration but
  // whose onDidStartDebugSession has not run yet, so a sibling session ending
  // in that window does not tear the extension down.
  return liveCtSessions.size > 0 || pendingCtStarts > 0 || pendingLaunchPanels;
}

/**
 * A toggle stops CodeTracer only when a session is actually running or a
 * startDebugging call is still in flight. `pendingLaunchPanels` is not
 * enough: a launch cancelled after resolveDebugConfiguration (for example a
 * failing preLaunchTask) never becomes a session, and treating that leftover
 * flag as "running" makes every later load take the stop path and do nothing.
 */
function ctHasLiveSessionOrStart(): boolean {
  return liveCtSessions.size > 0 || pendingCtStarts > 0;
}

/** Drop launch state left behind when a start never became a session. */
function clearAbandonedLaunch(): void {
  if (liveCtSessions.size === 0 && pendingCtStarts === 0) {
    pendingLaunchPanels = false;
  }
}

async function stopTrackedCtSessions(): Promise<void> {
  const sessions = [...liveCtSessions.values()];
  for (const session of sessions) {
    await vscode.debug.stopDebugging(session);
  }
}

/**
 * Start a CodeTracer debug session and keep terminate-during-start from
 * treating the extension as idle while this call is still in flight.
 */
async function startCtDebugging(config: vscode.DebugConfiguration): Promise<boolean> {
  pendingCtStarts += 1;
  const generation = ctStopGeneration;
  let started = false;
  try {
    started = await vscode.debug.startDebugging(undefined, config);
    if (generation !== ctStopGeneration) {
      await stopTrackedCtSessions();
      return false;
    }
    return started;
  } finally {
    pendingCtStarts -= 1;
    // startDebugging resolves after the session is in liveCtSessions when
    // the launch succeeded. A false return, a throw, or a cancel leaves no
    // session, so the pending-panels flag from resolveDebugConfiguration
    // must not survive.
    if (!started) {
      clearAbandonedLaunch();
    }
    if (!ctSessionsBusy() && generation !== ctStopGeneration) {
      endCtSessionUi();
    }
  }
}

async function toggleCt(context: vscode.ExtensionContext, codetracerExe: string, loadMode: LoadMode) {
  if (ctHasLiveSessionOrStart()) {
    // Stop CT. The adapter factory and panel commands belong to the
    // extension lifetime and stay registered for the next start.
    ctStopGeneration += 1;
    await stopTrackedCtSessions();
    if (!ctSessionsBusy()) {
      endCtSessionUi();
    }
  } else {
    // A previous launch may have set pendingLaunchPanels and then been
    // cancelled before a session existed. Clear that leftover so this start
    // is not treated as still busy after it finishes.
    clearAbandonedLaunch();
    // Start CT
    const isNixOS = os.version().includes("NixOS");

    // Trace selector
    let selectedFilePromise: Promise<string | undefined> | undefined;
    switch (loadMode) {
      case LoadMode.Trace:
        selectedFilePromise = pickTraceFolder(codetracerExe, isNixOS);
        break;
      case LoadMode.Tx:
        selectedFilePromise = pickTxFolder(codetracerExe, isNixOS);
        break;
      case LoadMode.File:
        selectedFilePromise = runCurrent(codetracerExe, isNixOS);
        break;
    }
    const selectedFile = await selectedFilePromise;

    if (!selectedFile) {
      return;
    }

    // Initialize panels — use initPanelsIfNeeded so panelsInitialized is set
    // to true before startDebugging fires onDidStartDebugSession, which also
    // calls initPanelsIfNeeded.  Without this guard both code paths would call
    // initPanels, leading to "command already exists" errors and duplicate panels.
    await initPanelsIfNeeded(context);

    const editor = vscode.window.activeTextEditor;
    if (!editor && (loadMode === LoadMode.Trace || loadMode === LoadMode.Tx)) {
      const opened = await openTraceSourceFile(selectedFile);
      if (!opened) {
        vscode.window.showWarningMessage("No trace source file found to open automatically.");
      }
    }

    const debugConfig = {
      type: "codetracer-debug",
      request: "launch",
      name: "Launch Codetracer",
      cwd: "",
      traceFolder: selectedFile
    };

    if (isRrTraceFolder(selectedFile)) {
      const cfg = vscode.workspace.getConfiguration('codetracer');
      const rrWorkerPath = cfg.get<string>('rrWorkerPath')?.trim() ?? "";
      const rrExePath = cfg.get<string>('rrExePath')?.trim() ?? "";
      if (!rrWorkerPath) {
        vscode.window.showErrorMessage(
          "RR trace requires ct-native-replay. Set 'codetracer.rrWorkerPath' to the ct-native-replay executable."
        );
        endCtSessionUi();
        return;
      }
      const rrWorkerExecutable = await isExecutable(rrWorkerPath);
      if (!rrWorkerExecutable) {
        vscode.window.showErrorMessage(
          "Configured ct-native-replay path is not executable. Update 'codetracer.rrWorkerPath' to a valid ct-native-replay binary."
        );
        endCtSessionUi();
        return;
      }
      if (!rrExePath) {
        const rrSupportDir = path.dirname(rrWorkerPath);
        const siblingRr = path.join(rrSupportDir, "rr");
        let rrResolved = false;
        try {
          fs.accessSync(siblingRr, fs.constants.X_OK);
          rrResolved = true;
        } catch {
          const pathRr = findInPath("rr");
          rrResolved = Boolean(pathRr);
        }
        if (!rrResolved) {
          vscode.window.showErrorMessage(
            "RR trace requires 'rr' executable. Set 'codetracer.rrExePath' or add rr to PATH."
          );
          endCtSessionUi();
          return;
        }
      }
      (debugConfig as any).ctRRWorkerExe = rrWorkerPath;
      (debugConfig as any).rawDiffIndex = null;
      (debugConfig as any).restoreLocation = null;
    }

    const started = await startCtDebugging(debugConfig);
    if (!started) {
      vscode.window.showErrorMessage(
        "Failed to start Codetracer debugger."
      );
      if (!ctSessionsBusy()) {
        endCtSessionUi();
      }
      return;
    }

    if (!ctSessionsBusy() && liveCtSessions.size === 0) {
      // The session started and already ended, or the user stopped it.
      endCtSessionUi();
      return;
    }

    ctStarted = true;

    // Toggle on context menu functions
    vscode.commands.executeCommand('setContext', 'codetracer:active', true);

  }
}

let commandDisposables: vscode.Disposable[] = [];
let miscDisposables: vscode.Disposable[] = []; // e.g. listeners registered once

export async function isExecutable(p?: string): Promise<boolean> {
  if (!p) {
    return false;
  }
  try {
    const fileStat = await stat(p);
    if (!fileStat.isFile()) {
      return false;
    } else if (p.endsWith(".AppImage")) {
      return true;
    }
    await access(p, fs.constants.X_OK);
    return true;
  }
  catch { return false; }
}

function disposeAll() {
  for (const d of commandDisposables) {
    d.dispose();
  }
  commandDisposables = [];
}

async function promptForExecutablePath(): Promise<void> {
  // Guide the user to fix the Codetracer path when auto-start is invoked.
  const action = await vscode.window.showErrorMessage(
    'CodeTracer AppImage path is not set or not executable.',
    'Set Path…', 'Reload Window'
  );
  if (action === 'Set Path…') {
    vscode.commands.executeCommand('workbench.action.openSettings', 'codetracer.runnablePath');
  } else if (action === 'Reload Window') {
    vscode.commands.executeCommand('workbench.action.reloadWindow');
  }
}

async function reinitCommands(context: vscode.ExtensionContext) {
  disposeAll();

  const cfg = vscode.workspace.getConfiguration('codetracer');
  let codetracerExe = cfg.get<string>('runnablePath')?.trim();
  let valid = await isExecutable(codetracerExe);

  // If runnablePath is not configured, try to discover ct from the system PATH.
  // The Nix dev shell / direnv environment places ct and db-backend on PATH.
  if (!valid) {
    const ctFromPath = findInPath('ct');
    if (ctFromPath && await isExecutable(ctFromPath)) {
      codetracerExe = ctFromPath;
      valid = true;
      console.log('[CodeTracer] Discovered ct binary from PATH:', ctFromPath);
    }
  }

  // VS Code's PATH is often stripped of nix/direnv entries; check common
  // development build locations as a fallback so users can run recordings
  // without having to set codetracer.runnablePath manually.
  if (!valid) {
    const devCandidates: string[] = [];
    // Relative to each workspace folder, walk up looking for build-debug/bin/ct.
    for (const wf of vscode.workspace.workspaceFolders ?? []) {
      let dir = wf.uri.fsPath;
      for (let i = 0; i < 6; i++) {
        devCandidates.push(path.join(dir, 'src', 'build-debug', 'bin', 'ct'));
        const parent = path.dirname(dir);
        if (parent === dir) { break; }
        dir = parent;
      }
    }
    for (const candidate of devCandidates) {
      if (await isExecutable(candidate)) {
        codetracerExe = candidate;
        valid = true;
        console.log('[CodeTracer] Discovered ct binary from dev build:', candidate);
        break;
      }
    }
  }

  console.log('[CodeTracer] reinitCommands: codetracerExe =', codetracerExe, 'valid =', valid);

  // The Nim bundles (ct_vscode.js and vscode_host.js) may not be available
  // in development/test environments that only compile the TypeScript.
  // Gracefully degrade so that stub commands are still registered.
  let dapVsCodeApi: DapVsCodeApi | undefined;
  let nimBackendAvailable = false;
  try {
    dapVsCodeApi = newDapVsCodeApi(vscode, context);
  } catch {
    console.warn('[CodeTracer] Nim middleware (ct_vscode.js) not available');
  }
  try {
    nimBackendAvailable = sessionHost.startSessionHost(context);
  } catch {
    console.warn('[CodeTracer] Nim session host (vscode_host.js) not available — running in stub mode');
  }
  if (dapVsCodeApi) {
    (vscode.window as any).dapVsCodeApi = dapVsCodeApi;
  }
  if (nimBackendAvailable && !hostWired) {
    hostWired = true;
    registerHostFlowDecorations(context);
    // The source editor role is always VS Code's editor: a file opened in
    // CodeTracer's file tree opens there.
    sessionHost.onNotice((message) => {
      void vscode.window.showWarningMessage(message);
    });
    sessionHost.onOpenFile(async (filePath) => {
      try {
        const doc = await vscode.workspace.openTextDocument(filePath);
        await vscode.window.showTextDocument(doc, { preview: true });
      } catch (err) {
        console.warn("[CodeTracer] cannot open", filePath, err);
      }
    });
  }

  if (!valid && !(process.env.CT_COLLAB_JOIN && process.env.CT_COLLAB_JOIN.trim())) {
    // Show the prompt asynchronously (fire-and-forget) so it doesn't block
    // extension activation. The stub commands below will also prompt when invoked.
    void promptForExecutablePath();
  }

  const register = (id: string, fn: (...a: any[]) => any) =>
    commandDisposables.push(vscode.commands.registerCommand(id, fn));

  const stub = (id: string) =>
    register(id, async () => {
      await promptForExecutablePath();
    });

  const exe = codetracerExe!;
  const toggleCtReal = async (mode: LoadMode) =>
    toggleCt(context, exe, mode);
  const maybeToggleCt = async (mode: LoadMode) => {
    if (!valid) {
      await promptForExecutablePath();
      return;
    }
    await toggleCtReal(mode);
  };

  if (!valid || !nimBackendAvailable) {
    // ---- stub (“dunder”) registrations ----
    stub('ct-vscode.toggleCT');
    stub('ct-vscode.loadCurrentFile');
    stub('ct-vscode.loadRecentTraces');
    stub('ct-vscode.loadRecentTransactions');
    stub('ct-vscode.smartSourceLineJump');
    stub('ct-vscode.forwardSourceLineJump');
    stub('ct-vscode.backwardSourceLineJump');
    stub('ct-vscode.addToScratchpad');
    stub('ct-vscode.addTracepoint');
    stub('ct-vscode.historyBack');
    stub('ct-vscode.historyForward');
    stub('ct-vscode.viewGeneratedCSource');
    stub('ct-vscode.viewDisassembly');
    stub('ct-vscode.traceMacroAtCursor');
    stub('ct-vscode.traceStaticBlockAtCursor');
    // Value Origin Tracking (M6): the command is *always* contributed in
    // package.json so the verification suite finds it after activation,
    // regardless of whether the Nim backend has finished loading. When the
    // backend is unavailable we still register the real handler, which
    // reports the request to the test seam (`registerPanelOverride`) and
    // asks nothing.
    register('ct-vscode.showValueOrigin', (payload?: unknown) => showValueOriginHandler(payload));
  } else {
    // ---- real registrations ----
    register('ct-vscode.toggleCT', async () => toggleCtReal(LoadMode.Trace));
    register('ct-vscode.loadCurrentFile', async () => toggleCtReal(LoadMode.File));
    register('ct-vscode.loadRecentTraces', async () => toggleCtReal(LoadMode.Trace));
    register('ct-vscode.loadRecentTransactions', async () => toggleCtReal(LoadMode.Tx));

    register('ct-vscode.smartSourceLineJump', () => {
      const ed = vscode.window.activeTextEditor;
      if (!ed) {
        return;
      }
      ctSourceLineJump(dapVsCodeApi!, ed.selection.active.line + 1, ed.document.uri.fsPath, CtJumpBehaviour.SmartJump);
    });
    register('ct-vscode.forwardSourceLineJump', () => {
      const ed = vscode.window.activeTextEditor;
      if (!ed) {
        return;
      }
      ctSourceLineJump(dapVsCodeApi!, ed.selection.active.line + 1, ed.document.uri.fsPath, CtJumpBehaviour.ForwardJump);
    });
    register('ct-vscode.backwardSourceLineJump', () => {
      const ed = vscode.window.activeTextEditor;
      if (!ed) {
        return;
      }
      ctSourceLineJump(dapVsCodeApi!, ed.selection.active.line + 1, ed.document.uri.fsPath, CtJumpBehaviour.BackwardJump);
    });

    register('ct-vscode.addToScratchpad', async () => {
      const ed = vscode.window.activeTextEditor;
      if (!ed) { vscode.window.showErrorMessage('No active editor!'); return; }
      const expr = editorExpression(ed);
      if (!expr) {
        vscode.window.showInformationMessage('Select an expression or place the cursor on a name to add it to the scratchpad.');
        return;
      }
      // The Scratchpad is revealed in every case: a value, or an error value
      // saying why there is none (Scratchpad-Pane.md § Adding Values).
      openPanel(context, "scratchpad");
      const { outcome, detail } = await sessionHost.addToScratchpad(expr);
      if (outcome === "noSession") {
        vscode.window.showInformationMessage(
          `'${expr}' was not added to the scratchpad: ${detail}.`
        );
      } else if (outcome === "error") {
        vscode.window.showWarningMessage(`'${expr}' has no value at this stop: ${detail}.`);
      }
    });

    register("ct-vscode.addTracepoint", async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        vscode.window.showInformationMessage("Open a text file first.");
        return;
      }

      const added = await addTracepoint(context, editor, editor.selection.active.line);
      if (added) {
        collabManager?.notifyLocalTracepoint(
          editor.document.uri.fsPath,
          editor.selection.active.line + 1,
          true,
        );
      }
    });

    // Value Origin Tracking (M6): the command resolves the variable name to
    // query, then forwards into the embedded webview's `StateVM.onShowOrigin`
    // via the existing post-message bridge. The extension itself does NOT
    // render any TreeView, hover provider, decoration type or standalone
    // webview — every origin chain affordance is rendered by the embedded
    // CodeTracer panels (spec §8.2). This handler is the thin command-plumbing
    // half of M6; the other half is the `ct/updated-origin-chain` DAP-event
    // forwarder registered below.
    register('ct-vscode.showValueOrigin', (payload?: unknown) => showValueOriginHandler(payload));
    // VS Code's debug toolbar: back and forward through the active session's
    // jump history (SDF-AREQ8 keeps VS Code's own toolbar).
    register('ct-vscode.historyBack', () => sessionHost.moveInHistory(true));
    register('ct-vscode.historyForward', () => sessionHost.moveInHistory(false));

    // The Low Level Code panel. View Generated C Source: the C the Nim
    // compiler generated for the caret's line, from the recording; View
    // Disassembly: the stop's machine code. Either opens the panel beside
    // the source and leaves the keyboard in the editor.
    register('ct-vscode.viewGeneratedCSource', () => {
      const ed = vscode.window.activeTextEditor;
      const why = sessionHost.showGeneratedC(ed?.document.uri.fsPath ?? "", (ed?.selection.active.line ?? -1) + 1);
      if (why) {
        vscode.window.showWarningMessage(why);
        return;
      }
      openPanel(context, "lowLevelCode");
    });
    register('ct-vscode.viewDisassembly', () => {
      sessionHost.showDisassembly();
      openPanel(context, "lowLevelCode");
    });
    // A step pressed while the Low Level Code panel has the focus goes by
    // instruction when the session's engine steps so (package.json binds
    // F10, F11 and Shift+F10 to these there), else by line, saying so.
    const instructionStep = async (operation: string, byLine: string) => {
      const session = vscode.debug.activeDebugSession;
      const step = sessionHost.instructionStep(operation);
      if (!session || session.type !== "codetracer-debug" || !step.offered) {
        if (step.note) {
          vscode.window.setStatusBarMessage(step.note, 4000);
        }
        await vscode.commands.executeCommand(byLine);
        return;
      }
      const item: any = (vscode.debug as any).activeStackItem;
      let threadId: number | undefined = item?.session?.id === session.id ? item.threadId : undefined;
      if (threadId === undefined) {
        const threads = await session.customRequest("threads");
        threadId = threads?.threads?.[0]?.id;
      }
      // VS Code focuses the source editor at the stop the step reaches
      // (`debug.focusEditorOnBreak`), which would make the next key step by
      // line: the panel takes the focus back once VS Code has shown the stop.
      const panel = activePanels().get("lowLevelCode");
      if (panel) {
        const refocus = vscode.debug.onDidChangeActiveStackItem(() => {
          refocus.dispose();
          clearTimeout(timer);
          setTimeout(() => panel.reveal(undefined, false), 150);
        });
        const timer = setTimeout(() => refocus.dispose(), 30_000);
      }
      await session.customRequest(step.command, { ...step.args, threadId: threadId ?? 1 });
    };
    register('ct-vscode.stepOverInstruction', () =>
      instructionStep("debugger.step-over", "workbench.action.debug.stepOver"));
    register('ct-vscode.stepIntoInstruction', () =>
      instructionStep("debugger.step-into", "workbench.action.debug.stepInto"));
    register('ct-vscode.stepBackInstruction', () =>
      instructionStep("debugger.reverse-step-over", "workbench.action.debug.stepBack"));
    // Nim's compile-time code, traced from the caret: the recording opens as
    // a debug session of its own, beside the one it was traced from.
    const traceNim = async (action: sessionHost.NimTraceAction, label: string) => {
      const ed = vscode.window.activeTextEditor;
      if (!ed) {
        vscode.window.showInformationMessage(`${label}: open a Nim file first.`);
        return;
      }
      const outcome = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: label },
        () => traceNimAtCaret(path.join(context.globalStorageUri.fsPath, "nim-traces"), ed, action)
      );
      if (!outcome.ok) {
        vscode.window.showWarningMessage(outcome.message);
        return;
      }
      const name = path.basename(outcome.folder);
      let traced: vscode.DebugSession | undefined;
      const watch = vscode.debug.onDidStartDebugSession((s) => {
        if (s.configuration?.traceFolder === outcome.folder) {
          traced = s;
        }
      });
      const started = await startCtDebugging({
        type: "codetracer-debug",
        request: "launch",
        name,
        program: path.basename(ed.document.uri.fsPath),
        cwd: path.dirname(ed.document.uri.fsPath),
        traceFolder: outcome.folder,
      });
      watch.dispose();
      if (!started || !traced) {
        vscode.window.showErrorMessage(`${label}: could not open ${outcome.folder}`);
        return;
      }
      await showTracedSession(traced, name);
    };
    // The trace opens in front, as a new session tab does in CodeTracer.
    // VS Code moves its focus to a session that stops only while no other
    // session's frame has it, and its API cannot focus a session; its own
    // session picker (Debug: Select Debug Session) can, so the trace is
    // picked there once it has stopped, and the Debug Console the picker
    // reveals is closed again.
    const showTracedSession = async (session: vscode.DebugSession, name: string) => {
      const deadline = Date.now() + 120_000;
      while (Date.now() < deadline) {
        try {
          const trace = await session.customRequest("stackTrace", { threadId: 1, startFrame: 0, levels: 1 });
          if ((trace?.stackFrames?.length ?? 0) > 0) {
            break;
          }
        } catch {
          // not stopped yet
        }
        await new Promise((r) => setTimeout(r, 250));
      }
      if (vscode.debug.activeDebugSession?.id === session.id) {
        return;
      }
      await vscode.commands.executeCommand("workbench.action.quickOpen", `debug consoles ${name}`);
      await new Promise((r) => setTimeout(r, 300));
      await vscode.commands.executeCommand("workbench.action.acceptSelectedQuickOpenItem");
      await vscode.commands.executeCommand("workbench.action.closePanel");
      await vscode.commands.executeCommand("workbench.action.focusFirstEditorGroup");
    };
    register('ct-vscode.traceMacroAtCursor', () => traceNim("macro", "Trace Macro Execution"));
    register('ct-vscode.traceStaticBlockAtCursor', () => traceNim("static-block", "Trace Static Block Execution"));
  }

  if (miscDisposables.length === 0) {
    miscDisposables.push(
      vscode.languages.registerHoverProvider({ scheme: "file" }, valueOriginHoverProvider()),
      vscode.debug.onDidStartDebugSession(async (session) => {
        console.log('[CodeTracer] onDidStartDebugSession:', session.type, session.name);
        console.log('[CodeTracer] pendingLaunchPanels=', pendingLaunchPanels, 'ctStarted=', ctStarted);
        // When users hit Run | Debug, auto-start Codetracer against the active file.
        if (session.type === 'codetracer-debug') {
          liveCtSessions.set(session.id, session);
          if (pendingLaunchPanels && !ctStarted) {
            console.log('[CodeTracer] Initializing panels for launch...');
            await reinitCommands(context);

            // Open a source file from the trace FIRST so it occupies editor group 1
            // and CodeTracer's panels open side-by-side in editor group 2 (ViewColumn.Two).
            const traceFolder = session.configuration?.traceFolder as string | undefined;
            if (traceFolder) {
              const legacyPaths = await readTracePaths(traceFolder);
              const sourcePaths = legacyPaths.length > 0
                ? legacyPaths
                : (readCtfsTrace(traceFolder)?.paths ?? []);
              sessionHost.setSourceFiles(session.id, sourcePaths);
              const opened = await openTraceSourceFile(traceFolder);
              if (!opened) {
                console.warn('[CodeTracer] No trace source file found to open automatically');
              }
            }

            await initPanelsIfNeeded(context);

            // Enable CodeTracer context menu items
            vscode.commands.executeCommand('setContext', 'codetracer:active', true);
            console.log('[CodeTracer] Panels initialized successfully');
            pendingLaunchPanels = false;
            ctStarted = true;
          } else {
            console.log('[CodeTracer] Skipping panel init: pendingLaunchPanels=', pendingLaunchPanels, 'ctStarted=', ctStarted);
            pendingLaunchPanels = false;
            ctStarted = true;
            vscode.commands.executeCommand('setContext', 'codetracer:active', true);
          }
          return;
        }
        if (ctStarted) {
          return;
        }
        await maybeToggleCt(LoadMode.File);
      }),
      vscode.debug.onDidTerminateDebugSession(async (session) => {
        if (session.type !== 'codetracer-debug') {
          return;
        }
        liveCtSessions.delete(session.id);
        // Another CodeTracer session is still running, or a start is in
        // flight: keep the factory, commands, panels, and active context.
        if (ctSessionsBusy()) {
          return;
        }
        if (ctStarted || panelsInitialized) {
          endCtSessionUi();
        }
      }),
      vscode.window.registerWebviewViewProvider(
        'codetracer-sidebar-panel',
        new utils.CodeTracerViewProvider(context)
      ),
      vscode.window.onDidChangeActiveTextEditor((editor) => {
        applyFlowDecorationsForEditor(editor);
        syncFlowInsetForEditor(context, editor);
        // The file-tree role's floor: the tree follows the editor's file.
        if (editor?.document.uri.scheme === "file") {
          sessionHost.revealFile(editor.document.uri.fsPath);
        }
      }),
      vscode.workspace.onDidChangeConfiguration(async (e) => {
        if (e.affectsConfiguration('codetracer.runnablePath')) {
          await reinitCommands(context);
        }
      }),
    );
    context.subscriptions.push(...miscDisposables);
  }
}

// Marketing listener is created at activation time when the user has
// opted in via the `codetracer.marketingListenerEnabled` setting. Kept
// at module scope so deactivate() can tear it down deterministically.
let marketingListener: MarketingListener | undefined;
/**
 * Configuration changes call `maybeStartMarketingListener` without waiting
 * for the previous rebind. Two overlapping runs can both bind, and the
 * listener that loses the assignment to `marketingListener` can no longer
 * be stopped. Queue the runs so they execute one after the other; each run
 * reads the settings that are current when it starts, so the last edit wins.
 */
let marketingListenerChain: Promise<void> = Promise.resolve();

async function reconcileMarketingListenerNow(context: vscode.ExtensionContext): Promise<void> {
  const cfg = vscode.workspace.getConfiguration("codetracer");
  const enabled = cfg.get<boolean>("marketingListenerEnabled", false);
  const port = cfg.get<number>("marketingListenerPort", DEFAULT_MARKETING_PORT);
  const dispatcher = makeVsCodeDispatcher(vscode);
  try {
    marketingListener = await reconcileMarketingListener(
      marketingListener,
      enabled,
      port,
      (listenPort) => new MarketingListener(
        dispatcher,
        (msg: string) => console.log("[CodeTracer marketing]", msg),
        listenPort,
      ),
    );
  } catch (err) {
    console.error("[CodeTracer marketing] failed to start listener:", err);
    marketingListener = undefined;
  }
  if (marketingListener && !marketingListenerDisposable) {
    marketingListenerDisposable = {
      dispose: () => {
        void marketingListener?.stop();
        marketingListener = undefined;
        marketingListenerDisposable = undefined;
      },
    };
    context.subscriptions.push(marketingListenerDisposable);
  }
}

async function maybeStartMarketingListener(context: vscode.ExtensionContext): Promise<void> {
  const run = marketingListenerChain.then(
    () => reconcileMarketingListenerNow(context),
    () => reconcileMarketingListenerNow(context),
  );
  marketingListenerChain = run.then(() => undefined, () => undefined);
  await run;
}

/**
 * Launch the replay adapter. A `.js` file is started with the current
 * executable as Node (`ELECTRON_RUN_AS_NODE`) so a stand-in adapter runs on
 * Windows, where a shebang script with no extension cannot be spawned.
 */
function createDebugAdapterDescriptor(
  dbBackendPath: string,
  args: string[],
  env: { [key: string]: string },
): vscode.DebugAdapterDescriptor {
  if (dbBackendPath.endsWith(".js")) {
    return new vscode.DebugAdapterExecutable(
      process.execPath,
      [dbBackendPath, ...args],
      { env: { ...env, ELECTRON_RUN_AS_NODE: "1" } },
    );
  }
  return new vscode.DebugAdapterExecutable(dbBackendPath, args, { env });
}

function registerAdapterFactory(context: vscode.ExtensionContext): void {
  if (adapterFactoryDisposable) {
    return;
  }
  adapterFactoryDisposable =
    vscode.debug.registerDebugAdapterDescriptorFactory(
      "codetracer-debug",
      new (class implements vscode.DebugAdapterDescriptorFactory {
        async createDebugAdapterDescriptor(
          session: vscode.DebugSession
        ): Promise<vscode.DebugAdapterDescriptor | undefined> {
          const args = ["dap-server", "--stdio"];

          const env = normalizeEnv(makeEnvWithBackend(context));
          const dbBackendPath = resolveDapServerPath(context);

          console.log('[CodeTracer] debug adapter: dbBackendPath =', dbBackendPath);

          return createDebugAdapterDescriptor(dbBackendPath, args, env);
        }
      })()
    );
  context.subscriptions.push(adapterFactoryDisposable);
}

/**
 * The object returned from `activate(...)` is exposed to other extensions
 * (and to the WDIO suites) via `vscode.extensions.getExtension(...).exports`.
 *
 *   - `showValueOrigin(expression)` runs `ct-vscode.showValueOrigin`'s path
 *     for `expression`: the host's session asks for the chain and the State
 *     pane shows it. `false` when no session is hosted.
 *   - `openPanels()` names the CodeTracer panels open in the window, and
 *     `panelColumns()` the editor column each is in — what of the
 *     arrangement an extension can read (`WebviewPanel.viewColumn`).
 *   - `registerPanelOverride(id, panel)` is the WDIO suites' seam: `panel`'s
 *     `webview.postMessage` is handed the value-origin traffic as
 *     `{ command, value }` — each `showValueOrigin` request with its
 *     expression, and each event a CodeTracer debug adapter sends (such as
 *     `ct/updated-origin-chain` or `ct/updated-flow`), whether or not the
 *     Nim session host (`media/vscode_host.js`) is built. The result removes
 *     it.
 */
export interface CodeTracerExtensionExports {
  showValueOrigin(expression: string): boolean;
  openPanels(): string[];
  panelColumns(): Record<string, number | undefined>;
  registerPanelOverride(
    id: string,
    panel: { webview: { postMessage(message: unknown): Thenable<boolean> } }
  ): () => void;
  getCollabState(): CollabStateSnapshot;
  joinCollabSession(roomUrl: string, tracePath?: string, displayName?: string): Promise<boolean>;
  setCollabFollow(follow: boolean): void;
  leaveCollabSession(): void;
}

export async function activate(context: vscode.ExtensionContext): Promise<CodeTracerExtensionExports> {
  extensionContext = context;
  // Panels VS Code persisted with the window are restored into the session
  // the host makes active (SDF-AREQ9), and each has a command that opens it.
  registerPanelSerializers(context);
  registerPanelCommands(context);
  // The test seam hears the debug adapter's events whether or not the Nim
  // session host loads (`registerPanelOverride` below).
  context.subscriptions.push(sessionHost.registerEventObservation());
  // The descriptor factory is extension-lifetime: a later session must still
  // find it after the previous one has ended.
  registerAdapterFactory(context);
  // initial (stub or real)
  await reinitCommands(context);
  // Cross-surface live collaboration manager (WebSocket room hub).
  collabManager = new CollabManager(context);
  context.subscriptions.push(collabManager);
  // Marketing/test driver listener (opt-in via setting).
  await maybeStartMarketingListener(context);
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration(async (e) => {
      if (e.affectsConfiguration("codetracer.marketingListenerEnabled") ||
          e.affectsConfiguration("codetracer.marketingListenerPort")) {
        await maybeStartMarketingListener(context);
      }
    }),
  );
  // Cross-repo test diagnostic: when ``CODETRACER_DAP_TRACE_PATH`` is
  // set (the WDIO harness points it at
  // ``test/wdio/diagnostics/dap-trace.log``) capture every DAP message
  // between VS Code and the db-backend replay-server.  Local + CI runs
  // diverged identically on the ct/load-locals response in cross-repo
  // run 27710063852 — having the full request/response stream lets us
  // pin the divergence to a specific message instead of inferring it
  // from the empty ``variablesByScope`` in dap-state-*.json.
  const dapTracePath = process.env.CODETRACER_DAP_TRACE_PATH;
  if (dapTracePath) {
    try {
      fs.mkdirSync(path.dirname(dapTracePath), { recursive: true });
      fs.appendFileSync(dapTracePath,
        `\n=== DAP trace session started ${new Date().toISOString()} pid=${process.pid} ===\n`);
    } catch { /* best-effort */ }
    context.subscriptions.push(vscode.debug.registerDebugAdapterTrackerFactory('codetracer-debug', {
      createDebugAdapterTracker(session) {
        const sid = session.id;
        const log = (direction: string, msg: any) => {
          try {
            // Truncate huge payloads (``locals`` can be 100s of KB)
            // so the trace stays readable.  Keep the first 8 KB of
            // any single message — enough for any locals response we
            // care about while preventing log explosion on long runs.
            let serialised = JSON.stringify(msg);
            if (serialised.length > 8192) {
              serialised = serialised.substring(0, 8192) + `…[+${serialised.length - 8192}B truncated]`;
            }
            fs.appendFileSync(dapTracePath, `${new Date().toISOString()} ${sid} ${direction} ${serialised}\n`);
          } catch { /* best-effort */ }
        };
        return {
          onWillStartSession: () => log('SESSION_START', { id: sid, type: session.type, name: session.name }),
          onWillReceiveMessage: msg => log('-> adapter', msg),
          onDidSendMessage:    msg => log('<- adapter', msg),
          onError:             err => log('ERROR', { message: err.message, stack: err.stack }),
          onExit:              (code, signal) => log('EXIT', { code, signal }),
          onWillStopSession:   () => log('SESSION_STOP', { id: sid }),
        };
      },
    }));
  }
  context.subscriptions.push(vscode.debug.registerDebugConfigurationProvider('codetracer-debug', {
    provideDebugConfigurations(_folder) {
      return [{
        type: "codetracer-debug",
        request: "launch",
        name: "Launch Codetracer",
        cwd: "",
        traceFolder: ""
      }];
    },
    resolveDebugConfiguration(_folder, config) {
      console.log('[CodeTracer] resolveDebugConfiguration:', JSON.stringify(config));
      const normalizedTraceFolder = typeof config.traceFolder === "string"
        ? config.traceFolder.trim()
        : "";
      if (normalizedTraceFolder.length > 0 || config.traceFile || config.pid) {
        // Signal the onDidStartDebugSession handler to set up panels
        pendingLaunchPanels = true;
        console.log('[CodeTracer] resolveDebugConfiguration: pendingLaunchPanels set to true');
        return config;
      }

      // Mirror the "Record and Run Current File" sidebar action.
      void vscode.commands.executeCommand("ct-vscode.loadCurrentFile");
      return undefined;
    }
  }));

  void collabManager.maybeAutoJoinFromEnv();

  return {
    showValueOrigin: (expression: string) => sessionHost.showValueOrigin(expression),
    openPanels: () => [...activePanels().keys()],
    panelColumns: () => Object.fromEntries(
      [...activePanels()].map(([kind, panel]) => [kind, panel.viewColumn])
    ),
    registerPanelOverride: (_id, panel) => {
      const observing = sessionHost.observeMessages((message) => {
        void panel.webview.postMessage(message);
      });
      return () => observing.dispose();
    },
    getCollabState: () => collabManager!.getState(),
    joinCollabSession: (roomUrl: string, tracePath?: string, displayName?: string) =>
      collabManager!.joinSession(roomUrl, tracePath, displayName),
    setCollabFollow: (follow: boolean) => collabManager!.setFollow(follow),
    leaveCollabSession: () => collabManager!.leaveSession(),
  };
}

export function deactivate() {
  collabManager?.dispose();
  collabManager = undefined;
  disposePanels();
  disposeCommands();
  adapterFactoryDisposable?.dispose();
  adapterFactoryDisposable = undefined;
  clearFlowDecorations();
  clearFlowInset();
  flowDecorationType?.dispose();
  flowDecorationType = undefined;
  if (marketingListener) {
    void marketingListener.stop();
    marketingListener = undefined;
  }
}

import * as vscode from "vscode";
import * as path from "path";

/**
 * The extension host's CodeTracer sessions (Shared-DOM-Front-Ends D2).
 *
 * `vscode_host.js` is compiled from codetracer's
 * `src/frontend/entries/vscode_host.nim`. It owns one primary
 * `DebuggerSession` per CodeTracer debug session — attached to the replay VS
 * Code's debug adapter launched, asking through the session's
 * `customRequest` and following its events — and serves every panel webview
 * a mirror of the active one. This module is the TypeScript half: it routes
 * VS Code's debug sessions, their adapter's events and the panels' messages
 * to it, and nothing else; no debugger state lives here.
 */

interface HostModule {
  ctHostCreate(): unknown;
  ctHostOpenSession(
    host: unknown,
    id: string,
    traceFolder: string,
    send: (command: string, args: unknown) => Thenable<unknown>
  ): void;
  ctHostDeliverEvent(host: unknown, id: string, message: unknown): void;
  ctHostActivate(host: unknown, id: string): void;
  ctHostCloseSession(host: unknown, id: string): void;
  ctHostAttachWebview(host: unknown, post: (message: unknown) => void): unknown;
  ctHostDeliverFromWebview(channel: unknown, data: unknown): boolean;
  ctHostDetachWebview(host: unknown, channel: unknown): void;
  ctHostShowValueOrigin(host: unknown, expression: string): void;
  ctHostRunTracepoint(host: unknown, filePath: string, line: number, expression: string): void;
  ctHostOnFlowLines(
    host: unknown,
    listener: (filePath: string, lines: FlowLine[], loops: FlowLoop[]) => void
  ): void;
  ctHostSetSourceFiles(host: unknown, id: string, paths: string[]): void;
  ctHostOnOpenFile(host: unknown, listener: (filePath: string) => void): void;
  ctHostRevealFile(host: unknown, filePath: string): void;
  ctHostAddToScratchpad(
    host: unknown,
    expression: string,
    done: (outcome: ScratchpadAddOutcome, detail: string) => void
  ): void;
  ctHostHistory(host: unknown, back: boolean): void;
  ctHostDispose(host: unknown): void;
  ctHostSetLowLevelShown(host: unknown, shown: boolean): void;
  ctHostOnNotice(host: unknown, listener: (message: string) => void): void;
  ctHostShowGeneratedC(host: unknown, filePath: string, line: number): string;
  ctHostShowDisassembly(host: unknown): void;
  ctHostInstructionStep(host: unknown, operation: string): InstructionStep;
  ctHostNimTraceBegin(
    host: unknown,
    action: NimTraceAction,
    filePath: string,
    line: number,
    column: number,
    text: string
  ): NimTraceStart;
  ctHostNimTraceAnswered(output: string): boolean;
  ctHostNimTraceSettle(
    host: unknown,
    output: string,
    exists: (filePath: string) => boolean
  ): { tracePath: string; message: string };
  ctHostNimTraceFail(host: unknown, noTool: boolean, detail: string): string;
}

/**
 * A step pressed while the Low Level Code panel has the focus
 * (`LowLevelCodeVM.instructionStepRequest`): the DAP request that steps by
 * instruction when the engine does (`offered`), else the words that say it
 * goes by line.
 */
export interface InstructionStep {
  offered: boolean;
  command: string;
  args: Record<string, unknown>;
  note: string;
}

/** What a Nim compile-time trace traces (`nim_tracing_vm.NimTraceAction`). */
export type NimTraceAction = "macro" | "static-block" | "constant";

/** A Nim trace started (`ok`: the line to type to nimsuggest), or why not. */
export interface NimTraceStart {
  ok: boolean;
  command: string;
  line: number;
  message: string;
}

/** One line of the flow, as VS Code draws it after the line. */
export interface FlowLine {
  line: number;
  text: string;
}

/** A loop of the flow window: its control's line, and whether the debugger is in it. */
export interface FlowLoop {
  line: number;
  locationInside: boolean;
}

const DEBUG_TYPE = "codetracer-debug";

/**
 * What the value-origin path carries, as `{ command, value }`: each
 * `showValueOrigin` request with its expression, and each event a CodeTracer
 * debug adapter sends. The WDIO suites observe it through the extension's
 * `registerPanelOverride` export; nothing in the product reads it.
 */
export interface ObservedMessage {
  command: string;
  value: unknown;
}

const observers: Set<(message: ObservedMessage) => void> = new Set();

/** Observe the value-origin traffic (test seam); dispose to stop. */
export function observeMessages(listener: (message: ObservedMessage) => void): vscode.Disposable {
  observers.add(listener);
  return { dispose: () => observers.delete(listener) };
}

/**
 * Hand every event a CodeTracer debug adapter sends to the observers.
 *
 * This tracker is registered at activation, independently of the session
 * host, because the observers must hear the adapter in every configuration
 * the extension supports: a TypeScript-only build has no `vscode_host.js`, so
 * `startSessionHost` returns before registering its own tracker, yet the
 * replay still runs and its events still reach VS Code. The WDIO helpers wait
 * on these events (for example `ct/updated-flow`, which carries the answer to
 * `ct/load-flow`), so tying them to the Nim bundle made those helpers time
 * out in every consumer that builds only the TypeScript.
 */
export function registerEventObservation(): vscode.Disposable {
  return vscode.debug.registerDebugAdapterTrackerFactory(DEBUG_TYPE, {
    createDebugAdapterTracker() {
      return {
        onDidSendMessage(message: any) {
          if (observers.size > 0 && message?.type === "event") {
            notifyObservers({ command: String(message.event), value: message.body });
          }
        },
      };
    },
  });
}

function notifyObservers(message: ObservedMessage): void {
  for (const listener of [...observers]) {
    try {
      listener(message);
    } catch (err) {
      console.warn("[CodeTracer] message observer failed:", err);
    }
  }
}

let mod: HostModule | undefined;
let host: unknown;
let syncObserverChannel: unknown;
let activeSyncSessionId = "";
let latestWatchExpressions: string[] = [];
const watchListeners: Set<(watches: string[], isSnapshot: boolean) => void> = new Set();
const calltraceSelectionListeners: Set<(lineIndex: number | null, isSnapshot: boolean) => void> = new Set();
const pendingSyncActions: Array<{ vm: string; action: string; args: Record<string, unknown> }> = [];

function sendSyncEnvelope(payload: Record<string, unknown>): boolean {
  if (!mod || !syncObserverChannel) {
    return false;
  }
  try {
    return mod.ctHostDeliverFromWebview(syncObserverChannel, {
      ctSync: JSON.stringify(payload),
    });
  } catch (err) {
    console.warn("[CodeTracer] sync observer send failed:", err);
    return false;
  }
}

function dispatchSyncAction(vm: string, action: string, args: Record<string, unknown>): boolean {
  if (!mod || !syncObserverChannel || !activeSyncSessionId) {
    pendingSyncActions.push({ vm, action, args });
    if (pendingSyncActions.length > 100) {
      pendingSyncActions.shift();
    }
    return false;
  }
  return sendSyncEnvelope({
    type: "action",
    session: activeSyncSessionId,
    vm,
    action,
    args,
  });
}

function flushPendingSyncActions(): void {
  if (!activeSyncSessionId || pendingSyncActions.length === 0) {
    return;
  }
  const queued = pendingSyncActions.splice(0, pendingSyncActions.length);
  for (const item of queued) {
    sendSyncEnvelope({
      type: "action",
      session: activeSyncSessionId,
      vm: item.vm,
      action: item.action,
      args: item.args,
    });
  }
}

function handleSyncObserverMessage(rawMessage: unknown): void {
  if (!rawMessage || typeof rawMessage !== "object") {
    return;
  }
  const rawSync = (rawMessage as { ctSync?: unknown }).ctSync;
  if (typeof rawSync !== "string") {
    return;
  }
  let msg: Record<string, unknown>;
  try {
    const parsed = JSON.parse(rawSync);
    if (!parsed || typeof parsed !== "object") {
      return;
    }
    msg = parsed as Record<string, unknown>;
  } catch {
    return;
  }

  const msgType = String(msg.type ?? "");
  if (msgType === "activate") {
    const sid = String(msg.session ?? "");
    if (sid) {
      activeSyncSessionId = sid;
      sendSyncEnvelope({ type: "subscribe", session: sid });
      flushPendingSyncActions();
    }
    return;
  }

  if (msgType === "signal-snapshot" || msgType === "signal-batch") {
    const isSnapshot = msgType === "signal-snapshot";
    const batch = Array.isArray(msg.batch) ? msg.batch : [];
    for (const item of batch) {
      if (!item || typeof item !== "object") {
        continue;
      }
      const entry = item as { key?: unknown; value?: unknown };
      const key = String(entry.key ?? "");
      if (key === "state.watchExpressions" && Array.isArray(entry.value)) {
        const watches = entry.value
          .map((w) => String(w ?? "").trim())
          .filter((w) => w.length > 0);
        latestWatchExpressions = watches;
        for (const listener of [...watchListeners]) {
          try {
            listener([...watches], isSnapshot);
          } catch (err) {
            console.warn("[CodeTracer] watch listener failed:", err);
          }
        }
      } else if (key === "calltrace.selectedEntry") {
        const val = typeof entry.value === "number" && Number.isFinite(entry.value)
          ? entry.value
          : null;
        for (const listener of [...calltraceSelectionListeners]) {
          try {
            listener(val, isSnapshot);
          } catch (err) {
            console.warn("[CodeTracer] calltrace listener failed:", err);
          }
        }
      }
    }
  }
}

function startSyncObserver(): void {
  if (!mod || !host || syncObserverChannel) {
    return;
  }
  syncObserverChannel = mod.ctHostAttachWebview(host, (message) => {
    handleSyncObserverMessage(message);
  });
  sendSyncEnvelope({ type: "hello" });
}

/**
 * Load `media/vscode_host.js` and create the host. `false` when the bundle is
 * missing (a TypeScript-only build): the extension then registers its stub
 * commands, as it always has without the Nim build.
 */
export function startSessionHost(context: vscode.ExtensionContext): boolean {
  if (mod) {
    return true;
  }
  try {
    mod = require(path.join(context.extensionPath, "media", "vscode_host.js")) as HostModule;
    host = mod.ctHostCreate();
  } catch (err) {
    console.warn("[CodeTracer] vscode_host.js is not available:", err);
    mod = undefined;
    return false;
  }
  startSyncObserver();
  context.subscriptions.push(
    vscode.debug.onDidStartDebugSession((session) => {
      if (session.type === DEBUG_TYPE) {
        openSession(session);
      }
    }),
    vscode.debug.onDidChangeActiveDebugSession((session) => {
      if (session?.type === DEBUG_TYPE) {
        mod?.ctHostActivate(host, session.id);
      }
    }),
    vscode.debug.onDidTerminateDebugSession((session) => {
      if (session.type === DEBUG_TYPE) {
        mod?.ctHostCloseSession(host, session.id);
        if (activeSyncSessionId === session.id) {
          activeSyncSessionId = "";
        }
      }
    }),
    // The replay's events reach the host's session as they leave the adapter.
    vscode.debug.registerDebugAdapterTrackerFactory(DEBUG_TYPE, {
      createDebugAdapterTracker(session) {
        return {
          onDidSendMessage(message: any) {
            if (message?.type === "event") {
              mod?.ctHostDeliverEvent(host, session.id, message);
            }
          },
        };
      },
    }),
    { dispose: () => stopSessionHost() }
  );
  const active = vscode.debug.activeDebugSession;
  if (active?.type === DEBUG_TYPE) {
    openSession(active);
  }
  return true;
}

function openSession(session: vscode.DebugSession): void {
  const traceFolder = String(session.configuration?.traceFolder ?? "");
  mod?.ctHostOpenSession(host, session.id, traceFolder, (command, args) =>
    session.customRequest(command, args)
  );
  if (vscode.debug.activeDebugSession?.id === session.id) {
    mod?.ctHostActivate(host, session.id);
  }
}

export function stopSessionHost(): void {
  if (mod && host) {
    if (syncObserverChannel) {
      try {
        mod.ctHostDetachWebview(host, syncObserverChannel);
      } catch {
        // Ignore teardown failures.
      }
      syncObserverChannel = undefined;
    }
    mod.ctHostDispose(host);
  }
  activeSyncSessionId = "";
  latestWatchExpressions = [];
  pendingSyncActions.length = 0;
  mod = undefined;
  host = undefined;
}

/** Observe changes to the hosted State panel's watch list. */
export function onWatchExpressionsChanged(
  listener: (watches: string[], isSnapshot: boolean) => void
): vscode.Disposable {
  watchListeners.add(listener);
  return { dispose: () => watchListeners.delete(listener) };
}

/** Observe changes to the hosted Calltrace panel's selected entry. */
export function onCalltraceSelectionChanged(
  listener: (lineIndex: number | null, isSnapshot: boolean) => void
): vscode.Disposable {
  calltraceSelectionListeners.add(listener);
  return { dispose: () => calltraceSelectionListeners.delete(listener) };
}

/** Return the most recently mirrored watch expressions. */
export function getWatchExpressions(): string[] {
  return [...latestWatchExpressions];
}

/** Add a watch expression to the active hosted State panel. */
export function addWatchExpression(expression: string): boolean {
  const trimmed = expression.trim();
  if (!trimmed) {
    return false;
  }
  return dispatchSyncAction("state", "addWatch", { expression: trimmed });
}

/** Remove a watch expression from the active hosted State panel. */
export function removeWatchExpression(expression: string): boolean {
  const trimmed = expression.trim();
  if (!trimmed) {
    return false;
  }
  return dispatchSyncAction("state", "removeWatch", { expression: trimmed });
}

/** Select a Calltrace entry in the active hosted Calltrace panel. */
export function selectCalltraceEntry(lineIndex: number | null): boolean {
  return dispatchSyncAction("calltrace", "selectEntry", { lineIndex });
}

/**
 * Serve `webview` — one panel — a mirror of the active session. Disposing the
 * result stops serving it.
 */
export function attachWebview(webview: vscode.Webview): vscode.Disposable {
  if (!mod) {
    return { dispose() {} };
  }
  const module = mod;
  const channel = module.ctHostAttachWebview(host, (message) => {
    void webview.postMessage(message);
  });
  const received = webview.onDidReceiveMessage((data) => {
    module.ctHostDeliverFromWebview(channel, data);
  });
  return {
    dispose() {
      received.dispose();
      module.ctHostDetachWebview(host, channel);
    },
  };
}

/** Where `expression`'s value came from: the State pane's origin view. */
export function showValueOrigin(expression: string): boolean {
  notifyObservers({ command: "showValueOrigin", value: { expression } });
  if (!mod || !expression) {
    return false;
  }
  mod.ctHostShowValueOrigin(host, expression);
  return true;
}

/** Run a tracepoint logging `expression` at `filePath`:`line` (1-based). */
export function runTracepoint(filePath: string, line: number, expression: string): boolean {
  if (!mod) {
    return false;
  }
  mod.ctHostRunTracepoint(host, filePath, line, expression);
  return true;
}

/** Follow the active session's flow: its text per line and its loops. */
export function onFlowLines(
  listener: (filePath: string, lines: FlowLine[], loops: FlowLoop[]) => void
): void {
  mod?.ctHostOnFlowLines(host, listener);
}

/** The recording's source files, for debug session `id`'s file tree. */
export function setSourceFiles(id: string, paths: string[]): void {
  mod?.ctHostSetSourceFiles(host, id, paths);
}

/** Where a file opened in CodeTracer's file tree is shown. */
export function onOpenFile(listener: (filePath: string) => void): void {
  mod?.ctHostOnOpenFile(host, listener);
}

/** The editor shows `filePath`: the file tree follows it. */
export function revealFile(filePath: string): void {
  mod?.ctHostRevealFile(host, filePath);
}

/**
 * What "Add to Scratchpad" did (codetracer `entries/vscode_host`
 * `ScratchpadAddOutcome`): a local or watch was `added`, an expression was
 * `evaluated`, its evaluation failed and the scratchpad shows an `error` value,
 * or `noSession` is hosted so nothing was added.
 */
export type ScratchpadAddOutcome = "noSession" | "added" | "evaluated" | "error";

/**
 * Add `expression`'s value at the current stop to the scratchpad. A local or
 * watch of that name is added as the State pane shows it; anything else is
 * evaluated by the session host through the watch path. Resolves once with
 * the outcome and, for `error` / `noSession`, the reason.
 */
export function addToScratchpad(
  expression: string
): Promise<{ outcome: ScratchpadAddOutcome; detail: string }> {
  if (!mod) {
    return Promise.resolve({
      outcome: "noSession",
      detail: "the CodeTracer session host is not loaded",
    });
  }
  return new Promise((resolve) => {
    mod!.ctHostAddToScratchpad(host, expression, (outcome, detail) =>
      resolve({ outcome, detail })
    );
  });
}

/** The debug toolbar's history back (`back`) or forward. */
export function moveInHistory(back: boolean): void {
  mod?.ctHostHistory(host, back);
}

/** A Low Level Code panel is open (or the last one closed). */
export function setLowLevelShown(shown: boolean): void {
  mod?.ctHostSetLowLevelShown(host, shown);
}

/** Where the host says what a Low Level Code gesture could not do. */
export function onNotice(listener: (message: string) => void): void {
  mod?.ctHostOnNotice(host, listener);
}

/**
 * View Generated C Source at `filePath`:`line` (1-based): the C the Nim
 * compiler generated for it, in the Low Level Code panel. "" when it is
 * shown, else why not.
 */
export function showGeneratedC(filePath: string, line: number): string {
  if (!mod) {
    return "the CodeTracer session host is not loaded";
  }
  return mod.ctHostShowGeneratedC(host, filePath, line);
}

/** View Disassembly: the stop's machine code in the Low Level Code panel. */
export function showDisassembly(): void {
  mod?.ctHostShowDisassembly(host);
}

/** The request a step (`debugger.step-over`, …) sends from the Low Level Code panel. */
export function instructionStep(operation: string): InstructionStep {
  if (!mod) {
    return { offered: false, command: "", args: {}, note: "" };
  }
  return mod.ctHostInstructionStep(host, operation);
}

/** The Nim compile-time tracing the host decides (`nim_tracing_vm`). */
export const nimTrace = {
  begin(action: NimTraceAction, filePath: string, line: number, column: number, text: string): NimTraceStart {
    if (!mod) {
      return { ok: false, command: "", line, message: "the CodeTracer session host is not loaded" };
    }
    return mod.ctHostNimTraceBegin(host, action, filePath, line, column, text);
  },
  answered(output: string): boolean {
    return mod ? mod.ctHostNimTraceAnswered(output) : false;
  },
  settle(output: string, exists: (filePath: string) => boolean): { tracePath: string; message: string } {
    if (!mod) {
      return { tracePath: "", message: "the CodeTracer session host is not loaded" };
    }
    return mod.ctHostNimTraceSettle(host, output, exists);
  },
  fail(noTool: boolean, detail: string): string {
    return mod ? mod.ctHostNimTraceFail(host, noTool, detail) : detail;
  },
};

export function sessionHostAvailable(): boolean {
  return mod !== undefined;
}

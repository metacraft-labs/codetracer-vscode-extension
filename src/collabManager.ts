import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import {
  CollabClient,
  CollabPosition,
  CollabStateSnapshot,
  normalizeCollabTarget,
  pickCollabPath,
  samePathOrBasename,
  collabUsablePositionFile,
  surfaceDisplayLabel,
} from "./collabClient";
import { readCtfsTrace } from "./ctfs";
import * as sessionHost from "./sessionHost";

const DEBUG_TYPE = "codetracer-debug";

function basenameOf(filePath: string): string {
  const norm = String(filePath || "").replace(/\\/g, "/");
  const idx = norm.lastIndexOf("/");
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

function surfaceCodicon(surface: string): string {
  switch (String(surface || "").toLowerCase()) {
    case "desktop":
      return "$(vm)";
    case "web":
      return "$(globe)";
    case "vscode":
      return "$(code)";
    case "tui":
      return "$(terminal)";
    case "nvim":
    case "neovim":
      return "$(edit)";
    case "emacs":
      return "$(symbol-misc)";
    default:
      return "$(account)";
  }
}

function normalizeTraceFolder(rawTracePath: string): string {
  const trimmed = String(rawTracePath || "").trim();
  if (!trimmed) {
    return "";
  }
  try {
    const st = fs.statSync(trimmed);
    if (st.isFile() && trimmed.toLowerCase().endsWith(".ct")) {
      return path.dirname(trimmed);
    }
  } catch {
    // Keep as-is if path does not exist yet on local disk.
  }
  return trimmed;
}

function extractCompleteMovePosition(body: unknown): CollabPosition | null {
  if (!body || typeof body !== "object") {
    return null;
  }
  const obj = body as Record<string, unknown>;
  const loc = (obj.location && typeof obj.location === "object"
    ? obj.location
    : obj) as Record<string, unknown>;
  const file = String(loc.path ?? loc.file ?? "");
  const line = Number(loc.line ?? 0);
  const rrTicksRaw = loc.rrTicks !== undefined
    ? Number(loc.rrTicks)
    : (obj.rrTicks !== undefined ? Number(obj.rrTicks) : Number(loc.tick ?? obj.tick ?? 0));
  const rrTicks = Number.isFinite(rrTicksRaw) ? rrTicksRaw : 0;
  const funcName = String(loc.functionName ?? obj.functionName ?? loc.function ?? obj.function ?? "");
  if (!file && line <= 0 && rrTicks <= 0) {
    return null;
  }
  return {
    tick: rrTicks,
    rrTicks,
    file,
    line: Number.isFinite(line) ? line : 0,
    frameId: 0,
    function: funcName,
  };
}

export class CollabManager implements vscode.Disposable {
  private readonly client: CollabClient;
  private readonly statusBarItem: vscode.StatusBarItem;
  private readonly disposables: vscode.Disposable[] = [];

  private activeDebugSession: vscode.DebugSession | undefined;
  private activeTraceFolder = "";
  private cachedPathRoots: string[] = [];
  private cachedTracePaths: string[] = [];
  private pathCacheReady = false;
  private currentPosition: CollabPosition | null = null;
  private sessionHasMoved = false;
  private launchingTraceForRoom = false;

  private seekInFlight = false;
  private queuedSeekPos: CollabPosition | null = null;

  private mutatingBreakpoints = false;
  private breakpointGuardTimer: NodeJS.Timeout | undefined;

  private knownWatches = new Set<string>();
  private watchesPrimed = false;
  private lastCalltraceEntry: number | null = null;
  private calltracePrimed = false;
  private awarenessTimer: NodeJS.Timeout | undefined;

  constructor(private readonly context: vscode.ExtensionContext) {
    this.client = new CollabClient(
      {
        isReady: () => Boolean(this.activeDebugSession && this.sessionHasMoved),
        getTracePath: () => this.activeTraceFolder,
        getCurrentPosition: () => this.currentPosition,
        getPathRoots: () => this.collabPathRoots(),
        onTracePathDiscovered: (discoveredPath) => {
          void this.ensureDebugSessionForTrace(discoveredPath);
        },
        applyPosition: (pos) => {
          void this.applyRemotePosition(pos);
        },
        applyBreakpoint: (file, line, present, condition, enabled) => {
          this.applyRemoteBreakpoint(file, line, present, condition, enabled !== false);
        },
        applyTracepoint: (_file, _line, _present) => {
          // Tracepoint list is tracked in CollabClient state; status bar/tooltip reflect live state.
        },
        applyWatch: (expression, present) => {
          this.applyRemoteWatch(expression, present);
        },
        applyCalltrace: (payload) => {
          this.applyRemoteCalltrace(payload);
        },
      },
      "vscode",
    );

    this.statusBarItem = vscode.window.createStatusBarItem(
      vscode.StatusBarAlignment.Right,
      100,
    );
    this.statusBarItem.name = "CodeTracer Collaboration";
    this.statusBarItem.command = "ct-vscode.collabMenu";
    this.disposables.push(this.statusBarItem);

    const unsubscribeState = this.client.onStateChange((snap) => {
      this.updateStatusBar(snap);
    });
    this.disposables.push({ dispose: unsubscribeState });

    this.registerListeners();
    this.registerCommands();
    this.refreshCollabPathCache();

    const active = vscode.debug.activeDebugSession;
    if (active?.type === DEBUG_TYPE) {
      this.attachDebugSession(active);
    }
    this.updateStatusBar(this.client.getState());
  }

  public getState(): CollabStateSnapshot {
    return this.client.getState();
  }

  public async joinSession(
    roomUrl?: string,
    tracePath?: string,
    displayName?: string,
  ): Promise<boolean> {
    let targetUrl = String(roomUrl ?? "").trim();
    if (!targetUrl) {
      const current = this.client.getState();
      const input = await vscode.window.showInputBox({
        title: "CodeTracer: Join Collaborative Session",
        prompt: "Enter the CodeTracer room WebSocket or Join URL (ws://.../collab/ws/<room> or http://.../collab/join/<room>)",
        placeHolder: "ws://127.0.0.1:4173/collab/ws/demo?ct_session=...",
        value: current.wsUrl || current.joinUrl || "",
        ignoreFocusOut: true,
        validateInput: (val) => {
          if (!val.trim()) {
            return "Room URL is required";
          }
          return normalizeCollabTarget(val) ? undefined : "Expected ws://, wss://, http://, or https:// room URL";
        },
      });
      if (!input) {
        return false;
      }
      targetUrl = input.trim();
    }

    const normalized = normalizeCollabTarget(targetUrl);
    if (!normalized) {
      void vscode.window.showErrorMessage("CodeTracer: Invalid collaborative room URL.");
      return false;
    }

    const explicitTrace = normalizeTraceFolder(tracePath ?? "");
    const effectiveTrace = explicitTrace || this.activeTraceFolder;
    const effectiveName = (displayName && displayName.trim())
      || (process.env.CT_COLLAB_NAME && process.env.CT_COLLAB_NAME.trim())
      || "VS Code";

    const ok = this.client.connect(normalized.wsUrl, {
      displayName: effectiveName,
      tracePath: effectiveTrace,
    });
    if (!ok) {
      const st = this.client.getState();
      if (st.errorMsg) {
        void vscode.window.showErrorMessage(`CodeTracer Collab: ${st.errorMsg}`);
      }
      return false;
    }

    if (explicitTrace) {
      void this.ensureDebugSessionForTrace(explicitTrace);
    }
    return true;
  }

  public setFollow(follow: boolean): void {
    this.client.setFollowing(follow);
  }

  public toggleFollow(): boolean {
    const next = !this.client.getState().following;
    this.client.setFollowing(next);
    return next;
  }

  public leaveSession(): void {
    this.client.disconnect();
  }

  public notifyLocalTracepoint(file: string, line: number, present = true): void {
    this.client.emitTracepoint(file, line, present);
  }

  public async maybeAutoJoinFromEnv(): Promise<void> {
    const envUrl = (process.env.CT_COLLAB_JOIN || "").trim();
    if (!envUrl) {
      return;
    }
    const envTrace = (process.env.CT_COLLAB_TRACE || "").trim();
    const envName = (process.env.CT_COLLAB_NAME || "VS Code").trim();
    console.log("[CodeTracer Collab] Auto-joining room from CT_COLLAB_JOIN:", envUrl);
    await this.joinSession(envUrl, envTrace || undefined, envName);
  }

  public async openCollabMenu(): Promise<void> {
    const snap = this.client.getState();
    interface MenuItem extends vscode.QuickPickItem {
      action?: string;
    }

    const items: MenuItem[] = [];
    if (!snap.connected && !snap.connecting) {
      items.push({
        label: "$(plug) Join Collaborative Session…",
        description: "Connect to a live CodeTracer room hub",
        action: "join",
      });
    } else {
      const sharedStop = snap.latestSharedPosition
        ? `${basenameOf(snap.latestSharedPosition.file)}:${snap.latestSharedPosition.line} · tick ${snap.latestSharedPosition.rrTicks}`
        : "waiting for step";

      items.push({
        label: snap.following
          ? "$(eye-closed) Unfollow Shared Execution"
          : "$(eye) Snap & Follow Shared Execution",
        description: snap.following
          ? "Browse files locally without remote steps"
          : `Snap back to ${sharedStop}`,
        action: "toggleFollow",
      });
      items.push({
        label: "$(eye) Add Shared Watch Expression…",
        description: "Evaluate & sync across all peers",
        action: "addWatch",
      });
      if (snap.joinUrl) {
        items.push({
          label: "$(clippy) Copy Room Join URL",
          description: snap.joinUrl,
          action: "copyJoinUrl",
        });
      }
      if (snap.wsUrl) {
        items.push({
          label: "$(link) Copy Room WebSocket URL",
          description: snap.wsUrl,
          action: "copyWsUrl",
        });
      }
      items.push({
        label: "$(plug) Join Different Room…",
        action: "join",
      });
      items.push({
        label: "$(debug-disconnect) Leave Collaborative Session",
        action: "leave",
      });

      const peerCount = Math.max(snap.participants.length, snap.connected ? 1 : 0);
      items.push({
        label: `Connected Peers (${peerCount})`,
        kind: vscode.QuickPickItemKind.Separator,
      });

      for (const peer of snap.participants) {
        const isMe = peer.clientId === snap.clientId;
        const surfaceName = surfaceDisplayLabel(peer.surface);
        const name = peer.displayName || surfaceName;
        const followText = peer.following ? "following" : "exploring locally";
        const detailParts = name.toLowerCase() === surfaceName.toLowerCase()
          ? [followText]
          : [surfaceName, followText];
        if (peer.localFile && peer.localLine > 0 && !peer.following) {
          detailParts.push(`${basenameOf(peer.localFile)}:${peer.localLine}`);
        }
        items.push({
          label: `${surfaceCodicon(peer.surface)} ${name}${isMe ? " (you)" : ""}`,
          description: detailParts.join(" · "),
        });
      }
    }

    const picked = await vscode.window.showQuickPick(items, {
      title: snap.connected
        ? `CodeTracer Live Session · ${snap.roomId}`
        : "CodeTracer Collaboration",
      placeHolder: snap.connected
        ? `${snap.participants.length} connected · ${snap.following ? "Following" : "Local view"}`
        : "Join a live multi-surface CodeTracer debugging session",
    });

    if (!picked?.action) {
      return;
    }

    switch (picked.action) {
      case "join":
        await this.joinSession();
        break;
      case "toggleFollow":
        this.toggleFollow();
        break;
      case "addWatch":
        await vscode.commands.executeCommand("ct-vscode.addCollabWatch");
        break;
      case "copyJoinUrl":
        await vscode.env.clipboard.writeText(snap.joinUrl);
        vscode.window.setStatusBarMessage("CodeTracer room URL copied", 2500);
        break;
      case "copyWsUrl":
        await vscode.env.clipboard.writeText(snap.wsUrl);
        vscode.window.setStatusBarMessage("CodeTracer WebSocket URL copied", 2500);
        break;
      case "leave":
        this.leaveSession();
        break;
    }
  }

  public dispose(): void {
    if (this.breakpointGuardTimer) {
      clearTimeout(this.breakpointGuardTimer);
      this.breakpointGuardTimer = undefined;
    }
    if (this.awarenessTimer) {
      clearTimeout(this.awarenessTimer);
      this.awarenessTimer = undefined;
    }
    this.client.dispose();
    for (const d of this.disposables) {
      d.dispose();
    }
    this.disposables.length = 0;
  }

  private registerCommands(): void {
    this.disposables.push(
      vscode.commands.registerCommand(
        "ct-vscode.joinCollabSession",
        (roomUrl?: string, tracePath?: string, displayName?: string) =>
          this.joinSession(roomUrl, tracePath, displayName),
      ),
      vscode.commands.registerCommand(
        "ct-vscode.toggleCollabFollow",
        (follow?: boolean) => {
          if (typeof follow === "boolean") {
            this.setFollow(follow);
            return follow;
          }
          return this.toggleFollow();
        },
      ),
      vscode.commands.registerCommand(
        "ct-vscode.leaveCollabSession",
        () => this.leaveSession(),
      ),
      vscode.commands.registerCommand(
        "ct-vscode.collabMenu",
        () => this.openCollabMenu(),
      ),
      vscode.commands.registerCommand(
        "ct-vscode.addCollabWatch",
        async (expression?: string) => {
          let expr = typeof expression === "string" ? expression.trim() : "";
          if (!expr) {
            const input = await vscode.window.showInputBox({
              title: "CodeTracer: Add Shared Watch Expression",
              prompt: "Expression to watch and share across all connected surfaces",
              placeHolder: "e.g. stacked_percent or invoice.total_cents",
            });
            if (!input || !input.trim()) {
              return false;
            }
            expr = input.trim();
          }
          this.knownWatches.add(expr);
          sessionHost.addWatchExpression(expr);
          this.client.emitWatch(expr, true);
          return true;
        },
      ),
    );
  }

  private registerListeners(): void {
    this.disposables.push(
      vscode.debug.onDidStartDebugSession((session) => {
        if (session.type === DEBUG_TYPE) {
          this.attachDebugSession(session);
        }
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        this.refreshCollabPathCache();
      }),
      vscode.debug.onDidChangeActiveDebugSession((session) => {
        if (session?.type === DEBUG_TYPE) {
          this.attachDebugSession(session);
        }
      }),
      vscode.debug.onDidTerminateDebugSession((session) => {
        if (this.activeDebugSession?.id === session.id) {
          this.activeDebugSession = undefined;
          this.sessionHasMoved = false;
          this.currentPosition = null;
          this.seekInFlight = false;
          this.queuedSeekPos = null;
          this.updateStatusBar(this.client.getState());
        }
      }),
      vscode.debug.registerDebugAdapterTrackerFactory(DEBUG_TYPE, {
        createDebugAdapterTracker: (session) => ({
          onDidSendMessage: (message: unknown) => {
            if (!message || typeof message !== "object") {
              return;
            }
            const msg = message as { type?: string; event?: string; body?: unknown };
            if (msg.type === "event" && msg.event === "ct/complete-move") {
              this.handleCompleteMoveEvent(session, msg.body);
            }
          },
        }),
      }),
      vscode.debug.onDidChangeBreakpoints((e) => {
        this.handleLocalBreakpointChanges(e);
      }),
      sessionHost.onWatchExpressionsChanged((watches, isSnapshot) => {
        this.handleLocalWatchChanges(watches, isSnapshot);
      }),
      sessionHost.onCalltraceSelectionChanged((lineIndex, isSnapshot) => {
        this.handleLocalCalltraceSelection(lineIndex, isSnapshot);
      }),
      vscode.window.onDidChangeActiveTextEditor((editor) => {
        this.scheduleLocalAwareness(editor);
      }),
      vscode.window.onDidChangeTextEditorSelection((ev) => {
        this.scheduleLocalAwareness(ev.textEditor);
      }),
    );
  }

  private attachDebugSession(session: vscode.DebugSession): void {
    const changed = this.activeDebugSession?.id !== session.id;
    this.activeDebugSession = session;
    const cfgTrace = typeof session.configuration?.traceFolder === "string"
      ? normalizeTraceFolder(session.configuration.traceFolder)
      : "";
    if (cfgTrace) {
      this.activeTraceFolder = cfgTrace;
    }
    if (changed) {
      this.sessionHasMoved = false;
      this.currentPosition = null;
      this.watchesPrimed = false;
      this.calltracePrimed = false;
    }
    this.refreshCollabPathCache();
    this.updateStatusBar(this.client.getState());
  }

  private async ensureDebugSessionForTrace(rawTracePath: string): Promise<void> {
    const traceFolder = normalizeTraceFolder(rawTracePath);
    if (!traceFolder) {
      return;
    }
    this.activeTraceFolder = traceFolder;
    this.refreshCollabPathCache();
    if (this.activeDebugSession || this.launchingTraceForRoom) {
      return;
    }
    if (!fs.existsSync(traceFolder)) {
      console.warn("[CodeTracer Collab] Trace folder not found on local disk:", traceFolder);
      return;
    }
    this.launchingTraceForRoom = true;
    try {
      const started = await vscode.debug.startDebugging(undefined, {
        type: DEBUG_TYPE,
        request: "launch",
        name: "CodeTracer Collab",
        cwd: "",
        traceFolder,
      });
      if (!started) {
        console.warn("[CodeTracer Collab] Failed to auto-launch debug session for", traceFolder);
      }
    } catch (err) {
      console.warn("[CodeTracer Collab] Error auto-launching debug session:", err);
    } finally {
      this.launchingTraceForRoom = false;
    }
  }

  private handleCompleteMoveEvent(session: vscode.DebugSession, body: unknown): void {
    if (this.activeDebugSession?.id !== session.id) {
      this.attachDebugSession(session);
    }
    const pos = extractCompleteMovePosition(body);
    if (!pos) {
      return;
    }

    const wasReady = this.sessionHasMoved;
    const prev = this.currentPosition;
    this.currentPosition = pos;
    this.sessionHasMoved = true;

    if (!wasReady) {
      this.client.onSessionReady(pos);
      this.updateStatusBar(this.client.getState());
      return;
    }

    if (prev && prev.rrTicks === pos.rrTicks && prev.line === pos.line && prev.file === pos.file) {
      return;
    }
    this.client.emitPosition(pos);
  }

  private async applyRemotePosition(pos: CollabPosition): Promise<void> {
    const session = this.activeDebugSession ?? (
      vscode.debug.activeDebugSession?.type === DEBUG_TYPE
        ? vscode.debug.activeDebugSession
        : undefined
    );
    if (!session) {
      return;
    }
    if (this.currentPosition && this.currentPosition.rrTicks === pos.rrTicks && pos.rrTicks > 0) {
      return;
    }
    if (this.seekInFlight) {
      this.queuedSeekPos = pos;
      return;
    }

    this.seekInFlight = true;
    try {
      await session.customRequest("ct/goto-ticks", { ticks: pos.rrTicks });
    } catch (err) {
      console.warn("[CodeTracer Collab] ct/goto-ticks failed:", err);
    } finally {
      this.seekInFlight = false;
      const next = this.queuedSeekPos;
      this.queuedSeekPos = null;
      if (next && (!this.currentPosition || this.currentPosition.rrTicks !== next.rrTicks)) {
        void this.applyRemotePosition(next);
      }
    }
  }

  /**
   * Read workspace folders and the recording's source paths once, when the
   * session or trace starts. `readCtfsTrace` loads the whole `.ct` file, so
   * breakpoint handling must reuse this cache.
   */
  private refreshCollabPathCache(): void {
    const roots: string[] = [];
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      if (folder.uri.scheme === "file") {
        roots.push(folder.uri.fsPath);
      }
    }
    let tracePaths: string[] = [];
    if (this.activeTraceFolder) {
      const ctfs = readCtfsTrace(this.activeTraceFolder);
      if (ctfs?.meta.workdir) {
        roots.push(ctfs.meta.workdir);
      }
      roots.push(path.join(this.activeTraceFolder, "files"));
      tracePaths = ctfs?.paths ?? [];
    }
    this.cachedPathRoots = roots;
    this.cachedTracePaths = tracePaths;
    this.pathCacheReady = true;
  }

  private collabPathRoots(): string[] {
    if (!this.pathCacheReady) {
      this.refreshCollabPathCache();
    }
    return this.cachedPathRoots;
  }

  private resolveLocalFilePath(remotePath: string): string {
    const trimmed = String(remotePath || "").trim();
    if (!trimmed) {
      return "";
    }

    const candidates: string[] = [];
    const addCandidate = (candidate: string) => {
      if (candidate && !candidates.includes(candidate)) {
        candidates.push(candidate);
      }
    };

    // Collect every local path that could be the shared file, then pick
    // with the shared-session rule (relative tail, unique basename).
    for (const ed of vscode.window.visibleTextEditors) {
      if (ed.document.uri.scheme === "file") {
        addCandidate(ed.document.uri.fsPath);
      }
    }
    for (const doc of vscode.workspace.textDocuments) {
      if (doc.uri.scheme === "file") {
        addCandidate(doc.uri.fsPath);
      }
    }
    const positionFile = collabUsablePositionFile(
      this.currentPosition?.file,
      Boolean(this.currentPosition?.file && fs.existsSync(this.currentPosition.file)),
    );
    if (positionFile) {
      addCandidate(positionFile);
    }
    if (path.isAbsolute(trimmed) && fs.existsSync(trimmed)) {
      addCandidate(trimmed);
    }
    const withLeadingSlash = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
    if (fs.existsSync(withLeadingSlash)) {
      addCandidate(withLeadingSlash);
    }
    if (this.activeTraceFolder) {
      const stripped = trimmed.replace(/^\/+/, "");
      const bundled = path.join(this.activeTraceFolder, "files", stripped);
      if (fs.existsSync(bundled)) {
        addCandidate(bundled);
      }
      if (!this.pathCacheReady) {
        this.refreshCollabPathCache();
      }
      for (const candidate of this.cachedTracePaths) {
        if (fs.existsSync(candidate)) {
          addCandidate(candidate);
        }
        const copy = path.join(this.activeTraceFolder, "files", candidate.replace(/^\/+/, ""));
        if (fs.existsSync(copy)) {
          addCandidate(copy);
        }
      }
    }

    const picked = pickCollabPath(trimmed, candidates, this.collabPathRoots());
    if (picked) {
      return picked;
    }

    return withLeadingSlash;
  }

  private withBreakpointGuard(fn: () => void): void {
    this.mutatingBreakpoints = true;
    if (this.breakpointGuardTimer) {
      clearTimeout(this.breakpointGuardTimer);
    }
    try {
      fn();
    } finally {
      this.breakpointGuardTimer = setTimeout(() => {
        this.mutatingBreakpoints = false;
        this.breakpointGuardTimer = undefined;
      }, 250);
    }
  }

  private applyRemoteBreakpoint(
    file: string,
    line: number,
    present: boolean,
    condition: string,
    enabled = true,
  ): void {
    if (!file || line <= 0) {
      return;
    }
    const resolved = this.resolveLocalFilePath(file);
    if (!resolved) {
      return;
    }
    const lineZero = line - 1;
    // The local file is already resolved: compare full paths only.
    const matching = vscode.debug.breakpoints.filter((bp): bp is vscode.SourceBreakpoint => {
      if (!(bp instanceof vscode.SourceBreakpoint)) {
        return false;
      }
      return (
        samePathOrBasename(bp.location.uri.fsPath, resolved) &&
        bp.location.range.start.line === lineZero
      );
    });

    this.withBreakpointGuard(() => {
      if (present) {
        if (matching.length > 0) {
          const existing = matching[0];
          const sameCond = (existing.condition ?? "") === (condition || "");
          if (existing.enabled === enabled && sameCond) {
            return;
          }
          vscode.debug.removeBreakpoints(matching);
        }
        const location = new vscode.Location(
          vscode.Uri.file(resolved),
          new vscode.Position(lineZero, 0),
        );
        const bp = new vscode.SourceBreakpoint(
          location,
          enabled,
          condition || undefined,
        );
        vscode.debug.addBreakpoints([bp]);
      } else if (matching.length > 0) {
        vscode.debug.removeBreakpoints(matching);
      }
    });
  }

  private handleLocalBreakpointChanges(event: vscode.BreakpointsChangeEvent): void {
    if (this.mutatingBreakpoints || this.client.isApplyingRemote()) {
      return;
    }
    if (!this.client.getState().connected) {
      return;
    }
    for (const bp of event.added) {
      if (bp instanceof vscode.SourceBreakpoint) {
        this.client.emitBreakpoint(
          bp.location.uri.fsPath,
          bp.location.range.start.line + 1,
          true,
          bp.condition ?? "",
          bp.enabled,
        );
      }
    }
    for (const bp of event.removed) {
      if (bp instanceof vscode.SourceBreakpoint) {
        this.client.emitBreakpoint(
          bp.location.uri.fsPath,
          bp.location.range.start.line + 1,
          false,
          "",
        );
      }
    }
    for (const bp of event.changed) {
      if (bp instanceof vscode.SourceBreakpoint) {
        this.client.emitBreakpoint(
          bp.location.uri.fsPath,
          bp.location.range.start.line + 1,
          true,
          bp.condition ?? "",
          bp.enabled,
        );
      }
    }
  }

  private applyRemoteWatch(expression: string, present: boolean): void {
    const expr = expression.trim();
    if (!expr) {
      return;
    }
    if (present) {
      if (!this.knownWatches.has(expr)) {
        this.knownWatches.add(expr);
        sessionHost.addWatchExpression(expr);
      }
    } else if (this.knownWatches.has(expr)) {
      this.knownWatches.delete(expr);
      sessionHost.removeWatchExpression(expr);
    }
  }

  private handleLocalWatchChanges(watches: string[], isSnapshot: boolean): void {
    const next = new Set(watches.map((w) => w.trim()).filter(Boolean));
    if (!this.watchesPrimed || isSnapshot) {
      this.watchesPrimed = true;
      this.knownWatches = next;
      return;
    }
    if (this.client.isApplyingRemote() || !this.client.getState().connected) {
      this.knownWatches = next;
      return;
    }
    for (const expr of next) {
      if (!this.knownWatches.has(expr)) {
        this.client.emitWatch(expr, true);
      }
    }
    for (const expr of this.knownWatches) {
      if (!next.has(expr)) {
        this.client.emitWatch(expr, false);
      }
    }
    this.knownWatches = next;
  }

  private applyRemoteCalltrace(payload: Record<string, unknown>): void {
    const rawNodeId = payload.nodeId;
    if (rawNodeId === undefined || rawNodeId === null || rawNodeId === "") {
      return;
    }
    const parsed = Number(rawNodeId);
    if (!Number.isFinite(parsed)) {
      return;
    }
    this.lastCalltraceEntry = parsed;
    sessionHost.selectCalltraceEntry(parsed);
  }

  private handleLocalCalltraceSelection(lineIndex: number | null, isSnapshot: boolean): void {
    if (!this.calltracePrimed || isSnapshot) {
      this.calltracePrimed = true;
      this.lastCalltraceEntry = lineIndex;
      return;
    }
    if (lineIndex === this.lastCalltraceEntry) {
      return;
    }
    this.lastCalltraceEntry = lineIndex;
    if (lineIndex === null || this.client.isApplyingRemote() || !this.client.getState().connected) {
      return;
    }
    this.client.emitCalltraceSelect(
      String(lineIndex),
      this.currentPosition?.rrTicks ?? 0,
      this.currentPosition?.function ?? "",
    );
  }

  private scheduleLocalAwareness(editor: vscode.TextEditor | undefined): void {
    if (!editor || editor.document.uri.scheme !== "file") {
      return;
    }
    if (!this.client.getState().connected) {
      return;
    }
    if (this.awarenessTimer) {
      clearTimeout(this.awarenessTimer);
    }
    this.awarenessTimer = setTimeout(() => {
      this.awarenessTimer = undefined;
      const active = vscode.window.activeTextEditor;
      if (!active || active.document.uri.scheme !== "file") {
        return;
      }
      this.client.publishLocalAwareness(
        active.document.uri.fsPath,
        active.selection.active.line + 1,
      );
    }, 250);
  }

  private updateStatusBar(snap: CollabStateSnapshot): void {
    if (snap.connected) {
      const peerCount = Math.max(1, snap.participants.length);
      // Native VS Code compact status bar indicator: subtle Codicon + peer count only.
      this.statusBarItem.text = snap.following
        ? `$(broadcast) ${peerCount}`
        : `$(eye-closed) ${peerCount}`;

      const peerNames = snap.participants.length > 0
        ? snap.participants
          .map((p) => {
            const label = p.displayName || surfaceDisplayLabel(p.surface);
            const suffix = p.following ? "" : " (local)";
            return `${label}${suffix}`;
          })
          .join(", ")
        : snap.displayName;

      const sharedStop = snap.latestSharedPosition
        ? `${basenameOf(snap.latestSharedPosition.file)}:${snap.latestSharedPosition.line} · tick ${snap.latestSharedPosition.rrTicks}`
        : "waiting for step";

      const tip = new vscode.MarkdownString(undefined, true);
      tip.appendMarkdown(`**CodeTracer Live Session** · \`${snap.roomId}\`\n\n`);
      tip.appendMarkdown(
        snap.following
          ? "$(eye) **Following** shared execution\n\n"
          : "$(eye-closed) **Local view** (unfollowed — click to snap back)\n\n",
      );
      tip.appendMarkdown(`**Peers (${peerCount}):** ${peerNames}\n\n`);
      tip.appendMarkdown(`**Shared stop:** \`${sharedStop}\`\n\n`);
      tip.appendMarkdown("_Click to view peers, toggle follow, or leave session_");
      this.statusBarItem.tooltip = tip;
      this.statusBarItem.show();
      return;
    }

    if (snap.connecting) {
      this.statusBarItem.text = "$(sync~spin) …";
      this.statusBarItem.tooltip = `Connecting to CodeTracer collaborative room ${snap.roomId || ""}…`;
      this.statusBarItem.show();
      return;
    }

    if (this.activeDebugSession) {
      this.statusBarItem.text = "$(broadcast)";
      this.statusBarItem.tooltip = "CodeTracer: Join Collaborative Session";
      this.statusBarItem.show();
      return;
    }

    this.statusBarItem.hide();
  }
}

import * as crypto from "crypto";
import * as net from "net";
import * as tls from "tls";

export interface CollabPeer {
  clientId: string;
  displayName: string;
  surface: string;
  role: string;
  following: boolean;
  localFile: string;
  localLine: number;
}

export interface CollabPosition {
  tick: number;
  rrTicks: number;
  file: string;
  line: number;
  frameId: number;
  function: string;
  stepKind?: string;
}

export interface CollabBreakpoint {
  file: string;
  line: number;
  enabled: boolean;
  condition: string;
}

export interface CollabTracepoint {
  file: string;
  line: number;
}

export interface CollabCalltraceState {
  selectedNodeId: string;
  selectedFunction: string;
  selectedTick: number;
  expandedIds: string[];
}

export interface CollabRoomTarget {
  wsUrl: string;
  joinUrl: string;
  roomId: string;
  httpOrigin: string;
  search: string;
}

export type CollabOpKind =
  | "position"
  | "breakpoint_set"
  | "breakpoint_remove"
  | "breakpoint_toggle"
  | "tracepoint_set"
  | "tracepoint_remove"
  | "watch_add"
  | "watch_remove"
  | "calltrace_select"
  | "view_op";

export interface CollabStateSnapshot {
  connected: boolean;
  connecting: boolean;
  roomId: string;
  wsUrl: string;
  joinUrl: string;
  tracePath: string;
  clientId: string;
  displayName: string;
  surface: string;
  following: boolean;
  revision: number;
  participants: CollabPeer[];
  latestSharedPosition: CollabPosition | null;
  sharedBreakpoints: CollabBreakpoint[];
  sharedTracepoints: CollabTracepoint[];
  sharedWatches: string[];
  errorMsg: string;
}

export interface CollabClientHandlers {
  isReady?: () => boolean;
  getTracePath?: () => string;
  getCurrentPosition?: () => CollabPosition | null;
  onTracePathDiscovered?: (tracePath: string) => void;
  applyPosition?: (pos: CollabPosition) => void;
  applyBreakpoint?: (file: string, line: number, present: boolean, condition: string, enabled?: boolean) => void;
  applyTracepoint?: (file: string, line: number, present: boolean) => void;
  applyWatch?: (expression: string, present: boolean) => void;
  applyCalltrace?: (payload: Record<string, unknown>) => void;
  /** Workspace folders and the trace source root, cached for the session. */
  getPathRoots?: () => string[];
}

const SURFACE_LABELS: Record<string, string> = {
  desktop: "Desktop",
  web: "Web",
  vscode: "VS Code",
  tui: "TUI",
  nvim: "Neovim",
  neovim: "Neovim",
  emacs: "Emacs",
};

export function surfaceDisplayLabel(surface: string): string {
  const key = String(surface || "web").toLowerCase();
  return SURFACE_LABELS[key] || (surface ? surface : "Peer");
}

/** Roots used to compare shared-session paths that live under different checkout folders. */
export interface CollabPathMatchOptions {
  /** Workspace folders and/or the trace source root, when known. */
  roots?: string[];
  /**
   * Local candidates when resolving a remote path. Bare-name matching is
   * allowed only when this list has exactly one file with that name.
   */
  candidates?: string[];
  /**
   * Path rules for this comparison. Tests pass `win32` or `darwin` so the
   * table holds on every host; production uses `process.platform`.
   */
  platform?: NodeJS.Platform;
}

function collabPathPlatform(platform?: NodeJS.Platform): "win32" | "darwin" | "linux" {
  const value = platform ?? process.platform;
  if (value === "win32" || value === "darwin") {
    return value;
  }
  return "linux";
}

function normalizeCollabPath(filePath: string, platform?: NodeJS.Platform): string {
  const os = collabPathPlatform(platform);
  let norm = String(filePath || "").trim().replace(/\\/g, "/");
  if (!norm) {
    return "";
  }
  const unc = norm.startsWith("//");
  norm = norm.replace(/\/{2,}/g, "/");
  if (unc) {
    norm = `/${norm}`;
  }
  if (norm.length > 1 && norm.endsWith("/") && !/^[A-Za-z]:\/$/.test(norm)) {
    norm = norm.replace(/\/+$/, "");
  }
  // Windows and macOS default volumes compare paths without letter case.
  if (os === "win32" || os === "darwin") {
    norm = norm.toLowerCase();
  }
  return norm;
}

function collabPathSegments(filePath: string, platform?: NodeJS.Platform): string[] {
  const norm = normalizeCollabPath(filePath, platform);
  if (!norm) {
    return [];
  }
  return norm.split("/").filter((part) => part.length > 0);
}

function collabPathIsBare(filePath: string, platform?: NodeJS.Platform): boolean {
  const segments = collabPathSegments(filePath, platform);
  return segments.length === 1 && !segments[0].includes(":");
}

function commonTailLength(a: string, b: string, platform?: NodeJS.Platform): number {
  const sa = collabPathSegments(a, platform);
  const sb = collabPathSegments(b, platform);
  let n = 0;
  while (
    n < sa.length &&
    n < sb.length &&
    sa[sa.length - 1 - n] === sb[sb.length - 1 - n]
  ) {
    n += 1;
  }
  return n;
}

function relativeToRoot(
  filePath: string,
  root: string,
  platform?: NodeJS.Platform,
): string | null {
  const file = normalizeCollabPath(filePath, platform);
  const base = normalizeCollabPath(root, platform);
  if (!file || !base) {
    return null;
  }
  if (file === base) {
    return "";
  }
  const prefix = `${base}/`;
  if (file.startsWith(prefix)) {
    return file.slice(prefix.length);
  }
  return null;
}

function relativeUnderRoots(
  filePath: string,
  roots: string[],
  platform?: NodeJS.Platform,
): string | null {
  let best: string | null = null;
  let bestLen = -1;
  for (const root of roots) {
    const rel = relativeToRoot(filePath, root, platform);
    if (rel === null) {
      continue;
    }
    const rootLen = normalizeCollabPath(root, platform).length;
    if (rootLen > bestLen) {
      best = rel;
      bestLen = rootLen;
    }
  }
  return best;
}

function uniqueBareNameMatch(
  a: string,
  b: string,
  candidates: string[],
  platform?: NodeJS.Platform,
): boolean {
  const baseA = collabPathSegments(a, platform).pop();
  const baseB = collabPathSegments(b, platform).pop();
  if (!baseA || baseA !== baseB) {
    return false;
  }
  if (candidates.length === 0) {
    return true;
  }
  const named = [...new Set(
    candidates
      .map((candidate) => normalizeCollabPath(candidate, platform))
      .filter((candidate) => collabPathSegments(candidate, platform).pop() === baseA),
  )];
  return named.length === 1;
}

function linuxCaseVariantOfRoot(
  filePath: string,
  roots: string[],
  platform?: NodeJS.Platform,
): boolean {
  if (collabPathPlatform(platform) !== "linux") {
    return false;
  }
  const foldedPath = filePath.toLowerCase();
  return roots.some((root) => {
    const foldedRoot = root.toLowerCase();
    return foldedPath === foldedRoot || foldedPath.startsWith(`${foldedRoot}/`);
  });
}

function pathMatchesRelative(
  filePath: string,
  relative: string,
  candidates: string[],
  platform?: NodeJS.Platform,
): boolean {
  if (!relative) {
    return false;
  }
  const pathNorm = normalizeCollabPath(filePath, platform);
  if (pathNorm === relative || pathNorm.endsWith(`/${relative}`)) {
    return true;
  }
  if (collabPathIsBare(pathNorm, platform)) {
    return uniqueBareNameMatch(pathNorm, relative, candidates, platform);
  }
  return false;
}

/**
 * True when two shared-session paths name the same source file.
 *
 * The comparison uses only the strings and the options: it does not look
 * at the editor or the disk. Peers keep the project in different folders,
 * so a full-path compare is too strict and a basename compare is too
 * loose. The rule is:
 * 1. identical paths match after slash, drive-letter and platform case
 *    normalisation;
 * 2. when a workspace folder or trace source root is known, compare the
 *    whole path relative to that root — `/proj/a/src/main.py` and
 *    `/proj/b/src/main.py` stay different under root `/proj`;
 * 3. a path that is not under a known root matches a rooted path when it
 *    is the same relative path (another checkout) or a bare name;
 * 4. the bare name is used only when one side has no folder, and only
 *    when `candidates` is empty or contains exactly one file with that
 *    name. Callers must not put the incoming operation path into
 *    `candidates`, or a unique bare name is counted twice;
 * 5. with no roots and two paths that both contain a folder, only the
 *    normalised full paths match. After a local file has been resolved,
 *    callers pass no roots and no candidates so this full-path rule is
 *    the one that runs.
 */
export function samePathOrBasename(
  a: string,
  b: string,
  options?: CollabPathMatchOptions,
): boolean {
  const platform = options?.platform;
  const na = normalizeCollabPath(a, platform);
  const nb = normalizeCollabPath(b, platform);
  if (!na || !nb) {
    return false;
  }
  if (na === nb) {
    return true;
  }

  const roots = (options?.roots ?? [])
    .map((root) => normalizeCollabPath(root, platform))
    .filter(Boolean);
  const candidates = options?.candidates ?? [];

  if (roots.length > 0) {
    const ra = relativeUnderRoots(na, roots, platform);
    const rb = relativeUnderRoots(nb, roots, platform);
    if (ra !== null && rb !== null) {
      return Boolean(ra) && ra === rb;
    }
    if (ra !== null && rb === null) {
      if (linuxCaseVariantOfRoot(nb, roots, platform)) {
        return false;
      }
      return pathMatchesRelative(nb, ra, candidates, platform);
    }
    if (rb !== null && ra === null) {
      if (linuxCaseVariantOfRoot(na, roots, platform)) {
        return false;
      }
      return pathMatchesRelative(na, rb, candidates, platform);
    }
  }

  if (collabPathIsBare(na, platform) || collabPathIsBare(nb, platform)) {
    return uniqueBareNameMatch(na, nb, candidates, platform);
  }
  return false;
}

/**
 * A path from the recording machine is a local candidate only when that
 * file is present on this disk.
 */
export function collabUsablePositionFile(
  filePath: string | undefined,
  exists: boolean,
): string | undefined {
  const trimmed = String(filePath || "").trim();
  if (!trimmed || !exists) {
    return undefined;
  }
  return trimmed;
}

/**
 * Choose the local path that corresponds to `remotePath`.
 * Returns undefined when the match is ambiguous.
 */
export function pickCollabPath(
  remotePath: string,
  candidates: string[],
  roots: string[] = [],
): string | undefined {
  const remote = normalizeCollabPath(remotePath);
  const unique = [...new Set(candidates.map((c) => normalizeCollabPath(c)).filter(Boolean))];
  if (!remote || unique.length === 0) {
    return undefined;
  }

  const exact = unique.filter((c) => c === remote);
  if (exact.length === 1) {
    return candidates.find((c) => normalizeCollabPath(c) === exact[0]);
  }

  const options: CollabPathMatchOptions = { roots, candidates: unique };
  const matched = unique.filter((c) => samePathOrBasename(c, remote, options));
  if (matched.length === 1) {
    return candidates.find((c) => normalizeCollabPath(c) === matched[0]);
  }
  if (matched.length > 1) {
    return undefined;
  }

  // Candidates outside every known root (for example a checkout opened
  // from another folder) still resolve when exactly one of them shares a
  // folder-qualified tail with the remote path.
  const tailMatched = unique.filter((c) => commonTailLength(c, remote) >= 2);
  if (tailMatched.length !== 1) {
    return undefined;
  }
  return candidates.find((c) => normalizeCollabPath(c) === tailMatched[0]);
}

function pathsReferToSameFile(
  a: string,
  b: string,
  pool: string[],
  roots: string[],
): boolean {
  return samePathOrBasename(a, b, { candidates: pool, roots });
}

/**
 * Normalize a room join URL (`ws://.../collab/ws/<room>`, `http://.../collab/join/<room>`,
 * or `http://host:port?room=<room>`) into canonical WS + HTTP join URLs.
 */
export function normalizeCollabTarget(rawInput: string): CollabRoomTarget | null {
  const raw = String(rawInput || "").trim();
  if (!raw) {
    return null;
  }

  if (raw.startsWith("ws://") || raw.startsWith("wss://")) {
    try {
      const u = new URL(raw);
      const wsPrefix = "/collab/ws/";
      const joinPrefix = "/collab/join/";
      let roomId = "live";
      let wsPath = u.pathname;
      if (u.pathname.startsWith(wsPrefix)) {
        roomId = decodeURIComponent(u.pathname.slice(wsPrefix.length).split("/")[0] || "live");
      } else if (u.pathname.startsWith(joinPrefix)) {
        roomId = decodeURIComponent(u.pathname.slice(joinPrefix.length).split("/")[0] || "live");
        wsPath = `${wsPrefix}${encodeURIComponent(roomId)}`;
      } else if (u.searchParams.get("room")) {
        roomId = String(u.searchParams.get("room") || "live");
        wsPath = `${wsPrefix}${encodeURIComponent(roomId)}`;
      } else {
        wsPath = `${wsPrefix}${encodeURIComponent(roomId)}`;
      }
      const httpProto = u.protocol === "wss:" ? "https:" : "http:";
      const httpOrigin = `${httpProto}//${u.host}`;
      const wsUrl = `${u.protocol}//${u.host}${wsPath}${u.search}`;
      const joinUrl = `${httpOrigin}/collab/join/${encodeURIComponent(roomId)}${u.search}`;
      return { wsUrl, joinUrl, roomId, httpOrigin, search: u.search };
    } catch {
      return null;
    }
  }

  if (raw.startsWith("http://") || raw.startsWith("https://")) {
    try {
      const u = new URL(raw);
      const wsProto = u.protocol === "https:" ? "wss:" : "ws:";
      const joinPrefix = "/collab/join/";
      const wsPrefix = "/collab/ws/";
      let roomId = "live";
      if (u.pathname.startsWith(joinPrefix)) {
        roomId = decodeURIComponent(u.pathname.slice(joinPrefix.length).split("/")[0] || "live");
      } else if (u.pathname.startsWith(wsPrefix)) {
        roomId = decodeURIComponent(u.pathname.slice(wsPrefix.length).split("/")[0] || "live");
      } else if (u.searchParams.get("room")) {
        roomId = String(u.searchParams.get("room") || "live");
      }
      const wsUrl = `${wsProto}//${u.host}/collab/ws/${encodeURIComponent(roomId)}${u.search}`;
      const joinUrl = `${u.origin}/collab/join/${encodeURIComponent(roomId)}${u.search}`;
      return { wsUrl, joinUrl, roomId, httpOrigin: u.origin, search: u.search };
    } catch {
      return null;
    }
  }

  return null;
}

/**
 * Minimal zero-dependency RFC 6455 WebSocket client over Node's built-in `net`/`tls`.
 * Keeps the extension dependency-free (no lockfile diffs) and works identically across
 * all Node/Electron host versions.
 */
export class RawWsClient {
  private socket: net.Socket | tls.TLSSocket | undefined;
  private handshakeDone = false;
  private closed = false;
  private recvBuf: Buffer = Buffer.alloc(0);
  private fragChunks: Buffer[] = [];
  private fragOpcode = 0;

  public onOpen?: () => void;
  public onMessage?: (text: string) => void;
  public onClose?: (code: number, reason: string) => void;
  public onError?: (err: Error) => void;

  constructor(private readonly url: string) {}

  public isOpen(): boolean {
    return this.handshakeDone && !this.closed && Boolean(this.socket && !this.socket.destroyed);
  }

  public connect(): void {
    let parsed: URL;
    try {
      parsed = new URL(this.url);
    } catch (err) {
      this.emitError(err instanceof Error ? err : new Error(String(err)));
      this.emitClose(1006, "invalid url");
      return;
    }

    const isTls = parsed.protocol === "wss:";
    const host = parsed.hostname || "127.0.0.1";
    const port = parsed.port ? Number(parsed.port) : (isTls ? 443 : 80);
    const pathAndQuery = `${parsed.pathname || "/"}${parsed.search || ""}`;
    const hostHeader = parsed.port ? `${host}:${port}` : host;
    const wsKey = crypto.randomBytes(16).toString("base64");

    const onConnect = () => {
      if (!this.socket || this.closed) {
        return;
      }
      const request = [
        `GET ${pathAndQuery} HTTP/1.1`,
        `Host: ${hostHeader}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${wsKey}`,
        "Sec-WebSocket-Version: 13",
        "",
        "",
      ].join("\r\n");
      this.socket.write(request);
    };

    const socket = isTls
      ? tls.connect({ host, port, servername: host }, onConnect)
      : net.createConnection({ host, port }, onConnect);
    this.socket = socket;

    socket.on("data", (chunk: Buffer) => {
      if (this.closed) {
        return;
      }
      this.recvBuf = Buffer.concat([this.recvBuf, chunk]);
      if (!this.handshakeDone) {
        const headerEnd = this.recvBuf.indexOf("\r\n\r\n");
        if (headerEnd < 0) {
          if (this.recvBuf.length > 16384) {
            this.failHandshake("WebSocket upgrade response headers too large");
          }
          return;
        }
        const headerText = this.recvBuf.subarray(0, headerEnd).toString("utf8");
        this.recvBuf = this.recvBuf.subarray(headerEnd + 4);
        const firstLine = headerText.split("\r\n")[0] || "";
        if (!/^HTTP\/1\.1\s+101\b/i.test(firstLine)) {
          this.failHandshake(`WebSocket upgrade refused: ${firstLine}`);
          return;
        }
        this.handshakeDone = true;
        this.onOpen?.();
      }
      this.drainFrames();
    });

    socket.on("error", (err: Error) => {
      this.emitError(err);
    });

    socket.on("close", () => {
      this.emitClose(1006, "socket closed");
    });
  }

  public sendText(text: string): boolean {
    if (!this.isOpen() || !this.socket) {
      return false;
    }
    try {
      const frame = encodeClientFrame(0x1, Buffer.from(text, "utf8"));
      this.socket.write(frame);
      return true;
    } catch (err) {
      this.emitError(err instanceof Error ? err : new Error(String(err)));
      return false;
    }
  }

  public close(code = 1000, reason = ""): void {
    if (this.closed) {
      return;
    }
    if (this.isOpen() && this.socket) {
      try {
        const reasonBuf = Buffer.from(reason, "utf8");
        const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
        payload.writeUInt16BE(code, 0);
        reasonBuf.copy(payload, 2);
        this.socket.write(encodeClientFrame(0x8, payload));
      } catch {
        // Ignore write failures while closing.
      }
    }
    this.emitClose(code, reason);
    try {
      this.socket?.destroy();
    } catch {
      // Ignore destroy failures.
    }
  }

  private failHandshake(message: string): void {
    this.emitError(new Error(message));
    this.emitClose(1002, message);
    try {
      this.socket?.destroy();
    } catch {
      // Ignore.
    }
  }

  private emitError(err: Error): void {
    if (!this.closed) {
      this.onError?.(err);
    }
  }

  private emitClose(code: number, reason: string): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.handshakeDone = false;
    this.onClose?.(code, reason);
  }

  private drainFrames(): void {
    while (!this.closed && this.recvBuf.length >= 2) {
      const b0 = this.recvBuf[0];
      const b1 = this.recvBuf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this.recvBuf.length < offset + 2) {
          return;
        }
        payloadLen = this.recvBuf.readUInt16BE(offset);
        offset += 2;
      } else if (payloadLen === 127) {
        if (this.recvBuf.length < offset + 8) {
          return;
        }
        const hi = this.recvBuf.readUInt32BE(offset);
        const lo = this.recvBuf.readUInt32BE(offset + 4);
        payloadLen = hi * 0x100000000 + lo;
        offset += 8;
      }

      let maskKey: Buffer | undefined;
      if (masked) {
        if (this.recvBuf.length < offset + 4) {
          return;
        }
        maskKey = this.recvBuf.subarray(offset, offset + 4);
        offset += 4;
      }

      if (this.recvBuf.length < offset + payloadLen) {
        return;
      }

      const payload = Buffer.from(this.recvBuf.subarray(offset, offset + payloadLen));
      this.recvBuf = this.recvBuf.subarray(offset + payloadLen);

      if (maskKey) {
        for (let i = 0; i < payload.length; i++) {
          payload[i] ^= maskKey[i & 3];
        }
      }

      if (opcode === 0x9) {
        // Ping -> Pong
        if (this.socket && !this.socket.destroyed) {
          try {
            this.socket.write(encodeClientFrame(0xa, payload));
          } catch {
            // Ignore.
          }
        }
        continue;
      }

      if (opcode === 0xa) {
        // Pong
        continue;
      }

      if (opcode === 0x8) {
        // Close
        let closeCode = 1000;
        let closeReason = "";
        if (payload.length >= 2) {
          closeCode = payload.readUInt16BE(0);
          closeReason = payload.subarray(2).toString("utf8");
        }
        this.emitClose(closeCode, closeReason);
        try {
          this.socket?.destroy();
        } catch {
          // Ignore.
        }
        return;
      }

      if (opcode === 0x1 || opcode === 0x2) {
        this.fragOpcode = opcode;
        this.fragChunks = [payload];
      } else if (opcode === 0x0) {
        this.fragChunks.push(payload);
      } else {
        continue;
      }

      if (fin) {
        const full = Buffer.concat(this.fragChunks);
        const messageOpcode = this.fragOpcode;
        this.fragChunks = [];
        this.fragOpcode = 0;
        if (messageOpcode === 0x1) {
          this.onMessage?.(full.toString("utf8"));
        }
      }
    }
  }
}

function encodeClientFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let headerLen = 2;
  if (len >= 126 && len <= 65535) {
    headerLen += 2;
  } else if (len > 65535) {
    headerLen += 8;
  }
  const mask = crypto.randomBytes(4);
  const out = Buffer.allocUnsafe(headerLen + 4 + len);
  out[0] = 0x80 | (opcode & 0x0f);
  if (len < 126) {
    out[1] = 0x80 | len;
  } else if (len <= 65535) {
    out[1] = 0x80 | 126;
    out.writeUInt16BE(len, 2);
  } else {
    out[1] = 0x80 | 127;
    const hi = Math.floor(len / 0x100000000);
    const lo = len >>> 0;
    out.writeUInt32BE(hi, 2);
    out.writeUInt32BE(lo, 6);
  }
  mask.copy(out, headerLen);
  const dataOffset = headerLen + 4;
  for (let i = 0; i < len; i++) {
    out[dataOffset + i] = payload[i] ^ mask[i & 3];
  }
  return out;
}

function parsePosition(raw: unknown): CollabPosition | null {
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const rrTicksRaw = obj.rrTicks !== undefined ? Number(obj.rrTicks) : Number(obj.tick ?? 0);
  const tickRaw = obj.tick !== undefined ? Number(obj.tick) : rrTicksRaw;
  const rrTicks = Number.isFinite(rrTicksRaw) ? rrTicksRaw : 0;
  const tick = Number.isFinite(tickRaw) ? tickRaw : rrTicks;
  const file = String(obj.file ?? "");
  const line = Number(obj.line ?? 0);
  if (rrTicks <= 0 && tick <= 0 && line <= 0 && !file) {
    return null;
  }
  return {
    tick,
    rrTicks,
    file,
    line: Number.isFinite(line) ? line : 0,
    frameId: Number.isFinite(Number(obj.frameId ?? 0)) ? Number(obj.frameId ?? 0) : 0,
    function: String(obj.function ?? obj.func ?? ""),
    stepKind: typeof obj.stepKind === "string" ? obj.stepKind : "",
  };
}

function parseParticipants(raw: unknown): CollabPeer[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: CollabPeer[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") {
      continue;
    }
    const obj = item as Record<string, unknown>;
    const surface = String(obj.surface ?? "web").toLowerCase();
    out.push({
      clientId: String(obj.clientId ?? ""),
      displayName: String(obj.displayName ?? surfaceDisplayLabel(surface)),
      surface,
      role: String(obj.role ?? "driver"),
      following: obj.following !== false,
      localFile: String(obj.localFile ?? ""),
      localLine: Number.isFinite(Number(obj.localLine ?? 0)) ? Number(obj.localLine ?? 0) : 0,
    });
  }
  return out;
}

function randomClientId(surface: string): string {
  return `${surface}-${crypto.randomBytes(3).toString("hex")}`;
}

export class CollabClient {
  private ws: RawWsClient | undefined;
  private connected = false;
  private connecting = false;
  private roomId = "";
  private wsUrl = "";
  private joinUrl = "";
  private tracePath = "";
  private readonly surface: string;
  private clientId: string;
  private displayName: string;
  private following = true;
  private revision = 0;
  private seq = 0;
  private participants: CollabPeer[] = [];
  private latestSharedPosition: CollabPosition | null = null;
  private sharedBreakpoints: CollabBreakpoint[] = [];
  private sharedTracepoints: CollabTracepoint[] = [];
  private sharedWatches: string[] = [];
  private errorMsg = "";

  private seenOpIds = new Set<string>();
  private applyingRemote = false;
  private remoteGuardTimer: NodeJS.Timeout | undefined;
  private lastRemoteSeekTick = -1;
  private lastRemoteSeekAt = 0;
  private pendingSnapshot: Record<string, unknown> | null = null;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private manualDisconnect = false;

  private handlers: CollabClientHandlers;
  private stateListeners = new Set<(state: CollabStateSnapshot) => void>();

  constructor(handlers: CollabClientHandlers = {}, surface = "vscode") {
    this.handlers = handlers;
    this.surface = surface.toLowerCase();
    this.clientId = randomClientId(this.surface);
    this.displayName = surfaceDisplayLabel(this.surface);
  }

  public setHandlers(handlers: CollabClientHandlers): void {
    this.handlers = handlers;
  }

  public onStateChange(listener: (state: CollabStateSnapshot) => void): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  public isApplyingRemote(): boolean {
    return this.applyingRemote;
  }

  private pathRoots(): string[] {
    try {
      return this.handlers.getPathRoots?.() ?? [];
    } catch {
      return [];
    }
  }

  public getState(): CollabStateSnapshot {
    return {
      connected: this.connected,
      connecting: this.connecting,
      roomId: this.roomId,
      wsUrl: this.wsUrl,
      joinUrl: this.joinUrl,
      tracePath: this.tracePath,
      clientId: this.clientId,
      displayName: this.displayName,
      surface: this.surface,
      following: this.following,
      revision: this.revision,
      participants: this.participants.map((p) => ({ ...p })),
      latestSharedPosition: this.latestSharedPosition ? { ...this.latestSharedPosition } : null,
      sharedBreakpoints: this.sharedBreakpoints.map((b) => ({ ...b })),
      sharedTracepoints: this.sharedTracepoints.map((t) => ({ ...t })),
      sharedWatches: [...this.sharedWatches],
      errorMsg: this.errorMsg,
    };
  }

  public connect(rawTarget: string, opts?: { displayName?: string; tracePath?: string }): boolean {
    const resolved = normalizeCollabTarget(rawTarget);
    if (!resolved) {
      this.errorMsg = "Enter a valid room URL (ws://.../collab/ws/<room> or http://.../collab/join/<room>)";
      this.notifyState();
      return false;
    }

    if (opts?.displayName && opts.displayName.trim()) {
      this.displayName = opts.displayName.trim();
    }
    if (opts?.tracePath && opts.tracePath.trim()) {
      this.tracePath = opts.tracePath.trim();
    }

    this.disconnectInternal(true);
    this.manualDisconnect = false;
    this.errorMsg = "";
    this.connecting = true;
    this.roomId = resolved.roomId;
    this.wsUrl = resolved.wsUrl;
    this.joinUrl = resolved.joinUrl;
    this.notifyState();

    const ws = new RawWsClient(resolved.wsUrl);
    this.ws = ws;

    ws.onOpen = () => {
      if (this.ws !== ws) {
        return;
      }
      this.connecting = false;
      this.connected = true;
      this.errorMsg = "";
      const tracePath = this.tracePath || this.handlers.getTracePath?.() || "";
      this.sendRaw({
        type: "hello",
        clientId: this.clientId,
        displayName: this.displayName,
        surface: this.surface,
        tracePath,
        following: this.following,
      });
      this.notifyState();
    };

    ws.onMessage = (text: string) => {
      if (this.ws !== ws) {
        return;
      }
      let msg: unknown;
      try {
        msg = JSON.parse(text);
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object") {
        return;
      }
      const record = msg as Record<string, unknown>;
      const msgType = String(record.type ?? "");
      if (msgType === "snapshot") {
        this.applySnapshotNow(record);
      } else if (msgType === "presence") {
        this.participants = parseParticipants(record.participants);
        if (typeof record.revision === "number") {
          this.revision = record.revision;
        }
        this.notifyState();
      } else if (msgType === "op") {
        this.applyRemoteOp(record);
      }
    };

    ws.onError = (err: Error) => {
      if (this.ws !== ws) {
        return;
      }
      this.errorMsg = err.message || "Could not connect to collaboration room hub";
      this.notifyState();
    };

    ws.onClose = () => {
      if (this.ws !== ws) {
        return;
      }
      this.connected = false;
      this.connecting = false;
      this.ws = undefined;
      this.notifyState();

      if (!this.manualDisconnect && this.wsUrl) {
        this.clearReconnectTimer();
        this.reconnectTimer = setTimeout(() => {
          if (!this.manualDisconnect && !this.connected && this.wsUrl) {
            this.connect(this.wsUrl, { displayName: this.displayName, tracePath: this.tracePath });
          }
        }, 1500);
      }
    };

    ws.connect();
    return true;
  }

  public disconnect(): void {
    this.disconnectInternal(false);
  }

  public dispose(): void {
    this.disconnectInternal(false);
    this.stateListeners.clear();
  }

  public setFollowing(nextFollow: boolean): void {
    const want = Boolean(nextFollow);
    if (this.following === want) {
      return;
    }
    this.following = want;
    this.sendRaw({
      type: "awareness",
      clientId: this.clientId,
      surface: this.surface,
      following: this.following,
    });
    if (this.following && this.latestSharedPosition) {
      this.applyRemotePosition(this.latestSharedPosition);
    }
    this.notifyState();
  }

  public publishLocalAwareness(localFile: string, localLine: number): void {
    if (!this.connected) {
      return;
    }
    this.sendRaw({
      type: "awareness",
      clientId: this.clientId,
      surface: this.surface,
      following: this.following,
      localFile,
      localLine,
    });
  }

  public onSessionReady(currentPos?: CollabPosition | null): void {
    if (this.pendingSnapshot) {
      const snap = this.pendingSnapshot;
      this.pendingSnapshot = null;
      this.applySnapshotNow(snap);
      return;
    }
    if (this.connected && !this.latestSharedPosition) {
      const pos = currentPos ?? this.handlers.getCurrentPosition?.() ?? null;
      if (pos && (pos.line > 0 || pos.rrTicks > 0 || pos.tick > 0)) {
        this.emitPosition(pos);
      }
    }
  }

  public emitOp(kind: CollabOpKind, payload: Record<string, unknown>): boolean {
    if (!this.connected) {
      return false;
    }
    if (this.applyingRemote) {
      return false;
    }
    if (kind === "position") {
      const parsed = parsePosition(payload);
      if (!parsed) {
        return false;
      }
      const tick = parsed.rrTicks;
      if (tick === this.lastRemoteSeekTick && (Date.now() - this.lastRemoteSeekAt) < 1500) {
        return false;
      }
      this.latestSharedPosition = parsed;
      if (!this.following) {
        // Explicit local step re-engages shared driving/following.
        this.following = true;
        this.sendRaw({
          type: "awareness",
          clientId: this.clientId,
          surface: this.surface,
          following: true,
        });
      }
      this.notifyState();
    } else if (kind === "breakpoint_set") {
      this.upsertLocalBreakpoint(
        String(payload.file ?? ""),
        Number(payload.line ?? 0),
        payload.enabled !== false,
        String(payload.condition ?? ""),
      );
    } else if (kind === "breakpoint_remove") {
      this.removeLocalBreakpoint(String(payload.file ?? ""), Number(payload.line ?? 0));
    } else if (kind === "watch_add") {
      const expr = String(payload.expression ?? "").trim();
      if (expr && !this.sharedWatches.includes(expr)) {
        this.sharedWatches.push(expr);
      }
    } else if (kind === "watch_remove") {
      const expr = String(payload.expression ?? "").trim();
      if (expr) {
        this.sharedWatches = this.sharedWatches.filter((w) => w !== expr);
      }
    }

    this.seq += 1;
    const opId = `${this.clientId}:${this.seq}`;
    this.markSeenOp(opId);
    return this.sendRaw({
      type: "op",
      opId,
      actorId: this.clientId,
      surface: this.surface,
      seq: this.seq,
      kind,
      payload,
    });
  }

  public emitPosition(pos: CollabPosition): boolean {
    return this.emitOp("position", {
      tick: pos.tick,
      rrTicks: pos.rrTicks,
      file: pos.file,
      line: pos.line,
      frameId: pos.frameId,
      function: pos.function,
      stepKind: pos.stepKind ?? "",
    });
  }

  /**
   * Share a local breakpoint change.
   *
   * `present` means the breakpoint still exists. Enable/disable is a
   * separate `enabled` flag on `breakpoint_set` so a disabled breakpoint
   * stays on the peer instead of being removed. Older peers that ignore
   * `enabled` still see a set breakpoint (`enabled` defaults to true).
   */
  public emitBreakpoint(
    file: string,
    line: number,
    present: boolean,
    condition = "",
    enabled = true,
  ): boolean {
    if (present) {
      return this.emitOp("breakpoint_set", { file, line, enabled: Boolean(enabled), condition });
    }
    return this.emitOp("breakpoint_remove", { file, line });
  }

  public emitTracepoint(file: string, line: number, present: boolean): boolean {
    return this.emitOp(present ? "tracepoint_set" : "tracepoint_remove", { file, line });
  }

  public emitWatch(expression: string, present: boolean): boolean {
    const expr = expression.trim();
    if (!expr) {
      return false;
    }
    return this.emitOp(present ? "watch_add" : "watch_remove", { expression: expr });
  }

  public emitCalltraceSelect(nodeId: string, tick = 0, func = ""): boolean {
    return this.emitOp("calltrace_select", {
      nodeId,
      tick,
      function: func,
    });
  }

  private disconnectInternal(silent: boolean): void {
    this.manualDisconnect = true;
    this.clearReconnectTimer();
    if (this.remoteGuardTimer) {
      clearTimeout(this.remoteGuardTimer);
      this.remoteGuardTimer = undefined;
    }
    this.applyingRemote = false;
    if (this.ws) {
      const current = this.ws;
      this.ws = undefined;
      current.close(1000, "client disconnect");
    }
    this.connected = false;
    this.connecting = false;
    if (!silent) {
      this.roomId = "";
      this.wsUrl = "";
      this.joinUrl = "";
      this.participants = [];
      this.latestSharedPosition = null;
      this.sharedBreakpoints = [];
      this.sharedTracepoints = [];
      this.sharedWatches = [];
      this.pendingSnapshot = null;
      this.errorMsg = "";
    }
    this.notifyState();
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }

  private notifyState(): void {
    const snap = this.getState();
    for (const listener of [...this.stateListeners]) {
      try {
        listener(snap);
      } catch {
        // Isolate listener failures.
      }
    }
  }

  private sendRaw(obj: Record<string, unknown>): boolean {
    if (!this.ws || !this.ws.isOpen()) {
      return false;
    }
    return this.ws.sendText(JSON.stringify(obj));
  }

  private markSeenOp(opId: string): boolean {
    if (!opId) {
      return true;
    }
    if (this.seenOpIds.has(opId)) {
      return false;
    }
    this.seenOpIds.add(opId);
    if (this.seenOpIds.size > 1500) {
      const oldest = this.seenOpIds.values().next().value;
      if (oldest !== undefined) {
        this.seenOpIds.delete(oldest);
      }
    }
    return true;
  }

  private withRemoteGuard(fn: () => void): void {
    this.applyingRemote = true;
    if (this.remoteGuardTimer) {
      clearTimeout(this.remoteGuardTimer);
    }
    try {
      fn();
    } finally {
      this.remoteGuardTimer = setTimeout(() => {
        this.applyingRemote = false;
        this.remoteGuardTimer = undefined;
      }, 200);
    }
  }

  private isSessionReady(): boolean {
    if (!this.handlers.isReady) {
      return true;
    }
    try {
      return Boolean(this.handlers.isReady());
    } catch {
      return false;
    }
  }

  private applyRemotePosition(pos: CollabPosition): void {
    this.latestSharedPosition = pos;
    if (!this.following) {
      this.notifyState();
      return;
    }
    this.lastRemoteSeekTick = pos.rrTicks;
    this.lastRemoteSeekAt = Date.now();
    this.withRemoteGuard(() => {
      this.handlers.applyPosition?.(pos);
    });
    this.notifyState();
  }

  private upsertLocalBreakpoint(file: string, line: number, enabled: boolean, condition: string): void {
    if (!file || line <= 0) {
      return;
    }
    const pool = this.sharedBreakpoints.map((b) => b.file);
    const idx = this.sharedBreakpoints.findIndex((b) =>
      pathsReferToSameFile(b.file, file, pool, this.pathRoots()) && b.line === line
    );
    const entry: CollabBreakpoint = { file, line, enabled, condition };
    if (idx >= 0) {
      this.sharedBreakpoints[idx] = entry;
    } else {
      this.sharedBreakpoints.push(entry);
    }
  }

  private removeLocalBreakpoint(file: string, line: number): void {
    if (!file || line <= 0) {
      return;
    }
    const pool = this.sharedBreakpoints.map((b) => b.file);
    this.sharedBreakpoints = this.sharedBreakpoints.filter(
      (b) => !(pathsReferToSameFile(b.file, file, pool, this.pathRoots()) && b.line === line),
    );
  }

  private applySnapshotNow(snap: Record<string, unknown>): void {
    this.revision = Number(snap.revision ?? 0);
    this.participants = parseParticipants(snap.participants);
    const discoveredTrace = typeof snap.tracePath === "string" ? snap.tracePath.trim() : "";
    if (discoveredTrace) {
      this.tracePath = discoveredTrace;
      this.handlers.onTracePathDiscovered?.(discoveredTrace);
    }

    const st = (snap.state && typeof snap.state === "object"
      ? snap.state
      : {}) as Record<string, unknown>;

    if (Array.isArray(st.breakpoints)) {
      this.sharedBreakpoints = st.breakpoints
        .filter((b): b is Record<string, unknown> => Boolean(b && typeof b === "object"))
        .map((b) => ({
          file: String(b.file ?? ""),
          line: Number(b.line ?? 0),
          enabled: b.enabled !== false,
          condition: String(b.condition ?? ""),
        }))
        .filter((b) => b.file.length > 0 && b.line > 0);
    }
    if (Array.isArray(st.tracepoints)) {
      this.sharedTracepoints = st.tracepoints
        .filter((t): t is Record<string, unknown> => Boolean(t && typeof t === "object"))
        .map((t) => ({ file: String(t.file ?? ""), line: Number(t.line ?? 0) }))
        .filter((t) => t.file.length > 0 && t.line > 0);
    }
    if (Array.isArray(st.watches)) {
      this.sharedWatches = st.watches
        .map((w) => String(w ?? "").trim())
        .filter((w) => w.length > 0);
    }
    const snapPos = parsePosition(st.position);
    if (snapPos) {
      this.latestSharedPosition = snapPos;
    }

    if (!this.isSessionReady()) {
      this.pendingSnapshot = snap;
      this.notifyState();
      return;
    }
    this.pendingSnapshot = null;

    this.withRemoteGuard(() => {
      for (const bp of this.sharedBreakpoints) {
        // `present` is true: a disabled snapshot breakpoint is still set.
        this.handlers.applyBreakpoint?.(bp.file, bp.line, true, bp.condition, bp.enabled);
      }
      for (const tp of this.sharedTracepoints) {
        this.handlers.applyTracepoint?.(tp.file, tp.line, true);
      }
      for (const expr of this.sharedWatches) {
        this.handlers.applyWatch?.(expr, true);
      }
    });

    if (snapPos) {
      this.applyRemotePosition(snapPos);
    } else {
      const cur = this.handlers.getCurrentPosition?.();
      if (cur && (cur.line > 0 || cur.rrTicks > 0 || cur.tick > 0)) {
        this.emitPosition(cur);
      }
    }
    this.notifyState();
  }

  private applyRemoteOp(msg: Record<string, unknown>): void {
    const actorId = String(msg.actorId ?? "");
    if (actorId && actorId === this.clientId) {
      return;
    }
    const opId = String(msg.opId ?? "");
    if (opId && !this.markSeenOp(opId)) {
      return;
    }
    if (typeof msg.revision === "number") {
      this.revision = msg.revision;
    }

    const kind = String(msg.kind ?? "");
    const p = (msg.payload && typeof msg.payload === "object"
      ? msg.payload
      : {}) as Record<string, unknown>;

    if (kind === "position") {
      const pos = parsePosition(p);
      if (pos) {
        this.applyRemotePosition(pos);
      }
      return;
    }

    if (kind === "breakpoint_set") {
      const file = String(p.file ?? "");
      const line = Number(p.line ?? 0);
      const enabled = p.enabled !== false;
      const condition = String(p.condition ?? "");
      this.upsertLocalBreakpoint(file, line, enabled, condition);
      this.withRemoteGuard(() => {
        this.handlers.applyBreakpoint?.(file, line, true, condition, enabled);
      });
      this.notifyState();
      return;
    }

    if (kind === "breakpoint_remove") {
      const file = String(p.file ?? "");
      const line = Number(p.line ?? 0);
      this.removeLocalBreakpoint(file, line);
      this.withRemoteGuard(() => {
        this.handlers.applyBreakpoint?.(file, line, false, "");
      });
      this.notifyState();
      return;
    }

    if (kind === "tracepoint_set" || kind === "tracepoint_remove") {
      const file = String(p.file ?? "");
      const line = Number(p.line ?? 0);
      const present = kind === "tracepoint_set";
      if (present) {
        const pool = this.sharedTracepoints.map((t) => t.file);
        if (!this.sharedTracepoints.some((t) =>
          pathsReferToSameFile(t.file, file, pool, this.pathRoots()) && t.line === line
        )) {
          this.sharedTracepoints.push({ file, line });
        }
      } else {
        const pool = this.sharedTracepoints.map((t) => t.file);
        this.sharedTracepoints = this.sharedTracepoints.filter(
          (t) => !(pathsReferToSameFile(t.file, file, pool, this.pathRoots()) && t.line === line),
        );
      }
      this.withRemoteGuard(() => {
        this.handlers.applyTracepoint?.(file, line, present);
      });
      this.notifyState();
      return;
    }

    if (kind === "watch_add" || kind === "watch_remove") {
      const expr = String(p.expression ?? "").trim();
      const present = kind === "watch_add";
      if (present) {
        if (expr && !this.sharedWatches.includes(expr)) {
          this.sharedWatches.push(expr);
        }
      } else {
        this.sharedWatches = this.sharedWatches.filter((w) => w !== expr);
      }
      this.withRemoteGuard(() => {
        this.handlers.applyWatch?.(expr, present);
      });
      this.notifyState();
      return;
    }

    if (kind === "calltrace_select") {
      if (this.following) {
        this.withRemoteGuard(() => {
          this.handlers.applyCalltrace?.(p);
        });
      }
    }
  }
}

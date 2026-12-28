import * as assert from "assert";
import * as crypto from "crypto";
import * as http from "http";
import * as net from "net";
import * as vscode from "vscode";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  CollabClient,
  CollabPosition,
  normalizeCollabTarget,
  samePathOrBasename,
  collabUsablePositionFile,
  surfaceDisplayLabel,
} from "../collabClient";
import type { CodeTracerExtensionExports } from "../extension";

interface MockRoomClient {
  socket: net.Socket;
  clientId: string;
  surface: string;
  displayName: string;
  following: boolean;
}

function encodeServerFrame(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  const len = payload.length;
  if (len < 126) {
    const out = Buffer.allocUnsafe(2 + len);
    out[0] = 0x81;
    out[1] = len;
    payload.copy(out, 2);
    return out;
  }
  const out = Buffer.allocUnsafe(4 + len);
  out[0] = 0x81;
  out[1] = 126;
  out.writeUInt16BE(len, 2);
  payload.copy(out, 4);
  return out;
}

function decodeMaskedFrames(buf: Buffer): { frames: string[]; rest: Buffer } {
  const frames: string[] = [];
  let cursor = buf;
  while (cursor.length >= 2) {
    const opcode = cursor[0] & 0x0f;
    const masked = (cursor[1] & 0x80) !== 0;
    let len = cursor[1] & 0x7f;
    let off = 2;
    if (len === 126) {
      if (cursor.length < off + 2) {
        break;
      }
      len = cursor.readUInt16BE(off);
      off += 2;
    }
    const maskLen = masked ? 4 : 0;
    if (cursor.length < off + maskLen + len) {
      break;
    }
    const mask = masked ? cursor.subarray(off, off + 4) : undefined;
    off += maskLen;
    const payload = Buffer.from(cursor.subarray(off, off + len));
    cursor = cursor.subarray(off + len);
    if (mask) {
      for (let i = 0; i < payload.length; i++) {
        payload[i] ^= mask[i & 3];
      }
    }
    if (opcode === 0x1) {
      frames.push(payload.toString("utf8"));
    }
  }
  return { frames, rest: cursor };
}

async function startMockCollabHub(opts?: {
  breakpoints?: Array<Record<string, unknown>>;
  tracepoints?: Array<{ file: string; line: number }>;
  tracePath?: string;
}): Promise<{
  port: number;
  receivedOps: Array<Record<string, unknown>>;
  broadcastOp: (op: Record<string, unknown>) => void;
  close: () => Promise<void>;
}> {
  const clients: MockRoomClient[] = [];
  const receivedOps: Array<Record<string, unknown>> = [];
  const state = {
    position: {
      tick: 12,
      rrTicks: 12,
      file: "/tmp/demo/billing.py",
      line: 25,
      frameId: 0,
      function: "calculate_prorated_invoice",
    },
    breakpoints: opts?.breakpoints ?? [{ file: "/tmp/demo/billing.py", line: 4, enabled: true, condition: "" }],
    tracepoints: opts?.tracepoints ?? [] as Array<{ file: string; line: number }>,
    watches: ["stacked_percent"],
    calltrace: { selectedNodeId: "", selectedFunction: "", selectedTick: 0, expandedIds: [] as string[] },
    viewOps: [] as unknown[],
  };
  let revision = 1;

  const sendTo = (sock: net.Socket, obj: Record<string, unknown>) => {
    if (!sock.destroyed) {
      sock.write(encodeServerFrame(JSON.stringify(obj)));
    }
  };

  const serializePeers = () =>
    clients.map((c) => ({
      clientId: c.clientId,
      displayName: c.displayName,
      surface: c.surface,
      role: "driver",
      following: c.following,
      localFile: "",
      localLine: 0,
    }));

  const server = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });

  server.on("upgrade", (req, socket: net.Socket) => {
    const key = req.headers["sec-websocket-key"];
    if (typeof key !== "string") {
      socket.destroy();
      return;
    }
    const accept = crypto
      .createHash("sha1")
      .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
      .digest("base64");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "",
        "",
      ].join("\r\n"),
    );

    let buf: Buffer = Buffer.alloc(0);
    let rec: MockRoomClient | undefined;

    socket.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      const decoded = decodeMaskedFrames(buf);
      buf = decoded.rest;
      for (const raw of decoded.frames) {
        const msg = JSON.parse(raw) as Record<string, unknown>;
        if (msg.type === "hello") {
          rec = {
            socket,
            clientId: String(msg.clientId ?? "peer"),
            surface: String(msg.surface ?? "vscode"),
            displayName: String(msg.displayName ?? "VS Code"),
            following: msg.following !== false,
          };
          clients.push(rec);
          sendTo(socket, {
            type: "snapshot",
            roomId: "test-room",
            revision,
            tracePath: opts?.tracePath ?? "/tmp/demo/trace",
            participants: serializePeers(),
            state,
          });
          for (const c of clients) {
            sendTo(c.socket, {
              type: "presence",
              roomId: "test-room",
              revision,
              participants: serializePeers(),
            });
          }
        } else if (msg.type === "awareness" && rec) {
          if (msg.following !== undefined) {
            rec.following = Boolean(msg.following);
          }
          for (const c of clients) {
            sendTo(c.socket, {
              type: "presence",
              roomId: "test-room",
              revision,
              participants: serializePeers(),
            });
          }
        } else if (msg.type === "op") {
          revision += 1;
          receivedOps.push(msg);
          for (const c of clients) {
            if (c.clientId !== String(msg.actorId ?? "")) {
              sendTo(c.socket, { ...msg, revision });
            }
          }
        }
      }
    });

    socket.on("error", () => {
      // Clients drop the TCP connection on leave/dispose; ignore the reset.
    });

    socket.on("close", () => {
      if (rec) {
        const idx = clients.indexOf(rec);
        if (idx >= 0) {
          clients.splice(idx, 1);
        }
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  return {
    port,
    receivedOps,
    broadcastOp: (op: Record<string, unknown>) => {
      revision += 1;
      for (const c of clients) {
        sendTo(c.socket, { type: "op", roomId: "test-room", revision, ...op });
      }
    },
    close: async () => {
      for (const c of clients) {
        c.socket.destroy();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function waitUntil(cond: () => boolean, timeoutMs = 5000): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      if (cond()) {
        resolve();
        return;
      }
      if (Date.now() - start > timeoutMs) {
        reject(new Error("Timed out waiting for condition"));
        return;
      }
      setTimeout(tick, 20);
    };
    tick();
  });
}

suite("CodeTracer Collaboration Suite", () => {
  test("normalizeCollabTarget handles ws, wss, http join, and query room URLs", () => {
    const ws = normalizeCollabTarget("ws://127.0.0.1:4173/collab/ws/live-6?ct_session=abc");
    assert.ok(ws);
    assert.strictEqual(ws!.roomId, "live-6");
    assert.strictEqual(ws!.wsUrl, "ws://127.0.0.1:4173/collab/ws/live-6?ct_session=abc");
    assert.strictEqual(ws!.joinUrl, "http://127.0.0.1:4173/collab/join/live-6?ct_session=abc");

    const httpJoin = normalizeCollabTarget("http://127.0.0.1:4173/collab/join/demo-room?ct_session=xyz");
    assert.ok(httpJoin);
    assert.strictEqual(httpJoin!.roomId, "demo-room");
    assert.strictEqual(httpJoin!.wsUrl, "ws://127.0.0.1:4173/collab/ws/demo-room?ct_session=xyz");

    assert.strictEqual(normalizeCollabTarget("not a url"), null);
    assert.strictEqual(surfaceDisplayLabel("vscode"), "VS Code");
    assert.strictEqual(surfaceDisplayLabel("nvim"), "Neovim");
  });

  test("collaboration commands are registered after extension activation", async () => {
    const commands = await vscode.commands.getCommands(true);
    for (const cmd of [
      "ct-vscode.joinCollabSession",
      "ct-vscode.toggleCollabFollow",
      "ct-vscode.leaveCollabSession",
      "ct-vscode.collabMenu",
      "ct-vscode.addCollabWatch",
    ]) {
      assert.ok(commands.includes(cmd), `expected command ${cmd} to be registered`);
    }
  });

  test("CollabClient syncs snapshot, remote ops, follow/unfollow snap-back, and outbound ops", async () => {
    const hub = await startMockCollabHub();
    const appliedPositions: CollabPosition[] = [];
    const appliedBreakpoints: Array<{ file: string; line: number; present: boolean }> = [];
    const appliedWatches: Array<{ expr: string; present: boolean }> = [];
    let discoveredTrace = "";

    const client = new CollabClient(
      {
        isReady: () => true,
        onTracePathDiscovered: (p) => {
          discoveredTrace = p;
        },
        applyPosition: (pos) => appliedPositions.push(pos),
        applyBreakpoint: (file, line, present) => appliedBreakpoints.push({ file, line, present }),
        applyWatch: (expr, present) => appliedWatches.push({ expr, present }),
      },
      "vscode",
    );

    try {
      const ok = client.connect(`ws://127.0.0.1:${hub.port}/collab/ws/test-room`, {
        displayName: "VS Code",
      });
      assert.strictEqual(ok, true);

      await waitUntil(() => client.getState().connected && appliedPositions.length === 1);
      assert.strictEqual(discoveredTrace, "/tmp/demo/trace");
      assert.strictEqual(appliedPositions[0].rrTicks, 12);
      assert.strictEqual(appliedBreakpoints.length, 1);
      assert.strictEqual(appliedBreakpoints[0].line, 4);
      assert.deepStrictEqual(appliedWatches, [{ expr: "stacked_percent", present: true }]);

      // Unfollow -> remote step updates latestSharedPosition but does NOT seek locally!
      client.setFollowing(false);
      await waitUntil(() => client.getState().participants.some((p) => p.following === false));
      hub.broadcastOp({
        opId: "desktop-1:1",
        actorId: "desktop-1",
        surface: "desktop",
        kind: "position",
        payload: { tick: 30, rrTicks: 30, file: "/tmp/demo/billing.py", line: 42, frameId: 0, function: "apply_discounts" },
      });
      await waitUntil(() => client.getState().latestSharedPosition?.rrTicks === 30);
      assert.strictEqual(appliedPositions.length, 1, "unfollowed client must stay local");

      // Re-follow -> immediately snaps back to tick 30!
      client.setFollowing(true);
      assert.strictEqual(appliedPositions.length, 2);
      assert.strictEqual(appliedPositions[1].rrTicks, 30);

      // Wait for remote guard to settle, then emit outbound ops from VS Code!
      await new Promise((r) => setTimeout(r, 260));
      assert.strictEqual(
        client.emitPosition({
          tick: 35,
          rrTicks: 35,
          file: "/tmp/demo/billing.py",
          line: 48,
          frameId: 0,
          function: "apply_discounts",
        }),
        true,
      );
      assert.strictEqual(client.emitBreakpoint("/tmp/demo/billing.py", 18, true), true);
      assert.strictEqual(client.emitWatch("discount_cents", true), true);

      await waitUntil(() => hub.receivedOps.length === 3);
      assert.deepStrictEqual(
        hub.receivedOps.map((o) => o.kind),
        ["position", "breakpoint_set", "watch_add"],
      );
      assert.strictEqual(hub.receivedOps[0].surface, "vscode");
    } finally {
      client.dispose();
      await hub.close();
    }
  });

  test("samePathOrBasename keeps files with the same name in different folders distinct", () => {
    // Shared sessions place the same project in different folders, so a
    // common relative tail is the same file. A matching basename alone is
    // not: `/proj/a/main.py` and `/proj/b/main.py` are different files.
    assert.strictEqual(samePathOrBasename("/proj/a/main.py", "/proj/b/main.py"), false);
    assert.strictEqual(
      samePathOrBasename("/home/alice/proj/src/main.py", "/home/bob/work/src/main.py", {
        roots: ["/home/alice/proj", "/home/bob/work"],
      }),
      true,
    );
    // A bare name (no folder) still matches the one file of that name.
    assert.strictEqual(samePathOrBasename("main.py", "/proj/a/main.py"), true);
    assert.strictEqual(samePathOrBasename("/proj/a/main.py", "/proj/a/main.py"), true);
  });

  test("a disabled snapshot breakpoint stays present and disabled", async function () {
    this.timeout(10000);
    const hub = await startMockCollabHub({
      breakpoints: [{ file: "/tmp/demo/billing.py", line: 4, enabled: false, condition: "" }],
    });
    const applied: Array<{ file: string; line: number; present: boolean; condition: string }> = [];
    const client = new CollabClient(
      {
        isReady: () => true,
        applyBreakpoint: (file, line, present, condition) => {
          applied.push({ file, line, present, condition });
        },
      },
      "vscode",
    );

    try {
      assert.strictEqual(
        client.connect(`ws://127.0.0.1:${hub.port}/collab/ws/test-room`, { displayName: "VS Code" }),
        true,
      );
      await waitUntil(() => client.getState().connected && applied.length === 1);
      const shared = client.getState().sharedBreakpoints;
      assert.strictEqual(shared.length, 1);
      assert.strictEqual(shared[0].enabled, false, "snapshot must keep enabled: false");
      assert.strictEqual(applied[0].present, true, "a disabled breakpoint is still present");
      assert.strictEqual(applied[0].line, 4);
    } finally {
      client.dispose();
      await hub.close();
    }
  });

  test("breakpoint_set without enabled stays compatible with older peers", async function () {
    this.timeout(10000);
    const hub = await startMockCollabHub({ breakpoints: [] });
    const applied: Array<{ present: boolean }> = [];
    const client = new CollabClient(
      {
        isReady: () => true,
        applyBreakpoint: (_file, _line, present) => {
          applied.push({ present });
        },
      },
      "vscode",
    );

    try {
      assert.strictEqual(
        client.connect(`ws://127.0.0.1:${hub.port}/collab/ws/test-room`, { displayName: "VS Code" }),
        true,
      );
      await waitUntil(() => client.getState().connected);
      await new Promise((r) => setTimeout(r, 260));
      hub.broadcastOp({
        opId: "legacy-1:1",
        actorId: "legacy-1",
        surface: "web",
        kind: "breakpoint_set",
        payload: { file: "/tmp/demo/billing.py", line: 9, condition: "" },
      });
      await waitUntil(() => client.getState().sharedBreakpoints.some((b) => b.line === 9));
      const bp = client.getState().sharedBreakpoints.find((b) => b.line === 9);
      assert.ok(bp);
      assert.strictEqual(bp!.enabled, true, "missing enabled means enabled for older peers");
      assert.ok(applied.some((a) => a.present === true));
    } finally {
      client.dispose();
      await hub.close();
    }
  });

  test("tracepoints with the same basename in different folders stay distinct", async function () {
    this.timeout(10000);
    const hub = await startMockCollabHub({
      breakpoints: [],
      tracepoints: [
        { file: "/proj/a/main.py", line: 3 },
        { file: "/proj/b/main.py", line: 3 },
      ],
    });
    const client = new CollabClient({ isReady: () => true }, "vscode");

    try {
      assert.strictEqual(
        client.connect(`ws://127.0.0.1:${hub.port}/collab/ws/test-room`, { displayName: "VS Code" }),
        true,
      );
      await waitUntil(() => client.getState().connected && client.getState().sharedTracepoints.length === 2);
      hub.broadcastOp({
        opId: "desktop-1:9",
        actorId: "desktop-1",
        surface: "desktop",
        kind: "tracepoint_remove",
        payload: { file: "/proj/a/main.py", line: 3 },
      });
      await waitUntil(() => client.getState().sharedTracepoints.length === 1);
      assert.strictEqual(client.getState().sharedTracepoints[0].file, "/proj/b/main.py");
    } finally {
      client.dispose();
      await hub.close();
    }
  });

  test("disabling a local breakpoint is shared as disabled, and a remote disable is not echoed", async function () {
    this.timeout(20000);
    const extension = vscode.extensions.getExtension("metacraft-labs.ct-vscode");
    assert.ok(extension);
    const api = (await extension!.activate()) as CodeTracerExtensionExports;

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ct-collab-bp-"));
    const fileA = path.join(dir, "a", "main.py");
    const fileB = path.join(dir, "b", "main.py");
    fs.mkdirSync(path.dirname(fileA), { recursive: true });
    fs.mkdirSync(path.dirname(fileB), { recursive: true });
    fs.writeFileSync(fileA, "print('a')\nprint('a2')\n");
    fs.writeFileSync(fileB, "print('b')\nprint('b2')\n");

    const hub = await startMockCollabHub({ breakpoints: [] });
    const uriA = vscode.Uri.file(fileA);
    const uriB = vscode.Uri.file(fileB);

    const sourceBreakpoints = () =>
      vscode.debug.breakpoints.filter((bp): bp is vscode.SourceBreakpoint => bp instanceof vscode.SourceBreakpoint);

    try {
      await vscode.debug.removeBreakpoints([...vscode.debug.breakpoints]);
      const joined = await api.joinCollabSession(
        `ws://127.0.0.1:${hub.port}/collab/ws/test-room`,
        undefined,
        "VS Code",
      );
      assert.strictEqual(joined, true);
      await waitUntil(() => api.getCollabState().connected);
      await new Promise((r) => setTimeout(r, 300));

      vscode.debug.addBreakpoints([
        new vscode.SourceBreakpoint(new vscode.Location(uriA, new vscode.Position(0, 0)), true),
      ]);
      await waitUntil(() => hub.receivedOps.some((o) => o.kind === "breakpoint_set"));
      const setOp = hub.receivedOps.find((o) => o.kind === "breakpoint_set");
      assert.ok(setOp);
      const setPayload = setOp!.payload as Record<string, unknown>;
      assert.strictEqual(setPayload.enabled, true);

      // VS Code reports a disable as a changed breakpoint. Adding one that
      // starts disabled is the same outbound path: present, enabled false.
      vscode.debug.addBreakpoints([
        new vscode.SourceBreakpoint(new vscode.Location(uriA, new vscode.Position(1, 0)), false),
      ]);
      await waitUntil(() =>
        hub.receivedOps.some((o) => {
          const p = o.payload as Record<string, unknown> | undefined;
          return o.kind === "breakpoint_set" && p?.enabled === false;
        }),
      );
      const disabledSet = [...hub.receivedOps].reverse().find((o) => {
        const p = o.payload as Record<string, unknown> | undefined;
        return o.kind === "breakpoint_set" && p?.enabled === false;
      });
      assert.ok(disabledSet, "disabling must be sent as breakpoint_set with enabled: false");
      assert.strictEqual(
        api.getCollabState().sharedBreakpoints.some((b) => b.line === 2 && b.enabled === false),
        true,
        "the shared breakpoint stays present and disabled",
      );

      const opsBeforeRemote = hub.receivedOps.length;
      hub.broadcastOp({
        opId: "desktop-1:4",
        actorId: "desktop-1",
        surface: "desktop",
        kind: "breakpoint_set",
        payload: { file: fileA, line: 1, enabled: false, condition: "" },
      });
      await waitUntil(() => {
        const local = sourceBreakpoints().find((bp) => bp.location.uri.fsPath === fileA && bp.location.range.start.line === 0);
        return Boolean(local && local.enabled === false);
      });
      assert.ok(
        sourceBreakpoints().some((bp) => bp.location.uri.fsPath === fileA && bp.location.range.start.line === 0 && bp.enabled === false),
        "a remote disable must show the local breakpoint as disabled",
      );
      await new Promise((r) => setTimeout(r, 350));
      assert.strictEqual(
        hub.receivedOps.length,
        opsBeforeRemote,
        "applying a remote disable must not be sent back as a local change",
      );

      hub.broadcastOp({
        opId: "desktop-1:5",
        actorId: "desktop-1",
        surface: "desktop",
        kind: "breakpoint_set",
        payload: { file: fileA, line: 1, enabled: true, condition: "" },
      });
      await waitUntil(() => {
        const local = sourceBreakpoints().find((bp) => bp.location.uri.fsPath === fileA && bp.location.range.start.line === 0);
        return Boolean(local && local.enabled === true);
      });
      await new Promise((r) => setTimeout(r, 350));
      assert.strictEqual(
        hub.receivedOps.length,
        opsBeforeRemote,
        "applying a remote enable must not be sent back as a local change",
      );

      // Same basename in another folder is another file. The peer's path
      // uses a different project root, so matching must use the relative
      // tail `a/main.py` rather than the first open `main.py`.
      await vscode.window.showTextDocument(uriB, { preview: false });
      await vscode.window.showTextDocument(uriA, { preview: false });
      // Line 2 on fileA was already added as a disabled breakpoint above, so
      // waiting for that breakpoint to exist would pass if this operation
      // were ignored. Line 3 is absent until the remote set lands, and the
      // wait requires it to be enabled.
      hub.broadcastOp({
        opId: "desktop-1:6b",
        actorId: "desktop-1",
        surface: "desktop",
        kind: "breakpoint_set",
        payload: { file: "/other-peer/a/main.py", line: 3, enabled: true, condition: "" },
      });
      await waitUntil(() =>
        sourceBreakpoints().some((bp) =>
          bp.location.uri.fsPath === fileA &&
          bp.location.range.start.line === 2 &&
          bp.enabled === true
        ),
      );
      assert.ok(
        !sourceBreakpoints().some((bp) => bp.location.uri.fsPath === fileB && bp.location.range.start.line === 2),
        "breakpoint must not land on the other folder's main.py",
      );
    } finally {
      api.leaveCollabSession();
      await vscode.debug.removeBreakpoints([...vscode.debug.breakpoints]);
      await hub.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a recording-machine path is used only when that file exists here", () => {
    assert.strictEqual(collabUsablePositionFile("/rec/src/main.py", false), undefined);
    assert.strictEqual(collabUsablePositionFile("/rec/src/main.py", true), "/rec/src/main.py");
    assert.strictEqual(collabUsablePositionFile("", true), undefined);
  });

  test("samePathOrBasename table: roots, checkouts, bare names, Windows and macOS", () => {
    const rows: Array<{
      name: string;
      a: string;
      b: string;
      roots?: string[];
      candidates?: string[];
      platform?: NodeJS.Platform;
      same: boolean;
    }> = [
      {
        name: "same root, same relative path",
        a: "/proj/src/main.py",
        b: "/proj/src/main.py",
        roots: ["/proj"],
        same: true,
      },
      {
        name: "same known root, different folders",
        a: "/proj/a/src/main.py",
        b: "/proj/b/src/main.py",
        roots: ["/proj"],
        same: false,
      },
      {
        name: "different roots, different relative paths",
        a: "/proj/a/src/main.py",
        b: "/proj/b/lib/util.py",
        roots: ["/proj/a", "/proj/b"],
        same: false,
      },
      {
        name: "different checkouts, same relative path",
        a: "/home/alice/checkout/src/main.py",
        b: "/home/bob/other/src/main.py",
        roots: ["/home/alice/checkout", "/home/bob/other"],
        same: true,
      },
      {
        name: "bare name matches the only candidate",
        a: "main.py",
        b: "/peer/project/main.py",
        candidates: ["/peer/project/main.py"],
        same: true,
      },
      {
        name: "bare name does not match when two candidates share it",
        a: "main.py",
        b: "/peer/project/main.py",
        candidates: ["/peer/project/main.py", "/other/main.py"],
        same: false,
      },
      {
        name: "Windows drive letter, backslash and slash",
        a: "C:\\proj\\src\\main.py",
        b: "C:/proj/src/main.py",
        roots: ["C:\\proj"],
        platform: "win32",
        same: true,
      },
      {
        name: "Windows different folders under the same drive root",
        a: "C:\\proj\\a\\src\\main.py",
        b: "C:/proj/b/src/main.py",
        roots: ["C:/proj"],
        platform: "win32",
        same: false,
      },
      {
        name: "Windows letter case",
        a: "C:\\Proj\\Src\\Main.py",
        b: "c:/proj/src/main.py",
        roots: ["C:\\Proj"],
        platform: "win32",
        same: true,
      },
      {
        name: "macOS letter case",
        a: "/Users/Me/Proj/Src/Main.py",
        b: "/users/me/proj/src/main.py",
        roots: ["/Users/Me/Proj"],
        platform: "darwin",
        same: true,
      },
      {
        name: "Linux letter case stays distinct",
        a: "/home/me/Proj/src/main.py",
        b: "/home/me/proj/src/main.py",
        roots: ["/home/me/Proj"],
        platform: "linux",
        same: false,
      },
    ];

    for (const row of rows) {
      assert.strictEqual(
        samePathOrBasename(row.a, row.b, {
          roots: row.roots,
          candidates: row.candidates,
          platform: row.platform,
        }),
        row.same,
        row.name,
      );
    }
  });

  test("with a known root, removing one folder's breakpoint leaves the other", async function () {
    this.timeout(10000);
    const hub = await startMockCollabHub({
      breakpoints: [
        { file: "/proj/a/src/main.py", line: 3, enabled: true, condition: "" },
        { file: "/proj/b/src/main.py", line: 3, enabled: true, condition: "" },
      ],
    });
    const client = new CollabClient({
      isReady: () => true,
      getPathRoots: () => ["/proj"],
    }, "vscode");

    try {
      assert.strictEqual(
        client.connect(`ws://127.0.0.1:${hub.port}/collab/ws/test-room`, { displayName: "VS Code" }),
        true,
      );
      await waitUntil(() => client.getState().connected && client.getState().sharedBreakpoints.length === 2);
      hub.broadcastOp({
        opId: "desktop-1:20",
        actorId: "desktop-1",
        surface: "desktop",
        kind: "breakpoint_remove",
        payload: { file: "/proj/a/src/main.py", line: 3 },
      });
      await waitUntil(() =>
        client.getState().sharedBreakpoints.length === 1 &&
        client.getState().sharedBreakpoints[0].file === "/proj/b/src/main.py",
      );
      assert.strictEqual(client.getState().sharedBreakpoints.length, 1);
      assert.strictEqual(client.getState().sharedBreakpoints[0].file, "/proj/b/src/main.py");
    } finally {
      client.dispose();
      await hub.close();
    }
  });

  test("removing a peer path clears the only bare-name breakpoint", async function () {
    this.timeout(10000);
    const hub = await startMockCollabHub({
      breakpoints: [{ file: "main.py", line: 3, enabled: true, condition: "" }],
    });
    const client = new CollabClient({ isReady: () => true }, "vscode");

    try {
      assert.strictEqual(
        client.connect(`ws://127.0.0.1:${hub.port}/collab/ws/test-room`, { displayName: "VS Code" }),
        true,
      );
      await waitUntil(() => client.getState().connected && client.getState().sharedBreakpoints.length === 1);
      hub.broadcastOp({
        opId: "desktop-1:21",
        actorId: "desktop-1",
        surface: "desktop",
        kind: "breakpoint_remove",
        payload: { file: "/peer/project/main.py", line: 3 },
      });
      await waitUntil(() => client.getState().sharedBreakpoints.length === 0);
      assert.strictEqual(client.getState().sharedBreakpoints.length, 0);
    } finally {
      client.dispose();
      await hub.close();
    }
  });

  test("updating a peer path does not add a second bare-name breakpoint", async function () {
    this.timeout(10000);
    const hub = await startMockCollabHub({
      breakpoints: [{ file: "main.py", line: 3, enabled: true, condition: "" }],
    });
    const client = new CollabClient({ isReady: () => true }, "vscode");

    try {
      assert.strictEqual(
        client.connect(`ws://127.0.0.1:${hub.port}/collab/ws/test-room`, { displayName: "VS Code" }),
        true,
      );
      await waitUntil(() => client.getState().connected && client.getState().sharedBreakpoints.length === 1);
      hub.broadcastOp({
        opId: "desktop-1:22",
        actorId: "desktop-1",
        surface: "desktop",
        kind: "breakpoint_set",
        payload: { file: "/peer/project/main.py", line: 3, enabled: false, condition: "" },
      });
      await waitUntil(() =>
        client.getState().sharedBreakpoints.length === 1 &&
        client.getState().sharedBreakpoints[0].enabled === false,
      );
      assert.strictEqual(client.getState().sharedBreakpoints.length, 1);
      assert.strictEqual(client.getState().sharedBreakpoints[0].enabled, false);
    } finally {
      client.dispose();
      await hub.close();
    }
  });

  test("removing a peer path clears the only bare-name tracepoint", async function () {
    this.timeout(10000);
    const hub = await startMockCollabHub({
      breakpoints: [],
      tracepoints: [{ file: "main.py", line: 3 }],
    });
    const client = new CollabClient({ isReady: () => true }, "vscode");

    try {
      assert.strictEqual(
        client.connect(`ws://127.0.0.1:${hub.port}/collab/ws/test-room`, { displayName: "VS Code" }),
        true,
      );
      await waitUntil(() => client.getState().connected && client.getState().sharedTracepoints.length === 1);
      hub.broadcastOp({
        opId: "desktop-1:23",
        actorId: "desktop-1",
        surface: "desktop",
        kind: "tracepoint_remove",
        payload: { file: "/peer/project/main.py", line: 3 },
      });
      await waitUntil(() => client.getState().sharedTracepoints.length === 0);
      assert.strictEqual(client.getState().sharedTracepoints.length, 0);
    } finally {
      client.dispose();
      await hub.close();
    }
  });

  test("updating a peer path does not add a second bare-name tracepoint", async function () {
    this.timeout(10000);
    const hub = await startMockCollabHub({
      breakpoints: [],
      tracepoints: [{ file: "main.py", line: 3 }],
    });
    const client = new CollabClient({ isReady: () => true }, "vscode");

    try {
      assert.strictEqual(
        client.connect(`ws://127.0.0.1:${hub.port}/collab/ws/test-room`, { displayName: "VS Code" }),
        true,
      );
      await waitUntil(() => client.getState().connected && client.getState().sharedTracepoints.length === 1);
      hub.broadcastOp({
        opId: "desktop-1:24",
        actorId: "desktop-1",
        surface: "desktop",
        kind: "tracepoint_set",
        payload: { file: "/peer/project/main.py", line: 3 },
      });
      // The set is a no-op on the list when the paths already match; wait
      // for a following remove, which only succeeds if the set did not
      // duplicate the unique bare name into two candidates.
      hub.broadcastOp({
        opId: "desktop-1:25",
        actorId: "desktop-1",
        surface: "desktop",
        kind: "tracepoint_remove",
        payload: { file: "/peer/project/main.py", line: 3 },
      });
      await waitUntil(() => client.getState().sharedTracepoints.length === 0);
      assert.strictEqual(client.getState().sharedTracepoints.length, 0);
    } finally {
      client.dispose();
      await hub.close();
    }
  });

  test("a recording path that is not on this disk does not beat the open copy", async function () {
    this.timeout(20000);
    const extension = vscode.extensions.getExtension("metacraft-labs.ct-vscode");
    assert.ok(extension);
    const api = (await extension!.activate()) as import("../extension").CodeTracerExtensionExports;

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ct-collab-open-"));
    const bundled = path.join(dir, "files", "src", "main.py");
    fs.mkdirSync(path.dirname(bundled), { recursive: true });
    fs.writeFileSync(bundled, "print('copy')\nprint('copy2')\nprint('copy3')\n");
    const missingRecordingPath = path.join(dir, "recording-machine", "src", "main.py");
    assert.strictEqual(fs.existsSync(missingRecordingPath), false);

    const hub = await startMockCollabHub({ breakpoints: [], tracePath: dir });
    const sourceBreakpoints = () =>
      vscode.debug.breakpoints.filter((bp): bp is vscode.SourceBreakpoint => bp instanceof vscode.SourceBreakpoint);

    try {
      await vscode.debug.removeBreakpoints([...vscode.debug.breakpoints]);
      await vscode.window.showTextDocument(vscode.Uri.file(bundled), { preview: false });
      const joined = await api.joinCollabSession(
        `ws://127.0.0.1:${hub.port}/collab/ws/test-room`,
        dir,
        "VS Code",
      );
      assert.strictEqual(joined, true);
      await waitUntil(() => api.getCollabState().connected);

      hub.broadcastOp({
        opId: "desktop-1:26",
        actorId: "desktop-1",
        surface: "desktop",
        kind: "breakpoint_set",
        payload: { file: missingRecordingPath, line: 2, enabled: true, condition: "" },
      });
      await waitUntil(() =>
        sourceBreakpoints().some((bp) =>
          bp.location.uri.fsPath === bundled &&
          bp.location.range.start.line === 1 &&
          bp.enabled === true
        ),
      );
      assert.ok(
        !sourceBreakpoints().some((bp) => bp.location.uri.fsPath === missingRecordingPath),
        "a path that exists only on the recording machine must not take the breakpoint",
      );
    } finally {
      api.leaveCollabSession();
      await vscode.debug.removeBreakpoints([...vscode.debug.breakpoints]);
      await hub.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("path roots are read once when the session starts, not once per breakpoint", async function () {
    this.timeout(20000);
    const extension = vscode.extensions.getExtension("metacraft-labs.ct-vscode");
    assert.ok(extension);
    const api = (await extension!.activate()) as import("../extension").CodeTracerExtensionExports;

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ct-collab-ctfs-"));
    const ctPath = path.join(dir, "recording.ct");
    fs.writeFileSync(ctPath, Buffer.alloc(64 * 1024, 7));

    const hub = await startMockCollabHub({ breakpoints: [], tracePath: dir });
    const fsModule = require("fs") as typeof fs;
    const origRead = fsModule.readFileSync;
    let ctReads = 0;
    fsModule.readFileSync = ((
      file: fs.PathOrFileDescriptor,
      options?: unknown,
    ) => {
      if (String(file) === ctPath) {
        ctReads += 1;
      }
      return (origRead as (file: fs.PathOrFileDescriptor, options?: unknown) => Buffer | string)(file, options);
    }) as typeof fs.readFileSync;

    try {
      const joined = await api.joinCollabSession(
        `ws://127.0.0.1:${hub.port}/collab/ws/test-room`,
        dir,
        "VS Code",
      );
      assert.strictEqual(joined, true);
      await waitUntil(() => api.getCollabState().connected);
      await waitUntil(() => ctReads >= 1);
      const readsAfterStart = ctReads;

      for (let i = 0; i < 20; i++) {
        hub.broadcastOp({
          opId: `desktop-1:bp-${i}`,
          actorId: "desktop-1",
          surface: "desktop",
          kind: "breakpoint_set",
          payload: { file: `/peer/src/file${i}.py`, line: 1, enabled: true, condition: "" },
        });
      }
      await waitUntil(() => api.getCollabState().sharedBreakpoints.length === 20);
      assert.strictEqual(
        ctReads,
        readsAfterStart,
        `the .ct file must not be read again for each breakpoint (start ${readsAfterStart}, after ${ctReads})`,
      );
    } finally {
      fsModule.readFileSync = origRead;
      api.leaveCollabSession();
      await vscode.debug.removeBreakpoints([...vscode.debug.breakpoints]);
      await hub.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

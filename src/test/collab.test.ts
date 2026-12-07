import * as assert from "assert";
import * as crypto from "crypto";
import * as http from "http";
import * as net from "net";
import * as vscode from "vscode";
import {
  CollabClient,
  CollabPosition,
  normalizeCollabTarget,
  surfaceDisplayLabel,
} from "../collabClient";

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

async function startMockCollabHub(): Promise<{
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
    breakpoints: [{ file: "/tmp/demo/billing.py", line: 4, enabled: true, condition: "" }],
    tracepoints: [] as Array<{ file: string; line: number }>,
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
            tracePath: "/tmp/demo/trace",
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
});

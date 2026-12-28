/**
 * Minimal Debug Adapter Protocol server for extension-host tests.
 *
 * The extension starts a `.js` adapter with Node (`replay-server.js dap-server
 * --stdio`). These tests always use this stand-in: a real replay-server with
 * a trace folder that contains no recording is not a substitute. Windows
 * cannot spawn a shebang script with no extension, so the factory launches
 * this file through Node rather than as a bare executable.
 *
 * Framing: https://microsoft.github.io/debug-adapter-protocol/overview#base-protocol
 */
"use strict";

let buffer = Buffer.alloc(0);
let seq = 1;

function send(message) {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
  process.stdout.write(body);
}

function respond(request, body) {
  send({
    seq: seq++,
    type: "response",
    request_seq: request.seq,
    success: true,
    command: request.command,
    body: body ?? {},
  });
}

function event(name, body) {
  send({
    seq: seq++,
    type: "event",
    event: name,
    body: body ?? {},
  });
}

function handle(request) {
  switch (request.command) {
    case "initialize":
      respond(request, {
        supportsConfigurationDoneRequest: true,
        supportsTerminateRequest: true,
      });
      event("initialized");
      break;
    case "launch":
    case "attach":
      respond(request);
      event("stopped", { reason: "entry", threadId: 1, allThreadsStopped: true });
      break;
    case "configurationDone":
    case "setBreakpoints":
    case "setExceptionBreakpoints":
    case "setFunctionBreakpoints":
    case "threads":
      if (request.command === "threads") {
        respond(request, { threads: [{ id: 1, name: "main" }] });
      } else if (request.command === "setBreakpoints") {
        const breakpoints = (request.arguments && request.arguments.breakpoints) || [];
        respond(request, { breakpoints: breakpoints.map(() => ({ verified: true })) });
      } else {
        respond(request);
      }
      break;
    case "stackTrace":
      respond(request, {
        stackFrames: [{
          id: 1,
          name: "main",
          line: 1,
          column: 1,
          source: { path: (request.arguments && request.arguments.source && request.arguments.source.path) || "" },
        }],
        totalFrames: 1,
      });
      break;
    case "scopes":
      respond(request, { scopes: [] });
      break;
    case "disconnect":
    case "terminate":
      respond(request);
      process.exit(0);
      break;
    default:
      respond(request);
      break;
  }
}

process.stdin.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  while (true) {
    const headerEnd = buffer.indexOf("\r\n\r\n");
    if (headerEnd < 0) {
      return;
    }
    const header = buffer.slice(0, headerEnd).toString("utf8");
    const match = /Content-Length:\s*(\d+)/i.exec(header);
    if (!match) {
      buffer = buffer.slice(headerEnd + 4);
      continue;
    }
    const length = Number(match[1]);
    const bodyStart = headerEnd + 4;
    if (buffer.length < bodyStart + length) {
      return;
    }
    const body = buffer.slice(bodyStart, bodyStart + length).toString("utf8");
    buffer = buffer.slice(bodyStart + length);
    handle(JSON.parse(body));
  }
});

process.stdin.on("end", () => process.exit(0));

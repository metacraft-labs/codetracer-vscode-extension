/**
 * Tests for `tracePayloadPath` in `src/tracePayload.ts`: where a recording's
 * `files/` payload keeps the copy of an absolute source path.
 *
 * Both platforms' paths are checked on every host, through `path.posix` and
 * `path.win32` explicitly: the Windows layout (drive removed, backslashes)
 * was wrong for as long as it was only exercised on Windows, where these
 * tests did not run. No mocks: the function is pure, and Node's own `path`
 * implementations are what the extension uses.
 */
import * as assert from "assert";
import * as path from "path";

import { tracePayloadPath } from "../tracePayload";

suite("tracePayloadPath: the files/ layout of a recording", () => {
  test("a POSIX source is kept under files/ with its leading / removed", () => {
    assert.strictEqual(
      tracePayloadPath("/tmp/trace", "/home/u/project/main.nim", path.posix),
      "/tmp/trace/files/home/u/project/main.nim"
    );
  });

  test("a Windows source is kept under files\\ with its drive removed", () => {
    // Not `files\C:\…`: a `C:` component cannot be created as a directory,
    // and CodeTracer's replay looks for the copy without the drive.
    assert.strictEqual(
      tracePayloadPath("C:\\Temp\\trace", "C:\\Users\\u\\project\\main.nim", path.win32),
      "C:\\Temp\\trace\\files\\Users\\u\\project\\main.nim"
    );
    // A different drive from the trace's, and forward slashes, map the same way.
    assert.strictEqual(
      tracePayloadPath("C:\\Temp\\trace", "D:/src/main.nim", path.win32),
      "C:\\Temp\\trace\\files\\src\\main.nim"
    );
  });

  test("a Windows UNC source is kept under files\\ with its server and share removed", () => {
    assert.strictEqual(
      tracePayloadPath("C:\\Temp\\trace", "\\\\server\\share\\project\\main.nim", path.win32),
      "C:\\Temp\\trace\\files\\project\\main.nim"
    );
  });

  test("a relative source path is refused, on either platform", () => {
    assert.throws(() => tracePayloadPath("/tmp/trace", "project/main.nim", path.posix), /not an absolute source path/);
    assert.throws(() => tracePayloadPath("C:\\Temp\\trace", "C:project\\main.nim", path.win32), /not an absolute source path/);
  });
});

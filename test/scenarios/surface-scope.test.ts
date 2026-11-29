// The binding's surface read enters only the panels' webviews a request needs.
// Each webview entered is two frame switches and a script in the panel's
// frame; a request about a variable has no use for the Call Trace's, and with
// four panels open a full read cost about 8 s (codetracer-pm issue
// 2026-11-29-the-vscode-scenario-binding-walks-every-panel-for-every-request).
// Counted against a fake WebDriver browser: four webviews, each holding one
// panel, and a count of entries into their content frames.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { surfaceForTest } from "./codetracer-binding.ts";

const EL = "element-6066-11e4-a52e-4f735466cecf";
const TOP_ROLE: Record<string, string> = {
  calltrace: "call-trace", eventLog: "event-log", state: "variables", scratchpad: "scratchpad",
  lowLevelCode: "low-level-code",
};

function fakeBrowser(hosts: Record<string, string>) {
  let cur: string | null = null;
  const b = {
    hosts,
    contentEntries: 0,
    async switchToFrame(ref: any) {
      const id: string | null = ref === null ? null : ref[EL];
      if (id && id.startsWith("c-")) b.contentEntries++;
      cur = id;
    },
    async execute(fn: any) {
      if (cur === null) {
        return {
          root: { role: "window", keys: [], props: {}, x: 0, y: 0, w: 100, h: 100, visible: true, children: [] },
          frames: Object.keys(b.hosts).map((h) => ({ el: { elementId: h }, x: 0, y: 0, cl: 0, ct: 0 })),
          focusInWebview: false,
        };
      }
      if (cur.startsWith("c-")) {
        const panel = b.hosts[cur.slice(2)];
        return {
          panel,
          nodes: [{ role: TOP_ROLE[panel], keys: [], props: {}, x: 0, y: 0, w: 10, h: 10, visible: true, children: [] }],
        };
      }
      // in a host frame: where its content frame is
      return { el: { elementId: `c-${cur}` }, x: 0, y: 0 };
    },
  };
  return b;
}

const FOUR = { h1: "calltrace", h2: "eventLog", h3: "state", h4: "scratchpad" };
const VARIABLE = { roles: ["variables", "variable"] };
const roles = (root: any) => root.children.map((c: any) => c.role).sort();

test("a request about a variable enters at most one of four panels' webviews", async () => {
  surfaceForTest.reset();
  const b = fakeBrowser({ ...FOUR });
  await surfaceForTest.read({ browser: b }, VARIABLE); // learns which webview holds which panel
  b.contentEntries = 0;
  const root = await surfaceForTest.read({ browser: b }, VARIABLE);
  assert.ok(b.contentEntries <= 1, `entered ${b.contentEntries} content frames for a variable`);
  assert.deepEqual(roles(root), ["variables"]);
});

test("a read without a need, or about the workbench only, is as before / enters none", async () => {
  surfaceForTest.reset();
  const b = fakeBrowser({ ...FOUR });
  await surfaceForTest.read({ browser: b });
  b.contentEntries = 0;
  const all = await surfaceForTest.read({ browser: b });
  assert.equal(b.contentEntries, 4);
  assert.deepEqual(roles(all), ["call-trace", "event-log", "scratchpad", "variables"]);
  b.contentEntries = 0;
  await surfaceForTest.read({ browser: b }, { roles: ["editor", "line"] });
  assert.equal(b.contentEntries, 0);
});

test("a webview that is re-created or gone is not answered from what was learnt", async () => {
  surfaceForTest.reset();
  const b = fakeBrowser({ ...FOUR });
  await surfaceForTest.read({ browser: b }, VARIABLE);
  // the State panel's webview is re-created under a new frame id
  b.hosts = { h1: "calltrace", h2: "eventLog", h5: "state", h4: "scratchpad" };
  b.contentEntries = 0;
  const root = await surfaceForTest.read({ browser: b }, VARIABLE);
  assert.deepEqual(roles(root), ["variables"], "the new webview is entered and read");
  assert.equal(b.contentEntries, 1);
  // a webview that now holds another panel under a known id: a host id is a
  // frame, so this is the gone-then-new case once h1 is gone
  b.hosts = { h2: "eventLog", h5: "state", h4: "scratchpad", h6: "calltrace" };
  b.contentEntries = 0;
  const ct = await surfaceForTest.read({ browser: b }, { roles: ["call-trace", "call"] });
  assert.deepEqual(roles(ct), ["call-trace"]);
  assert.equal(b.contentEntries, 1);
});

test("a request about the Low Level Code panel's instructions enters its webview", async () => {
  surfaceForTest.reset();
  const b = fakeBrowser({ ...FOUR, h7: "lowLevelCode" });
  await surfaceForTest.read({ browser: b }, VARIABLE);
  b.contentEntries = 0;
  const root = await surfaceForTest.read({ browser: b }, { roles: ["low-level-code", "instruction"] });
  assert.deepEqual(roles(root), ["low-level-code"]);
  assert.equal(b.contentEntries, 1);
});

test("a reused read answers only a request whose panels it entered", async (t) => {
  surfaceForTest.reset();
  // the clock stands still, so every call below is within the reuse window
  mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  t.after(() => mock.timers.reset());
  const b = fakeBrowser({ ...FOUR });
  await surfaceForTest.read({ browser: b }, VARIABLE); // learns which webview holds which panel
  const vars = await surfaceForTest.surface({ browser: b }, VARIABLE);
  assert.deepEqual(roles(vars), ["variables"]);
  // back to back, as one observation's calls arrive: about the Call Trace, it must not get the variables-only read
  const ct = await surfaceForTest.surface({ browser: b }, { roles: ["call-trace", "call"] });
  assert.deepEqual(roles(ct), ["call-trace"]);
  // a full read covers any request that follows it
  const all = await surfaceForTest.surface({ browser: b });
  assert.deepEqual(roles(all), ["call-trace", "event-log", "scratchpad", "variables"]);
  b.contentEntries = 0;
  const again = await surfaceForTest.surface({ browser: b }, VARIABLE);
  assert.equal(again, all, "answered with the full read");
  assert.equal(b.contentEntries, 0);
});

/**
 * Stand-in for media/vscode_host.js when the Nim bundle is not built.
 *
 * sessionHost.startSessionHost() only checks that require() succeeds and
 * ctHostCreate() runs; every other export is invoked later and may no-op.
 */
"use strict";

function noop() {}

exports.ctHostCreate = () => ({});
exports.ctHostOpenSession = noop;
exports.ctHostDeliverEvent = noop;
exports.ctHostActivate = noop;
exports.ctHostCloseSession = noop;
exports.ctHostAttachWebview = () => ({});
exports.ctHostDeliverFromWebview = () => false;
exports.ctHostDetachWebview = noop;
exports.ctHostShowValueOrigin = noop;
exports.ctHostRunTracepoint = noop;
exports.ctHostOnFlowLines = noop;
exports.ctHostSetSourceFiles = noop;
exports.ctHostOnOpenFile = noop;
exports.ctHostRevealFile = noop;
exports.ctHostAddToScratchpad = (_host, _expr, done) => {
  if (typeof done === "function") {
    done("noSession", "stub host");
  }
};
exports.ctHostHistory = noop;
exports.ctHostDispose = noop;
exports.ctHostSetLowLevelShown = noop;
exports.ctHostOnNotice = noop;
exports.ctHostShowGeneratedC = () => "";
exports.ctHostShowDisassembly = noop;
exports.ctHostInstructionStep = () => ({ offered: false, command: "", args: {}, note: "" });
exports.ctHostNimTraceBegin = (_a, _b, _c, line) => ({
  ok: false,
  command: "",
  line,
  message: "stub host",
});
exports.ctHostNimTraceAnswered = () => false;
exports.ctHostNimTraceSettle = () => ({ tracePath: "", message: "stub host" });
exports.ctHostNimTraceFail = (_noTool, detail) => detail;

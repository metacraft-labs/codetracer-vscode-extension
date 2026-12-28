/**
 * Stand-in for out/ct_vscode.js when the Nim middleware is not built.
 *
 * tsc emits an empty module from src/ct_vscode.ts, so getRecentTraces and
 * newDapVsCodeApi are missing. Extension-host tests that drive the real
 * toggle/start path need these exports to exist.
 */
"use strict";

exports.newDapVsCodeApi = () => ({
  handlers: [],
  context: undefined,
  vscode: undefined,
  flowFunction: () => {},
  completeMoveFunction: () => {},
});
exports.getRecentTraces = async () => {
  // VS Code restores window.showQuickPick when a command starts, so the
  // extension-host tests cannot leave a mock in place beforehand. Install
  // it here, on the same turn as the load, and pick the first trace.
  try {
    const vscode = require("vscode");
    vscode.window.showQuickPick = async (items) => {
      const list = await Promise.resolve(items);
      return list[0];
    };
    if (globalThis.__ctFailNextStart) {
      globalThis.__ctFailNextStart = false;
      const original = vscode.debug.startDebugging.bind(vscode.debug);
      vscode.debug.startDebugging = async () => {
        vscode.debug.startDebugging = original;
        return false;
      };
    }
  } catch {
    // The unit tests load this stub only as a file copy; vscode is absent.
  }
  return [];
};
exports.getRecentTransactions = async () => [];
exports.getCurrentTrace = async () => undefined;
exports.getTransactionTrace = async () => ({ outputFolder: "" });
exports.getFlowList = async () => undefined;
exports.ctSourceLineJump = () => {};
exports.setupVsCodeExtensionViewsApi = () => ({});
exports.setupMiddlewareApis = () => {};

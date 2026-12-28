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
exports.getRecentTraces = async () => [];
exports.getRecentTransactions = async () => [];
exports.getCurrentTrace = async () => undefined;
exports.getTransactionTrace = async () => ({ outputFolder: "" });
exports.getFlowList = async () => undefined;
exports.ctSourceLineJump = () => {};
exports.setupVsCodeExtensionViewsApi = () => ({});
exports.setupMiddlewareApis = () => {};

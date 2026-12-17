import * as vscode from "vscode";

export class CodeTracerViewProvider implements vscode.WebviewViewProvider {
  constructor(private context: vscode.ExtensionContext) { }

  resolveWebviewView(
    webviewView: vscode.WebviewView,
    _context: vscode.WebviewViewResolveContext,
    _token: vscode.CancellationToken
  ) {
    const webview = webviewView.webview;

    const darkCssUri = webview.asWebviewUri(
      vscode.Uri.joinPath(
        this.context.extensionUri,
        'media',
        'styles',
        'default_dark_theme_extension.css'
      )
    );

    webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(this.context.extensionUri, "media"),
      ],
    };

    webview.html = this.getHtml(darkCssUri);
    webviewView.webview.onDidReceiveMessage((message) => {
      switch (message.command) {
        case "loadCurrentFile":
          vscode.commands.executeCommand("ct-vscode.loadCurrentFile");
          break;
        case "loadRecentTraces":
          vscode.commands.executeCommand("ct-vscode.loadRecentTraces");
          break;
        case "loadRecentTransactions":
          vscode.commands.executeCommand("ct-vscode.loadRecentTransactions");
          break;
        case "openState":
          vscode.commands.executeCommand("ct-vscode.openState");
          break;
        case "openScratchpad":
          vscode.commands.executeCommand("ct-vscode.openScratchpad");
          break;
        case "openCalltrace":
          vscode.commands.executeCommand("ct-vscode.openCalltrace");
          break;
        case "openEventLog":
          vscode.commands.executeCommand("ct-vscode.openEventLog");
          break;
        case "openTerminalOutput":
          vscode.commands.executeCommand("ct-vscode.openTerminalOutput");
          break;
      }
    });
  }

  // The menu's typeface is the theme's own `SpaceGrotesk` face: the theme
  // stylesheet declares it over the design-system fonts the build copies into
  // `media/design-system/`, which this webview may load (`localResourceRoots`).
  private getHtml(cssUri: vscode.Uri): string {
    return `
          <!DOCTYPE html>
          <html lang="en">
          <head>
            <meta charset="UTF-8">
            <link id='theme' rel='stylesheet' href='${cssUri}'>
            <style>
              body {
                font-family: 'SpaceGrotesk', sans-serif !important;
              }
            </style>
          </head>
          <body class="sidebar-menu-body">
            <div class="sidebar-menu-header">COMMAND MODULE</div>
            <div class="sidebar-menu-items">
              <div class="sidebar-menu-item" id="loadCurrentFile">Record and Run Current File</div>
              <div class="sidebar-menu-item" id="loadRecentTraces">Load Recent Traces</div>
              <div class="sidebar-menu-item" id="loadRecentTransactions">Load Recent Transactions</div>
              <div class="sidebar-menu-item" id="sidebar-state">Open State</div>
              <div class="sidebar-menu-item" id="sidebar-scratchpad">Open Scratchpad</div>
              <div class="sidebar-menu-item" id="sidebar-calltrace">Open Calltrace</div>
              <div class="sidebar-menu-item" id="sidebar-eventLog">Open EventLog</div>
              <div class="sidebar-menu-item" id="sidebar-terminalOutput">Open Terminal Output</div>
            </div>
            
      
            <script>
              const vscode = acquireVsCodeApi();
              document.getElementById('loadCurrentFile').addEventListener('click', () => {
                vscode.postMessage({ command: 'loadCurrentFile' });
              });
              document.getElementById('loadRecentTraces').addEventListener('click', () => {
                vscode.postMessage({ command: 'loadRecentTraces' });
              });
              document.getElementById('loadRecentTransactions').addEventListener('click', () => {
                vscode.postMessage({ command: 'loadRecentTransactions' });
              });
              document.getElementById('sidebar-state').addEventListener('click', () => {
                vscode.postMessage({ command: 'openState' });
              });
              document.getElementById('sidebar-scratchpad').addEventListener('click', () => {
                vscode.postMessage({ command: 'openScratchpad' });
              });
              document.getElementById('sidebar-calltrace').addEventListener('click', () => {
                vscode.postMessage({ command: 'openCalltrace' });
              });
              document.getElementById('sidebar-eventLog').addEventListener('click', () => {
                vscode.postMessage({ command: 'openEventLog' });
              });
              document.getElementById('sidebar-terminalOutput').addEventListener('click', () => {
                vscode.postMessage({ command: 'openTerminalOutput' });
              });
            </script>
          </body>
          </html>
        `;
  }
}

/**
 * The panels a webview can show — the kinds `vscode_panel.js` mounts
 * (codetracer `src/frontend/entries/vscode_panel.nim`).
 */
export type PanelKind =
  | "state"
  | "calltrace"
  | "eventLog"
  | "terminalOutput"
  | "scratchpad"
  | "traceLog"
  | "flow"
  | "pointList"
  | "fileTree"
  | "requestPanel"
  | "lowLevelCode";

/**
 * The HTML of one CodeTracer panel's webview.
 *
 * It loads `vscode_panel.js` — the panel's view over a mirror of the session
 * the extension host owns (Shared-DOM-Front-Ends D5) — and the design-system
 * CSS (whose fonts and icons `just build` copies under `media/`), and
 * nothing else: no `ui.js`, no webpack bundle, no Monaco, no jQuery.
 * `<body data-ct-panel>` names the panel the script mounts into
 * `#ct-panel-root`.
 */
export function getPanelWebviewContent(
  webview: vscode.Webview,
  context: vscode.ExtensionContext,
  kind: PanelKind
): string {
  const media = (...segments: string[]) =>
    webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, "media", ...segments));
  const panelJs = media("vscode_panel.js");
  const theme = media("styles", "default_dark_theme_extension.css");
  return `<!doctype html>
<html class="component-container-html">
  <head>
    <meta charset="utf-8">
    <title>CodeTracer</title>
    <link id="theme" rel="stylesheet" href="${theme}">
    <style>
      /* The theme sets html { height: stretch / -webkit-fill-available } and
         body { height: inherit }. In a VS Code webview iframe, height: stretch
         computes to a pixel value at first paint and body { height: inherit }
         freezes at that pixel value — so vertical panel resizes never propagate
         to flex children (clientHeight stays frozen). height: 100% on html is
         relative to the iframe viewport and re-evaluates on every resize. */
      html { height: 100% !important; }
      body { height: 100% !important; }
    </style>
  </head>
  <body class="component-container-body" data-ct-panel="${kind}">
    <div id="context-menu-container" style="display: none;"></div>
    <div id="ct-panel-root" class="component-container active-state"></div>
    <script src="${panelJs}"></script>
    <script>
      // The CSS fix above lets the flex chain propagate the new viewport height
      // to .eventLog-scroll-body and other scrollers. The ResizeObserver that
      // watchPane (pane_measure_dom.nim) attaches to the scroller will then fire
      // naturally. This scroll-event dispatch is a belt-and-suspenders fallback
      // for any scroller whose ResizeObserver still misses a resize tick.
      (function() {
        var SCROLLER_SELECTORS = [
          '.eventLog-scroll-body',
          '.local-calltrace-view',
          '.value-components-container',
          '.trace-log-table-body',
          '.request-table-body',
          'pre'
        ].join(', ');
        function triggerScrollers() {
          document.querySelectorAll(SCROLLER_SELECTORS).forEach(function(el) {
            el.dispatchEvent(new Event('scroll'));
          });
        }
        new ResizeObserver(triggerScrollers).observe(document.documentElement);
        window.addEventListener('resize', triggerScrollers);
      })();
    </script>
  </body>
</html>
`;
}

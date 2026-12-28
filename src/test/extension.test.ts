import * as assert from 'assert';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { tracePayloadPath } from '../tracePayload';

// VS Code identifies an extension as `<publisher>.<name>` from its
// package.json (here `metacraft-labs.ct-vscode`); the bare `name` matches
// nothing, so getExtension() returns undefined. Derive the id from the
// manifest so a rename cannot silently break every lookup again. This file
// compiles to out/test/, two levels below the extension root.
const EXTENSION_ID = (() => {
	const manifest = JSON.parse(
		fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8')
	) as { publisher: string; name: string };
	return `${manifest.publisher}.${manifest.name}`;
})();
const EXPECTED_COMMANDS = [
	'ct-vscode.toggleCT',
	'ct-vscode.loadCurrentFile',
	'ct-vscode.loadRecentTraces',
	'ct-vscode.loadRecentTransactions',
	'ct-vscode.openCalltrace',
	'ct-vscode.openState',
	'ct-vscode.openScratchpad',
	'ct-vscode.openEventLog',
	'ct-vscode.openTerminalOutput',
	'ct-vscode.smartSourceLineJump',
	'ct-vscode.forwardSourceLineJump',
	'ct-vscode.backwardSourceLineJump',
	'ct-vscode.addToScratchpad',
	'ct-vscode.addTracepoint',
	'ct-vscode.viewGeneratedCSource',
	'ct-vscode.viewDisassembly',
	'ct-vscode.traceMacroAtCursor',
	'ct-vscode.traceStaticBlockAtCursor',
];

suite('Extension Test Suite', () => {
	test('Extension activates', async () => {
		const extension = vscode.extensions.getExtension(EXTENSION_ID);
		assert.ok(extension, 'extension should be installed');
		await extension!.activate();
		assert.strictEqual(extension!.isActive, true, 'extension should be active');
	});

	test('Commands are registered', async () => {
		const extension = vscode.extensions.getExtension(EXTENSION_ID);
		assert.ok(extension, 'extension should be installed');
		await extension!.activate();

		const commands = await vscode.commands.getCommands(true);
		for (const command of EXPECTED_COMMANDS) {
			assert.ok(
				commands.includes(command),
				`expected command to be registered: ${command}`
			);
		}
	});

	test('a Nim trace keeps the sources it steps through beside it', () => {
		// The compiler's tracer records source paths, not text: the replay
		// reads a recording's sources from `<folder>/files/<absolute path>`.
		// eslint-disable-next-line @typescript-eslint/no-require-imports
		const { bundleNimTraceSources } = require('../nimTrace') as typeof import('../nimTrace');
		const os = require('os') as typeof import('os');
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-nim-bundle-'));
		try {
			const project = path.join(dir, 'project');
			fs.mkdirSync(project);
			fs.writeFileSync(path.join(project, 'main.nim'), 'echo 1\n');
			fs.writeFileSync(path.join(project, 'build.nims'), 'echo 2\n');
			fs.writeFileSync(path.join(project, 'notes.txt'), 'not Nim\n');
			const folder = path.join(dir, 'trace');
			bundleNimTraceSources(folder, path.join(project, 'main.nim'));
			// The same mapping the extension writes with (tracePayload.test.ts
			// checks it for POSIX and Windows paths).
			const copy = (name: string) => tracePayloadPath(folder, path.join(project, name));
			assert.strictEqual(fs.readFileSync(copy('main.nim'), 'utf8'), 'echo 1\n');
			assert.strictEqual(fs.readFileSync(copy('build.nims'), 'utf8'), 'echo 2\n');
			assert.ok(!fs.existsSync(copy('notes.txt')), 'only Nim sources are bundled');
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test('a step in the Low Level Code panel is bound to stepping by instruction', () => {
		const extension = vscode.extensions.getExtension(EXTENSION_ID);
		assert.ok(extension, 'extension should be installed');
		const pkg = JSON.parse(fs.readFileSync(path.join(extension!.extensionPath, 'package.json'), 'utf8')) as {
			contributes: { keybindings: Array<{ command: string; key: string; when?: string }> };
		};
		const bound = (key: string) => pkg.contributes.keybindings
			.filter((k) => k.key === key && (k.when ?? '').includes("activeWebviewPanelId == 'codetracer.lowLevelCode'"))
			.map((k) => k.command);
		assert.deepStrictEqual(bound('f10'), ['ct-vscode.stepOverInstruction']);
		assert.deepStrictEqual(bound('f11'), ['ct-vscode.stepIntoInstruction']);
		// after the generic Shift+F10 binding: VS Code takes the last matching rule
		const shiftF10 = pkg.contributes.keybindings.filter((k) => k.key === 'shift+f10').map((k) => k.command);
		assert.strictEqual(shiftF10[shiftF10.length - 1], 'ct-vscode.stepBackInstruction');
	});

	test('Configuration defaults are available', () => {
		const cfg = vscode.workspace.getConfiguration('codetracer');
		assert.strictEqual(typeof cfg.get('runnablePath'), 'string');
		assert.strictEqual(typeof cfg.get('rrWorkerPath'), 'string');
		assert.strictEqual(typeof cfg.get('rrExePath'), 'string');
	});

	test('package.json contributes debugger languages', () => {
		const extension = vscode.extensions.getExtension(EXTENSION_ID);
		assert.ok(extension, 'extension should be installed');
		const pkgPath = path.join(extension!.extensionPath, 'package.json');
		const raw = fs.readFileSync(pkgPath, 'utf8');
		const pkg = JSON.parse(raw) as {
			contributes?: { debuggers?: Array<{ languages?: string[] }> };
		};
		const languages = pkg.contributes?.debuggers?.[0]?.languages ?? [];
		// VS Code lets a user set a breakpoint only in a file whose language a
		// debugger names (unless `debug.allowBreakpointsEverywhere` is on), so
		// every language CodeTracer records has to be here.  Python, JavaScript
		// and C were missing once, and F9 in their files did nothing.
		for (const lang of ['c', 'cpp', 'rust', 'nim', 'go', 'python', 'ruby', 'javascript',
			'typescript', 'shellscript', 'php', 'noir', 'solidity', 'elixir', 'erlang']) {
			assert.ok(languages.includes(lang), `expected debugger language: ${lang}`);
		}
	});

	test('package.json lets a user set breakpoints in every recorded language', () => {
		const extension = vscode.extensions.getExtension(EXTENSION_ID);
		assert.ok(extension, 'extension should be installed');
		const pkgPath = path.join(extension!.extensionPath, 'package.json');
		const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
			contributes?: {
				debuggers?: Array<{ languages?: string[] }>;
				breakpoints?: Array<{ language?: string }>;
			};
		};
		// The languages a debugger names are not what VS Code consults when a
		// user presses F9: `Toggle Breakpoint` does nothing in a file unless
		// some extension contributes `breakpoints` for its language. Without
		// this contribution F9 in a recording's Python, JavaScript or C source
		// set no breakpoint, even with the language in the debugger's list.
		const breakpointLanguages = (pkg.contributes?.breakpoints ?? []).map((b) => b.language);
		for (const lang of pkg.contributes?.debuggers?.[0]?.languages ?? []) {
			assert.ok(breakpointLanguages.includes(lang), `expected breakpoints contribution: ${lang}`);
		}
	});

	test('package.json exposes codetracer settings', () => {
		const extension = vscode.extensions.getExtension(EXTENSION_ID);
		assert.ok(extension, 'extension should be installed');
		const pkgPath = path.join(extension!.extensionPath, 'package.json');
		const raw = fs.readFileSync(pkgPath, 'utf8');
		const pkg = JSON.parse(raw) as {
			contributes?: { configuration?: { properties?: Record<string, unknown> } };
		};
		const props = pkg.contributes?.configuration?.properties ?? {};
		for (const key of ['codetracer.runnablePath', 'codetracer.rrWorkerPath', 'codetracer.rrExePath']) {
			assert.ok(Object.prototype.hasOwnProperty.call(props, key), `expected setting: ${key}`);
		}
	});
});

const PANEL_COMMANDS = [
	'ct-vscode.openState',
	'ct-vscode.openCalltrace',
	'ct-vscode.openScratchpad',
	'ct-vscode.openEventLog',
	'ct-vscode.openTerminalOutput',
];

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
	predicate: () => boolean,
	what: string,
	timeoutMs = 10000
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) {
			return;
		}
		await delay(50);
	}
	assert.fail(`timed out waiting for ${what}`);
}

function pickPort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = net.createServer();
		server.listen(0, '127.0.0.1', () => {
			const addr = server.address();
			if (typeof addr === 'object' && addr) {
				const port = addr.port;
				server.close(() => resolve(port));
			} else {
				reject(new Error('failed to allocate test port'));
			}
		});
		server.on('error', reject);
	});
}

function canConnect(port: number): Promise<boolean> {
	return new Promise((resolve) => {
		const socket = net.connect({ host: '127.0.0.1', port }, () => {
			socket.end();
			resolve(true);
		});
		socket.on('error', () => resolve(false));
	});
}

suite('CodeTracer session lifetime', () => {
	let fixtureRoot = '';
	let traceFolder = '';
	let dummyCt = '';
	const terminated = new Set<string>();
	const started: vscode.DebugSession[] = [];
	let startListener: vscode.Disposable | undefined;
	let terminateListener: vscode.Disposable | undefined;
	const originalQuickPick = vscode.window.showQuickPick.bind(vscode.window);
	const originalStartDebugging = vscode.debug.startDebugging.bind(vscode.debug);

	async function activateExtension(): Promise<void> {
		const extension = vscode.extensions.getExtension(EXTENSION_ID);
		assert.ok(extension, 'extension should be installed');
		await extension!.activate();
	}

	async function stopAllSessions(): Promise<void> {
		await vscode.debug.stopDebugging();
		await waitFor(
			() => vscode.debug.activeDebugSession === undefined,
			'all debug sessions to stop',
			8000
		).catch(() => undefined);
		await delay(100);
	}

	async function startTraceSession(name: string): Promise<vscode.DebugSession> {
		const before = new Set(started.map((session) => session.id));
		const ok = await vscode.debug.startDebugging(undefined, {
			type: 'codetracer-debug',
			request: 'launch',
			name,
			cwd: fixtureRoot,
			traceFolder,
		});
		assert.strictEqual(ok, true, `startDebugging should succeed for ${name}`);
		await waitFor(
			() => started.some((session) => !before.has(session.id) && session.name === name),
			`debug session ${name} to start`
		);
		const session = started.find((candidate) => !before.has(candidate.id) && candidate.name === name);
		assert.ok(session, `session ${name} should be recorded`);
		return session!;
	}

	suiteSetup(async function () {
		this.timeout(30000);
		await activateExtension();

		fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-session-lifetime-'));
		traceFolder = path.join(fixtureRoot, 'trace');
		fs.mkdirSync(traceFolder);
		fs.writeFileSync(path.join(traceFolder, 'main.py'), 'print(1)\n');
		dummyCt = path.join(fixtureRoot, 'ct');
		fs.writeFileSync(dummyCt, '#!/bin/sh\nexit 0\n');
		fs.chmodSync(dummyCt, 0o755);
		const adapterSrc = path.join(__dirname, '..', '..', 'backend', 'replay-server');
		if (fs.existsSync(adapterSrc)) {
			fs.copyFileSync(adapterSrc, path.join(fixtureRoot, 'replay-server'));
			fs.chmodSync(path.join(fixtureRoot, 'replay-server'), 0o755);
		}

		const storeDir = path.join(os.homedir(), '.local', 'share', 'codetracer', 'session-lifetime-trace');
		fs.mkdirSync(storeDir, { recursive: true });
		fs.writeFileSync(path.join(storeDir, 'main.py'), 'print(1)\n');

		await vscode.workspace.getConfiguration('codetracer').update(
			'runnablePath',
			dummyCt,
			vscode.ConfigurationTarget.Global
		);
		// runnablePath change re-registers commands; wait until the real
		// toggle handler is in place rather than the missing-executable stub.
		await delay(300);

		startListener = vscode.debug.onDidStartDebugSession((session) => {
			if (session.type === 'codetracer-debug') {
				started.push(session);
			}
		});
		terminateListener = vscode.debug.onDidTerminateDebugSession((session) => {
			terminated.add(session.id);
		});
	});

	suiteTeardown(async function () {
		this.timeout(20000);
		(vscode.window as unknown as { showQuickPick: typeof vscode.window.showQuickPick }).showQuickPick =
			originalQuickPick;
		(vscode.debug as unknown as { startDebugging: typeof vscode.debug.startDebugging }).startDebugging =
			originalStartDebugging;
		startListener?.dispose();
		terminateListener?.dispose();
		await stopAllSessions();
		await vscode.workspace.getConfiguration('codetracer').update(
			'runnablePath',
			undefined,
			vscode.ConfigurationTarget.Global
		);
		await vscode.workspace.getConfiguration('codetracer').update(
			'marketingListenerEnabled',
			undefined,
			vscode.ConfigurationTarget.Global
		);
		await vscode.workspace.getConfiguration('codetracer').update(
			'marketingListenerPort',
			undefined,
			vscode.ConfigurationTarget.Global
		);
		if (fixtureRoot) {
			fs.rmSync(fixtureRoot, { recursive: true, force: true });
		}
		fs.rmSync(path.join(os.homedir(), '.local', 'share', 'codetracer', 'session-lifetime-trace'), {
			recursive: true,
			force: true,
		});
	});

	setup(async function () {
		this.timeout(20000);
		started.length = 0;
		terminated.clear();
		await stopAllSessions();
	});

	test('two CodeTracer sessions can be started one after the other', async function () {
		this.timeout(20000);
		const first = await startTraceSession('session-one');
		await vscode.debug.stopDebugging(first);
		await waitFor(() => terminated.has(first.id), 'the first session to end');
		await delay(200);

		const second = await startTraceSession('session-two');
		await delay(400);
		assert.ok(
			!terminated.has(second.id),
			'the second session must stay up; a missing debug adapter factory ends it immediately'
		);
		assert.strictEqual(vscode.debug.activeDebugSession?.type, 'codetracer-debug');
	});

	test('ending the second of two concurrent sessions leaves the first running', async function () {
		this.timeout(20000);
		const first = await startTraceSession('concurrent-first');
		const second = await startTraceSession('concurrent-second');
		await delay(300);
		assert.ok(!terminated.has(first.id), 'the first session should still be running');
		assert.ok(!terminated.has(second.id), 'the second session should still be running');

		await vscode.debug.stopDebugging(second);
		await waitFor(() => terminated.has(second.id), 'the second session to end');
		await delay(400);
		assert.ok(
			!terminated.has(first.id),
			'ending the second session must not stop the first'
		);
	});

	test('a failed start is followed by a successful start', async function () {
		this.timeout(20000);
		(vscode.window as unknown as { showQuickPick: typeof vscode.window.showQuickPick }).showQuickPick =
			(async (items: unknown) => {
				const list = await Promise.resolve(items as Array<{ fullPath?: string }>);
				return list[0];
			}) as unknown as typeof vscode.window.showQuickPick;

		let failNextStart = true;
		(vscode.debug as unknown as { startDebugging: typeof vscode.debug.startDebugging }).startDebugging =
			(async (folder, nameOrConfig, parentOrOptions) => {
				if (failNextStart) {
					failNextStart = false;
					return false;
				}
				return originalStartDebugging(folder, nameOrConfig as never, parentOrOptions as never);
			}) as typeof vscode.debug.startDebugging;

		try {
			await vscode.commands.executeCommand('ct-vscode.loadRecentTraces');
			await delay(200);
			assert.strictEqual(
				started.length,
				0,
				'the forced startDebugging failure must not open a session'
			);

			(vscode.debug as unknown as { startDebugging: typeof vscode.debug.startDebugging }).startDebugging =
				originalStartDebugging;
			await vscode.commands.executeCommand('ct-vscode.loadRecentTraces');
			await waitFor(() => started.length === 1, 'a session to start after the failed attempt');
			await delay(300);
			assert.ok(!terminated.has(started[0].id), 'the session started after a failure must stay up');
		} finally {
			(vscode.window as unknown as { showQuickPick: typeof vscode.window.showQuickPick }).showQuickPick =
				originalQuickPick;
			(vscode.debug as unknown as { startDebugging: typeof vscode.debug.startDebugging }).startDebugging =
				originalStartDebugging;
		}
	});

	test('panel commands remain registered after a session ends', async function () {
		this.timeout(20000);
		const session = await startTraceSession('commands-session');
		await vscode.debug.stopDebugging(session);
		await waitFor(() => terminated.has(session.id), 'the session to end');
		await delay(300);

		const commands = await vscode.commands.getCommands(true);
		for (const command of PANEL_COMMANDS) {
			assert.ok(
				commands.includes(command),
				`panel command must stay registered after a session: ${command}`
			);
		}
	});

	test('changing marketingListenerPort rebinds the running listener', async function () {
		this.timeout(20000);
		const portA = await pickPort();
		const portB = await pickPort();
		const cfg = vscode.workspace.getConfiguration('codetracer');
		await cfg.update('marketingListenerPort', portA, vscode.ConfigurationTarget.Global);
		await cfg.update('marketingListenerEnabled', true, vscode.ConfigurationTarget.Global);
		let listeningA = false;
		for (let i = 0; i < 40 && !listeningA; i++) {
			listeningA = await canConnect(portA);
			if (!listeningA) {
				await delay(50);
			}
		}
		assert.ok(listeningA, `marketing listener should bind to ${portA}`);

		await cfg.update('marketingListenerPort', portB, vscode.ConfigurationTarget.Global);
		let listeningB = false;
		for (let i = 0; i < 40 && !listeningB; i++) {
			listeningB = await canConnect(portB);
			if (!listeningB) {
				await delay(50);
			}
		}
		assert.ok(listeningB, `changing the port must move the listener to ${portB}`);
		assert.strictEqual(await canConnect(portA), false, `the old port ${portA} must be released`);
	});
});


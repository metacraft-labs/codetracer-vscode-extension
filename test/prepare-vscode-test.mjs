/**
 * Build an isolated extension tree for `vscode-test`.
 *
 * Session-lifetime tests need stand-ins for the Nim host, the middleware,
 * and the replay adapter. Those files must not be written into the
 * checkout: a later `just test-vscode` or a developer launch would then
 * run the fakes. Copy the tree to a temporary directory, put the
 * stand-ins there, and point VS Code at the copy.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const SKIP_NAMES = new Set([
	'.git',
	'node_modules',
	'.vscode-test',
	'.direnv',
	'.repro',
]);

/**
 * @param {string} root
 * @param {string} dir
 * @param {Array<{ path: string, size: number, mtimeMs: number }>} out
 */
function walkCheckout(root, dir, out) {
	let entries;
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return;
	}
	for (const entry of entries) {
		if (dir === root && SKIP_NAMES.has(entry.name)) {
			continue;
		}
		if (entry.name === '.vscode-test' || entry.name.startsWith('.vscode-test')) {
			continue;
		}
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			walkCheckout(root, full, out);
			continue;
		}
		if (!entry.isFile()) {
			continue;
		}
		const stat = fs.statSync(full);
		out.push({
			path: path.relative(root, full),
			size: stat.size,
			mtimeMs: stat.mtimeMs,
		});
	}
}

/**
 * Snapshot every file in the checkout except VCS, dependency, and
 * vscode-test download directories. Ignored build outputs such as
 * `media/` and `backend/` are included.
 * @param {string} root
 */
export function snapshotCheckout(root) {
	const files = [];
	walkCheckout(root, root, files);
	files.sort((a, b) => a.path.localeCompare(b.path));
	return files;
}

/**
 * @param {string} root
 * @param {ReturnType<typeof snapshotCheckout>} before
 */
export function checkoutDiff(root, before) {
	const after = snapshotCheckout(root);
	const beforeMap = new Map(before.map((entry) => [entry.path, entry]));
	const afterMap = new Map(after.map((entry) => [entry.path, entry]));
	const added = [];
	const removed = [];
	const changed = [];
	for (const entry of after) {
		const prev = beforeMap.get(entry.path);
		if (!prev) {
			added.push(entry.path);
		} else if (prev.size !== entry.size || prev.mtimeMs !== entry.mtimeMs) {
			changed.push(entry.path);
		}
	}
	for (const entry of before) {
		if (!afterMap.has(entry.path)) {
			removed.push(entry.path);
		}
	}
	return { added, removed, changed };
}

/**
 * @param {string} src
 * @param {string} dest
 */
function copyExtensionTree(src, dest) {
	fs.cpSync(src, dest, {
		recursive: true,
		filter: (from) => {
			const rel = path.relative(src, from);
			if (!rel) {
				return true;
			}
			const first = rel.split(path.sep)[0];
			if (SKIP_NAMES.has(first) || first.startsWith('.vscode-test')) {
				return false;
			}
			return true;
		},
	});
	const nodeModules = path.join(src, 'node_modules');
	if (fs.existsSync(nodeModules)) {
		fs.symlinkSync(
			nodeModules,
			path.join(dest, 'node_modules'),
			process.platform === 'win32' ? 'junction' : 'dir',
		);
	}
}

/**
 * Install stand-ins into `extensionRoot` only. Never writes to the
 * original checkout.
 * @param {string} extensionRoot
 * @param {string} checkoutRoot
 */
function installStandIns(extensionRoot, checkoutRoot) {
	// Always the stand-ins: a checkout that happens to contain a real Nim
	// build must not change what these tests exercise.
	const hostPath = path.join(extensionRoot, 'media', 'vscode_host.js');
	fs.mkdirSync(path.dirname(hostPath), { recursive: true });
	fs.copyFileSync(path.join(checkoutRoot, 'test', 'vscode-host-stub.js'), hostPath);
	const middlewarePath = path.join(extensionRoot, 'out', 'ct_vscode.js');
	fs.mkdirSync(path.dirname(middlewarePath), { recursive: true });
	fs.copyFileSync(path.join(checkoutRoot, 'test', 'ct-vscode-stub.js'), middlewarePath);
}

/**
 * @param {string} checkoutRoot
 */
export function prepareVsCodeTest(checkoutRoot) {
	const snapshot = snapshotCheckout(checkoutRoot);
	const snapshotPath = path.join(
		fs.mkdtempSync(path.join(os.tmpdir(), 'ct-checkout-snap-')),
		'snapshot.json',
	);
	fs.writeFileSync(snapshotPath, JSON.stringify(snapshot));

	const extensionRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-vscode-ext-'));
	copyExtensionTree(checkoutRoot, extensionRoot);
	installStandIns(extensionRoot, checkoutRoot);

	const testHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-vscode-home-'));
	const xdgData = path.join(testHome, '.local', 'share');
	const xdgConfig = path.join(testHome, '.config');
	const xdgCache = path.join(testHome, '.cache');
	const xdgState = path.join(testHome, '.local', 'state');
	for (const dir of [xdgData, xdgConfig, xdgCache, xdgState]) {
		fs.mkdirSync(dir, { recursive: true });
	}

	return {
		extensionRoot,
		testHome,
		snapshotPath,
		env: {
			HOME: testHome,
			USERPROFILE: testHome,
			XDG_DATA_HOME: xdgData,
			XDG_CONFIG_HOME: xdgConfig,
			XDG_CACHE_HOME: xdgCache,
			XDG_STATE_HOME: xdgState,
			CT_CHECKOUT_ROOT: checkoutRoot,
			CT_CHECKOUT_SNAPSHOT: snapshotPath,
			CT_TEST_HOME: testHome,
			CT_TEST_EXTENSION_ROOT: extensionRoot,
		},
	};
}

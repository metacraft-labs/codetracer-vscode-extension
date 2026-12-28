/**
 * Mocha root hooks: after the extension-host tests, the original checkout
 * must be byte-for-byte the same tree that `.vscode-test.mjs` snapshotted,
 * ignored files included. Stand-ins belong in the temporary extension copy.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const SKIP_NAMES = new Set([
	'.git',
	'node_modules',
	'.vscode-test',
	'.direnv',
	'.repro',
]);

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

function snapshotCheckout(root) {
	const files = [];
	walkCheckout(root, root, files);
	files.sort((a, b) => a.path.localeCompare(b.path));
	return files;
}

exports.mochaHooks = {
	afterAll() {
		const root = process.env.CT_CHECKOUT_ROOT;
		const snapshotPath = process.env.CT_CHECKOUT_SNAPSHOT;
		if (!root || !snapshotPath) {
			throw new Error(
				'checkout cleanliness check is not configured: CT_CHECKOUT_ROOT and CT_CHECKOUT_SNAPSHOT must be set',
			);
		}
		const before = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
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
		if (added.length || removed.length || changed.length) {
			throw new Error(
				'vscode-test changed the checkout (ignored files included):\n' +
					(added.length ? `  added: ${added.join(', ')}\n` : '') +
					(removed.length ? `  removed: ${removed.join(', ')}\n` : '') +
					(changed.length ? `  changed: ${changed.join(', ')}\n` : ''),
			);
		}
	},
};

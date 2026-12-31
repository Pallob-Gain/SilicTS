// SilicTS registry checks for contributors and read-only CI. MIT, see LICENSE.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import ts from 'typescript';
import catalog from './vscode-extension/catalog.cjs';
import { validateBoard, validateChip, loadChip } from '../hardware/board-packages.mjs';

const entries = catalog.search();
const before = process.env.REGISTRY_BASE;
if (before) {
	assert.match(before, /^[0-9a-f]{40}$/);
	const git = (...args) => execFileSync('git', args, { cwd: resolve(import.meta.dirname, '..'), encoding: 'utf8' });
	if (git('ls-tree', '--name-only', before, '--', 'registry/catalog.json')) {
		const previous = catalog.validate(JSON.parse(git('show', before + ':registry/catalog.json')));
		for (const p of previous) {
			const match = entries.find(e => p.kind === e.kind && p.id === e.id && p.version === e.version);
			assert.deepEqual(match, p, 'Keep released pins immutable. Add a new version of ' + p.id);
		}
	}
}

if (process.argv.includes('--online')) {
	for (const entry of entries) {
		const files = await catalog.download(entry);
		const decode = file => new TextDecoder('utf-8', { fatal: true }).decode(files.get(file));
		if (entry.kind === 'board') {
			const board = JSON.parse(decode('board.json'));
			validateBoard(board, loadChip(board.chip));
		}
		if (entry.kind === 'core') validateChip(JSON.parse(decode('chip.json')));
		// Parse sources as data. Do not load or run submitted modules or install scripts.
		for (const file of files.keys()) if (/\.tsx?$/.test(file)) {
			const source = ts.createSourceFile(file, decode(file), ts.ScriptTarget.Latest);
			assert.equal(source.parseDiagnostics.length, 0, 'Invalid TypeScript syntax in ' + entry.id + '/' + file);
		}
		console.log('Verified', entry.kind, entry.id, entry.version);
	}
}
console.log('Validated', entries.length, 'registry entries.');

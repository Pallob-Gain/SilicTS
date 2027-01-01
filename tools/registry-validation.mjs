// SilicTS read-only community submission checks. MIT, see LICENSE.
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { validateBoard, validateChip, loadChip, readDescription } from '../hardware/board-packages.mjs';
import { SDK_MODULES } from '../sdk/catalog.mjs';
import catalog from './vscode-extension/catalog.cjs';

function checkSource(file, text, files) {
	const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
	const diagnostic = source.parseDiagnostics[0];
	if (diagnostic) throw new Error(file + ': ' + ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
	assert.ok(!source.referencedFiles.length && !source.typeReferenceDirectives.length && !source.libReferenceDirectives.length,
		file + ' contains an external reference directive');
	function visit(node) {
		if (ts.isImportEqualsDeclaration(node) || ts.isImportTypeNode(node) ||
			ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
				ts.isIdentifier(node.expression) && node.expression.text === 'require'))
			throw new Error('Use static imports in ' + file);
		if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
			const name = node.moduleSpecifier.text;
			const local = name?.startsWith('./') && ['', '.ts', '.tsx'].some(extension => {
				const path = name.slice(2) + extension;
				return /\.tsx?$/.test(path) && files.has(path);
			});
			assert.ok(local || Object.hasOwn(SDK_MODULES, name), 'Undeclared module in ' + file + ': ' + name);
		}
		ts.forEachChild(node, visit);
	}
	visit(source);
}

// Use the runtime's literal-only reader for duplicate keys, depth limits and
// identity checks. Do not resolve custom files in a reviewer's working tree.
export function validateContents(entry, files) {
	for (const item of entry.files) {
		const bytes = catalog.checkedFile(entry, item, files.get(item.path));
		const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
		if (/\.tsx?$/.test(item.path)) checkSource(item.path, text, files);
	}
	if (entry.kind === 'library') return;
	const folder = mkdtempSync(join(tmpdir(), 'silicts-registry-'));
	try {
		const name = entry.kind === 'board' ? 'board.json' : 'chip.json';
		const file = join(folder, name);
		writeFileSync(file, files.get(name), { flag: 'wx' });
		const descriptor = readDescription(file);
		if (entry.kind === 'core') validateChip(descriptor);
		else validateBoard(descriptor, loadChip(descriptor.chip, { project: folder }));
	} finally { rmSync(folder, { recursive: true, force: true }); }
}

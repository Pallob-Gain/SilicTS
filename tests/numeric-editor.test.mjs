// SilicTS N1 real workspace tsserver diagnostics. Project license not yet selected.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import ts from 'typescript';
import { checkProject } from '../compiler/source-check.mjs';

const require = createRequire(import.meta.url);
function server(t, cwd) {
	// No global plugin or probe location override. The workspace installation
	// and tsconfig must be sufficient, exactly as in VS Code.
	const child = spawn(process.execPath, [require.resolve('typescript/lib/tsserver.js'),
		'--disableAutomaticTypingAcquisition', '--suppressDiagnosticEvents'], { cwd, windowsHide: true });
	let seq = 0, stderr = '';
	child.stderr.on('data', chunk => { stderr += chunk; });
	const replies = new Map();
	const lines = createInterface({ input: child.stdout });
	lines.on('line', line => {
		if (!line.startsWith('{')) return;
		const response = JSON.parse(line);
		if (response.type !== 'response') return;
		replies.get(response.request_seq)?.(response);
		replies.delete(response.request_seq);
	});
	child.on('exit', () => {
		for (const reply of replies.values()) reply({ success: false, message: 'tsserver quit. ' + stderr });
	});
	t.after(async () => {
		if (child.exitCode === null && child.signalCode === null) {
			const stopped = once(child, 'exit');
			child.kill();
			await stopped;
		}
		lines.close();
	});
	return (command, args) => new Promise((resolve, reject) => {
		const id = ++seq;
		const timer = setTimeout(() => reject(new Error(command + ' timed out. ' + stderr)), 30000);
		replies.set(id, response => {
			clearTimeout(timer);
			if (response.success) resolve(response.body);
			else reject(new Error(command + ' failed. ' + response.message));
		});
		child.stdin.write(JSON.stringify({ seq: id, type: 'request', command, arguments: args }) + '\n');
	});
}

const normalize = d => [d.code, d.start, d.length, d.category, d.message];
test('workspace TypeScript reports machine errors, unsaved edits and per-entry target warnings', async t => {
	fs.mkdirSync('out', { recursive: true });
	const dir = fs.mkdtempSync(path.resolve('out', 'numeric-editor-'));
	const file = path.join(dir, 'shared.ts'), project = path.join(dir, 'tsconfig.json');
	const put = (name, data) => fs.writeFileSync(path.join(dir, name),
		typeof data === 'string' ? data : JSON.stringify(data));
	const entries = ['board/main.ts', 'host/main.ts'];
	put('tsconfig.json', { extends: '../../tsconfig.json', include: ['**/*.ts',
		'../../sdk/lib/silicts.d.ts', '../../sdk/primitives.d.ts'], exclude: [] });
	put('shared.ts', 'export const onDisk = true;');
	for (const [index, name] of entries.entries()) {
		const folder = path.dirname(name);
		fs.mkdirSync(path.join(dir, folder));
		put(name, 'import "../shared";');
		put(folder + '/silicts.json', { target: index ? 'desktop' : 'uvm-esp32s3-reference' });
	}
	const request = server(t, dir);
	t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
	let text = 'export function f(a:u8[]) { const x:i32[]=a; }\nexport const quantity = 1 + 2; export const mixedEquality = 1n == u64(1);\n';
	const read = async () => (await request('semanticDiagnosticsSync', { file, includeLinePosition: true }))
		.filter(item => item.source?.toLowerCase() === 'silicts');
	const reference = entryFile => checkProject(project, {
		entryFile: path.resolve(dir, entryFile), virtualFiles: new Map([[file, text]]),
	}).filter(d => d.file && path.resolve(d.file.fileName) === file && d.source?.toLowerCase() === 'silicts')
		.map(d => normalize({ ...d, category: ts.DiagnosticCategory[d.category].toLowerCase(),
			message: ts.flattenDiagnosticMessageText(d.messageText, ts.sys.newLine) }));
	await request('open', { file, fileContent: text });
	const first = await read();
	const mixed = await request('semanticDiagnosticsSync', { file, includeLinePosition: true });
	assert.ok(!mixed.some(d => d.code === 2367), 'a loose BigInt comparison must also type-check in the editor');
	assert.ok(first.some(d => d.code === 98019), 'workspace plugin must reject u8[] to i32[]');
	assert.deepEqual(first.map(normalize), reference('shared.ts'));
	const hover = await request('quickinfo', { file, line: 2, offset: 15 });
	assert.match(hover.displayString, /\b(i32|int)\b/);
	put('silicts.json', { entries });
	text = 'export function mixed(y:f32,d:f64){const result:f32=(y+d)*2;}\n';
	await request('updateOpen', { changedFiles: [{ fileName: file, textChanges: [{
		start: { line: 1, offset: 1 }, end: { line: 3, offset: 1 }, newText: text,
	}] }] });
	const both = await read();
	const expected = [...new Set(entries.flatMap(reference).map(row => JSON.stringify(row)))].sort();
	assert.deepEqual(both.map(row => JSON.stringify(normalize(row))).sort(), expected);
	for (const [code, entry] of [[98115, entries[0]], [98109, entries[1]]]) {
		const d = both.find(item => item.code === code);
		assert.ok(d && JSON.stringify(d.relatedInformation).includes(entry), 'must identify ' + entry);
	}
});

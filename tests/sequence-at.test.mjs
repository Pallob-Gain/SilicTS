// SilicTS Option-style sequence access tests. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { compileSource } from '../compiler/index.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const runtime = resolve(root, process.env.CARGO_TARGET_DIR ?? 'target', 'debug', process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');

function execute(source, expected) {
	mkdirSync(join(root, 'out'), { recursive: true });
	const directory = mkdtempSync(join(root, 'out', 'sequence-at-'));
	const file = join(directory, 'app.uvm');
	writeFileSync(file, compileSource(source, { fileName: join(directory, 'main.ts') }));
	const result = spawnSync(runtime, [file], { cwd: root, input: 'quit\n', encoding: 'latin1', windowsHide: true, timeout: 10000 });
	assert.equal(result.error, undefined);
	assert.equal(result.status, 0, result.stderr);
	const replies = decodeOutput(result.stdout);
	assert.ok(replies.every(reply => !reply.faulted), JSON.stringify(replies));
	assert.deepEqual(replies.flatMap(reply => reply.logs ?? []), expected);
}
function parity(source) {
	const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
	const result = spawnSync(process.execPath, ['--input-type=module', '-e', js], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
	assert.equal(result.status, 0, result.stderr);
	execute(source, result.stdout.trimEnd().split(/\r?\n/));
}

test('Array and string at preserve relative indices and undefined absence', () => {
	parity(`
		const list: readonly i32[] = [10, 20, 30];
		const text = 'h\u00e9llo';
		const indices: f64[] = [0, 1, -1, -3, 3, -4, 1.9, -0.9, -1.9, NaN, Infinity, -Infinity];
		for (const index of indices) {
			console.log('a', index, list.at(index));
			console.log('s', index, text.at(index));
		}
		const empty: i32[] = [];
		console.log('empty', empty.at(0), ''.at(-1));
		console.log('tuple', ([4, 'five'] as const).at(-1));
	`);
});
test('at evaluates receiver and argument once before observing mutated length', () => {
	parity(`
		const data = [10, 20, 30];
		let receivers = 0, indices = 0;
		function receiver() { receivers++; return data; }
		function index() { indices++; data.pop(); return -1; }
		console.log(receiver().at(index()), receivers, indices, data.length);
		const optional: (i32 | undefined)[] = [1, undefined, 3];
		console.log('optional', optional.at(1), optional.at(3));
	`);
});
test('Buffer and typed-array at return undefined rather than null outside their bounds', () => {
	parity(`
		const bytes = Buffer.from([4, 5, 6]), words = new Uint16Array([100, 200]);
		const indices: f64[] = [0, -1, 1.9, -0.9, -2.9, 3, -4, NaN, Infinity, -Infinity];
		for (const index of indices) {
			console.log(bytes.at(index), words.at(index));
		}
		console.log('absent', bytes.at(3) === undefined, bytes.at(3) === null);
	`);
});
test('PackedArray at keeps exact integer bits and native kind on successful access', () => {
	execute(`
		const values = new PackedArray<u64>([u64('9007199254740993'), u64('18446744073709551615')]);
		console.log(String(values.at(0)), String(values.at(-1)));
		console.log(values.at(2) === undefined, values.at(-3) === undefined, values.at(2) === null);
	`, ['9007199254740993 18446744073709551615', 'true true false']);
});

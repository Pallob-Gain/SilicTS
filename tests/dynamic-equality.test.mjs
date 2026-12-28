// SilicTS equality of unproven operands. No project license selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { buildAot, findClang } from '../tools/aot.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
import { root } from './thread-fixtures.mjs';
import { nativeFunctions } from './native-ir.mjs';

let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }

// Every value meets every other one, so strings are compared with inline,
// allocated and equal but separate storage, and with all other kinds.
const source = `
	class Tag { constructor(readonly id: i32) {} }
	type Item = string | i32 | boolean | null | Tag;
	const long = 'a string beyond the inline limit';
	const shared = new Tag(1);
	const items: Item[] = ['', 'abc', long, 'ab' + 'c', long.slice(0, 32), 'a string beyond the inline limiT', 0, 1, true, false, null, shared, new Tag(1), shared];
	const names: string[] = ['one', 'two', long, 'on' + 'e', long.slice(0)];
	function same(list: Item[], i: i32, j: i32): boolean { return list[i] === list[j]; }
	function count(list: string[]): i32 {
		let found = 0;
		for (let i = 0; i < list.length; i++)
			for (let j = 0; j < list.length; j++) if (list[i] === list[j]) found++;
		return found;
	}
	function missing(list: string[], i: i32, j: i32): boolean {
		console.log('before', i, j);
		return list[i] === list[j];
	}
	let row = '';
	for (let i = 0; i < items.length; i++) {
		row = '';
		for (let j = 0; j < items.length; j++) row += same(items, i, j) ? '1' : '0';
		console.log(row);
	}
	console.log(count(names));
	console.log(missing(names, 0, 3));
	console.log(missing(names, LEFT, RIGHT));
`;

function run(executable, args) {
	const result = spawnSync(executable, args, { cwd: root, windowsHide: true, encoding: 'latin1', input: 'quit\n', timeout: 20000 });
	assert.equal(result.error, undefined, result.error?.message);
	return { status: result.status, stderr: result.stderr, replies: decodeOutput(result.stdout) };
}

test('equality of array elements matches the interpreter for every pair of kinds', async t => {
	assert.ok(clang, missing);
	mkdirSync(join(root, 'out'), { recursive: true });
	const directory = mkdtempSync(join(root, 'out', 'equality-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const input = join(directory, 'app.uvm'), emitIr = join(directory, 'app.ll');
	const output = join(directory, process.platform === 'win32' ? 'app.exe' : 'app.native');
	const positions = [];
	for (const [index, [left, right]] of [[1, 4], [9, 0], [0, 9]].entries()) {
		const { binary, sourceMap } = compileSourceArtifact(source.replace('LEFT', left).replace('RIGHT', right), { fileName: 'equality.ts', expandCalls: false });
		writeFileSync(input, binary);
		const app = await buildAot({ input, output, emitIr, clang, fixedShape: true }, { build: index === 0, quiet: true });
		const id = sourceMap.functions.find(fn => fn.name === 'same').id;
		const native = nativeFunctions(readFileSync(emitIr, 'utf8')).get(id);
		assert.match(native, /@uvm_str_eq\(/);
		const compiled = run(output, []);
		assert.deepEqual(compiled, run(app.runtime, [input]));
		const [{ faulted, failure, logs }] = compiled.replies;
		assert.equal(faulted, index > 0);
		assert.deepEqual(logs.slice(0, 14), ['10000000000000', '01010000000000', '00101000000000', '01010000000000', '00101000000000',
			'00000100000000', '00000010000000', '00000001000000', '00000000100000', '00000000010000', '00000000001000',
			'00000000000101', '00000000000010', '00000000000101']);
		assert.equal(logs[14], '9');
		if (faulted) {
			assert.equal(failure.function, 'missing');
			positions.push(failure.pc);
		}
	}
	// The first missing element traps before the second one is read.
	assert.equal(positions.length, 2);
	assert.ok(positions[0] < positions[1]);
});

// SilicTS UVM38 synchronous generator cursor parity. Project license not selected.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
import { instructionOffset } from './package-sections.mjs';

const runtime = process.env.UVM_RUNTIME ?? resolve(process.env.CARGO_TARGET_DIR ?? 'target', 'debug',
	process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');

async function check(t, source, pairs) {
	const { binary, sourceMap } = compileSourceArtifact(source, { fileName: 'cursor.ts', packageVersion: 38 });
	const cursors = [];
	for (const { id } of sourceMap.functions) {
		const base = instructionOffset(binary, id), count = binary.readUInt32LE(base - 4);
		for (let pc = 0; pc < count; pc++) {
			const p = base + pc * 8;
			if (binary[p] === OP.GENERATOR_RESUME && binary.readUInt16LE(p + 2) >= 3)
				cursors.push([binary.readUInt16LE(p + 2), binary.readUInt32LE(p + 4)]);
		}
	}
	assert.equal(cursors.length, pairs * 2);
	for (let i = 0; i < cursors.length; i += 2) {
		const window = cursors[i][1];
		assert.equal(window >>> 16, 1);
		assert.deepEqual(cursors.slice(i, i + 2), [[3, window], [4, window]]);
	}
	const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } });
	const oracle = spawnSync(process.execPath, ['--input-type=module', '-e', js.outputText], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
	assert.ifError(oracle.error);
	assert.equal(oracle.status, 0, oracle.stderr);
	await mkdir(resolve('out'), { recursive: true });
	const dir = await mkdtemp(resolve('out', 'generator-cursor-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const file = join(dir, 'app.uvm');
	await writeFile(file, binary);
	const result = spawnSync(runtime, [file], { input: 'reset\nquit\n', encoding: 'latin1', windowsHide: true, timeout: 10000 });
	assert.ifError(result.error);
	assert.equal(result.status, 0, result.stderr);
	const frames = decodeOutput(result.stdout);
	assert.equal(frames.length, 2);
	for (const frame of frames) {
		assert.equal(frame.faulted, false, JSON.stringify(frame.failure));
		assert.deepEqual(frame.logs, oracle.stdout.trimEnd().split(/\r?\n/));
	}
}

test('immutable generator aliases, captures and direct nested calls preserve identity and order', t => check(t, `
let offset = 5;
function arg(x: number) { console.log('arg', x); return x; }
function* pair(a: number, b: number): Generator<number, void, undefined> {
	try { yield offset + a; yield offset + b; } finally { console.log('close', a); }
}
for (const x of (pair(arg(1), arg(2)))) { console.log('start', x); break; }
const make = pair;
const cursor = make(3, 4), alias = cursor;
console.log('identity', cursor[Symbol.iterator]() === alias);
console.log('manual', cursor.next().value);
offset = 10;
for (const x of alias) console.log('rest', x);
console.log('end', cursor.next().done);
function outer(n: number) {
	function* nested(x: number, y: number): Generator<number, void, undefined> {
		yield x * y + n;
	}
	for (const x of nested(2, 3)) console.log('nested', x);
}
outer(5);
const fn = function* (n: number): Generator<number | undefined, void, undefined> {
	yield undefined;
	yield n;
};
function* containing(): Generator<number, void, undefined> {
	function* nested(): Generator<number, void, undefined> { yield* [4, 9]; }
	yield 1;
}
for (const x of containing()) console.log('plain', x);
for (const x of fn(42)) console.log('expr', x);
`, 5));

test('generator cursors preserve public return and throw across yielding cleanup and abrupt close', t => check(t, `
function* values(): Generator<number, number | undefined, undefined> {
	try { yield 1; yield 2; } finally { yield 3; console.log('cleanup'); }
	return 7;
}
const it = values();
for (const x of it) { console.log('break', x); break; }
console.log('close done', it.next().done);
const partial = values();
console.log(partial.next().value, partial.return(9).value);
for (const x of partial) console.log('unexpected', x);
console.log('completed', partial.next().done);
const injected = values();
console.log('injected', injected.next().value, injected.throw(new Error('sent')).value);
try { for (const x of injected) console.log('unexpected', x); }
catch (e) { if (e instanceof Error) console.log('caught', e.message); else throw e; }
function* failing(): Generator<number, void, undefined> {
	try { yield 1; } finally { throw new Error('cleanup-failure'); }
}
const throwing = failing();
try { for (const x of throwing) throw new Error('original'); }
catch (e) { if (e instanceof Error) console.log('caught', e.message); else throw e; }
function leave() {
	const cursor = failing();
	try { for (const x of cursor) return x; }
	catch (e) { if (e instanceof Error) console.log('caught', e.message); else throw e; }
	return 0;
}
console.log('result', leave());
`, 5));

test('mutable factories, delegated yields and custom iterator methods stay on the protocol path', t => check(t, `
function* base(): Generator<number, void, undefined> { yield 1; }
function* delegate(): Generator<number, void, undefined> { yield* [2, 3]; }
let make = base;
make = delegate;
for (const x of make()) console.log('dynamic', x);
const alias = delegate;
const cursor = alias();
for (const x of cursor) console.log('delegated', x);
let other = base();
other = delegate();
for (const x of other) console.log('variable', x);
const wrapper = (): Generator<number, void, undefined> => delegate();
for (const x of wrapper()) console.log('wrapped', x);
const own = { [Symbol.iterator](){ console.log('custom'); return [8].values(); } };
for (const x of own) console.log('custom', x);
`, 0));

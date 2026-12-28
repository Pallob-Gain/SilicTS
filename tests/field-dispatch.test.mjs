// SilicTS bounded scalar dispatch across wide class families. Project license not selected.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { VALUE } from '../compiler/library.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { MACHINE_OP } from '../compiler/numeric-bytecode.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
import { instructionOffset } from './package-sections.mjs';

const indices = n => Array.from({ length: n }, (_, i) => i);
function family(count, formula, body, order) {
	const rows = indices(count);
	const construct = i => `new C${i}(${i+10})`;
	const classes = rows.map(i => `class C${i} extends Base {
		${formula(i) ? 'override run(d:f64) { return ' + formula(i) + '; }' : ''}
	}`).join('\n');
	const input = order ? order.map(i => `console.log(score(${construct(i)}));`).join('\n') : `
		function make(k:f64):Op {
			${rows.map(i => (i < count-1 ? 'if(k===' + i + ') ' : '') + 'return ' + construct(i) + ';').join('\n')}
		}
		for (let i=0; i<${count}; i++) console.log(score(make(i)));`;
	return `
		interface Op { n:f64; run(d:f64):f64; }
		class Base { constructor(public n:f64) {} run(d:f64) { return this.n+d; } }
		${classes}
		function score(item:Op) { ${body} }
		${input}`;
}

// The code checks keep the calls of small functions. The program runs with and without these calls.
async function check(t, source, expected, projected = true) {
	const options = { fileName: 'field-dispatch.ts', packageVersion: 40 };
	const { binary, sourceMap: { functions } } = compileSourceArtifact(source, { ...options, expandCalls: false });
	const first = instructionOffset(binary, functions.find(f => f.name === 'score').id);
	const code = Array.from({ length: binary.readUInt32LE(first - 4) }, (_, pc) => {
		const at = first + pc * 8;
		const op = binary[at];
		// PRIMITIVE carries the arithmetic operation and width in low C.
		return { op, operand: binary.readUInt16LE(at + (op === OP.PRIMITIVE ? 4 : 2)) };
	});
	const count = (op, operand) => code.filter(ins => ins.op === op && (operand === undefined || ins.operand === operand)).length;
	if (projected) {
		assert.ok(!functions.some(f => /_definition|_constructor|_run_/.test(f.name)));
		assert.equal(count(OP.CALL) + count(OP.INVOKE) + count(OP.INVOKE_METHOD), 0);
	}
	const runtime = process.env.UVM_RUNTIME ?? resolve(process.env.CARGO_TARGET_DIR ?? 'target', 'debug',
		process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
	await mkdir(resolve('out'), { recursive: true });
	const dir = await mkdtemp(resolve('out', 'field-dispatch-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const input = join(dir, 'app.uvm');
	for (const variant of [binary, compileSourceArtifact(source, options).binary]) {
		await writeFile(input, variant);
		const run = spawnSync(runtime, [input], { input: 'reset\nquit\n', encoding: 'latin1', windowsHide: true, timeout: 10000 });
		assert.ifError(run.error);
		assert.equal(run.status, 0, run.stderr);
		const frames = decodeOutput(run.stdout);
		assert.equal(frames.length, 2);
		for (const frame of frames) {
			assert.equal(frame.faulted, false, JSON.stringify(frame.failure));
			assert.deepEqual(frame.logs, expected.map(String));
		}
	}
	return count;
}

test('fifteen factory overrides select one literal before a shared numeric body', async t => {
	const source = family(15, i => 'this.n * d + ' + i, 'return item.run(2);');
	const count = await check(t, source, indices(15).map(i => (i+10)*2 + i));
	assert.equal(count(OP.VALUE_OP, VALUE.CLASS_TAG), 1);
	assert.equal(count(OP.FIELD_GET), 1);
	for (const op of [MACHINE_OP.MUL, MACHINE_OP.ADD]) assert.equal(count(OP.PRIMITIVE, op << 8), 1);
});

test('separated inherited overrides share a body but keep exact class tests', async t => {
	const source = family(12, i => ['this.n-d', 'this.n*d'][i%4],
		'const n = item.run(2); return n + (item instanceof C7 ? 100 : 0);');
	const count = await check(t, source, indices(12).map(i =>
		(i%4 === 0 ? i+8 : i%4 === 1 ? (i+10)*2 : i+12) + (i === 7 ? 100 : 0)));
	assert.equal(count(OP.VALUE_OP, VALUE.CLASS_TAG), 1);
	assert.equal(count(OP.FIELD_GET), 1);
	for (const op of [MACHINE_OP.MUL, MACHINE_OP.SUB]) assert.equal(count(OP.PRIMITIVE, op << 8), 1);
});

test('permuted caller selectors share mutations across separated equivalent runs', async t => {
	const order = [5,1,12,4,10,2,14,9,6,11,7,13,8,3,0];
	const source = family(15, i => 'this.n += d * ' + (1+i%4),
		'const prior = item.run(2); return prior * 100 + item.n;', order);
	const count = await check(t, source, order.map(i => (i+10 + 2*(1+i%4))*101));
	assert.equal(count(OP.VALUE_OP, VALUE.CLASS_TAG), 0);
	assert.equal(count(OP.FIELD_SET), 1);
	assert.equal(count(OP.PRIMITIVE, MACHINE_OP.MUL << 8), 2);
});

test('an expensive caller order uses two class-ID ranges', async t => {
	const order = [0,6,1,7,2,8,3,9,4,10,5,11];
	const source = family(12, i => i < 6 ? 'this.n-d' : 'this.n*d', 'return item.run(2);', order);
	const count = await check(t, source, order.map(i => i < 6 ? i+8 : (i+10)*2));
	assert.equal(count(OP.VALUE_OP, VALUE.CLASS_TAG), 1);
	assert.equal(count(OP.LT), 1);
});

test('over-budget dispatch keeps the real receiver and every target', async t => {
	const source = family(27, i => 'this.n * d + ' + i, 'return item.run(2);');
	const count = await check(t, source, indices(27).map(i => (i+10)*2 + i), false);
	assert.equal(count(OP.CALL), 27);
});

test('a second eligible call on the same object shares the family budget', async t => {
	const source = family(15, i => 'this.n * d + ' + i, 'return item.run(2) + item.run(3);');
	const count = await check(t, source, indices(15).map(i => (i+10)*5 + 2*i), false);
	assert.equal(count(OP.CALL), 30);
});

test('identical arithmetic with different write destinations keeps both stores', async t => {
	const source = family(12, i => i%2 ? 'this.m = d*2' : 'this.n = d*2',
		'return item.run(2) + item.n*10 + item.m;')
		.replace('interface Op {', 'interface Op { m:f64;')
		.replace('class Base {', 'class Base { m:f64 = 5;');
	const count = await check(t, source, indices(12).map(i => i%2 ? (i+10)*10+8 : 49));
	assert.equal(count(OP.FIELD_SET), 2);
});

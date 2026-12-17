// SilicTS dense numeric callback lowering. Project license not selected.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { VALUE } from '../compiler/library.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
import { instructionOffset } from './package-sections.mjs';

async function check(t, source, expected) {
	const { binary, sourceMap } = compileSourceArtifact(source, { fileName: 'reduce.ts' });
	const runtime = process.env.UVM_RUNTIME ?? resolve(process.env.CARGO_TARGET_DIR ?? 'target', 'debug',
		process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
	await mkdir(resolve('out'), { recursive: true });
	const dir = await mkdtemp(resolve('out', 'list-reduce-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const input = join(dir, 'app.uvm');
	await writeFile(input, binary);
	const result = spawnSync(runtime, [input], { input: 'reset\nquit\n', encoding: 'latin1', windowsHide: true, timeout: 10000 });
	assert.ifError(result.error);
	assert.equal(result.status, 0, result.stderr);
	const frames = decodeOutput(result.stdout);
	assert.equal(frames.length, 2);
	for (const frame of frames) {
		assert.equal(frame.faulted, false, JSON.stringify(frame.failure));
		assert.deepEqual(frame.logs, expected);
	}
	return sourceMap.functions.flatMap(({ id }) => {
		const base = instructionOffset(binary, id);
		return Array.from({ length: binary.readUInt32LE(base - 4) }, (_, pc) => {
			const p = base + pc * 8;
			return { op: binary[p], b: binary.readUInt16LE(p + 2), c: binary.readUInt32LE(p + 4) };
		});
	});
}

const list = i => i.op === OP.VALUE_OP && (i.b === VALUE.PRIMITIVE_LIST || i.b === VALUE.NUMBER_LIST);
const ordered = `
function ordered() {
	const a = [1, 3, 4], alias = a;
	let seed = 19;
	const total = alias.reduce((sum, value, index) => sum - value + index, seed);
	const digits = [2, 3].map(x => x * 2).reduce<i32>((sum, x) => sum * 10 + x, 1);
	const empty: f64[] = [];
	const zero = empty.reduce((sum, x) => sum + x, -0.0);
	const literal = [5, 7].reduce<f64>((sum, x) => sum / 2 + x, 4);
	console.log(total, seed, digits, 1 / zero, literal);
}
ordered();
`;

test('numeric reduce preserves order, index, the seed binding and empty negative zero', async t => {
	const expected = ['14 19 146 -Infinity 10.5'];
	const code = await check(t, ordered, expected);
	assert.equal(code.filter(list).length, 5);
	assert.equal(code.filter(i => i.op === OP.SEQ_OP && i.c === 0).length, 5);
	assert.equal(code.filter(i => i.op === OP.SEQ_GET).length, 5);
	assert.equal(code.filter(i => i.op === OP.SEQ_SET).length, 1); // map only
	assert.ok(!code.some(i => [OP.CLOSURE, OP.INVOKE, OP.INVOKE_METHOD].includes(i.op)));
	assert.throws(() => compileSourceArtifact(ordered, { packageVersion: 37 }), /Package version must be/);
});

test('reduce snapshots after a seed effect and keeps checked dispatch for callbacks with effects, captures or escapes', async t => {
	const code = await check(t, `
		const a = [1];
		function seed() { a.push(3); return 7; }
		const extra = 4;
		const b = [2], c = [2, 3], d = [1, 2], e = [1, 2], alias = e;
		const sum = a.reduce((x, y) => x + y, seed());
		const captured = b.reduce((x, y) => x + y + extra, 0);
		const product = c.reduce((x, y) => x * y);
		const modified = d.reduce((x, y, i, source) => {
			if (i === 0) { source[1] = 5; source.push(6); }
			return x + y;
		}, 0);
		console.log(sum, captured, product, modified, d.length);
		console.log(e.reduce((x, y) => x + y, 0), alias.join(','));
		const f = [1, 2], g = [1, 2], h = [1, 2];
		console.log(f.reduce((x, y) => x + '!', 'hello'),
			g?.reduce((x, y) => x + y, 3),
			h.reduce((x, y) => x + i32(y), i32(1)));
	`, ['11 6 6 6 3', '3 1,2', 'hello!! 6 4']);
	assert.equal(code.filter(list).length, 2); // The seeded sum and seedless product have closed callbacks.
	assert.ok(code.some(i => i.op === OP.INVOKE));
});

test('single numeric pushes use direct operands and preserve alias and evaluation order', async t => {
	const source = `
		const a: i32[] = [], b = a;
		const len = a.push(b.push(4) + 4);
		console.log(len, a.length, b.pop() ?? 17, a.pop() ?? 19, b.pop() ?? 23);
	`;
	const code = await check(t, source, ['2 2 5 4 23']);
	assert.equal(code.filter(i => i.op === OP.SEQ_OP && i.c >>> 16 === 1).length, 2);
	assert.equal(code.filter(i => i.op === OP.VALUE_OP && i.b === VALUE.NUMBER_POP_OR).length, 3);
	assert.ok(!code.some(i => i.op === OP.VALUE_OP && i.b === VALUE.PUSH));
});

test('dense predicates, chained lists and seedless folds keep scalar callback lanes', async t => {
	const code = await check(t, `
		function predicates() {
			const values: i32[] = [7,1,3,5];
			const picked = values.filter((x,i,a) => x > i + a[i] - x);
			console.log(picked.length, picked[0], picked[1]);
			const result = values.filter(x=>x>=3).map(x=>x+2).filter(x=>x<9).reduce((sum,x,i)=>sum*10+x+i,0);
			console.log(result);
			console.log(values.some(x=>x>5), values.every((x,i)=>x>i), values.find(x=>x<5), values.findIndex(x=>x===3));
			console.log(values.find(x=>x>7),values.findIndex(x=>x>7));
			console.log(values.reduce((sum,x,i)=>sum*10+x+i));
		}
		predicates();
	`, ['3 7 3', '58', 'true false 1 2', 'undefined -1', '7258']);
	assert.equal(code.filter(list).length, 5);
	assert.equal(code.filter(i => i.op === OP.SEQ_SET).length, 1);
	assert.equal(code.filter(i => i.op === OP.CALL).length, 1); // startup calls predicates once
	assert.ok(!code.some(i => [OP.CLOSURE, OP.INVOKE, OP.INVOKE_METHOD].includes(i.op)));
});

test('numeric predicates preserve empty, escaped, mutating and one-element behavior', async t => {
	const code = await check(t, `
		function empty() {
			const a:i32[]=[];
			console.log(a.some(x=>x>0), a.every(x=>x>0), a.find(x=>x>0), a.findIndex(x=>x>0));
			try { console.log(a.reduce((s,x)=>s+x)); } catch (e) { console.log(e.message); }
			const b: f64[] = [-0.0];
			console.log(1 / b.reduce((s,x)=>s+x));
		}
		function outside() {
			const a:u8[] = [1,255,3];
			return a.filter(x=>x>1);
		}
		function effects() {
			const a:i32[]=[1,2,3];
			const result=a.filter((x,i,list)=>{
				if(i===0) list[2]=5;
				return x>=2;
			});
			console.log(result.join(','), a[2]);
		}
		empty();
		console.log(outside().join(','));
		effects();
	`, ['false true undefined -1', 'Reduce of empty array with no initial value', '-Infinity', '255,3', '2,5 5']);
	assert.ok(code.some(i => i.op === OP.INVOKE_METHOD));
	assert.ok(code.some(i => i.op === OP.VALUE_OP && i.b === VALUE.ARRAY));
});

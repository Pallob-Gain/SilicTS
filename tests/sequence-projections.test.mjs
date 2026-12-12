// SilicTS private numeric callbacks and iterator snapshots. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { COLLECTION } from '../compiler/collections.mjs';
import { instructionOffset } from './package-sections.mjs';
import { execute, root, runtime } from './thread-fixtures.mjs';

async function check(t, source, expected) {
	const { binary, sourceMap } = compileSourceArtifact(source + "\nconsole.log('done');",
		{ fileName: 'sequence.ts', packageVersion: 38 });
	const folder = join(root, 'out');
	await mkdir(folder, { recursive: true });
	const dir = await mkdtemp(join(folder, 'sequence-projection-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const file = join(dir, 'app.uvm');
	await writeFile(file, binary);
	const { logs } = await execute(runtime, [file], { reset: true });
	assert.deepEqual(logs, [...expected, 'done', ...expected, 'done']);
	const operations = sourceMap.functions.flatMap(({ id }) => {
		const base = instructionOffset(binary, id);
		return Array.from({ length: binary.readUInt32LE(base - 4) }, (_, index) => {
			const p = base + index * 8;
			return { op: binary[p], b: binary.readUInt16LE(p + 2) };
		});
	});
	return (op, selector) => operations.filter(i => i.op === op && (selector === undefined || i.b === selector)).length;
}

test('pure callback source reads reuse the current element and snapshotted length', async t => {
	const count = await check(t, `
		function numeric() {
			const a = [-1, 2], alias = a;
			const y = alias.map((v, i, seq) => { return v < 0 ? -v : a[i] + seq.length; });
			const s = y.reduce((sum, v, i, src) => { return sum + src[i] + src.length; }, 0);
			console.log(s);
		}
		function packed() {
			const x = new PackedArray<u32>([1, 2, 3]);
			const y = x.map((v, i, seq) => { return seq[i] + u32(2); });
			const sum = y.reduce((a, b) => { return a + b; }, u32(0));
			const a = new Uint16Array([99, 7, 8, 9, 88]);
			const view = a.subarray(1, 4);
			const z = view.filter((v, i, src) => { return src[i] > 7; });
			const lengths = view.map((v, i, src) => v + src.length);
			console.log(sum, z.join(','), lengths.join(','), a.join(','));
		}
		numeric(); packed();
	`, ['9', '12 8,9 10,11,12 99,7,8,9,88']);
	assert.equal(count(OP.SEQ_GET), 2);
	assert.equal(count(OP.BUFFER_OP, 36), 2);
	assert.equal(count(OP.BUFFER_OP, 37), 1);
	assert.equal(count(OP.BUFFER_OP, 42), 2);
	assert.equal(count(OP.BUFFER_OP, 51), 2);
	assert.equal(count(OP.CLOSURE) + count(OP.INVOKE) + count(OP.INVOKE_METHOD), 0);
	assert.equal(count(OP.THROW), 0); // both reductions have a seed
});

test('resizing, writes through subview aliases and result identity remain observable', async t => {
	const count = await check(t, `
		function run() {
			const a = [1, 2, 3], alias = a;
			const y = a.map((v, i, src) => {
				if (i === 0) { alias[1] = 9; alias.push(10); }
				return src[i] + src.length;
			});
			const b = new Uint16Array([5, 6, 7, 8]), view = b.subarray(1, 3);
			const z = view.map((v, i) => { if (i === 0) b[2] = 42; return v; });
			console.log(y.join(','), a.length, z.join(','), b.join(','));
			const it = a.values();
			for (let i = 0; i < 1; i++) {
				const saved = it.next();
				const later = it.next();
				console.log(saved === later, saved.value, later.value);
			}
		}
		run();
	`, ['5,13,7 4 6,42 5,6,42,8', 'false 1 9']);
	assert.equal(count(OP.VALUE_OP, COLLECTION.NEXT), 2);
	assert.ok(count(OP.INVOKE_METHOD) > 0);
});

test('private steps snapshot done and value even across alias advances and source changes', async t => {
	const count = await check(t, `
		function run() {
			const items: (number | undefined)[] = [undefined, 2, 3];
			const it = items.values(), alias = it;
			for (let i = 0; i < 2; i++) {
				const step = it.next();
				const next = alias.next().done;
				if (i === 0) items[2] = 7;
				console.log(step.done, step.value, next, step.done);
			}
		}
		run();
	`, ['false undefined false false', 'false 7 true false']);
	assert.equal(count(OP.VALUE_OP, COLLECTION.NEXT), 0);
	assert.equal(count(OP.VALUE_OP, COLLECTION.CURSOR_NEXT), 2);
	assert.equal(count(OP.VALUE_OP, COLLECTION.CURSOR_DONE), 2);
});

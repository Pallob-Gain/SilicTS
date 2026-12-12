// SilicTS packed callback alias and mutation tests. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { compareTyped } from './typed-executors.mjs';

const pure = `
	function combine() {
		const input = new Uint16Array([90, 1, 2, 3, 91]);
		const view = input.subarray(1, 4);
		const mapped = view.map((value, index, source) => {
			const items = source, at = index;
			const sum = value + items[at];
			return sum + items.length;
		});
		const filtered = mapped.filter((v, i, src) => {
			const alias = src;
			const item = alias[i];
			return item > 5;
		});
		const sum = filtered.reduce((total, value, i, source) => {
			const at = i;
			const current = source[at];
			return total + current;
		}, 10);
		const wide = new PackedArray<u64>([u64('9007199254740993'),u64('18446744073709551615')]);
		console.log(mapped.join(','), filtered.join(','), sum, input.join(','));
		console.log(wide.map(item => { const step = u64(1); return item + step; }).join(','));
	}
	combine();`;
const mutable = `
	function change() {
		const input = new Uint8Array([1,2,3,4]);
		const overlap = input.subarray(1, 4);
		const output = input.subarray(0, 3).map((v,i) => {
			const next = v + 2;
			overlap[i] = next;
			return v;
		});
		console.log(output.join(','), input.join(','));
	}
	change();`;
test('packed map/filter/reduce inline short pure blocks and retain interfering writes', () => {
	const names = source => compileSourceArtifact(source, { fileName: 'views.ts', packageVersion: 38 })
		.sourceMap.functions.map(f => f.name);
	assert.deepEqual(names(pure), ['startup', 'combine']);
	assert.ok(names(mutable).some(name => name.startsWith('callback_')));
});

test('overlapping subviews, current-index reads and exact 64-bit outputs agree in all executors', async t => {
	await compareTyped(t, pure + mutable, ['5,7,9 7,9 26 90,1,2,3,91','9007199254740994,0','1,3,5 1,3,5,7'], () => {});
});

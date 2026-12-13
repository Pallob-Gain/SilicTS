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
const named = `
	function single() {
		const input = new Uint8Array([255,1,2,3,255]);
		const add = (v:number, i:number, source:Uint8Array) => {
			const alias = source, at = i, items = alias, index = at;
			const sum = v + items[index];
			return sum + items.length;
		};
		const result = input.subarray(1,4).map(add);
		const selected = (value:number) => value > 5;
		const combine = (sum:number, value:number) => sum + value;
		console.log(result.join(','), result.filter(selected).reduce(combine, 10));
	}
	single();`;
const escaping = `
	function retain() {
		const values = new Uint8Array([1, 2]);
		const double = (n:number) => n * 2;
		const box = {double};
		console.log(values.map(double).join(','),box.double(3));
	}
	retain();`;
const coercion = `
	function throughHook(input:Uint8Array, hook:number | {valueOf():number}) {
		const mapper = (v:number, i:number, source:Uint8Array) => hook == 1 ? source[i] : v;
		const named = input.map(mapper);
		const literal = input.map((v,i,source) => hook != 0 ? source[i] : v);
		console.log(named[0], literal[0], input[0]);
	}
	const bytes = new Uint8Array([7]);
	const overlap = bytes.subarray(0,1);
	throughHook(bytes, { valueOf():number { overlap[0] += 1; return 1; } });`;
const mutable = `
	function change() {
		const input = new Uint8Array([1,2,3,4]);
		const overlap = input.subarray(1, 4);
		const update = (v:number,i:number) => {
			const next = v + 2;
			overlap[i] = next;
			return v;
		};
		const output = input.subarray(0, 3).map(update);
		console.log(output.join(','), input.join(','));
	}
	change();`;
test('packed map/filter/reduce inline short pure blocks and retain interfering writes', () => {
	const names = source => compileSourceArtifact(source, { fileName: 'views.ts', packageVersion: 38 })
		.sourceMap.functions.map(f => f.name);
	assert.deepEqual(names(pure), ['startup', 'combine']);
	assert.deepEqual(names(named), ['startup', 'single']);
	assert.ok(names(coercion).filter(name => name.startsWith('callback_')).length >= 2);
	assert.ok(names(escaping).some(name => name.startsWith('callback_')));
	assert.ok(names(mutable).some(name => name.startsWith('callback_')));
});

test('overlapping subviews, current-index reads and exact 64-bit outputs agree in all executors', async t => {
	await compareTyped(t, pure + named + escaping + coercion + mutable, ['5,7,9 7,9 26 90,1,2,3,91','9007199254740994,0','5,7,9 26','2,4 6','8 9 9','1,3,5 1,3,5,7'], () => {});
});

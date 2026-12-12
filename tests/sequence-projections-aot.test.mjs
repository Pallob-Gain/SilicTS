// SilicTS typed numeric cursor projections and callback parity. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compareTyped } from './typed-executors.mjs';

test('numeric cursors preserve division, remainder and unary minus across private done checks',
	{ timeout: 360000 }, t => compareTyped(t, `
		function cursorNumbers() {
			const table = new Map<number, number>();
			table.set(9, 2); table.set(6, 3);
			let total = 0;
			for (const [k,v] of table) total += k / v;
			for (const [k,v] of table) total += k % v;
			const cursor = table.values();
			while (true) {
				const step = cursor.next();
				if (step.done) break;
				total += -step.value;
			}
			console.log(total);
		}
		cursorNumbers();
		function numericViews() {
			const x = new Uint16Array([50, 10, 20, 30, 40]);
			const view = x.subarray(1, 4);
			const out = view.map((v, i, a) => { return a[i] * a.length; });
			console.log(out.reduce((a, b) => { return a + b; }, 1));
			const p = new PackedArray<u32>([0, 1, 2]);
			console.log(p.map((v, i, a) => a[i] - u32(1)).join(','));
		}
		numericViews();
	`, ['2.5', '181', '4294967295,0,1'], ir => {
		assert.match(ir, /fdiv double %item_\d+_0, %item_\d+_1/);
		assert.match(ir, /frem double %item_\d+_0, %item_\d+_1/);
		assert.match(ir, /fneg double %item_\d+_0/);
	}));

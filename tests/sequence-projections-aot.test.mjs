// SilicTS typed numeric cursor projections and callback parity. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compareTyped } from './typed-executors.mjs';

test('numeric cursors preserve division, remainder and unary minus across private done checks',
	{ timeout: 360000 }, t => compareTyped(t, `
		function cursorNumbers() {
			const table = new Map<f64, f64>();
			table.set(9, 2); table.set(6, 3);
			let total: f64 = 0;
			for (const [k,v] of table) total += k / v;
			for (const [k,v] of table) total += k % v;
			const cursor = table.values();
			// The step stays one projected call while the total comes from a record.
			const start: [f64, string] = [table.keys().next().value ?? 0, 'total'];
			let negated: f64 = start[0];
			while (true) {
				const step = cursor.next();
				if (step.done) break;
				negated += -step.value;
			}
			console.log(total + negated);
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
	`, ['11.5', '181', '4294967295,0,1'], ir => {
		// The closed loops read borrowed rows and keep their arithmetic native.
		assert.equal(ir.match(/call ptr @uvm_aot_table_rows\(/g).length, 2);
		assert.match(ir, /fdiv double/);
		assert.match(ir, /frem double/);
		// The value passes one check of its kind before the native negation.
		assert.match(ir, /fneg double %(?:item_\d+_0|left_\d+)/);
	}));

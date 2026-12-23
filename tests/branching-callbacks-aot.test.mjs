// SilicTS list callbacks with branches in every executor. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compareTyped } from './typed-executors.mjs';

test('callbacks with branches agree in every executor', t => compareTyped(t, `
	const items: i32[] = [1, 5, 9, -3], samples: f32[] = [0.5, 2.5, 8.5, 9.5], flags: boolean[] = [true, false, true];
	const bytes = new Uint8Array([1, 200, 30]);
	const pick = (x: i32): i32 => x > 4 ? 1 : x < 0 ? 3 : 2;
	console.log(items.map(x => x > 4 ? 1 : 2).join(), items.map(pick).join(), [].length);
	console.log(flags.map(b => b ? 1 : 2).join(), flags.reduce((n, b) => n + (b ? 1 : 0), 0));
	console.log(samples.filter(x => x > 2.0 && x < 9.0).join(), samples.findIndex(x => x > 2.0 && x < 9.0), samples.some(x => x < 0.0 || x > 9.0));
	console.log(items.reduce((n, x) => x > 4 ? n + x : n, 0), items.every(x => x > 0 || x === -3), items.filter(x => x > 0 && x < 6).length);
	console.log(bytes.map(x => x > 100 ? 1 : x).join());
	let seen = 0;
	items.forEach(x => { if (x > 4) seen += x; else seen--; });
	console.log(seen);
	function pass(limit: i32): i32 { return items.map(x => x > limit ? x : limit).reduce((a, b) => a > b ? a : b, 0); }
	console.log(pass(3), pass(20));
`, ['2,1,1,2 2,1,1,3 0', '1,2,1 2', '2.5,8.5 1 true', '14 true 2', '1,1,30', '12', '9 20'], ir => {
	// A branching kernel reports what it charged through its adapter.
	assert.match(ir, /%callback_work = alloca i32/);
}));

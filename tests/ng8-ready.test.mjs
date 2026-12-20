// SilicTS native scalar branches and paired continuations. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compareTyped } from './typed-executors.mjs';

test('paired continuations retain a queued peer and native numeric truth semantics',
	{ timeout: 360000 }, t => compareTyped(t, `
let calls = 0;
async function mixed(count: int) {
	calls++;
	let total = 0;
	for (let i = 0; i < count; i++) {
		if (i & 1) total += await Promise.resolve<int>(i);
		else total += await int(i);
	}
	return total;
}
function flags(x: f32, y: f64, z: u64): int {
	let mask = 0;
	if (x) mask += 1;
	if (y) mask += 2;
	if (z) mask += 4;
	return mask;
}
const first = mixed(8);
const peer = Promise.resolve(2).then(n => console.log('peer', calls, n));
console.log('sum', await first, await mixed(5), calls);
await peer;
console.log(flags(f32(NaN), f64(-0), u64(1) << 40), flags(f32(2), f64(-1), u64(0)));
`, ['peer 1 2', 'sum 28 10 2', '4 3'], ir => {
		for (const type of ['float', 'double']) assert.match(ir, new RegExp('%truthy_\\d+ = fcmp one ' + type));
		for (const type of ['i32', 'i64']) assert.match(ir, new RegExp('%truthy_\\d+ = icmp ne ' + type));
		const pairs = [...ir.matchAll(/%ready_(\d+) = call i32 @uvm_aot_await\(.*?, i32 (65\d{3})\)/g)];
		assert.equal(pairs.length, 2);
		for (const [i, site] of pairs.entries()) assert.equal(+site[2], 65536 + +pairs[1 - i][1] + 1);
	}));

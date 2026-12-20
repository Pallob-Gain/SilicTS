// SilicTS native scalar branches and paired continuations. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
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

// Keep distinct live inputs across the child's first suspension. A
// reachable early return must prevent the guaranteed-suspension hint.
test('wide private children keep one allocation only after a first-suspension proof',
	{ timeout: 360000 }, async t => {
		const lanes = Array.from({ length: 36 }, (_, i) => 'lane' + i);
		const body = lanes.map((name, i) => 'const ' + name + ' = seed + ' + i + ';').join('\n') +
			'\nconst done = await seed; return done + ' + lanes.join(' + ') + ';';
		const source = `
async function mandatory(seed: int): Promise<int> { ${body} }
async function optional(seed: int): Promise<int> { if (!seed) return 0; ${body} }
await 0;
console.log('first', await mandatory(1));
console.log('early', await optional(0));
console.log('later', await optional(2));
const visible = mandatory(3);
console.log('held', await visible);
`;
		const { sourceMap } = compileSourceArtifact(source, { fileName: 'fixture.ts' });
		return compareTyped(t, source, ['first 667', 'early 0', 'later 704', 'held 741'], ir => {
			const calls = [...ir.matchAll(/call i32 @uvm_aot_async_call\(ptr %ctx, i32 \d+, i32 (-?\d+),/g)]
				.map(([, word]) => Number(word) >>> 0);
			const modes = name => {
				const id = sourceMap.functions.find(fn => fn.name === name).id;
				return calls.filter(word => (word & 0x3fffffff) === id).map(word => word >>> 30);
			};
			assert.deepEqual(modes('mandatory'), [3, 0]);
			assert.deepEqual(modes('optional'), [2, 2]);
		});
	});

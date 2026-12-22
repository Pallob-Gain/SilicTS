// SilicTS native scalar branches and paired continuations. Project license not selected.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import ts from 'typescript';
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

// Keep distinct live inputs across the child's first await, whether it is
// ready, waits for a peer or is never reached. Repeated calls reuse arena
// slots that must arrive empty.
test('wide private children keep their inputs across ready, pending and skipped awaits',
	{ timeout: 360000 }, async t => {
		const lanes = Array.from({ length: 36 }, (_, i) => 'lane' + i);
		const body = lanes.map((name, i) => 'const ' + name + ' = seed + ' + i + ';').join('\n') +
			'\nconst done = await seed; return done + ' + lanes.join(' + ') + ';';
		const source = `
async function later(seed: int): Promise<int> { await 0; return seed; }
async function mandatory(seed: int): Promise<int> { ${body} }
async function optional(seed: int): Promise<int> { if (!seed) return 0; ${body} }
async function waiting(seed: int): Promise<int> { ${body.replace('await seed', 'await later(seed)')} }
await 0;
let total = 0;
for (let i = 0; i < 5; i++) total += await mandatory(i) + await optional(i % 2);
console.log('loop', total);
console.log('waiting', await waiting(4), await waiting(5));
await 1;
console.log('first', await mandatory(1));
console.log('early', await optional(0));
console.log('later', await optional(2));
const visible = mandatory(3);
console.log('held', await visible);
`;
		const { sourceMap } = compileSourceArtifact(source, { fileName: 'fixture.ts' });
		return compareTyped(t, source, ['loop 4854', 'waiting 778 815', 'first 667', 'early 0', 'later 704', 'held 741'], ir => {
			const calls = [...ir.matchAll(/call i32 @uvm_aot_async_call\(ptr %ctx, i32 \d+, i32 (-?\d+),/g)]
				.map(([, word]) => Number(word) >>> 0);
			const modes = name => {
				const id = sourceMap.functions.find(fn => fn.name === name).id;
				return calls.filter(word => (word & 0x7fffffff) === id).map(word => word >>> 31);
			};
			assert.deepEqual(modes('mandatory'), [1, 1, 0]);
			assert.deepEqual(modes('optional'), [1, 1, 1]);
			assert.deepEqual(modes('waiting'), [1, 1]);
		});
	});

// Blocked .then handlers are observers of settlement. They cannot run
// during the owner's pure backedge. A competing ready peer still can.
test('two blocked observers keep their order across an inline resume and an intervening peer',
	{ timeout: 360000 }, async t => {
		const source = `
async function observed(): Promise<int> {
	await 0;
	for (let i = 0; i < 8; i++) await i;
	Promise.resolve(7).then(n => console.log('peer', n));
	await 1;
	console.log('settle');
	return 42;
}
const pending = observed();
const first = pending.then(n => {
	console.log('first', n);
	return n + 1;
});
const second = pending.then(n => console.log('second', n));
console.log('caller', await pending);
console.log('result', await first);
await second;
`;
		const trace = execFileSync(process.execPath, ['--input-type=module'], {
			input: ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText,
			encoding: 'utf8', windowsHide: true,
		}).trim().split(/\r?\n/);
		assert.deepEqual(trace, ['peer 7', 'settle', 'first 42', 'second 42', 'caller 42', 'result 43']);
		await compareTyped(t, source, trace, ir => assert.match(ir, /@uvm_aot_await\(ptr %ctx,/));
	});

// SilicTS tests with more live Promises, tasks and callbacks than 256. Project license not selected.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { compileSource } from '../compiler/index.mjs';
import { buildAot, findClang } from '../tools/aot.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
import { compareTyped } from './typed-executors.mjs';

const longer = { timeout: 420000 };
// Each step runs after the one before it. The last number of a line depends on
// the order of all entries.
const order = `
class Order { sum: i32 = 7; count: i32 = 0; add(n: i32): void { this.sum = (this.sum * 31 + n) % 1000003; this.count++; } show(name: string): void { console.log(name, this.count, this.sum); } }
const N: i32 = 300;
`;

// One turn of the host runs at most 1,024 jobs. So these programs run to their
// end instead of a reset after the first turn.
async function compareWaiting(t, source, expected) {
	let clang;
	try { clang = findClang(); } catch (error) {
		if (process.env.UVM_REQUIRE_LLVM === '1') throw error;
		return t.skip('LLVM is unavailable');
	}
	await mkdir(resolve('out'), { recursive: true });
	const dir = await mkdtemp(resolve('out', 'async-many-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const input = join(dir, 'app.uvm'), output = join(dir, process.platform === 'win32' ? 'app.exe' : 'app.native');
	await writeFile(input, compileSource(source, { fileName: 'fixture.ts' }));
	const run = (executable, args) => {
		const result = spawnSync(executable, args, { input: '', encoding: 'latin1', windowsHide: true, timeout: 60000 });
		assert.ifError(result.error);
		const frames = decodeOutput(result.stdout);
		assert.equal(result.status, 0, result.stderr || JSON.stringify(frames.at(-1)?.failure));
		assert.deepEqual(frames.flatMap(frame => frame.logs), expected);
		return frames.reduce((sum, frame) => sum + frame.metrics.instructions, 0);
	};
	const app = await buildAot({ input, output, clang, fixedShape: true }, { quiet: true, build: process.env.UVM_TEST_AOT_NO_BUILD !== '1' });
	const instructions = run(app.runtime, [input]);
	assert.equal(run(output, []), instructions, 'fixed AOT vs interpreter');
	await buildAot({ input, output, clang }, { quiet: true, build: false });
	assert.equal(run(output, ['--budget', '1000000']), instructions, 'budgeted AOT vs interpreter');
}

test('more than 256 waiting tasks and reactions run in the order of Node', longer, t => compareWaiting(t, `${order}
interface Gate { wait: Promise<i32>; open: (n: i32) => void; }
function gate(): Gate { let open: (n: i32) => void = () => {}; const wait = new Promise<i32>(r => { open = r; }); return { wait, open: n => open(n) }; }
async function own(): Promise<void> {
	const o = new Order(), gates: Gate[] = [], ends: Promise<void>[] = [];
	const wait = async (i: i32): Promise<void> => { o.add(await gates[i].wait); await null; o.add(i); };
	for (let i: i32 = 0; i < N; i++) gates.push(gate());
	for (let i: i32 = 0; i < N; i++) ends.push(wait(i));
	for (let i: i32 = 0; i < N; i++) { gates[i * 37 % N].open(i); if (i % 50 === 0) await null; }
	await Promise.all(ends); o.show('own');
}
async function shared(): Promise<void> {
	const o = new Order(), one = gate(), ends: Promise<void>[] = [];
	const wait = async (i: i32): Promise<void> => { const n = await one.wait; o.add(n + i); if (i % 3 === 0) await null; o.add(i); };
	for (let i: i32 = 0; i < N; i++) { if (i % 2 === 0) ends.push(wait(i)); else ends.push(one.wait.then(n => { o.add(n - i); })); }
	one.open(5); await Promise.all(ends); o.show('shared');
}
async function adopted(): Promise<void> {
	const o = new Order(), gates: Gate[] = [], ends: Promise<void>[] = [];
	for (let i: i32 = 0; i < N; i++) { const g = gate(); gates.push(g); ends.push(new Promise<i32>(r => { r(i % 4 === 0 ? g.wait : g.wait.then(n => n + 1)); }).then(n => { o.add(n); })); }
	for (let i: i32 = N - 1; i >= 0; i--) gates[i].open(i);
	await Promise.all(ends); o.show('adopted');
}
async function mixed(): Promise<void> {
	const o = new Order(), gates: Gate[] = [];
	for (let i: i32 = 0; i < N; i++) gates.push(gate());
	const all = Promise.all(gates.map(g => g.wait)), first = Promise.race(gates.map(g => g.wait)), any = Promise.any(gates.map(g => g.wait));
	const settled = Promise.allSettled(gates.map((g, i) => g.wait.then(n => { if (n % 5 === 0) throw new Error('e' + n); return n; })));
	for (let i: i32 = N - 1; i >= 0; i--) gates[i].open(i);
	for (const n of await all) o.add(n);
	o.add(await first); o.add(await any);
	for (const r of await settled) o.add(r.status === 'fulfilled' ? r.value : r.reason.message.length);
	o.show('mixed');
}
async function chain(): Promise<void> {
	const o = new Order(); let p = Promise.resolve<i32>(1);
	const steps: Promise<i32>[] = [];
	for (let i: i32 = 0; i < N; i++) { p = p.then(n => { o.add(i); return n + i % 3; }); steps.push(p); }
	o.add(await p); for (const s of steps) o.add(await s); o.show('chain');
}
async function races(): Promise<void> {
	const o = new Order(), never = new Promise<i32>(() => {});
	for (let i: i32 = 0; i < 2 * N; i++) o.add(await Promise.race([never, Promise.resolve(i)]));
	o.show('races');
}
await own(); await shared(); await adopted(); await mixed(); await chain(); await races();
`, ['own 600 276198', 'shared 450 212982', 'adopted 300 125941', 'mixed 602 174887', 'chain 601 78896', 'races 600 784179']));

test('more than 256 callbacks, variables, generators, buffers and views stay alive', longer, t => compareTyped(t, `${order}
const o = new Order();
const calls: (() => i32)[] = [];
for (let i: i32 = 0; i < N; i++) { let own = i; calls.push(() => ++own); }
for (let round = 0; round < 3; round++) for (const call of calls) o.add(call());
o.show('callbacks');
function* from(n: i32): Generator<i32, void, void> { for (let i = n; ; i += 3) yield i; }
const all: Generator<i32, void, void>[] = [];
for (let i: i32 = 0; i < N; i++) all.push(from(i));
for (let round = 0; round < 3; round++) for (const g of all) { const next = g.next(); if (!next.done) o.add(next.value); }
o.show('generators');
const parts: Uint8Array[] = [], base = new Uint8Array(50);
for (let i: i32 = 0; i < N; i++) { const part = new Uint8Array(3); part[i % 3] = u8(i & 255); parts.push(part); }
for (let i: i32 = 0; i < 2 * N; i++) { const view = base.subarray(i % 47, i % 47 + 3); view[2] += u8(i & 7); parts.push(view); }
for (const part of parts) for (const n of part) o.add(n);
o.show('buffers');
`, ['callbacks 900 862203', 'generators 1800 67724', 'buffers 4500 676334'], () => {}));

// More than 4,096 callbacks and variables stay alive. The texts of all dead
// cycles need several times the storage that a program can have.
test('dead cycles beside thousands of live callbacks give their memory back', longer, t => compareTyped(t, `${order}
const kept: (() => i32)[] = [], o = new Order();
for (let i: i32 = 0; i < 2300; i++) { let own = i; kept.push(() => ++own); }
interface Box { self: Box | null; bytes: Uint8Array; }
for (let i: i32 = 0; i < 1500; i++) {
	let self: (() => i32) | null = null; const text = 'word'.repeat(1500) + i;
	self = () => self === null ? 0 : text.length;
	o.add(self());
	if (i % 3 === 0) { const box: Box = { self: null, bytes: new Uint8Array(9000) }; box.self = box; o.add(box.self.bytes.length); }
}
for (const call of kept) o.add(call());
o.show('cycles');
`, ['cycles 4300 890056'], () => {}));

test('more than 256 timers end in the order of their times', longer, t => compareWaiting(t, `${order}
const o = new Order(), ends: Promise<void>[] = [], ids: i32[] = [];
const wait = (ms: i32): Promise<void> => new Promise<void>(r => { setTimeout(() => { r(); }, ms); });
for (let i: i32 = 0; i < N; i++) ends.push(new Promise<void>(r => { setTimeout(() => { o.add(i); r(); }, i * 7 % 3 * 800); }));
const lost: i32[] = [];
const dead = [0].map(() => 0);
for (let i: i32 = 0; i < N; i++) { const id = setTimeout(() => { dead[0]++; }, 300 + i % 9); if (i % 2 === 0) clearTimeout(id); else lost.push(i); setTimeout(() => { clearTimeout(id); }, 0); }
await Promise.all(ends); o.show('timers'); console.log(dead[0], lost.length);
await wait(1); o.show('end');
`, ['timers 300 168827', '0 150', 'end 300 168827']));

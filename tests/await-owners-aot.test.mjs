// SilicTS release lists of a ready await. Project license not selected.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { compileSource } from '../compiler/index.mjs';
import { buildAot, findClang } from '../tools/aot.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
import { nativeFunctions } from './native-ir.mjs';
import { compareTyped } from './typed-executors.mjs';

const OWNERS = 2 ** 29;
// Each part keeps its own texts, records and numbers, so the owners of one
// await lie far apart.
const source = `
let calls = 0;
interface Item { name: string; size: i32; }
async function next(value: i32): Promise<i32> { calls++; if (value > 1000) throw new Error('range'); return value + 1; }
async function label(value: i32): Promise<string> { calls++; return 'v' + value; }
async function item(value: i32): Promise<Item> { calls++; return { name: 'n' + value, size: value }; }
async function wide(start: i32): Promise<i32> {
	let v = start, text = '', sizes = 0;
	const names: string[] = [];
${Array.from({ length: 8 }, (_, i) => `	const first${i} = v + ${i}, half${i} = first${i} * 0.5, key${i} = 'k' + first${i};
	for (let i = 0; i < 3; i++) { v = await next(v); text += key${i} + i; }
	const row${i} = await item(v); names.push(row${i}.name + half${i});
	for (let i = 0; i < 2; i++) { const part = await label(i + first${i}); text += part; sizes += row${i}.size; }`).join('\n')}
	console.log(text.length, names.join(','), sizes, calls);
	return v;
}
console.log(await wide(1), await wide(5));`;

// The same awaits inside try blocks. Some calls fail, at once or after a turn.
const guarded = source.slice(0, source.indexOf('async function wide')) + `
class Meter {
	total = 0;
	async add(n: i32): Promise<i32> { if (n % 5 === 4) throw new Error('add' + n); this.total += n; return this.total; }
}
async function fails(value: i32): Promise<i32> { if (value % 2) await 0; throw new Error('f' + value); }
async function wide(start: i32): Promise<string> {
	let v = start, text = '';
	const meter = new Meter();
${Array.from({ length: 6 }, (_, i) => `	const key${i} = 'k' + (v + ${i});
	for (let i = 0; i < 4; i++) {
		try {
			v = await next(v);
			const row = await item(v + ${i});
			v += await meter.add(row.size) & 3;
			if (i === ${i % 4}) v = await fails(v);
			text += row.name;
		} catch (error) { text += error.message + (await label(i)); }
		finally { v += (await next(i)) & 1; text += key${i}; }
	}`).join('\n')}
	return text + ':' + v + ':' + meter.total + ':' + calls;
}
console.log(await wide(1));
console.log(await wide(2));`;

test('a wide function keeps the values of Node', { timeout: 360000 }, t => compareTyped(t, source, [
	'130 n40.5,n72.5,n104.5,n136.5,n168.5,n1910.5,n2212.5,n2514.5 232 48',
	'135 n82.5,n114.5,n146.5,n178.5,n2010.5,n2312.5,n2614.5,n2916.5 296 96', '25 29'], () => {}));

test('awaits inside try blocks keep the values and errors of Node', { timeout: 360000 }, t => compareTyped(t, guarded, [
	'f4v0k1n6k1n7k1n12k1n17k16add19v1k16n20k16n22k16n26k25n28k25add29v2k25n31k25n36k35n41k35n42k35f43v3k35f44v0k47n50k47n53k47n58k47n61k60f63v1k60add69v2k60n71k60:68:742:79',
	'f6v0k2n8k2n12k2n17k2add19v0k18f21v1k18n23k18n25k18n28k27n31k27f30v2k27add34v3k27n36k35n38k35n41k35f44v3k35add49v0k48n51k48n52k48add54v3k48n56k55f55v1k55n61k55n66k55:62:705:160'], () => {}));

// Each program holds a list of 1.5 MB. It stops at the limit of 4 MB when an
// await keeps a list that nothing reads any more.
const long = "const long: string[] = []; for (let k: i32 = 0; k < 25; k++) long.push('x'.repeat(60000));\n";
const kept = {
	'a loop without helpers left it before an await': [`
async function work(n: i32, text: string): Promise<string> {
	let keep = 'none', sum: i32 = 0, total: i32 = 0;
	for (let i: i32 = 0; i < n; i++) {
		await i;
		if (i % 4 === 3) {
			for (let j: i32 = 0; j < 40; j++) {
				keep = text;
				sum += j * 3 ^ i;
				if (j === 6) { const made = long.slice(); total += made.length; break; }
			}
		} else if (i % 4 === 1) { const other = long.slice(); total += other.length; }
	}
	return keep + ' ' + sum + ' ' + total;
}
console.log(await work(40, 'text ' + 3));`, 'text 3 1440 500'],
	'only the caller held its Promise': [`
class Box { rows: Promise<string[]> | undefined = undefined; }
async function load(): Promise<string[]> { return long.slice(); }
async function child(box: Box): Promise<i32> {
	box.rows = load();
	let sum: i32 = 0;
	for (let i: i32 = 0; i < 12; i++) { await i; sum += i; }
	return sum + long.slice().length;
}
async function main(): Promise<void> { await 1; const box = new Box(); console.log(await child(box)); }
main();`, '91'],
};
for (const [title, [text, line]] of Object.entries(kept))
	test('an await releases a list after ' + title, { timeout: 360000 }, t => compareTyped(t, long + text, [line], () => {}));

// EOF lets all timers finish. An immediate reset or quit can discard the
// continuation, and the same jobs may be grouped into different snapshots.
async function compareTimer(t, source, expected) {
	let clang;
	try { clang = findClang(); } catch (error) {
		if (process.env.UVM_REQUIRE_LLVM === '1') throw error;
		return t.skip('LLVM is unavailable');
	}
	await mkdir('out', { recursive: true });
	const dir = await mkdtemp(resolve('out', 'await-timer-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const input = join(dir, 'app.uvm'), output = join(dir, process.platform === 'win32' ? 'app.exe' : 'app.native');
	await writeFile(input, compileSource(source, { fileName: 'timer.ts' }));
	const { runtime } = await buildAot({ input, output, clang, fixedShape: true }, { quiet: true, build: process.env.UVM_TEST_AOT_NO_BUILD !== '1' });
	const totals = [];
	for (const [program, ...args] of [[runtime, input], [output]]) {
		const result = spawnSync(program, args, { input: '', encoding: 'latin1', windowsHide: true, timeout: 15000 });
		assert.ifError(result.error);
		assert.equal(result.status, 0, result.stderr);
		const frames = decodeOutput(result.stdout);
		assert.deepEqual(frames.map(frame => frame.failure).filter(Boolean), []);
		assert.deepEqual(frames.flatMap(frame => frame.logs), expected, result.stderr);
		totals.push(frames.reduce((total, frame) => total + frame.metrics.instructions, 0));
	}
	assert.equal(totals[1], totals[0], 'fixed AOT vs interpreter across the entire timer run');
}

test('an await releases a list after only the timer callback held its Promise', { timeout: 360000 }, t => compareTimer(t, long + `
async function load(): Promise<string[]> { return long.slice(); }
async function nothing(): Promise<string[]> { return []; }
async function main(): Promise<void> {
	const other = nothing(), rows = load();
	await other;
	setTimeout(async () => {
		if (rows === other) console.log('same');
		let sum: i32 = 0;
		for (let i: i32 = 0; i < 12; i++) { await i; sum += i; }
		console.log(sum + long.slice().length);
	}, 2);
}
main();`, ['91']));

test('text state survives interleaved timer and Promise resumes in a loop', { timeout: 360000 }, t => compareTimer(t, `
let phase = 'one';
async function wait(n: i32): Promise<string> {
	let log = '';
	for (let i = 0; i < n; i++) {
		if (phase === 'one') phase = 'two';
		else if (phase === 'two') {
			phase = 'three-and-more';
			await Promise.resolve();
			if (phase === 'three-and-more') log += 'k';
		} else {
			log += phase.length;
			phase = 'one';
			await new Promise<void>(r => { setTimeout(r, 1); });
		}
		for (const c of 'a-b') if (c === '-') log += '.';
	}
	return log;
}
wait(10).then(r => { console.log(r, phase); });
wait(4).then(r => { console.log(r, phase); });
`, ['14..k.14. one', '...k.14..k.14..k. three-and-more']));

// The small async helpers run inside of their callers unless the program keeps its
// calls. Without calls, the owners of the first program lie so close that masks name them.
for (const [name, text, minimum, options] of [['each await', source, 5, { expandCalls: false }], ['each await inside a try block', guarded, 30, { expandCalls: false }],
	['each await of expanded calls inside a try block', guarded, 30]])
test(name + ' selects dead slots of its own function', { timeout: 360000 }, async t => {
	const emitter = resolve(process.env.CARGO_TARGET_DIR || 'target', 'release', 'uvm-aot' + (process.platform === 'win32' ? '.exe' : ''));
	if (!existsSync(emitter)) {
		assert.notEqual(process.env.UVM_REQUIRE_LLVM, '1', `missing ${emitter}`);
		return t.skip('uvm-aot is not built');
	}
	await mkdir('out', { recursive: true });
	const dir = await mkdtemp(resolve('out', 'await-owners-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const file = name => join(dir, name);
	await writeFile(file('app.uvm'), compileSource(text, { fileName: file('app.ts'), ...options }));
	const run = spawnSync(emitter, [file('app.uvm'), '--emit-llvm', file('app.ll'), '--emit-registration', file('app.rs'), '--emit-layout', file('app.h'),
		'--fixed-firmware', '--target-triple', 'xtensa-esp-elf'], { encoding: 'utf8', windowsHide: true, timeout: 180000 });
	assert.equal(run.status, 0, run.stderr);
	const functions = [...(await readFile(file('app.rs'), 'utf8')).matchAll(/FixedFunction \{ instructions:[\s\S]*?owners: &\[([\d, ]*)\]/g)].map(match => ({
		owners: match[1].split(',').filter(Boolean).map(Number),
		rows: [...match[0].matchAll(/SuspendMask \{ pc: (\d+), first: (\d+), dead: (\d+) \}/g)].map(row => row.slice(1).map(Number)),
	}));
	// A call in a try block needs no Promise object when an await follows it.
	const ir = await readFile(file('app.ll'), 'utf8'), calls = [...ir.matchAll(/@uvm_aot_async_call\(ptr %ctx, i32 \d+, i32 (\d+),/g)];
	assert.ok(calls.length > (options ? 5 : 0) && calls.every(([, flags]) => flags >= 2 ** 31));
	let lists = 0, saved = 0;
	for (const [id, body] of nativeFunctions(ir)) {
		const { owners, rows } = functions[id];
		for (const [, pc, b, c] of body.matchAll(/%(?:value|ready)_(\d+) = call i32 @uvm_aot_await\(ptr %ctx, i32 \d+, i32 (\d+), i32 (\d+)\)/g)) {
			// A probe that may decline (1 and 3) names the list in its operand.
			const probe = c === '1' || c === '3', word = c === '2' ? b : c;
			if (probe ? !(b >> 8 & 0xffff) : word >= 2 ** 31 || !(word & OWNERS)) continue;
			const [start, length] = probe ? [(b >> 8 & 0xffff) - 1, b >>> 24] : [word & 0xffff, word >> 16 & 255];
			const slots = owners.slice(start, start + length);
			const dead = rows.filter(row => row[0] === Number(pc)).flatMap(([, first, bits]) => Array.from({ length: 32 }, (_, i) => i).filter(i => bits >>> i & 1).map(i => first + i));
			assert.equal(slots.length, length);
			assert.deepEqual(slots, dead.filter(slot => slots.includes(slot)));
			assert.ok(slots.length < dead.length);
			lists++;
			saved += dead.length - slots.length;
		}
	}
	assert.ok(lists > minimum && saved > 100, `${lists} lists skip ${saved} slots`);
});

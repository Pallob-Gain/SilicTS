// SilicTS release lists of a ready await. Project license not selected.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { compileSource } from '../compiler/index.mjs';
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

test('a wide function keeps the values of Node', { timeout: 360000 }, t => compareTyped(t, source, [
	'130 n40.5,n72.5,n104.5,n136.5,n168.5,n1910.5,n2212.5,n2514.5 232 48',
	'135 n82.5,n114.5,n146.5,n178.5,n2010.5,n2312.5,n2614.5,n2916.5 296 96', '25 29'], () => {}));

test('each await selects dead slots of its own function', { timeout: 360000 }, async t => {
	const emitter = resolve(process.env.CARGO_TARGET_DIR || 'target', 'release', 'uvm-aot' + (process.platform === 'win32' ? '.exe' : ''));
	if (!existsSync(emitter)) {
		assert.notEqual(process.env.UVM_REQUIRE_LLVM, '1', `missing ${emitter}`);
		return t.skip('uvm-aot is not built');
	}
	await mkdir('out', { recursive: true });
	const dir = await mkdtemp(resolve('out', 'await-owners-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const file = name => join(dir, name);
	await writeFile(file('app.uvm'), compileSource(source, { fileName: file('app.ts') }));
	const run = spawnSync(emitter, [file('app.uvm'), '--emit-llvm', file('app.ll'), '--emit-registration', file('app.rs'), '--emit-layout', file('app.h'),
		'--fixed-firmware', '--target-triple', 'xtensa-esp-elf'], { encoding: 'utf8', windowsHide: true, timeout: 180000 });
	assert.equal(run.status, 0, run.stderr);
	const functions = [...(await readFile(file('app.rs'), 'utf8')).matchAll(/FixedFunction \{ instructions:[\s\S]*?owners: &\[([\d, ]*)\]/g)].map(match => ({
		owners: match[1].split(',').filter(Boolean).map(Number),
		rows: [...match[0].matchAll(/SuspendMask \{ pc: (\d+), first: (\d+), dead: (\d+) \}/g)].map(row => row.slice(1).map(Number)),
	}));
	let lists = 0, saved = 0;
	for (const [, id, body] of (await readFile(file('app.ll'), 'utf8')).matchAll(/^define [^@]*@uvm_aot_fn_(\d+)\([\s\S]*?\{\n([\s\S]*?)^\}/gm)) {
		const { owners, rows } = functions[id];
		for (const [, pc, c] of body.matchAll(/%value_(\d+) = call i32 @uvm_aot_await\(ptr %ctx, i32 \d+, i32 \d+, i32 (\d+)\)/g)) {
			if (c >= 2 ** 31 || !(c & OWNERS)) continue;
			const start = c & 0xffff, slots = owners.slice(start, start + (c >> 16 & 255));
			const dead = rows.filter(row => row[0] === Number(pc)).flatMap(([, first, bits]) => Array.from({ length: 32 }, (_, i) => i).filter(i => bits >>> i & 1).map(i => first + i));
			assert.equal(slots.length, c >> 16 & 255);
			assert.deepEqual(slots, dead.filter(slot => slots.includes(slot)));
			assert.ok(slots.length < dead.length);
			lists++;
			saved += dead.length - slots.length;
		}
	}
	assert.ok(lists > 5 && saved > 100, `${lists} lists skip ${saved} slots`);
});

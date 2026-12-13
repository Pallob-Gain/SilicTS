// SilicTS lexical private slots in scalar locals. Project license not selected.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
import { instructionOffset } from './package-sections.mjs';

async function check(t, source, expected, projected = []) {
	const { binary, sourceMap: { functions } } = compileSourceArtifact(source, {
		fileName: 'private-slots.ts', packageVersion: 38,
	});
	const names = functions.map(f => f.name);
	if (projected.length) {
		assert.deepEqual(names.slice().sort(), ['startup', ...projected].sort());
		for (const name of projected) {
			const first = instructionOffset(binary, functions.find(f => f.name === name).id);
			const code = Array.from({ length: binary.readUInt32LE(first - 4) }, (_, pc) => binary[first + 8 * pc]);
			assert.ok(!code.some(op => [OP.STRUCT_NEW, OP.FIELD_GET, OP.FIELD_SET, OP.VALUE_OP,
				OP.INVOKE, OP.INVOKE_METHOD, OP.CELL_GET, OP.CALL].includes(op)), name);
		}
	} else assert.ok(names.some(name => name.includes('_definition')), names.join(', '));

	const runtime = process.env.UVM_RUNTIME ?? resolve(process.env.CARGO_TARGET_DIR ?? 'target', 'debug',
		process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
	await mkdir(resolve('out'), { recursive: true });
	const dir = await mkdtemp(resolve('out', 'private-slots-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const input = join(dir, 'app.uvm');
	await writeFile(input, binary);
	const run = spawnSync(runtime, [input], { input: 'reset\nquit\n', encoding: 'latin1', windowsHide: true, timeout: 10000 });
	assert.ifError(run.error);
	assert.equal(run.status, 0, run.stderr);
	const frames = decodeOutput(run.stdout);
	assert.equal(frames.length, 2);
	for (const frame of frames) {
		assert.equal(frame.faulted, false, JSON.stringify(frame.failure));
		assert.deepEqual(frame.logs, expected);
	}
}

test('closed private setters and numeric methods share the projected slot across calls', t => check(t, `
	class Meter {
		#value = 0;
		constructor(initial:number) { this.#value = initial; }
		get scaled() { return this.#value * 10; }
		set scaled(n:number) { this.#value = n + 2; }
		step(delta:number) { this.#value += delta; return this.#value; }
	}
	function update(start:number, delta:number) {
		const meter = new Meter(start);
		const alias = meter;
		const before = alias.scaled;
		meter.scaled = start;
		const after = alias.step(delta);
		return before + after + meter.scaled;
	}
	console.log(update(4, 3), update(1, 5));
`, ['139 98'], ['update']));

test('private names are distinct in a base and an overriding subclass at every selector arm', t => check(t, `
	class Base {
		#n:number;
		constructor(n:number) { this.#n = n; }
		add(v:number) { return this.#n += v; }
		score() { return this.#n * 10; }
	}
	class Child extends Base {
		#n = 9;
		override score() { return this.#n * 100; }
	}
	function run(child:boolean) {
		const item = child ? new Child(3) : new Base(2);
		const base = item.add(1);
		return item.score() + base + (item instanceof Child ? 1 : 0);
	}
	console.log(run(false), run(true));
`, ['33 905'], ['run']));

test('a public property and a private slot of the same spelling remain independent', t => check(t, `
	class Pair {
		#n = 6;
		constructor(public n:number) {}
		adjust(v:number) { this.#n -= v; return this.#n; }
		both() { return this.n * 10 + this.#n; }
	}
	function run() {
		const pair = new Pair(5);
		const other = pair;
		const next = other.adjust(3);
		return next + pair.both() + pair.n;
	}
	console.log(run());
`, ['61'], ['run']));

test('another allocation may expose the same private brand and retain the class', t => check(t, `
	class Counter {
		#n = 7;
		read(d:number) { return this.#n + d; }
		has(other:object) { return #n in other; }
	}
	function local() {
		const item = new Counter();
		return item.read(2);
	}
	const saved = new Counter();
	console.log(local(), saved.has(saved), Object.keys(saved).length, saved.read(1));
`, ['9 true 0 8']));

test('observable private brands, computed lookups and effectful initializers keep real owners', t => check(t, `
	function init() { console.log('init'); return 7; }
	class Meter {
		#value = init();
		read() { return this.#value * 2; }
		has(other:object) { return #value in other; }
	}
	class Other { #value = 3; read() { return this.#value; } }
	function run() {
		const a = new Meter();
		const b = new Other();
		const key: 'read' = 'read';
		console.log(a.has(a), a.has(b), Object.keys(a).length, a[key](), b.read());
	}
	run();
`, ['init', 'true false 0 14 3']));

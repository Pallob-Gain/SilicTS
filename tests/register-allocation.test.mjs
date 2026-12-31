// SilicTS register allocation regression tests. Project license not yet selected.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import ts from 'typescript';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { compileSource, compileFileArtifact } from '../compiler/index.mjs';
import { CALL_DISCARD, OP, REP, writes } from '../compiler/opcodes.mjs';
import { MACHINE_OP } from '../compiler/numeric-bytecode.mjs';
import { inLoops } from './helpers/function-code.mjs';
import { packageSections } from './package-sections.mjs';
import { execute, runtime, root } from './thread-fixtures.mjs';
import { compareTyped } from './typed-executors.mjs';
import { scalarRoles } from '../compiler/scalar-roles.mjs';

const output = join(root, 'out');
const emitter = join(process.env.CARGO_TARGET_DIR ? resolve(root, process.env.CARGO_TARGET_DIR) : join(root, 'target'), 'debug',
	process.platform === 'win32' ? 'uvm-aot.exe' : 'uvm-aot');
let directory, sequence = 0;
before(() => { mkdirSync(output, { recursive: true }); directory = mkdtempSync(join(output, 'register-allocation-')); });
after(() => { assert.equal(dirname(resolve(directory)), output); rmSync(directory, { recursive: true, force: true }); });

/** Compile with or without allocation, recording each function's register counts. */
function compile(source, { allocate = true, ...options } = {}) {
	const previous = { allocation: process.env.SILICTS_REGISTER_ALLOCATION, report: process.env.SILICTS_REGISTER_REPORT };
	const error = console.error, counts = [];
	process.env.SILICTS_REGISTER_ALLOCATION = allocate ? '1' : '0';
	process.env.SILICTS_REGISTER_REPORT = '1';
	console.error = line => {
		const match = /^registers (.*): (\d+) virtual, (\d+) allocated$/.exec(line);
		if (match) counts.push({ name: match[1], virtual: Number(match[2]), allocated: Number(match[3]) }); else error(line);
	};
	try {
		const file = join(directory, `app-${sequence++}.uvm`);
		const binary = options.entry ? compileFileArtifact(options.entry, { target: options.target, expandCalls: options.expandCalls }).binary
			: compileSource(source, { fileName: join(directory, 'main.ts'), target: options.target ?? 'desktop', expandCalls: options.expandCalls });
		writeFileSync(file, binary);
		return { file, counts };
	} finally {
		console.error = error;
		for (const [key, name] of [['allocation', 'SILICTS_REGISTER_ALLOCATION'], ['report', 'SILICTS_REGISTER_REPORT']])
			if (previous[key] === undefined) delete process.env[name]; else process.env[name] = previous[key];
	}
}

const mixed = `
function label(n: int): string { return 'n' + n; }
function joinAll(a: string, b: string, c: string, d: string, e: string): string { return a + b + c + d + e; }
function* steps(limit: int): Generator<string, string, void> {
	let text = 'g';
	for (let i = 0; i < limit; i++) { const part = label(i); text += part; yield text; }
	return text + '!';
}
async function later(value: string): Promise<string> { await Promise.resolve(); return value + '~'; }
// Each part stays within 256 virtual registers so it also runs unallocated.
function catching(): void {
	// Values live across a throw, a catch and a finally.
	let trace = '';
	const before = label(1);
	try {
		const inside = label(2);
		trace += inside;
		if (inside.length > 0) throw new Error(label(3));
	} catch (error) {
		trace += error instanceof Error ? error.message : '?';
	} finally {
		trace += before;
	}
	console.log('try', trace);
}
function looping(): void {
	// Values live across loop iterations and dead temporaries inside them.
	let words = '';
	const keep = label(7);
	for (let i = 0; i < 4; i++) {
		const a = label(i), b = a + '-', c = b + keep;
		words += c.length > 0 ? c : a;
	}
	console.log('loop', words, keep);
}
async function awaiting(): Promise<void> {
	// Values live across awaits.
	const held = label(8);
	const first = await later(label(9));
	const second = await later(first + held);
	console.log('await', first, second, held);
}
function capturing(): void {
	// Closures capture values whose registers would otherwise be reused.
	const prefix = label(10);
	const make = (suffix: string) => () => prefix + suffix;
	const f = make(label(11)), g = make(label(12));
	console.log('closure', f(), g());
}
function windows(): void {
	// Generators keep registers across yields.
	const results: string[] = [];
	for (const step of steps(3)) results.push(step);
	console.log('generator', results.join(','));
	// Argument windows stay contiguous.
	console.log('window', joinAll(label(1), label(2), label(3), label(4), label(5)), joinAll('a', label(6), 'c', label(7), 'e'));
	const record = { name: label(20), size: 3 };
	const copy = { ...record, name: record.name + '+' };
	console.log('object', record.name, copy.name, copy.size);
}
async function main(): Promise<void> {
	catching(); looping(); await awaiting(); capturing(); windows();
	console.log('done');
}
main();
`;
const mixedLogs = ['try n2n3n1', 'loop n0-n7n1-n7n2-n7n3-n7 n7', 'await n9~ n9~n8~ n8', 'closure n10n11 n10n12',
	'generator gn0,gn0n1,gn0n1n2', 'window n1n2n3n4n5 an6cn7e', 'object n20 n20+ 3', 'done'];

test('allocated and virtual registers execute identically across catch, loops, await, closures and generators', async () => {
	// Each function must exist to compare its counts.
	const expandCalls = false, allocated = compile(mixed, { expandCalls }), virtual = compile(mixed, { allocate: false, expandCalls });
	for (const name of ['catching', 'looping', 'awaiting', 'capturing', 'windows']) {
		const counts = allocated.counts.find(item => item.name === name);
		assert.ok(counts && counts.allocated < counts.virtual, JSON.stringify(counts));
	}
	assert.deepEqual((await execute(runtime, [allocated.file])).logs, mixedLogs);
	assert.deepEqual((await execute(runtime, [virtual.file])).logs, mixedLogs);
});

test('sharing a slot never weakens the type of a call result', () => {
	// The literal argument and the text result have the same type. In one slot
	// the parameter of `text` would depend on the result of the same call.
	const binary = compileSource(`
		function size(value: string): i32 { return 2; }
		function text(value: string): string { const joined = value + '1'; return joined; }
		console.log(size('ab'));
		console.log(text('a'));
	`, { fileName: 'rounds.ts' });
	let signature = packageSections(binary).signatures;
	const results = [];
	for (let id = 0; id < 3; id++) { results.push(binary.readUInt16LE(signature + 2)); signature += 4 + 2 * binary[signature]; }
	assert.deepEqual(results.slice(1), [REP.I32, REP.STRING]);
	// Results of different call depths stay apart as well.
	assert.doesNotThrow(() => compileSource(`
		function one(value: string): string { const out = value + '1'; return out; }
		function two(value: string): string { return one(value); }
		function three(value: string): string { return two(value); }
		function size(value: string): i32 { return value.length; }
		console.log(size(one('a')), three('b'), size(two('c')));
		console.log(two(one('d')), size('e'), one(two('f')));
	`, { fileName: 'depths.ts' }));
});

test('scalar argument windows share slots only when a function would exceed the limit', async () => {
	const source = calls => `
		let base = 1;
		function add(a: i32, b: i32, c: i32): i32 { base++; return a * b + c + base; }
		let total = 0;
		${Array.from({ length: calls }, (_, i) => `total += add(${i}, ${i % 7}, total);`).join('\n\t\t')}
		console.log(total, base);
		console.log('done');`;
	const expected = calls => {
		let base = 1, total = 0;
		for (let i = 0; i < calls; i++) { base++; total += i * (i % 7) + total + base | 0; total |= 0; }
		return total + ' ' + base;
	};
	const slots = calls => compile(source(calls)).counts.find(item => item.name === 'startup').allocated;
	// Each window keeps its own slots as long as the function fits.
	assert.ok(slots(10) >= 10 * 3);
	const large = compile(source(150));
	assert.ok(large.counts.find(item => item.name === 'startup').allocated <= 256);
	assert.deepEqual((await execute(runtime, [large.file])).logs, [expected(150), 'done']);
});

test('calls that pass captured cells and managed values reuse one argument window', async () => {
	const source = calls => `
		class Item { label: string = 'q'; count: i32 = 1; }
		const item = new Item();
		let log = '', last = '';
		function put(text: string): string { log = (log.length > 40 ? '' : log) + text + item.count; item.count++; return log; }
		${Array.from({ length: calls }, () => 'last = put(item.label);').join('\n\t\t')}
		console.log(last, item.count);
		console.log('done');`;
	const slots = calls => compile(source(calls)).counts.find(item => item.name === 'startup').allocated;
	// Each field read keeps a slot, but no call adds a window of its own.
	const few = slots(20), many = slots(60);
	assert.ok(many - few <= 40 && many <= 80, `${few} and ${many}`);
	const run = async calls => {
		let log = '';
		for (let i = 1; i <= calls; i++) log = (log.length > 40 ? '' : log) + 'q' + i;
		const { file, counts } = compile(source(calls));
		assert.ok(counts.find(item => item.name === 'startup').allocated <= 256);
		assert.deepEqual((await execute(runtime, [file])).logs, [`${log} ${calls + 1}`, 'done']);
	};
	await run(62);
	// Here even the field reads have to share slots.
	await run(300);
});

test('argument windows of different types never share a slot', async () => {
	// A slot for two types would lose both, and with them the signatures. The
	// larger program also shares scalar slots to stay below the limit.
	for (const rows of [20, 80]) {
		const source = `
			interface Point { x: i32; }
			let seen = 0;
			function text(value: string): string { seen++; return value + seen; }
			function point(value: Point): i32 { seen++; return value.x + seen; }
			function wide(value: f64): f64 { seen++; return value / 2 + seen; }
			function either(value: string | null): string { seen++; return (value ?? 'none') + seen; }
			${Array.from({ length: rows }, (_, i) => `console.log(text('t'), point({ x: ${i} }), wide(${i}.5), either(${i % 2 ? 'null' : "'e'"}));`).join('\n\t\t\t')}
			console.log('done');`;
		const { file, counts } = compile(source);
		assert.ok(counts.find(item => item.name === 'startup').allocated <= 256);
		const binary = readFileSync(file), types = new Map();
		let at = packageSections(binary).signatures;
		for (const { name } of counts) {
			const arity = binary[at];
			types.set(name, Array.from({ length: arity }, (_, i) => binary.readUInt16LE(at + 4 + 2 * i)));
			at += 4 + 2 * arity;
		}
		assert.deepEqual(types.get('text'), [REP.DYN, REP.STRING]);
		assert.deepEqual(types.get('wide'), [REP.DYN, REP.NUMBER]);
		assert.ok(types.get('point')[1] >= 0x8000);
		const expected = [];
		let seen = 0;
		for (let i = 0; i < rows; i++) expected.push([`t${++seen}`, i + ++seen, (i + 0.5) / 2 + ++seen, (i % 2 ? 'none' : 'e') + ++seen].join(' '));
		assert.deepEqual((await execute(runtime, [file])).logs, [...expected, 'done']);
	}
});

test('a function with more than 256 virtual registers compiles after allocation', async () => {
	// Dynamic temporaries die at the end of each statement and share registers.
	// Each UVM40 length is an i32 with its own scalar slot. Keep that
	// operation in one helper so the stress case measures string temporaries.
	const lines = Array.from({ length: 100 }, (_, i) => `\ttotal += label('${i}') + ':' + label(withLength(total));`);
	const source = `function label(n: string): string { return 'n' + n; }
function withLength(s: string): string { return 'x' + s.length; }
function build(): string {
	let total = '';
${lines.join('\n')}
	return total;
}
console.log(build().length);
console.log('done');`;
	const allocated = compile(source);
	const build = allocated.counts.find(item => item.name === 'build');
	assert.ok(build.virtual > 256 && build.allocated <= 32, JSON.stringify(build));
	let total = '';
	for (let i = 0; i < 100; i++) total += `n${i}:nx${total.length}`;
	const expected = total.length;
	assert.deepEqual((await execute(runtime, [allocated.file])).logs, [String(expected), 'done']);
	assert.throws(() => compile(source, { allocate: false }), /'build' needs \d+ registers; the limit is 256/);
});

// The native slot of each scalar representation.
const NATIVE_SLOTS = new Map([[REP.NUMBER, 'rdouble'], [REP.BOOL, 'ri1'], [REP.U8, 'ri8'], [REP.I8, 'ri8'],
	[REP.U16, 'ri16'], [REP.I16, 'ri16'], [REP.U32, 'ri32'], [REP.I32, 'ri32'], [REP.U64, 'ri64'], [REP.I64, 'ri64'],
	[REP.F32, 'rfloat'], [REP.F64, 'rdouble']]);
const ALL_SLOTS = [...new Set(NATIVE_SLOTS.values())];

// UVM40 allocation removes copies, fuses string joins and marks discarded
// call results. Check the emitted PCs against each actual package.
function bodies(file, counts) {
	const binary = readFileSync(file);
	const sections = packageSections(binary);
	let offset = sections.functions, types = sections.types + 6; // flags and function count
	const count = binary.readUInt16LE(offset);
	offset += 2;
	return Array.from({ length: count }, (_, id) => {
		const length = binary.readUInt32LE(offset + 4);
		offset += 8;
		const ops = [], instructions = [], primitive = [], joins = new Set(), texts = new Set();
		const copies = {}, strict = {}, checked = new Map();
		const rep = slot => binary.readUInt16LE(types + 2 + slot * 2);
		let discarded = 0, loaded = 0, opaque = 0;
		for (let pc = 0; pc < length; pc++, offset += 8) {
			const op = binary[offset], c = binary.readUInt32LE(offset + 4);
			ops.push(op);
			instructions.push([op, binary[offset + 1], binary.readUInt16LE(offset + 2), c]);
			if (op === OP.UNBOX) {
				checked.set(binary[offset + 1], c);
				// A leading check that fills a typed local of its own.
				if (ops.every(op => op === OP.UNBOX) && binary.readUInt16LE(offset + 2) !== binary[offset + 1]) loaded++;
			}
			if (op === OP.MOVE) {
				// Fast code also keeps opaque copies of a checked argument native.
				const from = binary.readUInt16LE(offset + 2), type = rep(binary[offset + 1]);
				const known = type || rep(from) || checked.get(from);
				checked.set(binary[offset + 1], known);
				if (type === REP.DYN) opaque++;
				for (const [count, kind] of [[strict, type], [copies, known]])
					if (NATIVE_SLOTS.has(kind)) count[NATIVE_SLOTS.get(kind)] = (count[NATIVE_SLOTS.get(kind)] ?? 0) + 1;
			}
			// In these fixtures the only removable TEXTs feed the very next
			// string ADD. Keep all other conversions in the comparison.
			if (op === OP.TEXT && pc + 1 < length && binary[offset + 8] === OP.ADD) {
				const text = binary[offset + 1], source = rep(binary.readUInt16LE(offset + 2));
				const left = binary.readUInt16LE(offset + 10), right = binary.readUInt32LE(offset + 12);
				if (((left === text) !== (right === text)) && rep(left === text ? right : left) === REP.STRING &&
					(source === REP.STRING || source === REP.NUMBER || (source >= REP.U8 && source <= REP.F32))) joins.add(pc);
			}
			if (op === OP.CONST && sections.texts.has(binary.readUInt16LE(offset + 2))) texts.add(pc);
			if (op === OP.PRIMITIVE) primitive.push(c & 0xffff);
			if (op === OP.CALL && (c & CALL_DISCARD)) discarded++;
		}
		types += 2 + binary.readUInt16LE(types) * 2;
		const inside = inLoops(instructions), looped = ops.filter((op, pc) => op === OP.FIELD_GET && inside[pc]).length;
		return { name: counts[id].name, ops, instructions, primitive, discarded, joins, texts, copies, strict, loaded, opaque, looped };
	});
}

function shape(file, bodies) {
	const functions = new Map();
	let current;
	for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
		const start = /^define [^@]*@(uvm_aot_[A-Za-z0-9_]+)\(/.exec(line);
		if (start) {
			const id = /^uvm_aot_(?:fn_(\d+)_(?:fast|budgeted)|scalar_kernel_(\d+))$/.exec(start[1]);
			current = { lines: 0, allocas: [], calls: [], native: [], ticks: [], staged: new Map(), body: id && bodies[id[1] ?? id[2]] };
			functions.set(start[1], current);
			continue;
		}
		if (!current) continue;
		if (line === '}') { current.allocas.sort(); current.calls.sort(); current = undefined; continue; }
		// Reusing a slot invalidates the staged copy of an argument. The
		// validity bits themselves and every load/branch still count.
		const stage = /^\s*%staged_(\d+) = alloca i1$/.exec(line);
		if (stage) current.staged.set(stage[1], 0);
		const reset = /^\s*store i1 false, ptr %staged_(\d+)$/.exec(line);
		if (reset) {
			const n = current.staged.get(reset[1]) + 1;
			assert.ok(n <= 17, 'one initialization and at most 16 invalidations per staged slot');
			current.staged.set(reset[1], n);
		} else current.lines++;
		const alloca = /^\s*%(r|guard_temp_|omitted_)\d+ = alloca (\S+)/.exec(line);
		if (alloca) current.allocas.push(alloca[1] + alloca[2]);
		const native = /^\s*%(?:primitive|converted|scalar)_\d+ = (.*)/.exec(line);
		if (native) current.native.push(native[1].replace(/_\d+\b/g, '_pc'));
		const tick = /@uvm_aot_tick\(ptr %ctx, i32 (\d+), i32 (\d+)\)/.exec(line);
		if (tick) current.ticks.push([Number(tick[1]), Number(tick[2])]);
		for (const match of line.matchAll(/@(uvm_aot_[A-Za-z0-9_]+)/g)) current.calls.push(match[1]);
	}
	return functions;
}

const numeric = `
interface Point { x: int; y: int; }
function scale(value: int, factor: int): int { return value * factor + 1; }
function walk(points: Point[]): int {
	let sum = 0;
	for (let i = 0; i < points.length; i++) { const p = points[i]; sum += scale(p.x, 2) + p.y; }
	return sum;
}
const bytes = new Uint8Array(8);
for (let i = 0; i < bytes.length; i++) bytes[i] = u8(i * 3);
let total = 0;
for (let i = 0; i < bytes.length; i++) total += bytes[i] % 5;
const points: Point[] = [{ x: 1, y: 2 }, { x: 3, y: 4 }];
function scaledByte(value: u8): int { return int(value) * 2; }
console.log(walk(points), total, label(total), scaledByte(u8(27)));
function label(n: int): string { return 'n' + n; }
console.log('done');
`;

// Per-value guards: default-parameter prologues, never-number operands and
// class setup temporaries reused for the receiver (aot/src/values.rs).
const guards = `
interface Handle { readonly id: int }
class Channel {
	private closed = false;
	private total = 0;
	constructor(private handle: Handle) {}
	add(step: int = 1): int { this.total += step; return this.total; }
	describe(): string { return 'channel ' + this.handle.id + (this.closed ? ' closed' : ' open') + ' ' + this.total; }
}
function scaled(value: int, factor: int = 2): int { return value * factor; }
function same(value: int = 0): boolean { return value === 1; }
function flag(on = false, label = 'x'): string { return (on ? 'on' : 'off') + label; }
function missing(value: string | null): boolean { return value === null; }
const channel = new Channel({ id: 7 });
console.log(channel.add(), channel.add(5), channel.describe(), scaled(3), scaled(3, 4), same(), same(1), flag(), flag(true, 'y'), missing(null));
console.log('done');
`;

// A native element store never touches its unread result, which therefore must
// not share a slot with a value whose storage it would keep alive.
test('unread store results share a slot only with each other', async () => {
	const { file, counts } = compile(`
function label(n: int): string { return 'n' + n; }
function fill(n: int): string {
	const bytes = new Uint8Array(n), view = new DataView(bytes.buffer);
	let text = '';
	for (let i = 0; i < n; i++) { bytes[i] = u8(i * 3); text += label(bytes[i]); }
	view.setInt16(0, i16(-2), true);
	return text + bytes.join('.');
}
function advance(): string {
	const buffer = Buffer.alloc(6);
	const next = buffer.writeInt16LE(i16(-2), 1);
	return label(next) + buffer.writeUInt8(u8(7), next) + buffer.join('.');
}
class Item { label: string = 'q'; count: i32 = 1; }
const item = new Item(), marks = new Uint8Array(3);
let log = '';
// Captured cells and managed arguments share windows of another class.
function put(text: string): string { log = log + text + item.count; item.count++; return log; }
let last = put(item.label);
marks[0] = u8(9);
last = put(item.label);
marks[1] = u8(8);
last = put(item.label);
console.log(fill(5));
console.log(advance());
console.log(last, marks.join('.'));
console.log('done');`);
	const store = ([op, , b]) => op === OP.BUFFER_OP && (b === 27 || b === 37 || b >= 47 && b <= 55 || b === 57);
	const sinks = name => {
		const { instructions } = bodies(file, counts).find(body => body.name === name);
		const results = instructions.filter(store).map(([, result]) => result);
		const other = new Set(instructions.filter(ins => !store(ins)).flatMap(writes));
		return { count: results.length, slots: new Set(results).size, shared: results.some(slot => other.has(slot)) };
	};
	assert.deepEqual(sinks('fill'), { count: 2, slots: 1, shared: false });
	assert.deepEqual(sinks('startup'), { count: 2, slots: 1, shared: false });
	// The returned offsets are values like any other.
	assert.equal(sinks('advance').count, 2);
	assert.deepEqual((await execute(runtime, [file])).logs, ['n0n3n6n9n12254.255.6.9.12', 'n340.254.255.7.0.0', 'q1q2q3 9.8.0', 'done']);
});

/** What Node prints for a program without machine type calls. */
function printed(source) {
	const logs = [], { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ESNext } });
	new Function('console', outputText)({ log: (...values) => logs.push(values.join(' ')) });
	return logs;
}

test('a crowded function keeps the inline array access of its loops', { timeout: 600000 }, async t => {
	// Each part has its own variables, so the function needs far more than 256
	// registers. The result of a call must not share one with an array index or
	// with an element, and the divisor 64 must not share one with a variable.
	const source = `
		let calls: i32 = 0;
		function twice(n: i32): i32 { calls++; return n * 2; }
		function work(t: Int32Array, u: Int32Array): i32 {
			let sum: i32 = 0;
			for (let k: i32 = 0; k < 64; k++) { t[k] = t[63 - k] + 1; sum = sum + t[k] & 0xffff; }
			${Array.from({ length: 10 }, (_, i) => `{
				let low: i32 = ${i}, high: i32 = ${i + 7};
				for (let i: i32 = 0; i < ${3 + i % 5}; i++) { low = low * 3 + twice(i) & 1023; high = high ^ low; }
				if (low > high) { const other = low; low = high; high = other; }
				sum = sum + twice(low) + high & 0xffffff;
			}`).join('')}
			for (let k: i32 = 0; k < 200; k++) u[k % 64] = u[(k * 7 + 3) % 64] + k;
			return sum;
		}
		const t = new Int32Array(64), u = new Int32Array(64);
		console.log(work(t, u), t[5], u[9], calls);
		console.log(work(t, u), t[5], u[9], calls);
	`;
	const { counts } = compile(source), work = counts.find(({ name }) => name === 'work');
	assert.ok(work.virtual > 400 && work.allocated <= 256, JSON.stringify(work));
	await compareTyped(t, source, printed(source), ir => {
		const pcs = pattern => new Set([...ir.matchAll(pattern)].map(match => match[1]));
		const windows = pcs(/^byte_load_(\d+):/gm), reads = pcs(/_(\d+)(?:_\w+)* = call [^\n]*@uvm_aot_buffer_get_scalar\(/g);
		assert.equal(windows.size, 5);
		assert.equal(reads.size, 3);
		for (const pc of reads) assert.ok(windows.has(pc), `the read at ${pc} has no window`);
		assert.doesNotMatch(ir, /call [^\n]*@uvm_aot_primitive_scalar\(/);
	});
});

test('values of all roles share when the registers of a function would not suffice', { timeout: 600000 }, async t => {
	const part = (name, text) => `{
		${Array.from({ length: 110 }, (_, i) => text(i)).join(' ')}
		sum = sum + ${Array.from({ length: 110 }, (_, i) => name + i).join(' + ')} & 0xffff;
	}`;
	const source = `
		let calls: i32 = 0;
		function next(n: i32): i32 { calls += n; return calls; }
		function work(t: Int32Array, o: { v: i32 }): i32 {
			let sum: i32 = 0;
			${part('a', i => `const a${i} = t[${i} + sum & 63];`)}
			${part('b', i => `const b${i} = next(${i});`)}
			${part('c', i => `const c${i} = sum ^ ${i}; o.v = c${i};`)}
			for (let k: i32 = 0; k < 64; k++) { t[k % 32] = t[63 - k] + 1; sum = sum + t[k] & 0xffff; }
			return sum;
		}
		const t = new Int32Array(64);
		for (let i: i32 = 0; i < 64; i++) t[i] = i * 3;
		const o: { v: i32 } = { v: 0 };
		console.log(work(t, o), t[5], o.v, calls);
	`;
	const { counts } = compile(source), work = counts.find(({ name }) => name === 'work');
	assert.ok(work.virtual > 3000 && work.allocated <= 256, JSON.stringify(work));
	await compareTyped(t, source, printed(source), () => {});
});

test('numbers have a role by the way native code gets and uses them', () => {
	const { I32, BOOL, DYN } = REP, constants = [{ primitive: 6, bits: 64n }, { primitive: 6, bits: 0n }];
	const roles = (code, reps, { arity = 0, kernel = [], required = [] } = {}) =>
		[...scalarRoles(code, reps, arity, constants, kernel, Object.assign(reps.map(() => 0), required))];
	const MANAGED = 4, primitive = (operation, a, b, right) => [OP.PRIMITIVE, a, b, (right << 16 | operation << 8 | 6) >>> 0];
	// A divisor that is never zero is a class of its own.
	assert.deepEqual(roles([[OP.CONST, 0, 0, 0], [OP.CONST, 1, 0, 0], primitive(MACHINE_OP.MOD, 2, 1, 0), [OP.RETURN, 2, 0, 0]], [I32, I32, I32]), [8, 0, MANAGED]);
	assert.deepEqual(roles([[OP.CONST, 0, 1, 0], [OP.CONST, 1, 0, 0], primitive(MACHINE_OP.MOD, 2, 1, 0), [OP.RETURN, 2, 0, 0]], [I32, I32, I32]), [0, 0, 1 | MANAGED]);
	// The result of a call stays in the frame, and so does its copy, unless an operation needs it as a number.
	const call = [[OP.CALL, 0, 1, 0], [OP.MOVE, 1, 0, 0], [OP.RETURN, 1, 0, 0]];
	assert.deepEqual(roles(call, [I32, I32], { kernel: [false, false] }), [3 | MANAGED, 3 | MANAGED]);
	assert.deepEqual(roles(call, [I32, I32], { kernel: [false, false], required: [1, 1] }), [3, MANAGED]);
	assert.deepEqual(roles([[OP.TAG_TEST, 1, 0, 6], [OP.JUMP_FALSE, 1, 0, 2]], [DYN, BOOL]), [MANAGED, 2]);
});

test('register allocation preserves native code shape and may eliminate moves', { skip: existsSync(emitter) ? false : `${emitter} is not built` }, () => {
	const cases = [['mixed', { source: mixed }], ['numeric', { source: numeric }], ['guards', { source: guards }],
		['echo-bot', { entry: join(root, 'examples', 'echo-bot', 'src', 'main.tsx'), target: 'ES3C28P' }]];
	for (const [name, options] of cases) {
		const shapes = [true, false].map(allocate => {
			// The proof of the allocated program can drop the check of a literal that an
			// expanded call passes. With the calls kept, both have the same operations.
			const { file, counts } = compile(options.source, { allocate, expandCalls: false, ...options });
			const ir = `${file}.ll`;
			const result = spawnSync(emitter, [file, '--emit-llvm', ir], { cwd: root, windowsHide: true, encoding: 'utf8' });
			assert.equal(result.status, 0, result.stderr);
			return { functions: shape(ir, bodies(file, counts)), registers: counts.reduce((sum, item) => sum + (allocate ? item.allocated : item.virtual), 0) };
		});
		assert.ok(shapes[0].registers < shapes[1].registers, `${name}: ${shapes[0].registers} allocated, ${shapes[1].registers} virtual`);
		assert.deepEqual([...shapes[0].functions.keys()], [...shapes[1].functions.keys()], name);
		const count = (code, call) => code.calls.filter(name => name === call).length;
		const operations = code => code.calls
			.filter(call => !['uvm_aot_move', 'uvm_aot_const', 'uvm_aot_release', 'uvm_aot_tick'].includes(call))
			.map(call => call === 'uvm_aot_finish_call_discard' ? 'uvm_aot_finish_call' : call);
		// Reusing a managed slot may require dropping its old owner sooner.
		// Never trade away a scalar operation or increase total helper calls.
		let extraCalls = 0, retyped = 0;
		for (const [fn, allocated] of shapes[0].functions) {
			const virtual = shapes[1].functions.get(fn);
			const label = name + ' ' + fn;
			const budgeted = /^uvm_aot_fn_(\d+)_budgeted$/.exec(fn);
			const slots = [...virtual.allocas], expectedCalls = operations(virtual);
			assert.ok(allocated.staged.size <= virtual.staged.size, label);
			if (allocated.body) {
				for (const code of [allocated, virtual]) {
					assert.ok(count(code, 'uvm_aot_finish_call_discard') <= code.body.discarded, label);
					if (budgeted) assert.deepEqual(code.ticks,
						code.body.ops.map((_, pc) => [Number(budgeted[1]), pc]), label);
				}
				const a = allocated.body, v = virtual.body;
				// A field that its loop does not change is loaded once before the loop.
				if (a.looped < v.looped) {
					assert.ok(a.ops.length <= v.ops.length && allocated.calls.length <= virtual.calls.length, label);
					if (!budgeted) retyped++;
					continue;
				}
				assert.deepEqual(a.primitive, v.primitive, label);
				assert.ok(a.ops.length + v.joins.size <= v.ops.length, label);
				// A parameter local that its check has typed needs no BOX when a scalar
				// of the same kind is assigned to it, and neither does a constant that
				// goes straight to its variable.
				// A text that a register already holds needs no second load.
				// Straight code polls after each 256 instructions, so a removed copy
				// moves such a poll.
				const kept = code => {
					const inside = inLoops(code.instructions);
					return code.ops.filter((op, pc) => op !== OP.MOVE && op !== OP.BOX && !code.texts.has(pc) && (op !== OP.POLL || inside[pc]) && !(code === v && v.joins.has(pc)));
				};
				assert.deepEqual(kept(a), kept(v), label);
				assert.ok(a.texts.size <= v.texts.size, label);
				assert.ok(a.ops.filter(op => op === OP.BOX).length <= v.ops.filter(op => op === OP.BOX).length, label);
				// Each fused TEXT removes exactly one text helper. The original
				// ADD, its native arithmetic peers and all other helpers stay.
				for (const pc of v.joins) {
					const index = expectedCalls.indexOf('uvm_aot_text');
					assert.ok(index >= 0, label + ' missing virtual TEXT at ' + pc);
					expectedCalls.splice(index, 1);
				}
				// Only scalar copies release a native slot. Managed string copies
				// may also disappear when the join writes into its final local.
				const copies = budgeted ? 'strict' : 'copies';
				// Allocation can also give a local a type that its virtual slot
				// lacks: a parameter loaded by its check, a result or argument
				// proven along a shorter chain of copies, or an operand read
				// without its opaque copy. Those bodies have another shape. Fast
				// code that only loads its parameters loses helpers. It gains a
				// native slot only where the virtual code used helpers instead.
				const proven = ALL_SLOTS.some(type => (a.strict[type] ?? 0) > (v.strict[type] ?? 0));
				if (a.loaded || proven || budgeted && a.opaque !== v.opaque) {
					if (budgeted) continue;
					retyped++;
					if (proven && !a.loaded) continue;
					const calls = operations(allocated), uses = (list, call) => list.filter(name => name === call).length;
					assert.ok(allocated.allocas.length <= slots.length || calls.length < expectedCalls.length, label);
					assert.ok(allocated.lines <= virtual.lines, label);
					for (const call of new Set(calls)) {
						// A proven scalar can use the native form of the same helper.
						const managed = { uvm_aot_unbox_scalar: 'uvm_aot_unbox', uvm_aot_return_scalar_counted: 'uvm_aot_return_counted' }[call];
						const before = uses(expectedCalls, call) + (managed ? uses(expectedCalls, managed) : 0);
						assert.ok(uses(calls, call) <= before, label + ' ' + call);
					}
					continue;
				}
				for (const [type, before] of Object.entries(v[copies])) {
					const kept = a[copies][type] ?? 0;
					assert.ok(kept <= before, label);
					for (let n = kept; n < before; n++) {
						const slot = slots.indexOf(type);
						assert.ok(slot >= 0, label);
						slots.splice(slot, 1);
					}
				}
			}
			const scaled = name === 'guards' && allocated.body?.name === 'scaled';
			if (budgeted && scaled) {
				// The two-PC debug leaf costs one checked multiply instead of
				// two input bridges and one flush. Fast and kernel IR must
				// both retain the original native multiplication.
				assert.deepEqual(allocated.body.ops, [OP.PRIMITIVE, OP.RETURN]);
				assert.deepEqual(allocated.body.primitive, [(MACHINE_OP.MUL << 8) | 6]);
				assert.deepEqual(virtual.native, ['mul i32 %left_pc, %right_pc']);
				assert.deepEqual(slots, ['guard_temp_i64', 'guard_temp_i64', 'ri32', 'ri32', 'ri32']);
				assert.deepEqual(operations(virtual), ['uvm_aot_resume_pc', 'uvm_aot_return', 'uvm_aot_set_primitive',
					'uvm_aot_try_get_primitive', 'uvm_aot_try_get_primitive']);
				assert.deepEqual(allocated.allocas, []);
				assert.deepEqual(allocated.native, []);
				assert.deepEqual(operations(allocated), ['uvm_aot_primitive_op', 'uvm_aot_resume_pc', 'uvm_aot_return']);
			} else {
				if (scaled) assert.deepEqual(allocated.native, ['mul i32 %left_pc, %right_pc'], label);
				assert.deepEqual(allocated.native, virtual.native, label);
				assert.deepEqual(allocated.allocas, slots, label);
				// Copies of one receiver in a shared slot also share its view.
				// Without a copy behind it, the read of a field also opens its array.
				const views = ['uvm_aot_record_view', 'uvm_aot_machine_view_window'], open = 'uvm_aot_field_get_open';
				const others = calls => calls.filter(call => !views.includes(call)).map(call => call === open ? 'uvm_aot_field_get' : call).sort();
				assert.deepEqual(others(operations(allocated)), others(expectedCalls), label);
				for (const view of views) assert.ok(count(allocated, view) <= count(virtual, view), label);
			}
			for (const call of ['uvm_aot_move', 'uvm_aot_const'])
				assert.ok(count(allocated, call) <= count(virtual, call), label + ' ' + call);
			const releases = count(allocated, 'uvm_aot_release') - count(virtual, 'uvm_aot_release');
			extraCalls += allocated.calls.length - virtual.calls.length;
			assert.ok(allocated.lines <= virtual.lines + releases, label);
		}
		assert.ok(extraCalls <= 0, name + ' added runtime calls');
		// The exact comparison above must still cover most of the program.
		assert.ok(retyped * 4 < shapes[0].functions.size, name + ' retyped ' + retyped + ' of ' + shapes[0].functions.size);
	}
});

test('records that no longer fit the registers of a function stay on the heap', async () => {
	// Each record has eight live fields. Together they need far more than 256 registers.
	const records = 60, names = Array.from({ length: records }, (_, i) => i), keys = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
	const body = waits => `${names.map(i => `const r${i} = { ${keys.map((key, k) => `${key}: m * ${k + 1} + ${i}`).join(', ')} };`).join('\n')}
${waits}
let s = 0;
${names.map(i => `r${i}.a += ${i}; s = (s * 3 + ${keys.map(key => `r${i}.${key}`).join(' + ')}) % 100003;`).join('\n')}`;
	const source = `function plain(m: i32): i32 { ${body('')} return s; }
async function waiting(m: i32): Promise<i32> { ${body('await 0;')} return s; }
async function main(): Promise<void> { console.log(plain(3), plain(4), await waiting(3), await waiting(4)); console.log('done'); }
main();`;
	const model = m => { let s = 0; for (const i of names) s = (s * 3 + i + keys.reduce((sum, _, k) => sum + m * (k + 1) + i, 0)) % 100003; return s; };
	const allocated = compile(source);
	for (const name of ['plain', 'waiting']) {
		const { allocated: used } = allocated.counts.findLast(item => item.name === name);
		// The remaining records still use the free registers.
		assert.ok(used > 128 && used <= 256, `${name} uses ${used}`);
	}
	assert.deepEqual((await execute(runtime, [allocated.file])).logs, [`${model(3)} ${model(4)} ${model(3)} ${model(4)}`, 'done']);
});

/** Run a program in Node with its types removed. */
async function nodeLogs(source) {
	const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ESNext } }), logs = [];
	const run = new (async () => {}).constructor('console', 'i32', 'f64', 'u8', outputText);
	await run({ log: (...values) => logs.push(values.join(' ')) }, Number, Number, Number);
	return logs;
}

// `count` values that all live to the end of the function around them.
const liveValues = (count, make) => {
	const names = Array.from({ length: count }, (_, i) => 'v' + i);
	return { start: names.map((name, i) => `const ${name} = ${make(i)};`).join(' '), end: names.map(name => `s = (s + ${name}) % 100003;`).join(' ') };
};

/** Compile and run one program. Returns the register counts of all attempts. */
async function runsLikeNode(source, label) {
	const { file, counts } = compile(source);
	assert.ok(counts.filter(item => item.name === 'back').length <= 9, label);
	assert.deepEqual((await execute(runtime, [file])).logs, await nodeLogs(source), label);
	return counts;
}
const crowdedNames = counts => [...new Set(counts.filter(item => item.allocated > 256).map(item => item.name))].sort();

const tick = 'function tick(): Promise<void> { return Promise.resolve(0).then(() => {}); }\nlet ticks: i32 = 1;\nfunction back(x: i32): i32 { return x + ticks; }\n';

test('typed results of await fit a function near the limit', async () => {
	for (const live of [231, 233, 235]) {
		const { start, end } = liveValues(live, i => `back(${i})`);
		await runsLikeNode(`${tick}
			async function name(x: i32): Promise<string> { await 0; return 'n' + x; }
			async function run(m: i32): Promise<void> {
				${start}
				const r = { a: m, b: f64(m) * 0.5, s: await name(m), l: [m % 997], on: false };
				let s: i32 = 0; ${end}
				console.log(s, r.a, r.b, r.s, r.l.length, r.on);
			}
			await run(3); ticks++; await run(4); console.log('done');`, live + ' values');
	}
});

test('values whose types are proven in different rounds share slots near the limit', async () => {
	// The result of each helper is known one round after the one that it calls.
	const types = ['i32', 'f64', 'u8'], depths = [0, 1, 2];
	const helpers = types.flatMap(type => depths.map(depth =>
		`function ${type}_${depth}(x: ${type}): ${type} { return ${depth ? `${type}_${depth - 1}(x)` : `${type}(x + ${type}(1))`}; }`)).join('\n');
	for (const live of [240, 243, 246]) {
		const { start, end } = liveValues(live, i => `${types[i % 3]}_${i % 3}(${types[i % 3]}(${i % 100}))`);
		await runsLikeNode(`${tick}${helpers}
			function run(m: i32): f64 { ${start} let s: f64 = f64(m); ${end.replace(/\+ (v\d+)/g, '+ f64($1)')} return s; }
			console.log(run(3), back(4)); console.log('done');`, live + ' values');
	}
});

test('module records and receivers of a crowded function stay on the heap', async () => {
	const { start, end } = liveValues(236, i => `back(${i})`), fields = [...'abcdefgh'];
	const records = ['q', 'r'];
	const module = await runsLikeNode(`${tick}${start}
		${records.map(name => `const ${name} = { ${fields.map((field, i) => `${field}: ${i}`).join(', ')} };`).join(' ')}
		await tick();
		${records.map(name => `for (let i = 0; i < 3; i++) { ${fields.map(field => `${name}.${field} += i;`).join(' ')} await tick(); }`).join('\n')}
		let s: i32 = 0; ${end}
		console.log(s, ${records.flatMap(name => fields.map(field => `${name}.${field}`)).join(', ')}); console.log('done');`, 'module');
	assert.deepEqual(crowdedNames(module), ['startup']);
	const names = Array.from({ length: 100 }, (_, i) => 'r' + i);
	const body = wait => `${names.map((name, i) => `const ${name} = new Pair(m + ${i}, m * 2, ${i}, m - ${i});`).join(' ')} ${wait}
		let s = 0; ${names.map(name => `s = (s * 3 + ${name}.sum() + ${name}.rest()) % 100003;`).join(' ')} return s;`;
	for (const [kind, result, wait, call] of [['', 'i32', '', ''], ['async ', 'Promise<i32>', 'await tick();', 'await ']])
		assert.deepEqual(crowdedNames(await runsLikeNode(`${tick}
			class Pair { a: i32; b: i32; c: i32; d: i32;
				constructor(a: i32, b: i32, c: i32, d: i32) { this.a = a; this.b = b; this.c = c; this.d = d; }
				sum(): i32 { return this.a + this.b; } rest(): i32 { return this.c - this.d; } }
			${kind}function run(m: i32): ${result} { ${body(wait)} }
			console.log(${call}run(3), ${call}run(4)); console.log('done');`, kind + 'receivers')), ['run']);
});

test('every kind of function gives up records when it has too many registers', async () => {
	const records = Array.from({ length: 12 }, (_, i) => i), fields = [...'abcde'];
	const body = (live, { start, end } = liveValues(live, i => i % 9 === 4 ? `back(${i}) * 2` : `back(${i})`)) => `${start}
		${records.map(i => `const r${i} = { ${fields.map((field, k) => `${field}: back(${i + k})`).join(', ')} };`).join('\n')}
		let s: i32 = 0;
		${records.map(i => `r${i}.a += back(${i}); s = (s * 3 + ${fields.map(field => `r${i}.${field}`).join(' + ')}) % 100003;`).join('\n')}
		try { s += back(1); if (s % 2 === m % 2) throw new Error('odd' + s);
		} catch (error) { s += error.message.length; } finally { s++; }
		${end}`;
	// With `ticks` and `m`, the closure uses all 32 slots for arguments and captures.
	const captured = Array.from({ length: 30 }, (_, i) => 'c' + i);
	for (const [name, source] of [
		[/^run$/, `function run(m: i32): i32 { ${body(215)} return s; } console.log(run(3), run(4));`],
		// The records of a generator are always on the heap.
		[undefined, `function* run(m: i32): Generator<i32> { ${body(218)} yield s; yield s + 1; } for (const x of run(3)) console.log(x);`],
		[/^run$/, `async function run(m: i32): Promise<i32> { await tick(); ${body(215)} await tick(); return s; } console.log(await run(3), await run(4));`],
		[/^startup$/, `const m: i32 = 3; ${body(214)} console.log(s);`],
		[/^Runner_run_/, `class Runner { extra: i32 = 2; run(m: i32): i32 { ${body(215)} return s + this.extra; } } const runner = new Runner(); console.log(runner.run(3), runner.run(4));`],
		[/^callback_/, `function outer(base: i32): (m: i32) => i32 { ${captured.map((name, i) => `let ${name}: i32 = base + ${i};`).join(' ')}
			return (m: i32): i32 => { ${captured.map(name => name + '++;').join(' ')} ${body(184)} return s + ${captured.join(' + ')}; }; }
			const inner = outer(5); console.log(inner(3), inner(4));`],
	]) {
		const crowded = crowdedNames(await runsLikeNode(`${tick}${source} console.log('done');`, source.slice(0, 40)));
		assert.equal(crowded.length, name ? 1 : 0, source.slice(0, 40));
		if (name) assert.match(crowded[0], name);
	}
});

test('two crowded functions and two causes are solved together', async () => {
	const { start, end } = liveValues(150, i => `back(${i})`), types = ['i32', 'f64', 'string'], values = ['2', '0.5', "'s'"];
	const captured = Array.from({ length: 8 }, (_, i) => 'c' + i), helpers = Array.from({ length: 12 }, (_, i) => [0, 1, 2].map(k => Math.floor(i / 3 ** k) % 3));
	const records = Array.from({ length: 40 }, (_, i) => i), fields = [...'abcde'];
	const record = (i, m) => `const r${i} = { ${fields.map((field, k) => `${field}: ${m} + ${i * k}`).join(', ')} };`;
	const use = i => `r${i}.a += ${i}; s = (s * 3 + ${fields.map(field => `r${i}.${field}`).join(' + ')}) % 100003;`;
	const source = `${tick}
		${captured.map((name, i) => `let ${name}: i32 = ${i};`).join(' ')}
		${helpers.map((shape, i) => `function h${i}(${shape.map((type, k) => `p${k}: ${types[type]}`).join(', ')}): string { ${
			captured.map(name => name + '++;').join(' ')} return ${[...captured, 'p0', 'p1', 'p2'].join(" + ',' + ")}; }`).join('\n')}
		function other(m: i32): i32 { ${records.map(i => record(i, 'm')).join(' ')} let s: i32 = 0; ${start} ${records.map(use).join(' ')} ${end} return s; }
		${start}
		const m: i32 = 3;
		${records.map(i => record(i, 'm')).join(' ')}
		await tick();
		let s: i32 = 0;
		${helpers.map((shape, i) => `console.log(h${i}(${shape.map(type => values[type]).join(', ')}));`).join('\n')}
		${records.map(use).join(' ')} ${end}
		console.log(s, other(3), other(4)); console.log('done');`;
	assert.deepEqual(crowdedNames(await runsLikeNode(source, 'both')), ['other', 'startup']);
});

test('small records of different shapes leave the registers together', async () => {
	// One of them alone saves nothing, because its construction needs arguments.
	// The record in the loop needs more registers on the heap.
	for (const [small, live] of [[3, 234], [6, 226], [12, 210], [12, 216]]) {
		const { start, end } = liveValues(live, i => `back(${i})`), records = Array.from({ length: small }, (_, i) => i), fields = [...'abcdefgh'];
		const counts = await runsLikeNode(`function back(x: i32): i32 { return x * 3 + 1; }
			function run(m: i32): i32 {
				${records.map(i => `const s${i} = { x${i}: m + ${i}, y${i}: m * ${i}, z${i}: m - ${i} };`).join(' ')}
				${start} let s: i32 = m;
				const wide = { ${fields.map((field, i) => `${field}: s + ${i}`).join(', ')} };
				for (let i: i32 = 0; i < 3; i++) { ${fields.map(field => `wide.${field} += i;`).join(' ')} }
				${end} ${records.map(i => `s${i}.x${i}++; s = (s + s${i}.x${i} + s${i}.y${i} + s${i}.z${i}) % 100003;`).join(' ')}
				return (s + ${fields.map(field => 'wide.' + field).join(' + ')}) % 100003; }
			console.log(run(3), run(4)); console.log('done');`, `${small} records`);
		assert.deepEqual(crowdedNames(counts), ['run']);
		assert.ok(counts.filter(item => item.name === 'run').length <= 5, `${small} records`);
	}
});

test('instances of many classes share slots in a crowded function', async () => {
	// Each class has a layout of its own. The fields keep their slots, so one attempt is enough.
	for (const mark of ['#', 'own']) {
		const classes = Array.from({ length: 45 }, (_, i) => `class C${i} { ${mark}a${i}: i32 = ${i}; ${mark}l${i}: i32[] = [];
			${mark}m(k: i32): i32 { this.${mark}l${i}.push(k); return this.${mark}a${i}++ + k; } r(k: i32): i32 { return this.${mark}m(k) + this.${mark}m(2) + this.${mark}l${i}.length; }
			eq(o: C${i}): boolean { return o.${mark}a${i} === this.${mark}a${i}; } }`);
		const counts = await runsLikeNode(`${classes.join('\n')} let s: i32 = 0;
			${classes.map((_, i) => `{ const c = new C${i}(); s += c.r(${i}); if (c.eq(new C${i}())) s++; }`).join('\n')} console.log(s); console.log('done');`, mark);
		assert.deepEqual(crowdedNames(counts), [], mark);
	}
});

test('a crowded function runs the constructor of a class with many fields', async () => {
	// A construction with direct fields needs one register for each of them at the same time.
	for (const mark of ['#', 'own']) for (const [size, live] of [[12, 236], [30, 220], [60, 230]]) {
		const { start, end } = liveValues(live, i => `k + ${i}`), fields = Array.from({ length: size }, (_, i) => `${mark}f${i}`);
		const counts = await runsLikeNode(`class C { ${fields.map((name, i) => i % 3 ? `${name}: i32 = ${i};` : `${name}: string = 's${i}';`).join(' ')}
				${mark}m(k: i32): i32 { this.${fields[1]} += k; return this.${fields[1]} * 2; }
				sum(k: i32): string { let r: i32 = this.${mark}m(k); ${fields.map((name, i) => `r += this.${name}${i % 3 ? '' : '.length'};`).join(' ')} return this.${fields[0]} + r; } }
			function run(k: i32): string { let s: i32 = 0; ${start} const c = new C(); const r = c.sum(k); ${end} return r + s; }
			console.log(run(1), run(2)); console.log('done');`, `${mark} ${size}`);
		assert.deepEqual(crowdedNames(counts), ['run'], `${mark} ${size}`);
	}
});

test('a callback that no closure can hold does not spoil the other choices', async () => {
	// The callback reads 34 variables. It can only run in place.
	const records = ['q', 'r', 't'], first = liveValues(241, i => `back(${i})`), wide = Array.from({ length: 34 }, (_, i) => 'v' + i).join(' + ');
	const source = live => {
		const { start, end } = liveValues(live, i => `back(${i})`), counters = Array.from({ length: 6 }, (_, i) => 'g' + i);
		return `${tick} ${counters.map((name, i) => `let ${name}: i32 = ${i};`).join(' ')}
			function help(p: i32): i32 { ${counters.map(name => name + '++;').join(' ')} return p + ${counters.join(' + ')}; }
			function one(m: i32): i32 { ${first.start} let s: i32 = m; s += help(s); s += help(m); ${first.end} return s; }
			function two(m: i32): i32 { ${records.map(name => `const ${name} = { a: m, b: m + 1, c: 1, d: 2, e: 3 }; ${name}.a++;`).join(' ')} ${start} let s: i32 = m;
				const list = [1, 2, 3].map((x: i32): i32 => (x + ${wide}) & 255); s += list[1]; ${end}
				return s + ${records.flatMap(name => [...'abcde'].map(field => `${name}.${field}`)).join(' + ')}; }
			console.log(one(3), two(4)); console.log('done');`;
	};
	for (const live of [229, 233]) assert.deepEqual(crowdedNames(await runsLikeNode(source(live), live + ' values')), ['one', 'two']);
	assert.throws(() => compile(source(235)), /Function 'two' needs \d+ registers after register allocation/);
});

test('the error of a crowded function names the smallest count of all attempts', () => {
	const { start, end } = liveValues(254, i => `back(${i})`), reported = [], write = console.error;
	const previous = process.env.SILICTS_REGISTER_REPORT;
	process.env.SILICTS_REGISTER_REPORT = '1';
	console.error = line => { const match = /^registers run: \d+ virtual, (\d+)/.exec(line); if (match) reported.push(Number(match[1])); };
	try {
		assert.throws(() => compileSource(`${tick}
			function run(m: i32): i32 { ${start}
				const one = { a: m, b: m + 1, c: m + 2 }, two = { d: 'k' + m, e: 0.5, f: m, g: m * 2, h: m };
				let s: i32 = 0; one.a++; two.f += one.a; ${end}
				return s + one.a + one.b + one.c + two.d.length + two.f + two.g + two.h; }
			console.log(run(3));`, { fileName: 'crowded.ts' }), error => {
			const [, at, count] = /(\d+):\d+: Function 'run' needs (\d+) registers after register allocation; the limit is 256\./.exec(error.message) ?? [];
			assert.equal(at, '5', error.message);
			assert.ok(reported.length > 1 && reported.length <= 9, String(reported));
			assert.equal(Number(count), Math.min(...reported));
			return true;
		});
	} finally {
		console.error = write;
		if (previous === undefined) delete process.env.SILICTS_REGISTER_REPORT; else process.env.SILICTS_REGISTER_REPORT = previous;
	}
});

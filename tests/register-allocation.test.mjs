// SilicTS register allocation regression tests. Project license not yet selected.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { compileSource, compileFileArtifact } from '../compiler/index.mjs';
import { CALL_DISCARD, OP, REP, writes } from '../compiler/opcodes.mjs';
import { MACHINE_OP } from '../compiler/numeric-bytecode.mjs';
import { packageSections } from './package-sections.mjs';
import { execute, runtime, root } from './thread-fixtures.mjs';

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
		const binary = options.entry ? compileFileArtifact(options.entry, { target: options.target }).binary
			: compileSource(source, { fileName: join(directory, 'main.ts'), target: options.target ?? 'desktop' });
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
	const allocated = compile(mixed), virtual = compile(mixed, { allocate: false });
	for (const name of ['catching', 'looping', 'awaiting', 'capturing', 'windows']) {
		const counts = allocated.counts.find(item => item.name === name);
		assert.ok(counts && counts.allocated < counts.virtual, JSON.stringify(counts));
	}
	assert.deepEqual((await execute(runtime, [allocated.file])).logs, mixedLogs);
	assert.deepEqual((await execute(runtime, [virtual.file])).logs, mixedLogs);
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
		const ops = [], instructions = [], primitive = [], joins = new Set();
		const copies = { ri8: 0, ri32: 0 };
		const rep = slot => binary.readUInt16LE(types + 2 + slot * 2);
		let discarded = 0;
		for (let pc = 0; pc < length; pc++, offset += 8) {
			const op = binary[offset], c = binary.readUInt32LE(offset + 4);
			ops.push(op);
			instructions.push([op, binary[offset + 1], binary.readUInt16LE(offset + 2), c]);
			if (op === OP.MOVE) {
				const type = rep(binary[offset + 1]);
				if (type === REP.U8) copies.ri8++;
				if (type === REP.I32) copies.ri32++;
			}
			// In these fixtures the only removable TEXTs feed the very next
			// string ADD. Keep all other conversions in the comparison.
			if (op === OP.TEXT && pc + 1 < length && binary[offset + 8] === OP.ADD) {
				const text = binary[offset + 1], source = rep(binary.readUInt16LE(offset + 2));
				const left = binary.readUInt16LE(offset + 10), right = binary.readUInt32LE(offset + 12);
				if (((left === text) !== (right === text)) && rep(left === text ? right : left) === REP.STRING &&
					(source === REP.STRING || source === REP.NUMBER || (source >= REP.U8 && source <= REP.F32))) joins.add(pc);
			}
			if (op === OP.PRIMITIVE) primitive.push(c & 0xffff);
			if (op === OP.CALL && (c & CALL_DISCARD)) discarded++;
		}
		types += 2 + binary.readUInt16LE(types) * 2;
		return { name: counts[id].name, ops, instructions, primitive, discarded, joins, copies };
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
console.log(fill(5));
console.log(advance());
console.log('done');`);
	const store = ([op, , b]) => op === OP.BUFFER_OP && (b === 27 || b === 37 || b >= 47 && b <= 55 || b === 57);
	const sinks = name => {
		const { instructions } = bodies(file, counts).find(body => body.name === name);
		const results = instructions.filter(store).map(([, result]) => result);
		const other = new Set(instructions.filter(ins => !store(ins)).flatMap(writes));
		return { count: results.length, slots: new Set(results).size, shared: results.some(slot => other.has(slot)) };
	};
	assert.deepEqual(sinks('fill'), { count: 2, slots: 1, shared: false });
	// The returned offsets are values like any other.
	assert.equal(sinks('advance').count, 2);
	assert.deepEqual((await execute(runtime, [file])).logs, ['n0n3n6n9n12254.255.6.9.12', 'n340.254.255.7.0.0', 'done']);
});

test('register allocation preserves native code shape and may eliminate moves', { skip: existsSync(emitter) ? false : `${emitter} is not built` }, () => {
	const cases = [['mixed', { source: mixed }], ['numeric', { source: numeric }], ['guards', { source: guards }],
		['echo-bot', { entry: join(root, 'examples', 'echo-bot', 'main.tsx'), target: 'ES3C28P' }]];
	for (const [name, options] of cases) {
		const shapes = [true, false].map(allocate => {
			const { file, counts } = compile(options.source, { allocate, ...options });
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
		let extraCalls = 0;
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
				assert.deepEqual(a.primitive, v.primitive, label);
				assert.ok(a.ops.length + v.joins.size <= v.ops.length, label);
				assert.deepEqual(a.ops.filter(op => op !== OP.MOVE),
					v.ops.filter((op, pc) => op !== OP.MOVE && !v.joins.has(pc)), label);
				// Each fused TEXT removes exactly one text helper. The original
				// ADD, its native arithmetic peers and all other helpers stay.
				for (const pc of v.joins) {
					const index = expectedCalls.indexOf('uvm_aot_text');
					assert.ok(index >= 0, label + ' missing virtual TEXT at ' + pc);
					expectedCalls.splice(index, 1);
				}
				// Only scalar copies release a native slot. Managed string copies
				// may also disappear when the join writes into its final local.
				for (const [type, before] of Object.entries(v.copies)) {
					assert.ok(a.copies[type] <= before, label);
					for (let n = a.copies[type]; n < before; n++) {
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
				assert.deepEqual(operations(allocated), expectedCalls, label);
			}
			for (const call of ['uvm_aot_move', 'uvm_aot_const'])
				assert.ok(count(allocated, call) <= count(virtual, call), label + ' ' + call);
			const releases = count(allocated, 'uvm_aot_release') - count(virtual, 'uvm_aot_release');
			extraCalls += allocated.calls.length - virtual.calls.length;
			assert.ok(allocated.lines <= virtual.lines + releases, label);
		}
		assert.ok(extraCalls <= 0, name + ' added runtime calls');
	}
});

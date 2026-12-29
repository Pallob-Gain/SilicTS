// SilicTS native ordered numeric lookup loops. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compareTyped } from './typed-executors.mjs';

/** Text of the loops that read borrowed rows. Every one is free of calls. */
function rowLoops(ir) {
	return [...ir.matchAll(/call ptr @uvm_aot_table_rows\([^\n]*%rows_shape_(\d+)\)/g)].map(({ index, 1: head }) => {
		const body = ir.slice(ir.lastIndexOf('\ndefine ', index), ir.indexOf('\n}', index));
		const text = body.slice(body.indexOf(`\nstrip_start_${head}:`), body.indexOf(`\nstrip_done_${head}:`));
		assert.ok(text.length > 0);
		assert.doesNotMatch(text, /%position_pc|@uvm_aot_/);
		return text;
	});
}

test('native i32 insertions preserve signed words, return identity and overwrite aliases', {
	timeout: 360000,
}, t => compareTyped(t, `
	function mutate(k: i32, v: i32) {
		const m = new Map<i32, i32>();
		const set = new Set<i32>();
		// Produce native words before testing both direct insertion and
		// subsequent argument copies. Plain incoming slots can stay boxed.
		const a = m.set(k | 0, v | 0);
		const b = set.add(k | 0);
		a.set(k, k);
		set.add(k);
		console.log(a === m, b === set, m.get(k), set.has(k), set.size);
		const wide = new Map<i32, u64>();
		wide.set(k, u64('9007199254740993'));
		console.log(wide.get(k));
	}
	mutate(-7, 12);
	mutate(0, 1);
	`, ['true true -7 true 1', '9007199254740993', 'true true 0 true 1', '9007199254740993'], ir => {
		const calls = [...ir.matchAll(/call i32 @uvm_aot_(map_set|set_add)_i32\(ptr %ctx, i32 \d+, i32 (\d+), i32 %insert_key_(\d+)/g)];
		assert.ok(calls.some(m => m[1] === 'map_set'));
		assert.ok(calls.some(m => m[1] === 'set_add'));
		for (const [, op, source, pc] of calls) {
			const first = Number(source) + 1;
			for (const slot of op === 'map_set' ? [first, first + 1] : [first])
				assert.ok(!ir.includes('%flush_primitive_' + pc + '_' + slot + '_bits'));
		}
		assert.match(ir, /call i32 @uvm_aot_map_set\(/, 'wide values stay exact');
	}));

test('a hinted Map with undefined rows keeps keys and live cursor order when a value widens', {
	timeout: 360000,
}, t => compareTyped(t, `
	function walk() {
		const m = new Map<i32, i32 | undefined>();
		for (let i: i32 = 0; i < 4; i++) m.set(i, undefined);
		const keys = m.keys();
		console.log(keys.next().value, m.has(1), m.get(1) === undefined);
		m.delete(1);
		const alias = m.set(2, -9);
		alias.set(1, undefined);
		console.log(m.size, alias === m, m.has(1), m.get(2));
		console.log(keys.next().value, keys.next().value, keys.next().value, keys.next().done);
	}
	walk();
	`, ['0 true true', '4 true true -9', '2 3 1 true'], ir => {
		assert.match(ir, /call i32 @uvm_aot_map_set\([^\n]+i32 4\)/);
	}));

/** What the program below prints for a size. */
function both(size) {
	let sum = 2 * size;
	for (let i = 0; i < size; i++) sum += i + i * i + i;
	return sum;
}

test('a loop limit that a direct call passes in a register reserves the table', {
	timeout: 360000,
}, t => compareTyped(t, `
	function squares(size: i32) {
		const m = new Map<i32, i32>();
		for (let i: i32 = 0; i < size; i++) m.set(i, i * i);
		let sum: i32 = 0;
		for (const [k, v] of m) sum += k + v;
		return sum + m.size;
	}
	function odds(size: i32) {
		const s = new Set<i32>();
		for (let i: i32 = 0; i < size; i++) s.add(i);
		let sum: i32 = 0;
		for (const k of s) sum += k;
		return sum + s.size;
	}
	function both(size: i32) { return squares(size) + odds(size); }
	for (const size of [0, 1, 7, 64, 256, 1000]) console.log(both(size), both(size + 1));
	console.log(both(-3));
	`, [...[0, 1, 7, 64, 256, 1000].map(size => `${both(size)} ${both(size + 1)}`), '0'], ir => {
		const inserts = [...ir.matchAll(/call i32 @uvm_aot_(?:map_set|set_add)(?:_i32)?\([^\n]*, i32 ([^ ,)]+)\)/g)];
		assert.ok(inserts.length >= 2);
		// The number 65,536 plus a register would make the runtime read the frame.
		for (const [, hint] of inserts) assert.match(hint, /^%hint_/);
	}));

test('integer lookup windows survive pure outer passes and reopen after a mutation', {
	timeout: 360000,
}, t => compareTyped(t, `
	function repeated(size: i32, passes: i32) {
		const m = new Map<i32, i32>();
		const s = new Set<i32>();
		for (let i = 0; i < size; i++) m.set(i, i + 1);
		for (let i = 0; i < size; i++) s.add(i);
		let total: i32 = 0;
		for (let p = 0; p < passes; p++) {
			for (let i = 0; i < size; i++) total += m.get(i) ?? 0;
		}
		m.set(0, -7);
		for (let p = 0; p < passes; p++) {
			for (let i = 0; i < size; i++) if (s.has(i)) total++;
		}
		for (let p = 0; p < passes; p++) {
			for (let i = 0; i < size; i++) total += m.get(i) ?? 0;
		}
		return total;
	}
	console.log(repeated(0, 3), repeated(8, 0), repeated(1, 2), repeated(8, 3));
	`, ['0 0 -10 216'], ir => {
		const windows = [...ir.matchAll(/%base_(\d+) = call ptr @uvm_aot_dense_window\(/g)];
		assert.equal(windows.length, 3);
		for (const [, site] of windows) {
			const probe = ir.indexOf('\nprobe_' + site + ':');
			const block = ir.lastIndexOf('\npc_' + site + ':', probe);
			assert.ok(block >= 0 && block < probe);
			assert.doesNotMatch(ir.slice(block, probe), /ptr %position_pc/);
			assert.ok(ir.slice(probe).startsWith('\nprobe_' + site + ':\n  store i32 ' + site + ', ptr %position_pc'));
			const tail = ir.slice(ir.indexOf('%base_' + site + ' = call ptr @uvm_aot_dense_window('));
			const reset = tail.indexOf('store i32 -2, ptr %dense_len_' + site);
			assert.ok(reset > 0);
			// The inner and outer back edges both precede the reset.
			const edges = [...tail.slice(0, reset).matchAll(/br label %pc_(\d+)\b/g)];
			assert.equal(edges.filter(([, pc]) => Number(pc) < Number(site)).length, 2);
		}
	}));

test('pinned lookups preserve wide payloads, missing keys and each new traversal', {
	timeout: 360000,
}, t => compareTyped(t, `
	function sum(n: i32) {
		const m = new Map<i32, u64>();
		m.set(0, u64(7));
		m.set(1, u64('9007199254740993'));
		let total: u64 = 0;
		for (let i = 0; i < n; i++) total += m.get(i) ?? 1;
		for (let pass = 0; pass < 2; pass++) {
			for (const item of m.values()) total += item;
		}
		return total;
	}
	console.log(sum(0), sum(3));
	`, ['18014398509482000 27021597764223001'], ir => {
		assert.match(ir, /%offset_\d+ = mul i32 %pos_\d+, 24/);
		assert.match(ir, /%payload_\d+ = load i64, ptr %address_/);
	}));

test('direct reads pin dense keys for just one stable pass, then recheck after mutations', {
	timeout: 360000,
}, t => compareTyped(t, `
	function sum(size: i32) {
		const m = new Map<i32, i32>();
		const s = new Set<i32>();
		for (let i: i32 = 0; i < size; i++) {
			m.set(i, i + 1);
			s.add(i);
		}
		let total: i32 = 0;
		for (let pass = 0; pass < 3; pass++) {
			for (let i: i32 = 0; i < size + 2; i++) total += m.get(i) ?? 4;
			for (let i: i32 = 0; i < size + 2; i++) if (m.has(i)) total++;
			for (let i: i32 = 0; i < size + 2; i++) if (s.has(i)) total++;
			if (pass === 0) {
				m.delete(1);
				s.delete(1);
			} else {
				m.clear();
				s.clear();
				m.set(0, 9);
				m.set(1, 12);
				s.add(0);
			}
		}
		// An opaque later reduction cannot contaminate the numeric prefix.
		console.log(total);
		total = 0;
		for (const v of s) total += v;
		return total;
	}
	console.log(sum(3));
	console.log(sum(0));
	`, ['76', '0', '40', '0'], ir => {
		assert.equal(ir.match(/call ptr @uvm_aot_dense_window\(/g)?.length, 3);
		assert.match(ir, /%word_\d+ = load i32, ptr %address_\d+/);
		assert.match(ir, /%compact_\d+ = icmp eq i32 %bytes_\d+, 16/);
		assert.match(ir, /%offset_\d+ = mul i32 %pos_\d+, 16/);
		assert.doesNotMatch(ir, /store i64 %(?:payload|present)_\d+, ptr %produced_bits/);
		assert.match(ir, /store i1 %hit_\d+, ptr %r\d+/);
		assert.match(ir, /%needs_receiver_\d+ = icmp eq/);
		assert.match(ir, /call i32 @uvm_aot_map_get_word\(/);
		assert.match(ir, /call i32 @uvm_aot_map_set_i32\([^\n]+i32 %hint_\d+\)/);
		assert.match(ir, /call i32 @uvm_aot_set_add_i32\([^\n]+i32 %hint_\d+\)/);
	}));

// The mutable capture puts the checked size in argument slot 1. A native
// entry check can replace the initial UNBOX without changing its value.
test('guarded captured bounds retain capacity hints and immutable next projections use the local cursor', {
	timeout: 360000,
}, t => compareTyped(t, `
	let seen = 0;
	function fill(size: i32) {
		const m = new Map<i32, i32>();
		const s = new Set<i32>();
		for (let i = 0; i < size; i++) m.set(i, i + 1);
		for (let i = 0; i < size; i++) s.add(i);
		const keys = m.keys();
		let total: i32 = 0;
		for (let i = 0; i < size; i++) total += keys.next().value ?? 0;
		if (!keys.next().done) throw new Error('iterator not exhausted');
		seen = total + s.size;
	}
	fill(8); console.log(seen);
	fill(0); console.log(seen);
	`, ['36', '0'], ir => {
		assert.match(ir, /call i32 @uvm_aot_map_set_i32\([^\n]+i32 %hint_\d+\)/);
		assert.match(ir, /call i32 @uvm_aot_set_add_i32\([^\n]+i32 %hint_\d+\)/);
		assert.equal(ir.match(/call i32 @uvm_aot_private_i32_run\(/g)?.length, 2);
		const step = /call i32 @uvm_aot_value_scalar\(ptr %ctx, i32 \d+, i32 214, i32 (\d+), i32 262,/.exec(ir);
		assert.ok(step, 'nullable i32 projection must stay fused');
		const owner = Number(step[1]) & 0xffff;
		const loop = ir.slice(ir.lastIndexOf('call i32 @uvm_aot_checkpoint(', step.index), step.index);
		assert.ok(loop.length > 0, 'projection still has a loop checkpoint');
		assert.doesNotMatch(loop, /call i32 @uvm_aot_move\(/);
		assert.ok(ir.includes('call i32 @uvm_aot_cursor_done(ptr %ctx, i32 ') &&
			new RegExp('@uvm_aot_cursor_done\\(ptr %ctx, i32 \\d+, i32 ' + owner + ',').test(ir));
		assert.match(ir.slice(step.index), /@uvm_aot_unbox\([^\n]+ cold/);
	}));

test('a private insertion run preserves wrapped steps and declines nonlinear or observable updates', {
	timeout: 360000,
}, t => compareTyped(t, `
	function build(size: int) {
		const steps = new Map<int, int>();
		for (let i = 0; i < size; i++) steps.set(i, 2147483647 + i * 3);
		const squares = new Map<int, int>();
		for (let i = 0; i < size; i++) squares.set(i, i * i);
		const observed = new Set<int>();
		let total = 0;
		for (let i = 0; i < size; i++) {
			observed.add(i);
			total += observed.size;
		}
		console.log(steps.get(3), squares.get(3), total);
	}
	build(0);
	build(4);
	build(31);
	build(32);
	build(256);
	build(257);
	`, ['undefined undefined 0', '-2147483640 9 10', '-2147483640 9 496',
		'-2147483640 9 528', '-2147483640 9 32896', '-2147483640 9 33153'], ir => {
		assert.equal(ir.match(/call i32 @uvm_aot_private_i32_run\(/g)?.length, 1);
		assert.match(ir, /sub i32 %filled_count_\d+, 32/);
		assert.match(ir, /icmp ule i32 %filled_size_\d+, 224/);
		assert.match(ir, /call i32 @uvm_aot_private_i32_run[^\n]+i32 3\)/);
	}));

test('only unconditional dense insertion loops receive physical reservation hints', {
	timeout: 360000,
}, t => compareTyped(t, `
	function fill() {
		const m = new Map<i32, i32>();
		for (let i: i32 = 0; i < 32; i++) m.set(i, i);
		const s = new Set<i32>();
		for (let i: i32 = 0; i < 32; i++) if ((i & 1) === 0) s.add(i);
		return m.size + s.size;
	}
	console.log(fill());
	`, ['48'], ir => {
		assert.match(ir, /call i32 @uvm_aot_map_set_i32\([^\n]+i32 32\)/);
		assert.match(ir, /call i32 @uvm_aot_set_add_i32\([^\n]+i32 0\)/);
	}));

test('mutation, calls, skipped keys, non-unit progress and nonzero starts retain checked probes', {
	timeout: 360000,
}, t => compareTyped(t, `
	function remove(m: Map<i32, i32>, k: i32) { m.delete(k); }
	function mixed(size: i32) {
		const m = new Map<i32, i32>();
		for (let i: i32 = 0; i < size; i++) m.set(i, i * 2);
		let n = 0;
		for (let i = 1; i < size; i++) if (m.has(i)) n++;
		for (let i: i32 = 0; i < size; i += 2) if (m.has(i)) n++;
		for (let i: i32 = 0; i < size; i++) {
			if (i === 1) continue;
			if (m.has(i)) n++;
		}
		for (let i: i32 = 0; i < size; i++) {
			if (m.has(i)) n++;
			remove(m, i + 1);
		}
		return n;
	}
	console.log(mixed(5));
	`, ['12'], ir => {
		assert.doesNotMatch(ir, /call ptr @uvm_aot_dense_window\(/);
	}));

test('verified collection operations bypass the general value dispatcher', {
	timeout: 360000,
}, t => compareTyped(t, `
	const m = new Map<i32, i32>();
	const s = new Set<i32>();
	m.set(4, 7);
	s.add(4);
	const keys = m.keys();
	const next = keys.next();
	console.log(next.done, next.value, m.size, s.size);
	console.log(m.delete(4), s.delete(8));
	m.clear();
	s.clear();
	console.log(m.size, s.size, keys.next().done);
	`, ['false 4 1 1', 'true false', '0 0 true'], ir => {
		for (const op of ['map_delete', 'map_size', 'map_clear', 'set_delete', 'set_size', 'set_clear', 'iterator_next'])
			assert.ok(ir.includes('call i32 @uvm_aot_' + op + '('), op);
		assert.doesNotMatch(ir, /call i32 @uvm_aot_value_op\(ptr %ctx, i32 \d+, i32 1[67]\d,/);
	}));

test('fresh word reductions use current ordered rows and preserve wraparound', {
	timeout: 360000,
}, t => compareTyped(t, `
	function sum(mode: i32) {
		const m = new Map<i32, i32>();
		const s = new Set<i32>();
		if (mode > 0) {
			m.set(1, 3);
			m.set(2, 5);
			s.add(-4);
		}
		if (mode > 1) {
			m.delete(1);
			m.set(1, 2147483647);
		}
		let total: i32 = 0;
		for (const [k, v] of m) total += k * v;
		for (const n of s) total -= n;
		return total;
	}
	console.log(sum(0));
	console.log(sum(1));
	console.log(sum(2));
	`, ['0', '17', '-2147483635'], ir => {
		const loops = rowLoops(ir);
		assert.equal(loops.length, 2);
		for (const text of loops) assert.match(text, /%rows_item_\d+\.s = load i32/);
	}));

test('weighted numeric reductions retain exact literals, wraparound and f32 rounding', {
	timeout: 360000,
}, t => compareTyped(t, `
	function weighted() {
		const ints = new Set<i32>();
		ints.add(2147483647);
		ints.add(2);
		let sum: i32 = 0;
		for (const x of ints) sum += x * 3;
		const gains = new Set<f32>();
		gains.add(0.5);
		gains.add(1.5);
		let n: f32 = 0;
		for (const x of gains) n += x * 1.5;
		console.log(sum, n);
	}
	weighted();
	`, ['-2147483645 3'], ir => {
		const [ints, floats, ...rest] = rowLoops(ir);
		assert.equal(rest.length, 0);
		assert.match(ints, / = mul i32 /);
		assert.match(floats, / = fmul float /);
		assert.match(floats, /@llvm\.arithmetic\.fence\.f32\(float /);
	}));

test('Map and Set reductions accept an invariant weight and one that changes on every trip', {
	timeout: 360000,
}, t => compareTyped(t, `
	function weighted(weight: i32) {
		const m = new Map<i32, i32>();
		m.set(1, 3);
		m.set(4, -2);
		const s = new Set<i32>();
		s.add(2);
		s.add(-4);
		let total: i32 = 0;
		for (const [k, v] of m) total += k * v * weight;
		for (const n of s) total += weight * n;
		return total;
	}
	function changing(weight: i32) {
		const s = new Set<i32>();
		s.add(2);
		s.add(-4);
		let total: i32 = 0;
		for (const n of s) {
			total += weight * n;
			weight++;
		}
		return total;
	}
	console.log(weighted(4), weighted(-5), changing(4));
	`, ['-28 35 -12'], ir => {
		assert.equal(rowLoops(ir).length, 3);
	}));

test('private table parameters use native rows only across closed, unmodified call chains', {
	timeout: 360000,
}, t => compareTyped(t, `
	function reduceRows(m: Map<int, int>, s: Set<int>, passes: int) {
		const map = m;
		let total: int = 0;
		for (let i = 0; i < passes; i++) {
			for (const [key, value] of map) total += key + value;
			for (const n of s) total += n;
		}
		return total;
	}
	function forward(map: Map<int, int>, set: Set<int>) {
		return reduceRows(map, set, 2);
	}
	function* numbers(): Generator<int> { yield 10; }
	function other(values: Set<int> | Generator<int>) {
		let total: int = 0;
		for (const n of values) total += n;
		return total;
	}
	function changed(values: Set<int> | Generator<int>) {
		values = numbers();
		let total: int = 0;
		for (const n of values) total += n;
		return total;
	}
	const table = new Map<int, int>();
	const values = new Set<int>();
	table.set(3, 7);
	values.add(1);
	console.log(forward(table, values), other(numbers()), other(values), changed(values));
	table.delete(3);
	table.set(4, 5);
	values.add(2);
	console.log(reduceRows(table, values, 1));
	`, ['22 10 1 10', '12'], ir => {
		// The two loops over a table or a generator also try the rows first.
		const loops = rowLoops(ir);
		assert.ok(loops.length >= 2);
		assert.match(loops[0], /%rows_value_\d+\.s = getelementptr/);
	}));

test('counted i32 cursor reads preserve partial tails, aliases, deletion and exhaustion', {
	timeout: 360000,
}, t => compareTyped(t, `
	function sum(count: int) {
		const map = new Map<int, int>();
		map.set(-4, 1);
		map.set(5, 2);
		map.set(17, 3);
		map.set(1, 4);
		const keys = map.keys();
		const alias = keys;
		map.delete(5);
		let total: int = 0;
		for (let i = 0; i < count; i++) total += keys.next().value ?? 9;
		map.set(7, 5);
		console.log(total, alias.next().value, keys.next().done);
	}
	sum(-1);
	sum(0);
	sum(1);
	sum(2);
	sum(3);
	sum(5);
	function longer(count: int) {
		const table = new Map<int, int>();
		for (let i = 0; i < 32; i++) table.set(i, i);
		const iter = table.keys();
		const alias = iter;
		let total: int = 0;
		for (let i = 0; i < count; i++) total += iter.next().value ?? 9;
		console.log(total, alias.next().value, iter.next().done);
	}
	longer(8);
	longer(23);
	longer(24);
	longer(32);
	longer(33);
	function partial(count: int) {
		const map = new Map<int, int>();
		map.set(1, 10);
		map.set(2, 20);
		map.set(3, 30);
		const values = map.values();
		let total: int = 0;
		for (let i = 0; i < count; i++) {
			total += values.next().value ?? 9;
			if (total >= 10) break;
		}
		console.log(total, values.next().value);
	}
	partial(3);
	`, ['0 -4 false', '0 -4 false', '-4 17 false', '13 1 false', '14 7 true', '32 undefined true',
		'28 8 false', '253 23 false', '276 24 false', '496 undefined true', '505 undefined true', '10 20'], ir => {
		assert.equal(ir.match(/call ptr @uvm_aot_cursor_window\(/g)?.length, 2);
		assert.match(ir, /icmp sge i32 %cursor_limit_\d+, 2\b/);
		assert.match(ir, /load i32, ptr %cursor_data_\d+, align 4/);
	}));

test('public cursor coalescing keeps the integer sum native and advances exactly once', {
	timeout: 360000,
}, t => compareTyped(t, `
	function sum(count: int, mutate: boolean) {
		const map = new Map<int, int>();
		map.set(2147483647, 1);
		map.set(1, 2);
		map.set(5, 3);
		const keys = map.keys();
		const alias = keys;
		let total: int = 0;
		for (let i = 0; i < count; i++) {
			total += keys.next().value ?? 7;
			if (mutate && i === 0) {
				map.delete(1);
				map.set(9, 4);
			}
		}
		console.log(total, alias.next().value, keys.next().done);
	}
	sum(0, false);
	sum(2, false);
	sum(2, true);
	sum(5, true);
	function nullable(set: Set<int | undefined>, count: int) {
		const values = set.values();
		let total: int = 0;
		for (let i = 0; i < count; i++) total += values.next().value ?? 4;
		console.log(total, values.next().done);
	}
	const set = new Set<int | undefined>();
	set.add(undefined);
	set.add(11);
	nullable(set, 3);
	`, ['0 2147483647 false', '-2147483648 5 true', '-2147483644 9 true', '-2147483621 undefined true', '19 true'], ir => {
		assert.equal(rowLoops(ir).length, 0);
		const steps = [...ir.matchAll(/call i32 @uvm_aot_value_scalar\(ptr %ctx, i32 \d+, i32 214, i32 \d+, i32 262,/g)];
		assert.equal(steps.length, 2);
		for (const step of steps) {
			const body = ir.slice(step.index, ir.indexOf('\n}', step.index));
			const add = body.indexOf(' = add i32 %left_');
			assert.ok(add > 0);
			assert.match(body.slice(0, add), /@uvm_aot_unbox\([^\n]+ cold/);
			assert.doesNotMatch(body.slice(0, add), /@uvm_aot_(?:tag_test|condition|primitive_scalar|move)\(/);
		}
		assert.match(ir, /call i32 @uvm_aot_cursor_done\(/);
	}));

test('wide cursor sums retain full precision and large literal trip counts survive lowering', {
	timeout: 360000,
}, t => compareTyped(t, `
	function run() {
		const m = new Map<i32, i32>();
		for (let i: i32 = 0; i < 1024; i++) m.set(i, i);
		const s = new Set<u64>();
		s.add(u64('18446744073709551615'));
		s.add(u64('9007199254740994'));
		let total: u64 = 0;
		for (const n of s) total += n;
		console.log(total, m.size);
	}
	run();
	`, ['9007199254740993 1024'], ir => {
		assert.match(ir, /call i32 @uvm_aot_map_set_i32\([^\n]+i32 1024\)/);
		const [loop] = rowLoops(ir);
		assert.match(loop, /%rows_item_\d+\.s = load i64/);
	}));

test('destructive and aliased cursor iteration keeps checked advancement', {
	timeout: 360000,
}, t => compareTyped(t, `
	const s = new Set<i32>();
	s.add(1);
	s.add(2);
	s.add(3);
	let sum: i32 = 0;
	for (const n of s) {
		s.delete(2);
		sum += n;
	}
	const it = s.values();
	for (const n of it) sum += n;
	console.log(sum, it.next().done);
	function visit() {
		const m = new Map<i32, i32>();
		m.set(1, 2);
		m.set(2, 4);
		m.set(3, 6);
		const keep: Array<() => i32> = [];
		function change(k: i32) {
			if (k === 1) {
				m.delete(2);
				m.set(3, 7);
				m.set(4, 9);
			}
		}
		for (const [k, v] of m) {
			keep.push(() => k * 10 + v);
			change(k);
		}
		m.clear();
		console.log(keep.length, keep[0](), keep[1](), keep[2]());
	}
	visit();
	`, ['8 true', '3 12 37 49'], ir => {
		// Only the loop over an escaping iterator has a closed body. Its
		// source is no table, so it always continues with that iterator.
		assert.ok(rowLoops(ir).length <= 1);
	}));

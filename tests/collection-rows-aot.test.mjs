// SilicTS Map and Set traversals without an iterator. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { compileFile } from '../compiler/index.mjs';
import { root } from './thread-fixtures.mjs';
import { compareTyped } from './typed-executors.mjs';

// Node is a third executor. The fixtures stay inside exact integers.
function model(source) {
	const logs = [];
	const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ESNext } });
	runInNewContext(outputText, {
		console: { log: (...values) => logs.push(values.join(' ')) },
		u8: value => value & 255, u32: value => value >>> 0, i64: value => value, f32: Math.fround, f64: value => value,
	});
	return logs;
}

/** Text of each loop over borrowed rows, by function. */
function lent(ir) {
	const loops = [];
	for (const [, name, body] of ir.matchAll(/^define [^@]*@(\w+)\([^\n]*\{\n([^]*?)^\}/gm)) {
		for (const [, pc] of body.matchAll(/^rows_open_(\d+):\n  ; silicts-pc/gm)) {
			const head = Number(pc) + 1;
			const text = body.match(new RegExp(`^strip_start_${head}:\\n([^]*?)^strip_done_${head}:`, 'm'))?.[1];
			assert.ok(text, name + ' at ' + pc);
			// The ordinary loop stays behind for every refusal.
			assert.match(body, new RegExp(`^rows_iterator_${pc}:`, 'm'));
			assert.match(body, new RegExp(`^plain_${head}:`, 'm'));
			assert.doesNotMatch(text, /%position|%exit|\bret\b|@uvm_aot_(?!scalar_kernel_)/, name + ' at ' + pc);
			loops.push(name);
		}
	}
	return loops;
}

const compare = (t, source, count, options = {}) => compareTyped(t, { source, ...options }, model(source), ir => {
	const loops = lent(ir);
	assert.equal(loops.length, count, loops.join());
});

test('closed traversals read every projection of a table without an iterator', { timeout: 360000 }, t => compare(t, `
	function rows(map: Map<int, int>) {
		let total: int = 0;
		for (const [key, value] of map) total += key * 3 - value;
		for (const [key, value] of map.entries()) total ^= key + value;
		for (const [, value] of map) total += value & 7;
		for (const [key] of map) total -= key;
		for (const key of map.keys()) if ((key & 1) === 0) total += key;
		return total;
	}
	function positive(map: Map<int, int>) {
		let total: int = 0;
		for (const value of map.values()) { if (value < 0) continue; total += value; }
		return total;
	}
	function members(set: Set<int>) {
		let total: int = 0;
		for (const key of set) total = total * 3 % 10007 + key;
		for (const key of set.values()) total -= key;
		for (const key of set.keys()) total += key & 3;
		return total;
	}
	function find(set: Set<int>, limit: int) {
		let seen: int = 0;
		for (const key of set) {
			if (key > limit) break;
			seen = seen * 2 % 10007 + key;
		}
		for (const key of set) if (key * key > limit) return seen + key * 100000;
		return -seen;
	}
	function all(map: Map<int, int>, set: Set<int>) { return rows(map) + '/' + positive(map) + '/' + members(set); }
	const map = new Map<int, int>(), set = new Set<int>();
	console.log(all(map, set), find(set, 5));
	map.set(-4, 9);
	set.add(1);
	console.log(all(map, set), find(set, 0), find(set, 5));
	for (let i = 0; i < 150; i++) { map.set(i * 7 - 60, 40 - i); set.add(i); }
	console.log(all(map, set), find(set, 0), find(set, 5), find(set, 60), find(set, 90000));
	map.delete(-4);
	set.delete(3);
	set.delete(149);
	console.log(all(map, set), all(map, set), find(set, 5));
	map.clear();
	set.clear();
	console.log(all(map, set), find(set, 5));
	set.add(12);
	map.set(5, 6);
	console.log(all(map, set), find(set, 5));
	`, 11));

test('each lane, a dense prefix with holes and a fresh table keep their exact values', { timeout: 360000 }, t => compare(t, `
	function bytes(map: Map<u32, u8>) {
		let total: u32 = 0;
		for (const [key, value] of map) total += key * u32(value);
		return total;
	}
	function longs(map: Map<int, i64>) {
		let total: i64 = 0;
		for (const [key, value] of map) if (key !== 3) total += value;
		return total;
	}
	function floats(map: Map<f32, f32>) {
		let total: f32 = 0;
		for (const [key, value] of map) total += key * value;
		return total;
	}
	function mixed(map: Map<f64, u8>, weights: Map<u8, f64>) {
		let total: f64 = 0;
		for (const [key, value] of map) total += key * f64(value);
		for (const [key, value] of weights) total += value / f64(key);
		for (const value of weights.values()) total -= value;
		return total;
	}
	function dense(set: Set<int>) {
		let total: int = 0;
		for (const key of set) total = total * 2 % 10007 + key;
		return total;
	}
	function fresh(count: int) {
		let total: int = 0;
		for (let i = 0; i < count; i++) for (const key of new Set<int>([4, i, 9])) total += key;
		return total;
	}
	const a = new Map<u32, u8>(), b = new Map<int, i64>(), c = new Map<f32, f32>();
	const d = new Map<f64, u8>(), e = new Map<u8, f64>(), set = new Set<int>();
	for (let i = 0; i < 20; i++) {
		a.set(u32(i + 1), u8(i * 13));
		b.set(i, i64(i) * i64(3000000000));
		c.set(f32(i) + f32(0.5), f32(i * 2));
		d.set(i / 4.0, u8(i));
		e.set(u8(i + 1), i * 0.5);
	}
	console.log(bytes(a), longs(b), floats(c), mixed(d, e));
	for (let i = 0; i < 40; i++) set.add(i);
	console.log(dense(set));
	set.delete(39);
	console.log(dense(set));
	set.delete(0);
	set.delete(17);
	console.log(dense(set));
	set.add(17);
	console.log(dense(set), fresh(5));
	`, 8));

test('nested traversals, kernels and later reads see the same values and state', { timeout: 360000 }, t => compare(t, `
	function scale(value: int, by: int) { return value * by + 1; }
	function pairs(set: Set<int>, map: Map<int, int>) {
		let below: int = 0, last: int = -1, text = '';
		for (const a of set) for (const b of set) if (a < b) below++;
		for (const [key, value] of map) { below += scale(key, value); last = value; }
		text += last;
		for (let pass = 0; pass < 3; pass++) {
			for (const key of map.keys()) { last = key; if (key === 21) break; }
			text += ':' + last;
		}
		return text + '/' + below;
	}
	const set = new Set<int>(), map = new Map<int, int>();
	for (let i = 0; i < 30; i++) { set.add(i * 5 % 31); map.set(i * 3, i + 2); }
	console.log(pairs(set, map));
	// Close to the container limit the iterator's own checks decide.
	const keep: Set<int>[] = [];
	for (let i = 0; i < 1018; i++) {
		keep.push(new Set<int>());
		if (i % 200 === 0 || i > 1000) console.log(i, pairs(set, map));
	}
	console.log(keep.length, keep[1017].size);
	`, 3));

test('a body that can change, leak or observe the traversal keeps its iterator', { timeout: 720000 }, async t => {
	const source = `
	function changes(set: Set<int>, map: Map<int, int>) {
		let total: int = 0;
		for (const key of set) { total += key; if (key === 3) set.delete(3); if (key === 5) set.delete(6); if (key === 7) set.delete(1); }
		for (const key of set) { total = total * 3 % 10007 + key; if (key < 40 && key > 7) set.add(key * 5); }
		for (const [key, value] of map) { total += key * value; if (key === 2) { map.clear(); map.set(9, 9); map.set(8, 1); } }
		return total;
	}
	let seen: int = 0;
	function note(value: int) { seen += value; if (seen > 20) throw new Error('at ' + value); }
	function calls(set: Set<int>) { for (const key of set) note(key); }
	function shared(set: Set<int>) {
		const walk = set.values();
		let total: int = 0;
		for (const key of walk) { if (key > 4) break; total += key; }
		return total * 100 + (walk.next().value ?? 7);
	}
	function names(map: Map<string, int>, list: Map<int, string>) {
		let text = '', total: int = 0;
		for (const [name, value] of map) text += name + value;
		for (const [, value] of map) total += value;
		for (const [key, name] of list) { total += key; text += name; }
		return text + total;
	}
	function caught(set: Set<int>) {
		let total: int = 0;
		try { for (const key of set) { total += key; note(key); } } catch (error) { total = -total; }
		return total;
	}
	const set = new Set<int>(), map = new Map<int, int>();
	const counts = new Map<string, int>(), list = new Map<int, string>();
	for (let i = 1; i < 12; i++) { set.add(i); map.set(i, i * 2); }
	for (const name of ['a', 'bc', 'd']) { counts.set(name, name.length); list.set(list.size, name); }
	console.log(changes(set, map), set.size, map.size, [...set].join(), [...map.keys()].join());
	try { calls(set); } catch (error) { console.log(error.message, seen); }
	console.log(shared(set), names(counts, list), caught(set));
	// The proof cannot see that the source of shared() is an iterator and that
	// the rows of names() own text. The helper refuses both.
	`;
	await compare(t, source, 2, { expandCalls: false, checkExpanded: false });
	// The body of note only reads and writes a number. Without its call, the
	// loops of calls() and caught() need no iterator.
	await compare(t, source, 4);
});

test('a handler that no error can reach does not change the traversal', { timeout: 360000 }, t => compare(t, `
	function caught(set: Set<int>) {
		let total: int = 0;
		try { for (const key of set) total += key; } catch (error) { total = -1; }
		return total;
	}
	const set = new Set<int>();
	for (let i = 1; i < 12; i++) set.add(i * 3);
	console.log(caught(set), caught(new Set<int>()));
	`, 1));

test('an effectful body advances its iterator in one call and sees every change to the table', { timeout: 360000 }, t => compare(t, `
	function drain(map: Map<int, int>, order: int[]) {
		let total: int = 0;
		for (const [key, value] of map) {
			order.push(key);
			total = total * 3 % 10007 + value;
			if (key % 4 === 0) map.delete(key + 1);
			if (key === 6) map.set(100, 7);
			if (key === 9) { map.delete(100); map.set(100, 8); }
			if (total === 1) break;
		}
		return total;
	}
	function grow(set: Set<int>, order: int[]) {
		for (const key of set) { order.push(key); if (key < 40) set.add(key * 2 + 1); }
		return set.size;
	}
	function ratios(map: Map<f64, f64>, order: f64[]) {
		let total: f64 = 0;
		for (const [key, value] of map) { total += key / value; order.push(total); }
		for (const value of map.values()) order.push(-value);
		return total;
	}
	function wide(map: Map<u8, i64>, order: string[]) {
		for (const [key, value] of map) order.push(key + '=' + value);
		for (const key of map.keys()) order.push('' + key);
		return order.join(',');
	}
	function cleared(map: Map<int, int>, order: int[]) {
		for (const [, value] of map) { order.push(value); if (value === 3) map.clear(); }
		return map.size;
	}
	function names(map: Map<string, int>, order: int[]) {
		for (const [, value] of map) order.push(value);
		for (const value of map.values()) order.push(value * 2);
		return order.length;
	}
	const map = new Map<int, int>(), set = new Set<int>([0, 5, 3]);
	for (let i = 0; i < 20; i++) map.set(i, i * i);
	const order: int[] = [];
	console.log(drain(map, order), order.join(','), map.size);
	console.log(drain(map, order), order.length);
	console.log(grow(set, order), order.join(','));
	set.delete(3);
	console.log(grow(set, order), order.length);
	const ratio = new Map<f64, f64>(), long = new Map<u8, i64>(), text = new Map<string, int>();
	for (let i = 1; i < 9; i++) {
		ratio.set(i * 4.0, 1 << (i % 4));
		long.set(u8(i * 31), i64(i) * i64(4000000000));
		text.set('n' + i, i);
	}
	const doubles: f64[] = [], strings: string[] = [];
	console.log(ratios(ratio, doubles), doubles.join(','));
	console.log(wide(long, strings));
	order.length = 0;
	console.log(cleared(map, order), order.join(','), names(text, order), order.join(','));
	map.set(1, 3); map.set(2, 4);
	console.log(cleared(map, order), order.length);
	`, 0));

// Text and objects move to their slots in the same call as the numbers.
test('rows with text and objects take one call and give every owner back', { timeout: 720000 }, async t => {
	const source = `
	class Item { name: string; n: int; constructor(name: string, n: int) { this.name = name; this.n = n; } }
	function lengths(map: Map<string, int>) {
		let total: int = 0;
		for (const [key, value] of map) if (value > 2) total += key.length;
		return total;
	}
	function bump(map: Map<int, Item>) {
		let total: int = 0;
		for (const [key, item] of map) { item.n += key; total += item.n; item.n *= 2; total -= item.n & 3; }
		return total;
	}
	function pairs(map: Map<string, Item>, order: string[]) {
		for (const [key, item] of map) {
			order.push(key + ':' + item.name + item.n);
			if (item.n === 3) map.delete(key);
			if (item.n === 5) map.set('late', new Item(key, 50));
		}
		return map.size;
	}
	function last(set: Set<string>, stop: string) {
		let seen = '';
		for (const name of set) { seen += name; if (name === stop) return seen + '!' + name; }
		return seen;
	}
	function biggest(map: Map<string, Item>) {
		let best: Item | undefined = undefined;
		for (const item of map.values()) if (best === undefined || item.n > best.n) best = item;
		return best === undefined ? 'none' : best.name;
	}
	function count(map: Map<string, Item>) {
		let n: int = 0;
		for (const [key] of map) n += key.length;
		for (const [, item] of map) n += item.n;
		return n;
	}
	function cross(outer: Map<string, int>, inner: Map<string, int>) {
		let total: int = 0;
		for (const [a, x] of outer) for (const [b, y] of inner) { if (a === b) continue; total = total * 7 % 10007 + x * y; }
		return total;
	}
	function flags(map: Map<string, boolean>, order: string[]) {
		for (const [key, on] of map) { if (on) order.push(key); else map.set(key, true); }
		return order.length;
	}
	const numbers = new Map<string, int>(), items = new Map<int, Item>(), named = new Map<string, Item>();
	const names = new Set<string>(), flag = new Map<string, boolean>(), order: string[] = [];
	console.log(lengths(numbers), bump(items), pairs(named, order), last(names, 'z'), biggest(named), count(named));
	for (let i = 0; i < 9; i++) {
		numbers.set('key'.repeat(i % 3) + i, i);
		items.set(i * 3 - 4, new Item('item' + i, i));
		named.set('n' + i * i, new Item('name' + i, i));
		names.add('s' + i % 7);
		flag.set('f' + i, i % 3 === 0);
	}
	for (let pass = 0; pass < 3; pass++) {
		console.log(lengths(numbers), bump(items), cross(numbers, numbers), last(names, 's' + pass * 3));
		console.log(pairs(named, order), order.join(','), biggest(named), count(named));
		order.length = 0;
		console.log(flags(flag, order), order.join(','));
		order.length = 0;
	}
	names.clear();
	console.log(last(names, ''), items.size, named.size);
	`;
	// One step per loop. Every loop keeps its separate operations as well. The
	// program itself has another copy of two loops that run in each pass. It
	// calls the other functions, because it has no registers left for their loops.
	for (const [expandCalls, count] of [[false, 10], [true, 12]]) await compareTyped(t, { source, expandCalls, checkExpanded: false }, model(source), ir => {
		assert.equal(lent(ir).length, 0);
		assert.equal([...ir.matchAll(/call i32 @uvm_aot_cursor_row\(/g)].length, count);
	});
});

// The key has no reader, but its slot keeps it alive and charged in the body.
for (const [kind, source, logs] of [
	['text', `
	function fill(map: Map<string, int>, out: string[], text: string) {
		let total: int = 0;
		for (const [, value] of map) { total += value; for (let i = 0; i < 3920; i++) out.push(text); }
		return total;
	}
	const map = new Map<string, int>(), out: string[] = [];
	map.set('k'.repeat(60000), 1);
	console.log('ready');
	console.log(fill(map, out, 't'.repeat(1000)));
	`, ['ready']],
	['an object', `
	class Key { pad: string[] = []; }
	function purge(map: Map<Key, int>): int { map.clear(); return 5; }
	function walk(map: Map<Key, int>, out: string[], text: string) {
		let total: int = 0;
		for (const [, value] of map) { total += value; total += purge(map); for (let i = 0; i < 2500; i++) out.push(text); }
		return total;
	}
	const map = new Map<Key, int>(), out: string[] = [];
	function setup(map: Map<Key, int>) {
		const key = new Key();
		for (let i = 0; i < 40; i++) key.pad.push('p'.repeat(60000));
		map.set(key, 1);
	}
	setup(map);
	console.log('ready');
	console.log(walk(map, out, 't'.repeat(1000)));
	`, ['ready']],
]) test(`an unread key that holds ${kind} reaches the storage limit like the ordinary step`, { timeout: 720000 }, async t => {
	const oneStep = ir => assert.equal([...ir.matchAll(/call i32 @uvm_aot_cursor_row\(/g)].length, 1);
	await compareTyped(t, { source, expandCalls: false, checkExpanded: false }, logs, oneStep, 'managed value storage exceeds 4 MiB');
	// A function that contains the body of another one releases a dead key before the body of the loop needs the room.
	if (kind === 'an object') await compareTyped(t, source, [...logs, '6'], oneStep);
});

test('a row with text requests a collection before the body needs the room', { timeout: 360000 }, t => {
	const source = `
	class Node { next: Node | undefined = undefined; pad: string[] = []; }
	function setup(holders: Node[]) {
		const a = new Node(), b = new Node();
		a.next = b; b.next = a;
		for (let i = 0; i < 54; i++) a.pad.push('p'.repeat(60000));
		holders[0] = a;
	}
	function pairs(map: Map<string, int>, holders: Node[], spare: Node, list: f64[]) {
		let total: int = 0;
		for (const [key, value] of map) {
			if (value === 1) holders[0] = spare;
			else if (value === 2) { const copy = list.slice(); total += copy.length; }
			total += key.length;
		}
		return total;
	}
	function keys(set: Set<string>, holders: Node[], spare: Node, list: f64[]) {
		let total: int = 0, n: int = 0;
		for (const key of set) {
			n++;
			if (n === 1) holders[0] = spare;
			else if (n === 2) { const copy = list.slice(); total += copy.length; }
			total += key.length;
		}
		return total;
	}
	const spare = new Node(), holders: Node[] = [spare], list: f64[] = [];
	const map = new Map<string, int>(), set = new Set<string>();
	for (let i = 0; i < 16384; i++) list.push(i);
	map.set('first', 1); map.set('second', 2); map.set('third', 3);
	set.add('first'); set.add('second'); set.add('third');
	setup(holders);
	console.log(pairs(map, holders, spare, list));
	setup(holders);
	console.log(keys(set, holders, spare, list));
	`;
	return compareTyped(t, source, ['16400', '16400'], ir => {
		assert.equal([...ir.matchAll(/call i32 @uvm_aot_cursor_row\(/g)].length, 2);
	});
});

// The function exceeds the register limit unless disjoint values join.
test('a function with many traversals joins slots of one kind and keeps every result', { timeout: 300000 }, t => {
	const loops = Array.from({ length: 27 }, (_, i) => [
		`for (const [k, v] of a) t += k * ${i + 1} - v;`,
		`for (const [k, v] of b) { u += v; t ^= k; }`,
		`for (const v of c) if (v % ${i % 5 + 2} === 0) t += v; else t -= ${i};`,
		`for (let j: int = ${i % 4}; j < d.length; j++) t += d[j] >> ${i % 3};`,
		`for (const v of d) t += v & ${i};`,
		`for (const [k, v] of e) { t += k.length * v; w += k; w = w.slice(0, 9); }`,
	][i % 6]);
	const source = `
		function f(a: Map<int, int>, b: Map<int, f64>, c: Set<int>, d: int[], e: Map<string, int>): string {
			let t: int = 1, u: f64 = 0, w = '';
			d.push(6);
			${loops.join('\n\t\t\t')}
			return t + ' ' + u + ' ' + w;
		}
		const a = new Map<int, int>(), b = new Map<int, f64>(), c = new Set<int>(), d: int[] = [], e = new Map<string, int>();
		console.log(f(a, b, c, d, e));
		for (let i = 0; i < 9; i++) { a.set(i, i * i); b.set(i * 7, f64(i) / 4); c.add(i * 5 - 9); d.push(i * 11); e.set('n' + i * i, i); }
		console.log(f(a, b, c, d, e));
		a.delete(3); c.add(1000); b.set(2, 0.5);
		console.log(f(a, b, c, d, e));
	`;
	return compareTyped(t, source, model(source), ir => {
		// The first loops keep their own slots and forms. The unread length
		// that the push returns does not change how the others are compiled.
		assert.ok(lent(ir).length >= 3, lent(ir).join());
	});
});

// The board benchmark measures these two loops. The first one tests the
// exhausted flag in the slot that then receives the value.
test('the benchmark traverses its Map and its Set without an iterator', t => {
	const emitter = resolve(process.env.CARGO_TARGET_DIR ?? 'target', 'release', 'uvm-aot' + (process.platform === 'win32' ? '.exe' : ''));
	if (!existsSync(emitter)) {
		assert.notEqual(process.env.UVM_REQUIRE_LLVM, '1', `missing ${emitter}`);
		return t.skip('uvm-aot is not built');
	}
	const directory = mkdtempSync(join(tmpdir(), 'silicts-rows-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const input = join(directory, 'extended.uvm'), llvm = join(directory, 'extended.ll');
	writeFileSync(input, compileFile(join(root, 'examples/benchmark/extended.ts'), { target: 'ES3C28P' }));
	const result = spawnSync(emitter, [input, '--fixed-shape', '--emit-llvm', llvm], { encoding: 'utf8', windowsHide: true, timeout: 120000 });
	assert.ifError(result.error);
	assert.equal(result.status, 0, result.stderr);
	const loops = lent(readFileSync(llvm, 'utf8'));
	assert.equal(loops.length, 2, loops.join());
	assert.equal(new Set(loops).size, 1, loops.join());
});

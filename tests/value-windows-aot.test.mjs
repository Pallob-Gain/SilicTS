// SilicTS shared value windows. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { compareTyped } from './typed-executors.mjs';

const count = (ir, pattern) => [...ir.matchAll(pattern)].length;

// The fixtures keep every value exact in binary64, so Node is a third executor.
function model(source) {
	const logs = [];
	const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ESNext } });
	runInNewContext(outputText, {
		console: { log: (...values) => logs.push(values.join(' ')) }, Buffer,
		u8: value => value & 255, i8: value => value << 24 >> 24,
		u16: value => value & 65535, i16: value => value << 16 >> 16, u32: value => value >>> 0,
		i32: value => value | 0, f32: Math.fround, f64: value => value,
	});
	return logs;
}

const run = (t, source, inspect, trap, logs = model(source)) => compareTyped(t, source, logs, inspect, trap);

test('loops over several buffers and lists keep one window per value', { timeout: 600000 }, t => run(t, `
	function crc(data: Uint8Array, table: Uint32Array): u32 {
		let sum: u32 = 0xffffffff;
		for (let i = 0; i < data.length; i++) sum = (table[(sum ^ data[i]) & 255] ^ (sum >>> 8)) >>> 0;
		return (sum ^ 0xffffffff) >>> 0;
	}
	function gain(input: Int16Array, output: Int16Array, by: i32) {
		for (let i = 0; i < input.length; i++) {
			let v: i32 = input[i] * by >> 8;
			if (v > 32767) v = 32767;
			if (v < -32768) v = -32768;
			output[i] = i16(v);
		}
	}
	function mix(a: Float32Array, b: Float32Array, out: Float32Array, g: f32) {
		for (let i = 0; i < out.length; i++) out[i] = a[i] * g + b[i] * (1 - g);
	}
	function fir(input: Float32Array, taps: Float32Array, out: Float32Array) {
		for (let n = taps.length; n < input.length; n++) {
			let sum: f32 = 0;
			for (let k = 0; k < taps.length; k++) sum += taps[k] * input[n - k];
			out[n] = sum;
		}
	}
	function mask(data: Uint8Array, key: Uint8Array) {
		for (let i = 0; i < data.length; i++) data[i] = u8(data[i] ^ key[i & 3]);
	}
	function leds(out: Uint8Array, count: i32, r: i32, g: i32, b: i32) {
		for (let i = 0; i < count; i++) {
			out[i * 3] = u8(g);
			out[i * 3 + 1] = u8(r);
			out[i * 3 + 2] = u8(b);
		}
	}
	function multiply(a: Float32Array, b: Float32Array, c: Float32Array, n: i32) {
		for (let i = 0; i < n; i++)
			for (let j = 0; j < n; j++) {
				let sum: f32 = 0;
				for (let k = 0; k < n; k++) sum += a[i * n + k] * b[k * n + j];
				c[i * n + j] = sum;
			}
	}
	function clamp(out: Uint8ClampedArray, input: Int16Array) {
		for (let i = 0; i < out.length; i++) out[i] = input[i];
	}
	function samples(buf: Buffer): i32 {
		let peak: i32 = 0;
		for (let i = 0; i + 1 < buf.length; i += 2) {
			const v: i32 = buf.readInt16LE(i);
			if (v > peak) peak = v; else if (-v > peak) peak = -v;
		}
		return peak;
	}
	function tone(view: DataView, count: i32, step: i32, little: boolean) {
		let phase: i32 = 0;
		for (let i = 0; i < count; i++) {
			view.setInt16(i * 2, i16((phase & 2047) - 1024), true);
			phase += step;
		}
		// The byte order is not a literal here, so each write stays checked.
		for (let i = 0; i < count; i += 3) view.setInt16(i * 2, i16(i), little);
	}
	function stamp(out: Buffer, rows: i32, seed: i32) {
		for (let i = 0; i < rows; i++) {
			const at = i * 16;
			out.writeUInt8(u8(i & 255), at);
			out.writeInt8(i8(-(i & 127)), at + 1);
			out.writeUInt16LE(u16(seed * i & 65535), at + 2);
			out.writeInt32BE(seed - i * 100003, at + 4);
			out.writeFloatLE(f32(i) / 4, at + 8);
			out.writeUInt32LE(u32(i * 65537), at + 12);
		}
	}
	function records(view: DataView, rows: i32): i32 {
		let sum: i32 = 0;
		for (let row = 0; row < rows; row++) {
			const at = row * 8;
			const tag: i32 = view.getUint8(at), length: i32 = view.getUint16(at + 2, true);
			const value: i32 = view.getInt32(at + 4, false);
			sum = (sum * 31 + tag * length + value % 1000) % 1000003;
		}
		return sum;
	}
	function header(view: DataView, at: i32): i32 {
		const a: i32 = view.getUint16(at, true), b: i32 = view.getUint16(at + 2, false);
		const c: i32 = view.getInt32(at + 4, true), d: i32 = view.getUint8(at + 8), e: i32 = view.getInt8(at + 9);
		return (a + b + d + e + c % 1000) % 65521;
	}
	function dot(n: i32): i32 {
		const a: i32[] = [], b: i32[] = [], c: i32[] = [];
		for (let i = 0; i < n; i++) { a.push(i % 9); b.push(i % 5 - 2); c.push(0); }
		let sum: i32 = 0;
		for (let i = 0; i < n; i++) sum += a[i] * b[n - 1 - i];
		for (let i = 1; i < n; i++) { c[i] = a[i] + c[i - 1]; a[i] += b[i]; }
		for (let i = 0; i < n; i++) sum = (sum * 3 + c[i] - a[i]) % 10007;
		return sum;
	}
	const table = new Uint32Array(256);
	for (let i = 0; i < 256; i++) {
		let c: u32 = u32(i);
		for (let k = 0; k < 8; k++) c = ((c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1) >>> 0;
		table[i] = c;
	}
	function fill(count: i32): Float32Array {
		const out = new Float32Array(count);
		for (let i = 0; i < count; i++) out[i] = f32(i % 11);
		return out;
	}
	function bytesOf(n: i32) {
		const bytes = new Uint8Array(n), key = new Uint8Array(4);
		for (let i = 0; i < n; i++) bytes[i] = u8(i * 7 & 255);
		key[1] = 9; key[2] = 200;
		console.log(n, crc(bytes, table));
		mask(bytes, key);
		console.log(crc(bytes, table), crc(bytes.subarray(n >> 1), table));
		const words = new Int16Array(bytes.buffer, 0, n >> 1), louder = new Int16Array(n >> 1);
		gain(words, louder, 700);
		gain(louder, louder, 100);
		const small = new Uint8ClampedArray(n >> 1);
		clamp(small, louder);
		console.log(crc(new Uint8Array(louder.buffer), table), small.join('/'));
		console.log(samples(Buffer.from(louder.buffer)), records(new DataView(bytes.buffer), n >> 3));
		leds(bytes, n / 3 | 0, 1, 2, 3);
		console.log(crc(bytes, table), n < 16 ? -1 : header(new DataView(bytes.buffer), n - 10));
		tone(new DataView(bytes.buffer), n >> 1, 113, true);
		console.log(crc(bytes, table), crc(bytes.subarray(n >> 2), table));
		const text = Buffer.alloc(n * 2);
		stamp(text, n >> 3, 77);
		console.log(text.toString('hex'));
	}
	function floatsOf(n: i32) {
		const a = fill(n), b = new Float32Array(n), c = new Float32Array(n);
		for (let i = 0; i < n; i++) b[i] = f32(i % 7 - 3);
		mix(a, b, c, 0.25);
		fir(c, a.subarray(0, n >> 2), b);
		console.log(c.join('/'), b.join('/'));
		multiply(a, c, b, n < 49 ? n >> 3 : 7);
		let sum: f32 = 0;
		for (let i = 0; i < n; i++) sum += b[i];
		console.log(sum);
	}
	for (const n of [0, 1, 2, 7, 12, 13, 16, 31, 40, 300]) {
		bytesOf(n);
		floatsOf(n);
		console.log(dot(n));
	}
`, ir => {
	// Each function resolves a value once, whichever access comes first.
	assert.equal(count(ir, /^strip_start_\d+:/gm), 19);
	assert.equal(count(ir, /^byte_resolve_\d+:/gm), 49);
	assert.equal(count(ir, /call ptr @uvm_aot_byte_store_window\(/g), 7);
}));

test('windows close before the value or the list storage can change', { timeout: 1200000 }, async t => {
	const source = `
	function swap(a: Uint8Array, b: Uint8Array, n: i32): i32 {
		let data = a, sum: i32 = 0;
		for (let round = 0; round < 3; round++) {
			for (let i = 0; i < n; i++) sum = (sum * 3 + data[i] + data[n - 1 - i]) % 65521;
			data = round === 0 ? b : a;
		}
		return sum;
	}
	function toggle(a: Uint8Array, b: Uint8Array, n: i32): i32 {
		let data = a, sum: i32 = 0;
		for (let i = 0; i < n; i++) {
			sum = (sum * 3 + data[i] + a[i]) % 65521;
			if (i % 5 === 4) data = data === a ? b : a;
		}
		return sum;
	}
	function append(n: i32, extra: i32): i32 {
		const list: i32[] = [];
		for (let i = 0; i < n; i++) list.push(i);
		// The store runs past the end and moves the list that the reads use.
		for (let i = 0; i < n; i++) list[n + i - extra] = list[i] + list[n - 1 - i] * 2;
		let sum: i32 = 0;
		for (let i = 0; i < list.length; i++) sum = (sum * 7 + list[i]) % 65521;
		return sum * 1000 + list.length;
	}
	function pair(n: i32): i32 {
		const list: i32[] = [], other: i32[] = [];
		for (let i = 0; i < n; i++) { list.push(i); other.push(3); }
		let sum: i32 = 0;
		for (let i = 0; i < n; i++) {
			sum = (sum * 5 + list[i] + other[i]) % 65521;
			if (i === n >> 1) for (let k = 0; k < 40; k++) list.push(k);
			if (i % 7 === 6) { list.pop(); other.push(i); }
		}
		return sum * 1000 + list.length + other.length;
	}
	let calls: i32 = 0;
	let shared: Uint8Array | undefined = undefined;
	function poke(data: Uint8Array, at: i32): i32 {
		calls++;
		shared = undefined;
		data[at] = u8(data[at] + 1 & 255);
		return data[at];
	}
	function called(data: Uint8Array, n: i32): i32 {
		let sum: i32 = 0;
		for (let i = 0; i < n; i++) sum = (sum * 3 + data[i] + poke(data, n - 1 - i) + data[n - 1 - i]) % 65521;
		return sum;
	}
	function nested(data: Uint8Array, depth: i32): i32 {
		let sum: i32 = 0;
		for (let i = 0; i < data.length; i++) {
			sum += data[i];
			if (depth > 0 && i === 3) sum += nested(data.subarray(1, data.length - 1), depth - 1);
			sum = (sum + data[data.length - 1 - i] * depth) % 65521;
		}
		return sum;
	}
	function overlap(data: Uint8Array): i32 {
		const words = new Uint16Array(data.buffer, 0, data.length >> 1), tail = data.subarray(1);
		let sum: i32 = 0;
		for (let i = 0; i < words.length; i++) {
			words[i] = u8(i * 5 & 255);
			tail[i] = u8(tail[i] + data[i] & 255);
			sum = (sum * 3 + words[i] + data[i + 1]) % 65521;
		}
		return sum;
	}
	for (const n of [0, 1, 4, 13, 14, 26, 60, 200]) {
		const a = new Uint8Array(n), b = new Uint8Array(n);
		for (let i = 0; i < n; i++) { a[i] = u8(i & 255); b[i] = u8(255 - i); }
		shared = a;
		console.log(n, swap(a, b, n), toggle(a, b, n), append(n, 0), append(n, n >> 1), pair(n));
		console.log(called(a, n), calls, shared === undefined, nested(a, 2), overlap(a), a.join('/'));
	}
`;
	const windows = sites => ir => assert.equal(count(ir, /^byte_resolve_\d+:/gm), sites);
	// poke is a call that closes the windows of its caller. The program itself
	// contains its body, and then the stores to captured variables close them.
	await run(t, { source, expandCalls: false, checkExpanded: false }, windows(18), undefined, model(source));
	await run(t, source, windows(21));
});

test('list windows stay open across Map, Set and cell operations but not across a growth', { timeout: 600000 }, t => run(t, `
	function counted(n: i32, rounds: i32): i32 {
		const keys: i32[] = [];
		for (let i = 0; i < n; i++) keys.push((i * 7919) % 41 - 20);
		const seen = new Map<i32, i32>(), odd = new Set<i32>();
		let sum: i32 = 0;
		for (let round = 0; round < rounds; round++)
			for (let i = 0; i < keys.length; i++) {
				const key = keys[i];
				seen.set(key, (seen.get(key) ?? 0) + i);
				if (seen.size % 2 === 1) odd.add(keys[keys.length - 1 - i]); else odd.delete(key);
				sum = (sum * 3 + (seen.get(keys[i]) ?? -1) + odd.size) % 65521;
			}
		return sum * 1000 + seen.size;
	}
	// The table holds the list that the loop reads, and then lets go of it.
	// Such a list has general storage, which declines every window.
	function held(n: i32): i32 {
		const list: i32[] = [], other: i32[] = [9];
		for (let i = 0; i < n; i++) list.push(i * 7 - 3);
		const rows = new Map<i32, i32[]>();
		rows.set(1, list);
		let sum: i32 = 0;
		for (let i = 0; i < n; i++) {
			sum = (sum * 5 + list[i]) % 65521;
			rows.set(1, i % 2 === 0 ? other : list);
			if (i % 3 === 2) rows.delete(1);
			sum += list[n - 1 - i];
		}
		return sum * 10 + rows.size;
	}
	// A push through the table moves the list between two reads.
	function grown(n: i32): i32 {
		const list: i32[] = [];
		for (let i = 0; i < n; i++) list.push(i + 1);
		const rows = new Map<i32, i32[]>();
		rows.set(4, list);
		let sum: i32 = 0;
		for (let i = 0; i < list.length && i < 200; i++) {
			sum = (sum * 5 + list[i]) % 65521;
			const row = rows.get(4);
			if (row !== undefined && i % 2 === 0) row.push(sum);
			sum = (sum + list[list.length - 1]) % 65521;
		}
		return sum * 1000 + list.length;
	}
	function captured(n: i32): i32 {
		const list: i32[] = [];
		for (let i = 0; i < n; i++) list.push(i * 5 - n);
		let sum: i32 = 0;
		const add = (value: i32): void => { sum = (sum * 3 + value) % 65521; };
		for (let i = 0; i < list.length; i++) { sum = (sum + list[i]) % 65521; if (i % 4 === 3) add(list[i]); }
		return sum;
	}
	// The write of the last pass appends to the list that the lookups read.
	function appended(n: i32): i32 {
		const list: i32[] = [], seen = new Set<i32>();
		for (let i = 0; i < n; i++) list.push(i * 3);
		let sum: i32 = 0;
		for (let i = 0; i < n; i++) {
			seen.add(list[i]);
			list[i + 1] = list[i] + 2;
			if (seen.has(list[i + 1] - 2)) sum += list[i + 1];
		}
		return sum * 1000 + seen.size * 10 + list.length;
	}
	for (const n of [0, 1, 7, 8, 9, 33, 70])
		console.log(n, counted(n, 3), held(n), grown(n), captured(n), appended(n));
`, ir => {
	const windows = count(ir, /^byte_resolve_\d+:/gm);
	// Two of them belong to the loop of captured, which contains the body of add.
	assert.equal(windows, 12);
}));

test('the length of a list of records is kept until the list can change', { timeout: 600000 }, t => run(t, `
	interface Item { id: i32; name: string; on: boolean; next: Item[]; }
	const item = (id: i32, name: string): Item => ({ id, name, on: id % 2 === 0, next: [] });
	function total(items: Item[], name: string): i32 {
		let sum: i32 = 0;
		for (const p of items) if (p.on && p.name === name || p.name + '!' === 'odd!') sum += p.id;
		return sum;
	}
	function grow(items: Item[], other: Item[]): string {
		let text = '';
		for (const p of items) {
			text += p.name;
			if (p.id === 1) other.push(item(9, 'pushed through an alias'));
			if (p.id === 9) { items.splice(2); text += items.length; }
		}
		return text + items.length;
	}
	function rows(grid: Item[][]): i32 {
		let sum: i32 = 0;
		for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) {
			sum = sum * 3 + grid[i][j].id - grid[j][i].id;
			if (i === 1 && j === 1) grid[i] = [item(7, 'a'), item(8, 'b'), item(9, 'c')];
			if (i === 2 && j === 0) grid[2][1] = item(40, 'd');
		}
		return sum;
	}
	const items: Item[] = [];
	for (let i = 0; i < 40; i++) items.push(item(i, i % 3 === 0 ? 'a name with its own storage' : i % 3 === 1 ? 'odd' : ''));
	console.log(String(total(items, 'a name with its own storage')), String(total(items, '')), String(total([], 'odd')));
	const few = [item(1, 'one '), item(2, 'two '), item(3, 'three ')];
	console.log(grow(few, few), grow(items.slice(0, 3), []));
	const grid: Item[][] = [];
	for (let i = 0; i < 3; i++) { const row: Item[] = []; for (let j = 0; j < 3; j++) row.push(item(i * 3 + j, 'x')); grid.push(row); }
	console.log(String(rows(grid)));
	const nested = item(5, 'self');
	let chain: Item[] = [nested];
	nested.next = [item(6, 'inner')];
	for (let i = 0; i < 2; i++) { const head = chain[0]; console.log(head.name); chain = head.next; }
	const cut = [1, 2, 3, 4, 5], tail = cut.splice(-2), none = cut.splice(1, undefined), rest = cut.splice(0);
	console.log(tail.join(), String(none.length), rest.join(), String(cut.length));
`, ir => {
	// for (const p of items) in total: only a miss of the window asks again.
	const body = ir.slice(ir.indexOf('define'));
	const calls = count(body, /call i32 @uvm_aot_machine_length_scalar\(/g), windows = count(body, /%byte_limit_\d+ = load i32/g);
	assert.ok(windows >= 1 && calls >= 1, `${windows} windows, ${calls} calls`);
}));

test('optional elements and texts replace their register in place', { timeout: 600000 }, t => run(t, `
	type Cell = i32 | string | boolean | null | undefined;
	function known(list: (i32 | undefined)[]): i32 {
		let sum: i32 = 0;
		for (const x of list) sum += x === undefined ? 1000 : x;
		return sum;
	}
	function back(list: (i32 | undefined)[], from: i32): string {
		let text = '';
		for (let i = from; i > -9; i--) { const x = list.at(i); text += x === undefined ? '-' : String(x); }
		return text;
	}
	function kinds(list: Cell[]): string {
		let text = '';
		for (let i = 0; i < list.length + 2; i++) {
			const x = list.at(i);
			if (x === undefined) text += 'u';
			else if (x === null) text += 'n';
			else if (typeof x === 'string') text += x + x.length;
			else if (typeof x === 'boolean') text += x ? 't' : 'f';
			else text += x + 1;
		}
		return text;
	}
	function shrink(list: (i32 | undefined)[]): string {
		let text = '';
		for (const x of list) {
			text += x === undefined ? 'u' : String(x);
			if (x === 2) list.splice(3);
			if (x === 1) list.push(undefined, 9);
		}
		return text + list.length;
	}
	function lookup(words: string[], table: Map<string, i32>): i32 {
		let sum: i32 = 0;
		for (let r = 0; r < 3; r++) for (const word of words) { const copy = word; sum = sum * 3 + (table.get(copy) ?? 5) & 0xffff; }
		return sum;
	}
	function longest(words: string[]): string {
		let best = '', previous = '';
		for (const word of words) { if (word.length > best.length) best = word; else if (word === previous) best += '=' + word; previous = word; }
		return best + '|' + previous;
	}
	const list: (i32 | undefined)[] = [1, undefined, 3, -4, undefined, 6];
	console.log(String(known(list)), String(known([])), back(list, 8), back([], 1));
	console.log(kinds([7, 'inline', null, 'a text with its own record', undefined, true, 'x', '', false, 12, 'a text with its own record']));
	console.log(shrink([1, 2, 3, 4]), shrink([undefined, 2]), shrink([2, 1, 1, 1]));
	const words = ['a', 'bb', 'a name that needs a record', 'another name that needs one', '', 'bb', 'bb', 'a longer name that also needs a record', 'a'];
	const table = new Map<string, i32>();
	for (let i = 0; i < words.length; i += 2) table.set(words[i], i);
	console.log(String(lookup(words, table)), longest(words), longest(words.slice(4, 7)));
`, ir => {
	const body = ir.slice(ir.indexOf('define'));
	// The length of a list of optional values has a window as well.
	assert.ok(count(body, /%byte_limit_\d+ = load i32/g) >= 3);
	assert.equal(count(body, /call i32 @uvm_aot_seq_at\(/g), 0);
	assert.ok(count(body, /store i8 5, ptr %empty_\d+_slot/g) >= 2);
}));

test('byte offset writes share a window only for values of the stored kind', { timeout: 600000 }, t => run(t, `
	function put(view: DataView, a: Float32Array, n: i32) {
		for (let i = 0; i < n; i++) view.setFloat32(i * 4 + 1, a[i], false);
	}
	function wide(view: DataView, a: Float64Array, n: i32) {
		for (let i = 0; i < n; i++) view.setFloat64(i * 8, a[i], true);
	}
	function mixed(view: DataView, n: i32) {
		for (let i = 0; i < n; i++) view.setUint16(i * 2 + 1, u16(view.getUint16(i * 2, true) ^ i), true);
	}
	function converted(view: DataView, n: i32) {
		for (let i = 0; i < n; i++) {
			view.setUint8(i * 4, i * 77);
			view.setInt16(i * 4 + 1, 40000 - i * 9000, true);
			view.setInt8(i * 4 + 3, f32(i) / 2 - 9);
		}
	}
	function back(view: DataView): f32 {
		let sum: f32 = 0;
		for (let i = 0; i < 40; i++) {
			const v = view.getFloat32(i * 4 + 1, false);
			if (v === v) sum += v; else sum += 1000;
		}
		return sum;
	}
	const floats = new Float32Array(40), doubles = new Float64Array(40);
	const buffer = new ArrayBuffer(400), view = new DataView(buffer, 3, 330);
	for (let i = 0; i < 40; i++) { floats[i] = f32(i) / 2; doubles[i] = f64(i) / 4; }
	floats[7] = f32(NaN);
	floats[31] = f32(NaN);
	doubles[9] = -0.0;
	put(view, floats, 40);
	console.log(back(view), view.getFloat32(29, false), view.getFloat32(33, false));
	mixed(view, 160);
	console.log(new Uint8Array(buffer).join('/'));
	wide(view, doubles, 40);
	console.log(new Uint8Array(buffer).join('/'), 1 / view.getFloat64(72, true));
	converted(view, 80);
	console.log(new Uint8Array(buffer).join('/'));
`, ir => {
	assert.equal(count(ir, /call ptr @uvm_aot_byte_store_window\(/g), 6);
	assert.match(ir, /fcmp ord float %write_in_\d+, 0\.0/);
}));

// In range, so Node's wrapping model converts to the same values.
test('a read of a field or element opens the window of the view that it stores', { timeout: 600000 }, t => run(t, `
	class Track {
		readonly name: string;
		seen: Int32Array;
		constructor(name: string, size: i32) { this.name = name; this.seen = new Int32Array(size); }
		mark(n: i32) { this.seen[n & 7] = this.seen[n & 7] + n; }
		swap(other: Track) { const mine = this.seen; this.seen = other.seen; other.seen = mine; }
	}
	interface Frame { id: i32; bytes: Uint8Array; gains: Float32Array }
	function fill(tracks: Track[], n: i32): i32 {
		let sum: i32 = 0;
		for (let i = 0; i < n; i++) {
			const t = tracks[i % tracks.length];
			t.seen[i & 7] = i;
			sum += t.seen[(i + 1) & 7];
			if (i % 5 === 0) t.swap(tracks[(i + 1) % tracks.length]);
		}
		return sum;
	}
	function paint(frames: Frame[], n: i32): f64 {
		let sum: f64 = 0;
		for (let i = 0; i < n; i++) {
			const f = frames[i % frames.length];
			for (let k = 0; k < f.bytes.length; k++) { f.bytes[k] = i * 40 + k & 255; sum += f.bytes[k]; }
			for (let k = 0; k < f.gains.length; k++) sum += f.gains[k] * f.id;
		}
		return sum;
	}
	function clip(frames: { pixels: Uint8ClampedArray }[], n: i32): i32 {
		let sum: i32 = 0;
		for (let i = 0; i < n; i++) { const f = frames[i % frames.length]; f.pixels[i % f.pixels.length] = i * 60 - 100; sum += f.pixels[0]; }
		return sum;
	}
	function planes(rows: Float64Array[], n: i32): f64 {
		let sum: f64 = 0;
		for (let i = 0; i < n; i++) for (let r = 0; r < rows.length; r++) {
			if (rows[r].length > i) { rows[r][i] = rows[r][i] + r * 0.5; sum += rows[r][i]; }
		}
		return sum;
	}
	function packets(list: Buffer[]): i32 {
		let sum: i32 = 0;
		for (const packet of list) for (let i = 0; i < packet.length; i++) { sum = (sum * 31 + packet[i]) % 65521; packet[i] = packet[i] ^ 85; }
		return sum;
	}
	const tracks = [new Track('a', 8), new Track('b', 8), new Track('c', 16)];
	for (let round = 0; round < 3; round++) console.log(fill(tracks, 40 + round));
	for (const t of tracks) { t.mark(11); console.log(t.name, t.seen.length, t.seen[3], t.seen[0]); }
	const shared = new Uint8Array([1, 2, 3, 4]);
	const frames: Frame[] = [{ id: 1, bytes: new Uint8Array(5), gains: new Float32Array([0.5, 1.5]) },
		{ id: 2, bytes: new Uint8Array(3), gains: new Float32Array(0) },
		{ id: 3, bytes: shared, gains: new Float32Array([2]) }, { id: 4, bytes: shared.subarray(1, 3), gains: new Float32Array([4]) }];
	console.log(paint(frames, 23), shared[1], frames[1].bytes[2]);
	console.log(clip([{ pixels: new Uint8ClampedArray(2) }, { pixels: new Uint8ClampedArray(3) }], 9));
	console.log(planes([new Float64Array(3), new Float64Array(0), new Float64Array(6)], 6));
	const packetsOf = [Buffer.from([1, 2, 3]), Buffer.from([]), Buffer.from('text')];
	console.log(packets(packetsOf), packets(packetsOf), packetsOf[2][0]);`, ir => {
	const VIEW = 1 << 30, WRITE = 1 << 8;
	const opened = (read, want) => count(ir, new RegExp(`call i32 @uvm_aot_${read}_get_open\\([^\\n]*, i32 ${want}, ptr %element\\)`, 'g'));
	assert.ok(opened('field', VIEW | WRITE | 5) >= 2, 'an Int32Array that is read and written');
	assert.ok(opened('field', VIEW | WRITE | 2) >= 1, 'a clamped view that is written');
	assert.ok(opened('field', VIEW | 9) >= 1, 'a Float32Array that is only read');
	assert.ok(opened('seq', VIEW | WRITE | 8) >= 1, 'a row of Float64Array values');
	assert.ok(opened('seq', VIEW | WRITE | 10) >= 1, 'a Buffer in a list');
}));

test('an index past the end of an opened view stops at its own access', { timeout: 600000 }, t => run(t, `
	interface Row { cells: Int32Array }
	const rows: Row[] = [{ cells: new Int32Array(4) }, { cells: new Int32Array(3) }];
	let sum: i32 = 0;
	for (let i = 0; i < 4; i++) for (const row of rows) { console.log(i); sum += row.cells[i]; row.cells[i] = i; }
	console.log(sum);`, ir => assert.match(ir, /call i32 @uvm_aot_field_get_open\(/), 'panic: index 3 outside sequence of length 3',
	['0', '0', '1', '1', '2', '2', '3', '3']));

test('a load of a buffer that changes only sometimes is repeated only then', { timeout: 600000 }, t => run(t, `
	function blend(k: i32): i32 {
		let front = new Int32Array(16), back = new Int32Array(16), sum: i32 = 0;
		const swap = (): void => { const other = front; front = back; back = other; };
		for (let round: i32 = 0; round < 4; round++) {
			for (let i: i32 = 0; i < k; i++) { front[i & 15] = i + sum % 1000; sum += back[i & 7]; }
			swap();
		}
		for (let i: i32 = 0; i < k; i++) {
			front[i & 15] = i;
			if (i % 7 === 3) swap();
			sum += front[(i + 1) & 15] - back[i & 3];
		}
		return sum;
	}
	let page = new Uint8Array(4), used: i32 = 0;
	function put(value: u8): void {
		if (used === page.length) { const next = new Uint8Array(page.length * 2); next.set(page); page = next; }
		page[used++] = value;
	}
	function checksum(k: i32): i32 {
		let sum: i32 = 0;
		for (let i: i32 = 0; i < k; i++) { put(i * 7 & 255); sum = (sum * 31 + page[used >> 1] + page[i % page.length]) % 65521; }
		return sum;
	}
	class Node { cells: Int32Array; next: Node | null = null; constructor(size: i32) { this.cells = new Int32Array(size); } }
	class Chain {
		head: Node = new Node(4);
		moved: i32 = 0;
		turn(k: i32): i32 {
			let sum: i32 = 0;
			for (let i: i32 = 0; i < k; i++) {
				this.head.cells[i & 3] = i;
				sum += this.head.cells[(i + 3) & 3];
				if (i % 5 === 4) { const next = new Node(4 + i % 2); next.next = this.head; this.head = next; this.moved++; }
			}
			return sum;
		}
	}
	function rows(table: Int32Array[], k: i32): i32 {
		let sum: i32 = 0;
		for (let i: i32 = 0; i < k; i++) {
			table[1][i & 3] = i;
			sum += table[1][(i + 1) & 3] * 3 + table[0][i & 3];
			if (i % 6 === 5) { const first = table[0]; table[0] = table[1]; table[1] = first; }
			if (i === 20) table.unshift(new Int32Array([9, 8, 7, 6]));
		}
		return sum;
	}
	async function turn(): Promise<void> {}
	async function waits(k: i32): Promise<i32> {
		let buffer = new Int32Array(8), sum: i32 = 0;
		const renew = async (): Promise<void> => { await turn(); buffer = new Int32Array([5, 5, 5, 5, 5, 5, 5, 5]); };
		for (let i: i32 = 0; i < k; i++) {
			try {
				buffer[i & 7] = i;
				if (i % 9 === 8) { const done = renew(); buffer[2] += 100; await done; }
				if (i % 11 === 10) throw new Error('late');
				sum += buffer[(i + 2) & 7];
			} catch (error) { sum -= buffer[0]; await renew(); }
		}
		return sum;
	}
	console.log(blend(50), checksum(40), used, page.length);
	const chain = new Chain();
	console.log(chain.turn(33), chain.moved, chain.head.cells.length);
	console.log(rows([new Int32Array([1, 2, 3, 4]), new Int32Array(4)], 40));
	waits(40).then(sum => console.log(sum));`, ir => {
	// The load that a flag guards calls the helper only behind the test of the flag.
	for (const helper of ['cell_get', 'field_get', 'seq_get'])
		assert.match(ir, new RegExp(`br i1 %already_(\\d+), label %pc_\\d+, label %stage_\\1[^\\n]*\\nstage_\\1:\\n(?:(?!pc_|br ).*\\n)*?[^\\n]*@uvm_aot_${helper}`), helper);
}));

test('a variable without a value stops at its first use in a loop', { timeout: 600000 }, t => run(t, `
	function fill(k: i32): void { for (let i: i32 = 0; i < k; i++) { console.log(i); late[i] = i; console.log(late[i]); } }
	const jobs = new Map<string, () => void>([['fill', () => fill(2)]]);
	const start = (name: string): void => { const job = jobs.get(name); if (job) job(); };
	start('none');
	start('fill');
	let late = new Int32Array(4);
	console.log(late[0]);`, () => {}, 'Cannot access lexical variable before initialization', ['0']));

test('a field or a narrow integer selects an element without a call', { timeout: 600000 }, t => run(t, `
	class Cursor { at: i32 = 0; step: i32 = 3; near: u8 = 0; }
	function walk(a: Int32Array, c: Cursor, k: i32): i32 {
		let sum: i32 = 0;
		for (let i: i32 = 0; i < k; i++) {
			c.at = (c.at + c.step) & 15;
			a[c.at] = i;
			c.near = c.at >> 1;
			sum += a[c.near];
			if (i % 10 === 9) { c.step += 2; c.at = 1; sum += a[c.at]; }
		}
		return sum;
	}
	function narrow(a: Int32Array, bytes: Uint8Array, signed: Int8Array, words: Uint16Array, halves: Int16Array): i32 {
		let sum: i32 = 0;
		for (let i: i32 = 0; i < bytes.length; i++) {
			const b: u8 = bytes[i], s: i8 = signed[i], w: u16 = words[i], h: i16 = halves[i];
			a[b] = i; a[s] += 2; a[w] += 3; a[h] += 5;
			sum += a[b] * 7 + a[s] - a[w] * 3 + a[h];
		}
		return sum;
	}
	function pick(rows: Int32Array[], order: Uint8Array, k: i32): i32 {
		let sum: i32 = 0;
		for (let i: i32 = 0; i < k; i++) { const r: u8 = order[i & 3]; rows[r][i & 1] = i; sum += rows[r][0]; }
		return sum;
	}
	const cursor = new Cursor();
	console.log(walk(new Int32Array(16), cursor, 55), cursor.at, cursor.near, cursor.step);
	const cells = new Int32Array(300), order = new Uint8Array([200, 7, 255, 0, 128]);
	console.log(narrow(cells, order, new Int8Array([0, 127, 5, 7, 1]), new Uint16Array([299, 256, 0, 7, 40]), new Int16Array([1, 2, 299, 0, 7])));
	console.log(cells.join('/'));
	console.log(pick([new Int32Array(2), new Int32Array(2), new Int32Array(3)], new Uint8Array([2, 0, 1, 0]), 21));`, ir => {
	for (const extend of ['zext i8', 'sext i8', 'zext i16', 'sext i16']) assert.match(ir, new RegExp(`%byte_index_\\d+ = ${extend} %byte_index_narrow_`), extend);
	assert.match(ir, /%element_at_\d+ = zext i8 /);
}));

test('a negative narrow index stops at its own access', { timeout: 600000 }, t => run(t, `
	const cells = new Int32Array(200), at = new Int16Array([5, 100, -200, 3]);
	let sum: i32 = 0;
	for (let i: i32 = 0; i < at.length; i++) { const n: i16 = at[i]; console.log(i); sum += cells[n] + i; }
	console.log(sum);`, ir => assert.match(ir, /sext i16/), 'panic: index -200 outside sequence of length 200', ['0', '1', '2']));

test('a call that leaves every list alone keeps the windows of its caller', { timeout: 600000 }, t => run(t, `
	let calls: i32 = 0;
	function fib(n: i32): i32 { calls++; return n < 2 ? n : fib(n - 1) + fib(n - 2); }
	function even(n: i32): boolean { return n === 0 ? true : odd(n - 1); }
	function odd(n: i32): boolean { return n === 0 ? false : even(n - 1); }
	function grow(list: i32[], n: i32): i32 { if (n > 0) grow(list, n - 1); if (list.length < 30) list.push(n); return list.length; }
	function tell(n: i32, say: (n: i32) => void): i32 { say(n); return n; }
	class Gauge {
		total: i32 = 0;
		seen: i32[] = [0, 0, 0, 0];
		other: i32[] = [9, 9, 9, 9];
		bump(n: i32): i32 { if (n > 0) this.bump(n - 1); this.total += n; return this.total; }
		turn(): void { const mine = this.seen; this.seen = this.other; this.other = mine; }
	}
	function quiet(k: i32): i32 {
		const list: i32[] = [0, 0, 0, 0];
		let sum: i32 = 0;
		for (let i: i32 = 0; i < k; i++) { list[i & 3] = fib(i & 7); sum += list[(i + 1) & 3]; if (even(i & 7)) sum++; }
		return sum;
	}
	function aliased(k: i32): i32 {
		const list: i32[] = [1, 2, 3, 4], other = list;
		let sum: i32 = 0;
		for (let i: i32 = 0; i < k; i++) { list[i & 3] = i; sum += grow(other, i & 3); sum += list[list.length - 1]; }
		return sum;
	}
	function called(k: i32): i32 {
		let list: i32[] = [1, 2, 3, 4], sum: i32 = 0;
		const add = (n: i32): void => { if (n % 3 === 0) list.push(n); else if (n % 7 === 0) list = [n, n, n, n]; };
		for (let i: i32 = 0; i < k; i++) { list[i & 3] = i; sum += tell(i, add); sum += list[list.length - 1] + list[(i + 1) & 3]; }
		return sum;
	}
	function gauge(g: Gauge, k: i32): i32 {
		let sum: i32 = 0;
		for (let i: i32 = 0; i < k; i++) {
			g.seen[i & 3] = i;
			sum += g.bump(i & 3) + g.seen[(i + 1) & 3] + g.total;
			if (i % 5 === 4) g.turn();
		}
		return sum;
	}
	console.log(quiet(50), calls, aliased(40), called(40));
	const g = new Gauge();
	console.log(gauge(g, 60), g.total, g.seen.join(), g.other.join());`, ir => {
	// Identify callers by their list stores. The recursive numeric helpers
	// in quiet use direct calls, so looking for open_call loses that loop.
	const bodies = ir.split(/^define /m).slice(1).filter(body => body.includes('@uvm_aot_seq_set('));
	const keeps = body => /^byte_load_\d+:/m.test(body);
	const bare = body => /@uvm_aot_fn_\d+_bare\(/.test(body);
	const framed = body => body.includes('@uvm_aot_open_call(');
	assert.equal(bodies.length, 4);
	assert.equal(bodies.filter(keeps).length, 2);
	assert.ok(bodies.some(body => bare(body) && keeps(body)), 'quiet keeps its window across direct recursion');
	assert.ok(bodies.some(body => framed(body) && keeps(body)), 'gauge keeps its window across bump');
	assert.ok(bodies.some(body => framed(body) && !keeps(body)), 'grow can resize the aliased list');
	assert.ok(bodies.some(body => !framed(body) && !bare(body) && !keeps(body)), 'the expanded callback can replace its list');
}));

test('checked conversions in range stay native and any other value traps in place', { timeout: 600000 }, async t => {
	const source = last => `
		function narrow(input: Int32Array, out: Uint8Array): i32 {
			let sum: i32 = 0;
			for (let i = 0; i < input.length; i++) {
				const v = u8(input[i]);
				out[i] = v;
				sum += v;
			}
			return sum;
		}
		function whole(input: Float32Array, out: Int16Array): i32 {
			let sum: i32 = 0;
			for (let i = 0; i < input.length; i++) out[i] = i16(input[i]);
			for (let i = 0; i < out.length; i++) sum += out[i];
			return sum;
		}
		function cut(input: Float64Array): i32 {
			let sum: i32 = 0;
			for (let i = 0; i < input.length; i++) sum += i32.trunc(input[i]);
			return sum;
		}
		function signs(n: i32): u32 {
			let sum: u32 = 0;
			for (let i = 0; i < n; i++) sum = (sum + u32(i) * 65537) >>> 0;
			return sum;
		}
		const n = 90, words = new Int32Array(n), singles = new Float32Array(n), doubles = new Float64Array(n);
		for (let i = 0; i < n; i++) {
			words[i] = i * 2 + 77;
			singles[i] = f32(i * 731 - 32768);
			doubles[i] = f64(i * 7 - 300) / 4;
		}
		words[3] = 0; words[4] = 255;
		singles[5] = -0.0; singles[6] = 32767; singles[7] = -32768;
		const bytes = new Uint8Array(n), halves = new Int16Array(n);
		console.log(narrow(words, bytes), whole(singles, halves), cut(doubles), signs(n));
		console.log(bytes.join('/'), halves.join('/'));
		// The range test declines the first value, which still converts.
		console.log(cut(new Float64Array([-2147483648.5])), cut(new Float64Array([2147483647.75])));
		${last}`;
	const expected = [String([...Array(90)].reduce((sum, _, i) => sum + (i === 3 ? 0 : i === 4 ? 255 : i * 2 + 77), 0))];
	const logs = model(source('').replaceAll('i32.trunc', 'Math.trunc'));
	assert.ok(logs[0].startsWith(expected[0] + ' '));
	const inspect = ir => {
		assert.equal(count(ir, /^strip_start_\d+:/gm), 6);
		assert.match(ir, /icmp sle i32 %left_\d+, 255/);
	};
	await run(t, source(''), inspect, undefined, logs);
	for (const [change, trap] of [
		['words[61] = 256; narrow(words, bytes);', 'primitive integer conversion is out of range'],
		['singles[63] = 32768; whole(singles, halves);', 'primitive integer conversion is out of range'],
		['singles[64] = 0.5; whole(singles, halves);', 'primitive integer conversion requires a finite integral value'],
		['doubles[65] = NaN; cut(doubles);', 'cannot truncate a non-finite value'],
	]) await run(t, source(change), inspect, trap, logs);
});

test('the last offset, its successor and negative indices reach the checked operation', { timeout: 600000 }, async t => {
	const source = last => `
		function walk(view: DataView, data: Uint8Array, n: i32): i32 {
			let sum: i32 = 0;
			for (let i = 0; i < n; i++) sum += view.getInt32(i, true) + view.getUint16(i, false) + data[i];
			return sum;
		}
		function down(data: Uint8Array, from: i32, n: i32): i32 {
			let sum: i32 = 0;
			for (let i = from; i > from - n; i--) sum += data[i];
			return sum;
		}
		const data = new Uint8Array(64);
		for (let i = 0; i < 64; i++) data[i] = u8(i % 3);
		const view = new DataView(data.buffer, 1, 60);
		console.log(walk(view, data, 57), down(data, 40, 41));
		console.log(${last});`;
	const inspect = ir => {
		assert.ok(count(ir, /^strip_start_\d+:/gm) >= 1);
		assert.match(ir, /%offset_bound_\d+_3 = sub i32 %window_len_\d+, 3/);
	};
	const log = String(model(source('0'))[0]);
	await run(t, source('walk(view, data, 58)'), inspect, 'numeric buffer offset is out of bounds', [log]);
	await run(t, source('walk(view, data.subarray(0, 20), 57)'), inspect, 'panic: index 20 outside sequence of length 20', [log]);
	await run(t, source('down(data, 40, 42)'), inspect, 'panic: index -1 outside sequence of length 64', [log]);
});

test('joined conditions and empty values are copied in the frame', { timeout: 600000 }, t => run(t, `
	class Limits {
		low: i32; high: i32;
		constructor(low: i32, high: i32) {
			if (!Number.isFinite(low) || low < 1 || low > 100) throw new Error('low');
			if (!Number.isFinite(high) || high < low || high > 1000 && high !== 5000) throw new Error('high');
			this.low = low; this.high = high;
		}
		holds(value: i32): boolean {
			const inside = Number.isFinite(value) && value >= this.low && value <= this.high;
			return inside || value === -1;
		}
	}
	class Wide extends Limits { constructor() { super(1, 5000); } }
	// The filter compares elements of a view whose kind is not proven.
	function above(): i32 {
		const selected = (value: u8) => value > 5;
		return new Uint8Array([255, 1, 2, 9]).subarray(1, 4).filter(selected).length;
	}
	console.log(above());
	function attempt(low: i32, high: i32): string {
		try { const limits = new Limits(low, high); return [0, -1, 7, 1000].map(value => limits.holds(value) ? 'y' : 'n').join(''); }
		catch (error) { return error.message; }
	}
	console.log(attempt(1, 10), attempt(0, 10), attempt(101, 200), attempt(5, 4), attempt(5, 1001), attempt(5, 5000));
	async function later(values: i32[]): Promise<string> {
		let text = '';
		for (const value of values) {
			const ready = !Number.isFinite(value) || value > 2 || await Promise.resolve(value === 1);
			text += ready ? 'r' : 'w';
		}
		return text + String(new Wide().holds(4999));
	}
	later([0, 1, 2, 3]).then(text => console.log(text));
`, ir => {
	const fast = ir.replace(/^define[^\n]*_strict\([\s\S]*?\n}/gm, '');
	assert.ok(count(fast, /%copy_\d+_to = /g) >= 1, 'a scalar moves between two slots');
	assert.ok(count(fast, /%flag_\d+ = /g) >= 1, 'a branch reads its Boolean from the frame');
	assert.ok(count(fast, /%result_\d+_byte = /g) >= 4, 'a condition takes the result of a call');
}));

test('native code reads the exact result of a runtime call from its register', { timeout: 600000 }, t => run(t, `
	function total(text: string): f64 {
		let sum: f64 = 0;
		for (const part of text.split(',')) sum += parseInt(part);
		return sum;
	}
	function parsed(text: string): f64 { return parseFloat(text) / 2 + Number(text); }
	function absent(seen: Map<string, i32>, names: string[]): i32 {
		let missing: i32 = 0;
		for (const name of names) if (!seen.has(name)) missing += 1;
		return missing;
	}
	function places(text: string, parts: string[]): i32 {
		let place: i32 = 0;
		for (const part of parts) place += text.indexOf(part) + text.indexOf(part, 1) * 100;
		return place;
	}
	// The register of a result can be written again, also in a handler.
	function first(text: string, again: boolean): f64 {
		let value: f64 = parseInt(text);
		if (again) value = value * 3;
		try { if (value > 20) throw new Error('high'); value = value + parseInt(text, 16); }
		catch { value = -parseInt(text); }
		return value + 1;
	}
	console.log(total('1,20,300'), total('7'), total('1,x,2'), total(''));
	console.log(parsed('2.5'), parsed('-0'), parsed('no'));
	const seen = new Map<string, i32>([['a', 1], ['c', 3]]);
	console.log(absent(seen, ['a', 'b', 'c', 'd']), places('banana', ['an', 'x', 'a']));
	console.log(first('7', false), first('7', true), first('11', false));
	async function later(texts: string[]): Promise<f64> {
		let sum: f64 = 0;
		for (const text of texts) { sum += parseInt(text); await Promise.resolve(); sum += parseInt(text, 2); }
		return sum;
	}
	later(['10', '11']).then(sum => console.log(sum));
`, ir => {
	const fast = ir.replace(/^define[^\n]*_strict\([\s\S]*?\n}/gm, '');
	assert.ok(count(fast, /%result_\d+_raw = load i64/g) >= 5, 'a number comes from the register');
	assert.equal(count(fast, /call [^\n]*@uvm_aot_primitive_scalar\(/g), 0, 'no addition needs the runtime');
}));

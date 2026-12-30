// SilicTS strip-mined native loops. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { nativeFunctions } from './native-ir.mjs';
import { compareCountdown, compareTyped } from './typed-executors.mjs';

// A strip runs from the gate to the final charge. It may never poll or
// require an exact position. Check any borrowed-layout probes separately.
function strips(ir, checkBorrow) {
	const found = [];
	for (const [, name, body] of ir.matchAll(/^define [^@]*@(\w+)\([^\n]*\{\n([^]*?)^\}/gm)) {
		for (const [text, head] of body.matchAll(/^strip_start_(\d+):\n[^]*?^strip_done_\1:/gm)) {
			const calls = checkBorrow && text.includes('@uvm_aot_slot_view(') ? checkBorrow(text) : text;
			assert.doesNotMatch(calls, /%position|%exit|\bret\b|@uvm_aot_(?!scalar_kernel_)/, name + ' at ' + head);
			found.push(name + ':' + head);
		}
	}
	return found;
}

// Node is a third executor. Only counters wrap in the fixtures.
function model(source) {
	const logs = [];
	const { outputText } = ts.transpileModule(source.replace('i += step)', 'i = i + step | 0)'),
		{ compilerOptions: { target: ts.ScriptTarget.ESNext } });
	runInNewContext(outputText, {
		console: { log: (...values) => logs.push(values.join(' ')) }, u8: value => value & 255, i16: value => value << 16 >> 16, f32: Math.fround, f64: Number,
	});
	return logs;
}

// Each loop is counted once, in the function that contains it.
function run(t, source, count, trap, logs = model(source)) {
	return compareTyped(t, { source, expandCalls: false }, logs, ir => {
		const found = strips(ir);
		assert.equal(found.length, count, found.join());
	}, trap, async app => {
		const ir = await compareCountdown(app, logs, trap);
		assert.equal(strips(ir).length, count);
		if (count) assert.match(ir, /%strip_room_\d+ = sub i32 %strip_pending_\d+, \d+/);
	});
}

const lengths = 'const lengths: i32[] = [0, 1, 2, 3, 12, 13, 14, 15, 16, 17, 27, 28, 40, 130];';

// `join` keeps the source lists ordinary arrays. The inline callback of
// `map` is one of the strips with either storage, and so are both loops that
// fill the module arrays.
for (const [storage, use] of [['compact', ''], ['ordinary', 'if (n < 0) console.log(list.join());']])
test(`counted ${storage} list, byte and offset walks run in strips at every length`, { timeout: 600000 }, t => run(t, `
	function fill(list: i32[], n: i32) {
		for (let i = 0; i < n; i++) list.push(i * 7 % 101);
	}
	function sum(list: i32[], n: i32) {
		let total: i32 = 0;
		for (let i = 0; i < n; i++) total += list[i];
		return total;
	}
	function down(list: i32[], n: i32) {
		let total: i32 = 0;
		for (let i = n - 1; i >= 0; i--) total = (total * 3 + list[i]) % 1009;
		return total;
	}
	function stride(list: i32[], from: i32, n: i32, step: i32) {
		let total: i32 = 0;
		for (let i = from; i < n; i += step) total += list[i];
		return total;
	}
	function change(list: i32[], n: i32) {
		for (let i = 0; i < n; i++) list[i] = i;
	}
	function twice(list: i32[]) {
		return list.map(value => value * 2 + 1);
	}
	function find(list: i32[], n: i32, at: i32) {
		for (let i = 0; i < n; i++) if (i === at) return list[i];
		return -1;
	}
	${lengths}
	for (const n of lengths) {
		const list: i32[] = [];
		fill(list, n);
		${use}
		const before = sum(list, n), mapped = twice(list);
		console.log(n, before, down(list, n), stride(list, 0, n, 3), stride(list, 5, n, 70000), sum(mapped, n), find(list, n, 5));
		change(list, n);
		console.log(sum(list, n), find(list, n, 129), find(list, n, 130));
	}
	function bytes(data: Uint8Array, n: i32) {
		let total: i32 = 0;
		for (let i = 0; i < n; i++) total += data[i];
		return total;
	}
	function words(data: Int16Array, n: i32) {
		let total: i32 = 0;
		for (let i = 0; i < n; i++) total += data[i];
		return total;
	}
	function halves(data: Float32Array, n: i32) {
		let total: f32 = 0;
		for (let i = 0; i < n; i++) total += data[i] * 0.5;
		return total;
	}
	function pcm(view: DataView, from: i32, count: i32, stride: i32, little: boolean) {
		let total: i32 = 0;
		for (let i = 0; i < count; i += stride) total += view.getInt16(from + i * 2, little);
		return total;
	}
	function invert(data: Uint8Array, n: i32) {
		for (let i = 0; i < n; i++) data[i] = u8(255 - data[i]);
	}
	function ramp(data: Int32Array, n: i32) {
		for (let i = 0; i < n; i++) data[i] = i * 3;
	}
	const data = new Uint8Array(400);
	for (let i = 0; i < 400; i++) data[i] = u8(i * 37 % 251);
	const wide = new Int32Array(data.buffer, 0, 100);
	const word = new Int16Array(data.buffer, 0, 200);
	const float = new Float32Array(130);
	for (let i = 0; i < 130; i++) float[i] = f32(i - 65);
	const view = new DataView(data.buffer, 0, 400);
	const odd = new DataView(data.buffer, 1, 399);
	for (const n of lengths) {
		console.log(n, bytes(data, n), words(word, n), halves(float, n));
		console.log(pcm(view, 0, n, 1, true), pcm(view, 4, n, 2, true), pcm(view, 4, n, 3, false), pcm(odd, 3, n, 1, true));
		invert(data, n);
		console.log(bytes(data, 100), words(word, 200));
	}
	ramp(wide, 100);
	console.log(bytes(data, 100), words(word, 200));
`, 14));

test('exits, wraps and leased fields leave a strip at the exact iteration and charge', { timeout: 600000 }, t => run(t, `
	function clamp(value: i32): i32 {
		if (value < 60) return 60;
		if (value > 180) return 180;
		return value;
	}
	function blanks(data: Uint8Array, from: i32, n: i32) {
		let i = from;
		while (i < n && data[i] === 32) i++;
		return i;
	}
	function first(data: Uint8Array, n: i32, value: i32) {
		let sum: i32 = 0, at: i32 = -1;
		for (let i = 0; i < n; i++) {
			if (data[i] === value) { at = i; break; }
			sum += i;
		}
		return sum * 1000 + at;
	}
	function last(data: Uint8Array, n: i32, value: i32) {
		for (let i = n - 1; i >= 0; i -= 2) if (data[i] === value) return i;
		return -1;
	}
	function level(data: Uint8Array, n: i32) {
		let low: i32 = 0, high: i32 = 0, sum: i32 = 0;
		for (let i = 0; i < n; i++) {
			const value: i32 = data[i];
			if (value < 40) { low++; continue; }
			if (value > 215) high += 2;
			else sum += clamp(value);
		}
		return low * 1000000 + high * 10000 + sum % 10000;
	}
	function clamped(n: i32) {
		let sum: i32 = 0;
		for (let i = 0; i < n; i++) sum += clamp(i * 5) - clamp(sum);
		return sum;
	}
	for (let n: i32 = 0; n <= 90; n += 9) console.log(clamped(n));
	const data = new Uint8Array(300);
	for (let i = 0; i < 300; i++) data[i] = 32;
	for (let at: i32 = 0; at < 34; at++) {
		data[at] = 7;
		console.log(blanks(data, 0, 300), blanks(data, at + 1, 300), blanks(data, 0, at), first(data, 300, 7), last(data, 300, 7), last(data, at, 7));
		data[at] = 32;
	}
	for (let i = 0; i < 300; i++) data[i] = u8(i * i * 13 % 256);
	for (let n: i32 = 0; n <= 300; n += 11) console.log(level(data, n));
	function below(from: i32, to: i32, step: i32) {
		let count: i32 = 0, last: i32 = 0;
		for (let i = from; i < to; i += step) { count++; last = i; if (count === 700) break; }
		return count * 3 + last % 1000;
	}
	function through(from: i32, to: i32) {
		let count: i32 = 0;
		for (let i = from; i <= to; i++) count++;
		return count;
	}
	function above(from: u32, to: u32) {
		let count: i32 = 0;
		for (let i = from; i > to; i -= 3) count++;
		return count;
	}
	function unsigned(from: u32, to: u32) {
		let count: i32 = 0;
		for (let i = from; i < to; i++) count++;
		return count;
	}
	function steps(limit: i32) {
		let i: i32 = 0, rows: i32 = 0;
		while (true) {
			for (let j = i; j < limit; j++) rows += j & 3;
			i += 5;
			if (i > limit) return rows;
		}
	}
	const max: i32 = 2147483647, min: i32 = -2147483648;
	console.log(below(max - 40, max, 1), below(max - 400, max, 1), below(min, min + 300, 1), below(-20, 20, 1));
	console.log(below(0, 100, 7), below(0, 100000000, 65536), below(0, 200000000, 65537), below(5, 5, 1), below(6, 5, 1));
	console.log(below(0, 10, 0), below(0, 10, -1), below(min + 5, max, 2147483647), below(min, 0, 65536));
	console.log(through(max - 300, max - 1), through(min, min), through(min, min + 1), through(3, 2), through(-300, 300));
	console.log(above(4294967295, 4294967000), above(400, 3), above(3, 3), above(10, 4294967295));
	console.log(unsigned(4294967000, 4294967295), unsigned(0, 400), unsigned(2147483600, 2147483700), unsigned(1, 0));
	console.log(steps(0), steps(4), steps(37), steps(256));
	class Meter {
		total: i32 = 0;
		gain: i32 = 3;
		peak: f32 = 0;
		add(n: i32) { for (let i = 0; i < n; i++) this.total += i; }
		scale(n: i32) { let sum: i32 = 0; for (let i = 0; i < n; i++) sum += this.gain; return sum; }
		rise(n: i32) { for (let i = 0; i < n; i++) if (f32(i) * 0.5 > this.peak) this.peak = f32(i) * 0.5; }
	}
	${lengths}
	const meter = new Meter();
	for (const n of lengths) {
		meter.add(n);
		meter.gain = n + 1;
		meter.rise(n);
		console.log(n, meter.total, meter.scale(n), meter.peak);
	}
	async function spin(n: i32): Promise<i32> {
		let sum: i32 = 0;
		for (let i = 0; i < n; i++) sum += i;
		await Promise.resolve();
		for (let i = 0; i < n; i++) sum += i * 3;
		return sum;
	}
	async function main() {
		for (let n: i32 = 0; n < 60; n += 13) console.log(await spin(n));
	}
	main();
`, 17));

test('a read beyond the list traps at the same instruction after full strips', { timeout: 600000 }, t => run(t, `
	function sum(n: i32) {
		const list: i32[] = [];
		for (let i = 0; i < 100; i++) list.push(i);
		let total: i32 = 0;
		for (let i = 0; i < n; i++) total += list[i];
		return total;
	}
	console.log(sum(100));
	console.log(sum(101));
`, 1, 'panic: index 100.0 outside sequence of length 100', ['4950']));

test('calls, growth and shared stores keep the ordinary loop', { timeout: 600000 }, t => run(t, `
	const log: i32[] = [];
	function note(value: i32) { log.push(value); return value + 1; }
	function called(list: i32[], n: i32) {
		let total: i32 = 0;
		for (let i = 0; i < n; i++) total += note(list[i]);
		return total;
	}
	function grown(list: i32[], n: i32) {
		let total: i32 = 0;
		for (let i = 0; i < n; i++) { total += list[i]; if (list.length < 400) list.push(i); }
		return total;
	}
	function shrunk(list: i32[], other: i32[], n: i32) {
		let total: i32 = 0;
		for (let i = 0; i < n; i++) { if (i === 30) other.pop(); if (i < list.length) total += list[i]; }
		return total;
	}
	function caught(list: i32[], n: i32) {
		let total: i32 = 0;
		for (let i = 0; i < n; i++) {
			try { if (list[i] === 33) throw new Error('x'); total += list[i]; } catch { total -= 5; }
		}
		return total;
	}
	const list: i32[] = [];
	for (let i = 0; i < 60; i++) list.push(i);
	console.log(called(list, 40), log.length, log[39]);
	console.log(caught(list, 60), shrunk(list, list, 60), list.length);
	console.log(grown(list, 300), list.length);
`, 0));

// Short functions with a loop each stand in the loop of one long function. The
// first loops must not use up what the last ones need to be fast. A loop up to
// the length needs two windows for each value, one with a fixed bound needs one.
const forms = {
	bound: { total: k => k, bound: 'n', step: 'total = (total ^ data[i]) + data[i & 7];', windows: 1 },
	length: { total: () => 0, bound: 'data.length', step: 'total += data[i];', windows: 2 },
	largest: { total: () => -1, bound: 'data.length', step: 'if (data[i] > total) total = data[i];', windows: 2, isList: true },
};
// A loop with a register for each value costs less than one that shares them, so
// a function that would need too many keeps the last calls.
for (const [name, count] of [['bound', 9], ['length', 5], ['largest', 12], ['length', 24]])
test(`the loops of ${count} functions with one caller all run in strips (${name})`, { timeout: 600000 }, t => {
	const { total, bound, step, windows, isList } = forms[name];
	const kinds = isList ? [['i32[]', 'i32']] : [['Uint8Array', 'u8'], ['Int16Array', 'i16'], ['Int32Array', 'i32'], ['Uint16Array', 'u16']];
	const each = make => Array.from({ length: count }, (_, k) => make(k, ...kinds[k % kinds.length])).join('\n');
	const source = `
		${each((k, list, kind) => isList
			? `const data${k}: ${list} = []; for (let i = 0; i < 64; i++) data${k}.push(i * ${k + 3} % 100);`
			: `const data${k} = new ${list}(64); for (let i = 0; i < 64; i++) data${k}[i] = ${kind}(i * ${k + 3} % 100);`)}
		${each((k, list) => `function sum${k}(data: ${list}, from: i32, n: i32): i32 {
			let total: i32 = ${total(k)};
			for (let i = from; i < ${bound}; i++) ${step}
			return total;
		}`)}
		function run(count: i32): i32 {
			let all: i32 = 0;
			for (let round = 0; round < count; round++) { ${each(k => `all += sum${k}(data${k}, round & 3, 64);`)} }
			return all;
		}
		console.log(run(1), run(30));`;
	const logs = [];
	runInNewContext(ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText,
		{ console: { log: (...values) => logs.push(values.join(' ')) }, u8: Number, i16: Number, i32: Number, u16: Number });
	return compareTyped(t, source, logs, ir => {
		const [, run, ...others] = nativeFunctions(ir).values(), kept = others.length;
		assert.ok(count > 12 ? kept > 0 && kept < count : count > 5 ? kept < count / 2 : !kept, `${kept} functions remain`);
		assert.equal(strips(run).length, count - kept);
		for (const other of others) assert.equal(strips(other).length, 1);
		// The checked read is only the cold path of an access with a window.
		assert.equal(run.match(/^  %byte_base_\d+ = alloca ptr/gm)?.length, (count - kept) * windows);
	});
});

// A copy of the buffer for its length takes a register that owns the windows of
// a later loop. The later loop never sees that copy, so both stay fast.
const filled = `
	function filled(step: i32): Buffer {
		const data = Buffer.alloc(320);
		for (let i: i32 = 0; i + 1 < data.length; i += 2) data.writeInt16LE(((i * step) & 0x7fff) - 16384, i);
		return data;
	}
	function plain(count: i32): i32 {
		const data = filled(977);
		let sum: i32 = 0;
		for (let i: i32 = 0; i < count; i++) sum += data.readInt16LE(i * 2);
		return sum;
	}
	function mixed(count: i32): i32 {
		const data = filled(331);
		let sum: i32 = 0;
		for (let i: i32 = 0; i < count; i++) { data.writeInt16LE(i, i * 2); sum += data[i]; }
		return sum;
	}
	function run(rounds: i32): i32 {
		let all: i32 = 0;
		for (let k: i32 = 0; k < rounds; k++) all = (all + (k % 2 === 0 ? plain(40 + k) : mixed(40 + k))) & 0xffff;
		return all;
	}
	console.log(run(1), run(2), run(7), run(60));
`;
for (const expandCalls of [false, true])
test(`a short copy in one loop never slows it down for another loop (${expandCalls ? 'one function' : 'calls'})`, { timeout: 600000 }, t => {
	const logs = [];
	runInNewContext(ts.transpileModule(filled, { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText,
		{ console: { log: (...values) => logs.push(values.join(' ')) }, Buffer });
	return compareTyped(t, { source: filled, expandCalls }, logs, ir => {
		const functions = nativeFunctions(ir);
		assert.equal(functions.size, expandCalls ? 2 : 5);
		assert.equal(strips(ir).length, expandCalls ? 4 : 3);
	});
});

// The function needs far more than 256 registers, so its values share them. A
// value that the runtime reads only after a loop is written back before the
// strips of that loop, and stays right in every round. Only the last loops,
// whose own registers are shared too, are ordinary ones.
const parts = Array.from({ length: 16 }, (_, k) => `
	const v${k}: ${k % 3 ? 'i32' : 'f64'} = ${k % 3 ? `(all * 3 + r + ${k}) & 255` : `f64((all + ${k}) & 63) * 0.25`};
	for (let i: i32 = 0; i < ${['data.length', 'limit', '50'][k % 3]}; i++) all = (all + data[i] + ${k}) & 0xffff;
	${k > 1 ? `log += v${k - 2} + ',';` : ''}`).join('');
test('a long function whose values share registers keeps its strips', { timeout: 600000 }, t => {
	const source = `
	const data = new Int16Array(60);
	for (let i: i32 = 0; i < 60; i++) data[i] = i16(i * 7 % 50);
	let log: string = '';
	function run(count: i32, limit: i32): i32 {
		let all: i32 = 0;
		for (let r: i32 = 0; r < count; r++) {${parts}
		}
		return all;
	}
	console.log(run(1, 9), log);
	console.log(run(3, 60), log);
	`;
	return compareTyped(t, source, model(source), ir => assert.ok(strips(ir).length > 12, strips(ir).join()));
});

// The calls of a short helper stay if its body would take the registers of the loops.
test('expanded helpers leave the strips of their caller alone', { timeout: 600000 }, t => {
	const source = `
		class Item { v: i32; constructor(v: i32) { this.v = v; } }
		const items: Item[] = [], data = new Int16Array(256);
		for (let i: i32 = 0; i < 16; i++) items.push(new Item(i));
		for (let i: i32 = 0; i < 256; i++) data[i] = i16(i % 50);
		function mix(item: Item, k: i32): i32 {
			const a = item.v * k, b = a + item.v, c = b ^ k;
			if (c > 40) return a - c;
			if (c < 3) item.v = c;
			return b + (c & 7) * (a & 3);
		}
		function run(count: i32): i32 {
			let all: i32 = 0;
			for (let r: i32 = 0; r < count; r++) {
				${Array.from({ length: 14 }, (_, k) => `for (let i: i32 = 0; i < data.length; i++) all = (all + data[i] + ${k}) & 0xffff;`).join('\n')}
				${Array.from({ length: 14 }, (_, k) => `for (let i: i32 = 0; i < 16; i++) all = (all + mix(items[i], ${k})) & 0xffff;`).join('\n')}
			}
			return all;
		}
		console.log(run(1), run(6));
	`;
	return compareTyped(t, source, model(source), ir => {
		let records = 0;
		const found = strips(ir, text => {
			// The expanded helpers now get their own strips. Only the layout
			// miss and ordinary-object branches may ask for a borrowed view.
			const [, pc] = text.match(/br i1 %borrow_same_(\d+)\.s, label %borrow_body_\1\.s, label %borrow_match_\1\.s/) ?? [];
			assert.ok(pc);
			const hit = text.split(`borrow_body_${pc}.s:\n`)[1].split(`borrow_match_${pc}.s:`)[0];
			assert.match(hit, /%borrow_words_\d+\.s = load ptr/);
			assert.doesNotMatch(hit, /\bcall\b/);
			assert.ok(text.includes(`br i1 %borrow_object_${pc}.s, label %borrow_ask_${pc}.s, label %borrow_plain_${pc}.s`));
			const matches = [...text.matchAll(/^borrow_(match|ask)_(\d+)\.s:\n  %borrow_\w+\.s = call ptr @uvm_aot_slot_view\(ptr %ctx, ptr %borrow_place_\2\.s, i32 (\d+)\)/gm)];
			assert.deepEqual(matches.map(([, block, at]) => [block, at]), [['match', pc], ['ask', pc]]);
			assert.equal(matches[0][3], matches[1][3]);
			records++;
			return text.replace(matches[0][0], '').replace(matches[1][0], '');
		});
		assert.equal(records, 14);
		assert.equal(found.length - records, 15); // initialization and the 14 original Int16 loops
	});
});

// The owner of the windows changes in the loops around, between and after.
test('a window never outlives the last change of its owner before an access', { timeout: 600000 }, t => run(t, `
	function sum(data: Int16Array): i32 {
		let total: i32 = 0;
		for (let i: i32 = 0; i < data.length; i++) total += data[i];
		return total;
	}
	function run(rounds: i32): i32 {
		let a = new Int16Array(20), b = new Int16Array(31), total: i32 = 0;
		for (let r: i32 = 0; r < rounds; r++) {
			const keep = a;
			for (let i: i32 = 0; i < keep.length; i++) keep[i] = i16(i + r);
			for (let i: i32 = 0; i < a.length; i++) { if (i === 5) a = b; total += a[i]; }
			b = keep;
			try {
				for (let i: i32 = 0; i < 40; i++) { if (i === 33) throw new Error('far'); total += i < a.length ? a[i] : 2; }
			} catch (error) { a = r % 3 === 1 ? new Int16Array(r + 7) : a; }
			total = (total + sum(a) + sum(b)) & 0xffffff;
		}
		return total;
	}
	console.log(run(1), run(2), run(9), run(40));
`, 3));

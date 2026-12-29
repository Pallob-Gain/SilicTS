// SilicTS native character reads and text predicates. Project license not selected.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { compileSource } from '../compiler/index.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
import { runtime } from './thread-fixtures.mjs';
import { compareTyped } from './typed-executors.mjs';

// Node is a third executor for every program without a trap.
function model(source) {
	const logs = [];
	const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ESNext } });
	runInNewContext(outputText, {
		console: { log: (...values) => logs.push(values.join(' ')) },
		i32: value => value | 0, u16: value => value & 65535, f64: value => value, isFinite, isNaN,
	});
	return new Promise(resolve => setImmediate(() => resolve(logs)));
}
const run = async (t, source, inspect = () => {}) => compareTyped(t, source, await model(source), inspect);

// Inline and separate storage, one byte and several bytes per UTF-16 unit.
const texts = `
	const long = 'a longer line, with its own record';
	const texts: string[] = ['', 'a', 'abcdef', 'abcdefg', long, 'é', 'aé', 'ééé', 'a😀b', '日本語 text', long + 'é', long.slice(2, 5), '\\u0000x'];
`;

test('character reads agree in every executor', { timeout: 600000 }, t => run(t, `
	${texts}
	function sum(text: string): i32 {
		let total = 0;
		for (let i = 0; i < text.length; i++) total = (total * 3 + text.charCodeAt(i)) % 1000003;
		return total;
	}
	function count(text: string, code: i32): i32 {
		let n = 0;
		for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === code) n++;
		return n;
	}
	function backwards(text: string): string {
		let out = '';
		for (let i = text.length - 1; i >= 0; i--) out += text.charCodeAt(i) + ',';
		return out;
	}
	// The index stays in use after the read, and the unit is kept as a value.
	function pairs(text: string): string {
		const units: u16[] = [];
		let last: u16 = 0, at = 0;
		while (at + 1 < text.length) {
			const next = at + 1;
			last = text.charCodeAt(next);
			units.push(text.charCodeAt(at), last);
			at = next;
		}
		return units.join('.') + '/' + at + '/' + last;
	}
	for (const text of texts) console.log(sum(text), count(text, 97), backwards(text), pairs(text));
	// A changing receiver must not keep the text of the previous pass.
	function changing(): string {
		let text = long, out = '';
		for (let i = 0; i < 12; i++) { out += text.charCodeAt(0) + ' '; text = i % 3 ? text.slice(1) : 'é' + text; }
		return out;
	}
	console.log(changing());
	function guarded(text: string): string {
		let unit: u16 = 1;
		try { unit = text.charCodeAt(0); if (unit === 97) throw new Error('stop'); unit = 2; }
		catch (error) { return (error instanceof Error ? error.message : '') + unit; }
		return '' + unit;
	}
	console.log(guarded('a'), guarded('b'));
	const read = (text: string, at: i32) => () => text.charCodeAt(at);
	const third = read(long, 3), first = read('é', 0);
	console.log(third(), first());
	async function late(text: string): Promise<i32> {
		const first = text.charCodeAt(0);
		await Promise.resolve();
		return first * 2 + text.charCodeAt(1);
	}
	async function report() { console.log(await late(long)); }
	report();
	function* units(text: string): Generator<u16, void, void> { for (let i = 0; i < text.length; i++) yield text.charCodeAt(i); }
	let all = '';
	for (const unit of units('aé日')) all += unit + ' ';
	console.log(all);
`, ir => {
	const body = ir.split('\ndefine ').find(part => /unit_read_/.test(part));
	assert.ok(body);
	assert.match(body, /unit_slow_\d+:/);
}));

for (const [name, source] of Object.entries({
	'past the end': 'let n = 0; for (let i = 0; i < 4; i++) n += text.charCodeAt(i); return n;',
	'before the start': 'let n = 0; for (let i = 1; i > -3; i--) n += text.charCodeAt(i); return n;',
})) test(`a character read ${name} fails at the same place`, { timeout: 600000 }, t => compareTyped(t, `
	function read(text: string): i32 { ${source} }
	console.log('before');
	try { console.log(read('abc')); } catch { console.log('caught'); } finally { console.log('finally'); }
`, ['before'], () => {}, 'primitive integer conversion requires a finite integral value'));

test('text predicates and searches agree in every executor', { timeout: 600000 }, t => run(t, `
	${texts}
	const parts = ['', 'a', 'é', 'b', 'line', '語 '];
	function find(text: string, part: string): string {
		const has = text.includes(part), first = text.startsWith(part), last = text.endsWith(part);
		let n = 0, at = text.indexOf(part);
		while (at >= 0 && n < 5) { n++; at = text.indexOf(part, at + 1); }
		return '' + has + first + last + n + at + (has && !first && !last ? 'm' : '-');
	}
	for (const text of texts) { let row = ''; for (const part of parts) row += find(text, part) + ' '; console.log(row); }
	const ages = new Map<string, i32>([['a', 1], ['b', 2]]), names = new Set<string>(['a', long]);
	function tables(key: string): string {
		const had = ages.has(key), gone = ages.delete(key), again = ages.delete(key), named = names.has(key) && names.delete(key);
		return '' + had + gone + again + named + (had === gone) + !again;
	}
	for (const key of ['a', 'b', 'c', long]) console.log(tables(key));
	const list: i32[] = [4, 5, 6];
	function search(value: i32): string {
		const at = list.indexOf(value), back = list.lastIndexOf(value), has = list.includes(value);
		return at + back + (has ? 'y' : 'n') + (at < 0);
	}
	for (let i = 3; i < 8; i++) console.log(search(i));
	const cases = ['trim ', 'Mixed Case', 'x'];
	for (const text of cases) {
		const plain = text.trim(), lower = plain.toLowerCase(), upper = lower.toUpperCase();
		let joined = plain + lower + upper;
		if (lower === plain) joined += '=';
		if (typeof joined === 'string' && upper.slice(0, 1) === upper.charAt(0)) joined += upper.repeat(2).replace('X', 'y');
		console.log(joined, joined.length, String(joined.length) + String(true), [plain, upper].join('|'));
	}
	const bounds: f64[] = [0, 1e300, NaN, -Infinity];
	for (const value of bounds) console.log(isFinite(value), isNaN(value), isFinite(value) && !isNaN(value));
`, ir => {
	const body = ir.split('\ndefine ').find(part => /i32 @uvm_aot_value_op\(ptr %ctx, i32 \d+, i32 70,/.test(part));
	assert.ok(body);
	assert.match(body, /checked_reload_\d+:/);
}));

test('forwarded parameters agree in every executor', { timeout: 600000 }, t => run(t, `
	const log: string[] = [];
	function leaf(a: i32, b: boolean, c: f32, d: string): void { log.push(a + ':' + b + ':' + c + ':' + d); }
	function twice(a: i32, b: boolean, c: f32, d: string): void { leaf(a, b, c, d); leaf(a, b, c, d); }
	function kept(a: i32, b: boolean, c: f32, d: string): () => void { const x = a, y = b; return () => leaf(x, y, c, d); }
	function changed(a: i32, b: boolean, c: f32, d: string): void { const old = a; a = 9; leaf(a, b, c, d); leaf(old, !b, c, d); }
	twice(1, true, 0.5, 'x'); twice(-7, false, -0, 'yy');
	const later = kept(3, true, 1.25, 'z');
	later(); changed(4, false, 2.5, 'w');
	for (const line of log) console.log(line);
`));

test('text loops and single characters agree in every executor', { timeout: 900000 }, t => run(t, `
	${texts}
	function reversed(text: string): string { let out = ''; for (const c of text) out = c + out; return out; }
	function marked(text: string): string { let out = ''; for (let c of text) { if (c === 'b') c = 'B'; out += c + '.'; } return out; }
	function count(text: string, part: string): i32 { let n = 0; for (const c of text) if (c === part) n++; return n; }
	// The loop keeps the text it started with.
	function replaced(text: string): string { let out = ''; for (const c of text) { text = c + text; out += c; } return out + text.length; }
	function until(text: string): string {
		let out = '';
		outer: for (const c of text) { for (const d of 'l,') { if (c === d) continue outer; if (c === 'w') break outer; } out += c; }
		return out;
	}
	function found(text: string): i32 { let at = 0; for (const c of text) { if (c === 'f') return at; at++; } return -1; }
	function closures(text: string): string { const list: (() => string)[] = []; for (const c of text) list.push(() => c); return list.map(f => f()).join('|'); }
	for (const text of texts) console.log(reversed(text), marked(text), count(text, 'a'), count(text, 'é'), count(text, '😀'), replaced(text), until(text), found(text), closures(text));
	// Text without a character of two units can be read by index.
	function indexed(text: string): string { let out = ''; for (let i = 0; i < text.length; i++) { const c = text[i]; if (c !== 'e') out += c; else out += '_'; } return out; }
	function at(text: string): string { let out = ''; for (let i = -1; i <= text.length; i++) out += text.charAt(i) + '/'; return out; }
	for (const text of texts) if (text.length !== 4) console.log(indexed(text), at(text));
	function codes(from: i32, to: i32): string { let out = ''; for (let i = from; i < to; i++) out += String.fromCharCode(i); return out; }
	function units(text: string): string { let out = ''; for (let i = 0; i < text.length; i++) out += String.fromCharCode(text.charCodeAt(i) + 1); return out; }
	console.log(codes(32, 127), codes(120, 136), codes(65536 + 65, 65536 + 70), codes(-65471, -65466).length, units('HAL'), String.fromCharCode(104, 105));
	const hex = '0123456789abcdef';
	function byte(value: i32): string { return hex[value >> 4 & 15] + hex.charAt(value & 15); }
	console.log(byte(0), byte(171), byte(255));
	// One slot holds a short character, a long text and another character.
	let mixed = '', trace = '';
	for (let i = 0; i < 12; i++) { mixed = i % 3 === 0 ? long[i] : i % 3 === 1 ? long + i : 'é'; trace += mixed.length + mixed.slice(0, 1); }
	console.log(trace);
	const words = new Map<string, i32>();
	for (const c of 'a banana') words.set(c, (words.get(c) ?? 0) + 1);
	for (const [key, n] of words) console.log(key, n);
	for (const c of 'x' + 1.5) console.log(c);
	for (const c of '') console.log('never', c);
	function* spelled(text: string): Generator<string, void, void> { for (const c of text) yield c; }
	for (const c of spelled('aé😀')) console.log(c);
	async function later(text: string): Promise<void> { let out = ''; for (const c of text) { await Promise.resolve(); out += c; } console.log(out); }
	later('späte 😀');
`, ir => {
	for (const name of ['uvm_str_put', 'uvm_str_at', 'uvm_str_code']) assert.match(ir, new RegExp(`call (?:i32|void) @${name}\\(`));
}));

for (const [name, text, body, trap] of [
	['a character past the end', 'abc', 'for (let i = 0; i < 5; i++) out += text[i];', 'panic: index 3.0 outside sequence of length 3'],
	['a character before the start', 'abc', 'for (let i = 1; i > -3; i--) out += text[i];', 'panic: index -1.0 outside sequence of length 3'],
	['half of a surrogate pair', 'a😀b', 'for (let i = 0; i < text.length; i++) out += text[i];', 'operation produces an unpaired UTF-16 surrogate (unsupported)'],
	['half of a pair from a code', 'abc', 'for (let i = 0xd7ff; i < 0xd802; i++) out += String.fromCharCode(i);', 'operation produces an unpaired UTF-16 surrogate (unsupported)'],
]) test(`${name} fails at the same place`, { timeout: 600000 }, t => compareTyped(t, `
	function read(text: string): string { let out = ''; ${body} return out; }
	console.log('before');
	try { console.log(read('${text}')); } catch { console.log('caught'); } finally { console.log('finally'); }
`, ['before'], () => {}, trap));

// A managed field read leaves its result in the frame. The character read must
// ask for a native copy of its index.
test('a class field is the index of a character read', { timeout: 600000 }, t => run(t, `
	class Counter {
		private at: i32 = 1;
		one(): i32 { return 'abcdefghij'.charCodeAt(this.at); }
		sum(n: i32): i32 { let s: i32 = 0; for (let k: i32 = 0; k < n; k++) { s += 'abcdefghij'.charCodeAt(this.at); this.at += 1; } return s; }
	}
	class Place { at: i32 = 1; }
	async function later(n: i32): Promise<i32> {
		const place = new Place();
		let s: i32 = 0;
		for (let k: i32 = 0; k < n; k++) { await Promise.resolve(); s += 'abcdefghij'.charCodeAt(place.at); place.at += 1; }
		return s;
	}
	function* codes(n: i32): Generator<u16> {
		const place = new Place();
		for (let k: i32 = 0; k < n; k++) { yield 'abcdefghij'.charCodeAt(place.at); place.at += 1; }
	}
	class Scanner {
		private at: i32 = 0;
		constructor(private readonly line: string) {}
		next(): string {
			while (this.at < this.line.length && this.line.charCodeAt(this.at) === 32) this.at++;
			const start = this.at;
			while (this.at < this.line.length && this.line.charCodeAt(this.at) !== 32) this.at++;
			return this.line.slice(start, this.at);
		}
	}
	const counter = new Counter();
	console.log(counter.one(), counter.sum(1), counter.sum(2));
	const scanner = new Scanner('  set speed  40');
	for (let word = scanner.next(); word; word = scanner.next()) console.log(word);
	for (const code of codes(3)) console.log(code);
	later(3).then(sum => console.log(sum));
`));

test('a reactive binding can call a helper that loops over a text', async t => {
	const dir = await mkdtemp(join(tmpdir(), 'silicts-text-binding-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const file = join(dir, 'app.uvm');
	await writeFile(file, compileSource(`
		import { createDisplay } from '@silicts/display';
		import { render, state, Text, View } from '@silicts/ui';
		const display = createDisplay({ width: 320, height: 240 });
		const text = state('hello');
		function measure(s: string): i32 { let n: i32 = 0; for (const c of s) if (c !== 'l') n++; return n; }
		function Screen() { return <View><Text>Count {measure(text.value)}</Text></View>; }
		render(Screen, { display });
	`, { fileName: 'main.tsx' }));
	const result = spawnSync(runtime, [file], { input: 'quit\n', encoding: 'latin1', timeout: 15000 });
	assert.equal(result.status, 0, result.stderr);
	assert.ok(JSON.stringify(decodeOutput(result.stdout)[0].widgets).includes('Count 3'));
});

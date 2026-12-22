// SilicTS native character reads and text predicates. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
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

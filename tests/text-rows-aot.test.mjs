// SilicTS texts that native code compares, reads and assigns in loops. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { compareTyped } from './typed-executors.mjs';

// Node is a third executor for every program without a trap.
function model(source) {
	const logs = [];
	const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ESNext } });
	runInNewContext(outputText, { console: { log: (...values) => logs.push(values.join(' ')) }, i32: value => value | 0 });
	return new Promise(resolve => setImmediate(() => resolve(logs)));
}
const compare = async (t, source, inspect = () => {}, options = {}) => compareTyped(t, { source, ...options }, await model(source), inspect);
const limit = 'live string storage exceeds 4 MiB';

// The calls of one function outside of its checked reads.
function calls(ir, marker) {
	const body = ir.split(/^(?=define )/m).find(part => part.startsWith('define') && marker.test(part));
	assert.ok(body, String(marker));
	return body.replace(/^text_\d+_slow:[^]*?(?=^pc_\d+:)/gm, '').match(/(?<=call [^@\n]*@)uvm_\w+/g) ?? [];
}

test('the loops of a state machine and of character searches call nothing general', { timeout: 600000 }, t => compare(t, `
	type Mode = 'idle' | 'run' | 'maintenance';
	let mode: Mode = 'idle';
	function steps(count: i32): i32 {
		let n = 1001;
		for (let i = 0; i < count; i++) {
			if (mode === 'idle') mode = 'run';
			else if (mode === 'run') { mode = 'maintenance'; n += 2; }
			else mode = 'idle';
		}
		return n;
	}
	function each(text: string): i32 { let n = 1002; for (const c of text) if (c === 'a') n++; else if (c === ' ') n += 100; return n; }
	function index(text: string): i32 { let n = 1003; for (let i = 0; i < text.length; i++) if (text[i] === 'a') n++; return n; }
	function at(text: string): i32 { let n = 1004; for (let i = 0; i < text.length; i++) if (text.charAt(i) === 'a') n++; return n; }
	function code(text: string): i32 { let n = 1005; for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 97) n++; return n; }
	for (let i = 0; i < 5; i++) console.log(steps(4 + i), mode, mode.length);
	function all(text: string): string { return each(text) + ' ' + index(text) + ' ' + at(text) + ' ' + code(text); }
	let line = '';
	for (const part of 'a banana and ä€ text') { line += part; console.log(all(line)); }
	console.log(all(''), all('a'), all('äa'));
`, ir => {
	for (const n of [1001, 1002, 1003, 1004, 1005]) {
		const found = calls(ir, new RegExp(`^  store i32 ${n}, `, 'm'));
		// The copy of the text for an operation with a window runs only once.
		if (n > 1003) found.splice(found.indexOf('uvm_str_store'), 1);
		assert.deepEqual(found.filter(name => /^uvm_str_(?:store|eq|assign|next|at)$|^uvm_aot_(?:value_op|seq_get|seq_op|cell_[gs]et)$/.test(name)), [], n);
		assert.ok(found.includes(n === 1001 ? 'uvm_str_set' : 'uvm_sview_of'), String(n));
	}
}, { expandCalls: false }));

test('a literal of each length equals only itself', { timeout: 600000 }, t => {
	const literals = ['', 'a', 'ab', 'abc', 'abcd', 'abcde', 'abcdef', 'abcdefg', 'abcdefgh', 'abcdefghi', 'abcdefghijklmnopqrstuvwxyz', 'ä', 'aä', '€', '😀', 'a\\0', '\\0'];
	return compare(t, `
		const names: string[] = [${[...literals, 'b', 'abd', 'abce', 'abcdeg', 'abcdefh', 'abcdefgi', 'xbcdefgh', 'abcdefghj'].map(text => `'${text}'`)}];
		function find(t: string): i32 { let n = 0; ${literals.map((text, i) => `if (t === '${text}') n += ${2 ** i};`).join(' ')} return n; }
		function other(t: string): i32 { let n = 0; ${literals.map((text, i) => `if ('${text}' !== t) n += ${2 ** i};`).join(' ')} return n; }
		for (const name of names) console.log(find(name), find(name + ''), find((name + 'xx').slice(0, name.length)), other(name), other(name.slice(0)));
	`);
});

test('texts that others see keep their value', { timeout: 600000 }, t => compare(t, `
	let state = 'a', line = 'aXbX', shown = '';
	function note(): void { shown += state + state.length; }
	function machine(count: i32): string {
		for (let i = 0; i < count; i++) {
			if (state === 'a') state = 'bb';
			else if (state === 'bb') { state = 'a text of thirty characters...'; note(); }
			else { shown += state.slice(0, 3) + i; state = 'a'; }
			if (state === 'bb') note();
		}
		return state;
	}
	console.log(machine(9), shown, machine(4), shown.length);
	function swap(): void { line = line === 'aXbX' ? 'XX' : 'aXbX'; }
	function changed(): i32 { let n = 0; for (let i = 0; i < 2; i++) { if (line[i] === 'X') { n++; swap(); } if (line === 'XX') n += 10; } return n; }
	console.log(changed(), changed(), changed(), line);
	class Box { text = 'axa'; reads = 0; get now(): string { this.reads++; if (this.reads % 3 === 0) this.text = this.text === 'axa' ? 'xxxxxxxxxx' : 'axa'; return this.text; } }
	function read(box: Box): i32 { let r = 0; for (let i = 0; i < 9; i++) if (box.now[i % 3] === 'x') r += i; return r; }
	console.log(read(new Box()));
	function assigned(a: string, b: string): string { let t = a, n = 0; for (let i = 0; i < 6; i++) { if (t[i % 2] === 'x') { n++; t = b; } else { n += 10; t = a; } } return t + n; }
	console.log(assigned('xy', 'yx'), assigned('aaaaaaaaaaaa', 'xxxxxxxxxxxx'), assigned('äx', 'xä'));
	function grown(n: i32): string { let t = 'ab', k = 0; for (let i = 0; i < n; i++) { if (t[i] === 'a') t += 'b' + i; else { t += 'a'; k++; } if (t.length > 40) break; } return t + k; }
	console.log(grown(5), grown(30));
	function last(t: string): string { let before = '', n = 0; for (const c of t) { if (c === before) n++; before = c; } return before + n; }
	function pairs(t: string): i32 { let n = 0; for (let i = 0; i + 1 < t.length; i++) { const a = t[i], b = t[i + 1]; if (a === b) n++; else if (b === 'x') n += 100; } return n; }
	function without(t: string, skip: string): string { let out = ''; for (const c of t) { if (c === skip) continue; out += c === 'a' ? '[' + c + ']' : c; } return out; }
	function list(t: string): string { const all: string[] = []; for (const c of t) { if (c === ',') all.push('comma'); else all.push(c); } return all.join('|'); }
	for (const t of ['aabbcc', 'ääxx', 'a', '', '€€', 'xaxxa', 'a,b,,c', 'banana']) console.log(last(t), pairs(t), without(t, 'x'), list(t));
	function past(t: string): i32 { let r = 0; for (let i = -2; i < t.length + 2; i++) if (t.charAt(i) === '') r += 1; else if (t.charAt(i).length === 1) r += 10; return r; }
	console.log(past(''), past('ab'), past('ä€'));
	function reused(k: i32): i32 {
		let n = 0;
		for (let i = 0; i < 6; i++) {
			{ const a = 'x' + i; n += a.length; }
			{ const m = i % 2 ? 'odd' : 'even'; if (m === 'odd') n += 10; else if (m.length > 3) n += 100000; }
			{ const b = 'long text number ' + (i * k); if (b === 'long text number 4') n += 1000; n += b.length; }
		}
		return n;
	}
	console.log(reused(1), reused(2), reused(3000));
`));

test('errors, awaits and generators find the texts of the frame', { timeout: 600000 }, t => compare(t, `
	function risky(i: i32): string { if (i % 3 === 2) throw new Error('no' + i); return i % 2 ? 'odd' : 'even'; }
	function errors(): string {
		let state = 'start', log = '';
		for (let i = 0; i < 9; i++) {
			try { state = 'try'; const r = risky(i); if (r === 'odd') state = 'odd'; else if (r === 'even') log += 'E'; }
			catch (e) { if (state === 'try') log += 'C'; if (e.message === 'no5') log += '5'; state = 'caught'; }
			finally { if (state === 'caught') log += 'F'; if (state === 'odd') log += 'O'; }
		}
		return log + state;
	}
	console.log(errors());
	let phase = 'one';
	async function wait(n: i32): Promise<string> {
		let log = '';
		for (let i = 0; i < n; i++) {
			if (phase === 'one') phase = 'two';
			else if (phase === 'two') { phase = 'three-and-more'; await Promise.resolve(); if (phase === 'three-and-more') log += 'k'; }
			else { log += phase.length; phase = 'one'; await Promise.resolve(); }
			for (const c of 'a-b') if (c === '-') log += '.';
		}
		return log;
	}
	wait(10).then(r => { console.log(r, phase); });
	wait(4).then(r => { console.log(r, phase); });
	async function slow(t: string): Promise<i32> { let n = 0; for (const c of t) { await Promise.resolve(); if (c === 'a') n++; else if (c === 'ä') n += 10; } return n; }
	slow('banana').then(n => { console.log(n); });
	slow('äaä€').then(n => { console.log(n); });
	function* chars(t: string): Generator<string> { for (const c of t) { if (c === ' ') continue; yield c; if (c === 'x') yield 'X'; } }
	function marked(t: string): string { let out = ''; for (const c of chars(t)) { if (c === 'X') out += '!'; else out += c; } return out; }
	console.log(marked('a x b xx'), marked(''), marked('ä x'));
`));

test('a read past the end stops at the same instruction', { timeout: 600000 }, t => compareTyped(t, `
	function find(t: string, n: i32): i32 { let r = 0; for (let i = 0; i < n; i++) { console.log(i); if (t[i] === 'c') r++; } return r; }
	console.log(find('abc', 3));
	find('abc', 5);
`, ['0', '1', '2', '1', '0', '1', '2', '3'], () => {}, 'panic: index 3.0 outside sequence of length 3'));

// The frame accounts for a literal that no slot holds. The free bytes let the
// long literal, the assignment or nothing fail.
for (const [free, stops] of [[7287, true], [7335, true], [7407, true], [7478, true], [7502, false]]) {
	test(`${free} free bytes at the storage limit`, { timeout: 600000 }, t => compareTyped(t, `
		let state = 'idle', other = 'x';
		function run(): i32 {
			let n = 0;
			for (let i = 0; i < 12; i++) {
				if (state === 'idle') state = 'a text of just about thirty bytes';
				else if (state === 'run') { state = 'idle'; n++; }
				else if (state === 'a text of just about thirty bytes') state = 'run';
				const q = i % 3 === 2 ? 'left' : i % 3 === 1 ? 'a longer text of forty bytes, more or less' : 'mid';
				if (q === 'left') n++; else if (q.length > 20) n += 2;
				if (i === 7) other = 'the longest text of this program, which has more than sixty-four bytes in it';
				if (other === 'x') n += 5;
			}
			return n;
		}
		const keep: string[] = [];
		function fill(free: i32): void {
			let left = 4194304 - free;
			for (const size of [60000, 4096, 256, 16, 1]) {
				const count = left / size - (size === 1 ? 0 : 2);
				if (count > 0) { const piece = 'x'.repeat(size); for (let i = 0; i < count; i++) { keep.push(piece); left -= size; } }
			}
		}
		fill(${free});
		const found = run();
		while (keep.length > 9) keep.pop();
		console.log(found);
	`, stops ? [] : ['51'], () => {}, stops ? limit : undefined));
}

test('pieces, searches and parsed integers of a loop call nothing general', { timeout: 600000 }, t => compare(t, `
	function find(text: string): i32 { let n = 1001, at = text.indexOf(' '); while (at >= 0) { n += at; at = text.indexOf(' ', at + 1); } return n; }
	function tests(text: string): i32 {
		let n = 1002;
		for (let i = 0; i < 9; i++) { if (text.startsWith('ab', i)) n += 3; if (text.endsWith('ab', i)) n += 50; if (text.includes('b a', i)) n += 700; }
		return n;
	}
	function cut(text: string): i32 { let n = 1003; for (let i = 0; i < 9; i++) if (text.slice(i, i + 4) === 'ab a' || text.substring(2, i) === '') n += i + 1; return n; }
	function sum(parts: string[]): i32 { let n = 1004; for (const part of parts) n += i32(parseInt(part)) + part.length; return n; }
	for (const text of ['ab abab ab', '', ' ', 'ab ä ab', 'abababababababab ab']) console.log(find(text), tests(text), cut(text));
	console.log(sum('1,-22,333,4x,000005,999999'.split(',')), sum([]));
`, ir => {
	const direct = ['uvm_str_find', 'uvm_str_fits', 'uvm_str_cut', 'uvm_str_whole'];
	for (const [i, name] of direct.entries()) {
		const body = ir.split(/^(?=define )/m).find(part => new RegExp(`^  store i32 ${1001 + i}, `, 'm').test(part));
		// The general operation stands on the slow path of each direct one.
		const general = (body.match(/call i32 @uvm_aot_(?:value_op|math_parse_int)\(/g) ?? []).length;
		const own = direct.reduce((count, other) => count + body.split(`call i32 @${other}(`).length - 1, 0);
		assert.ok(body.includes(`call i32 @${name}(`) && general === own + (i ? 0 : 1), `${name} ${general} ${own}`);
	}
}, { expandCalls: false }));

test('pieces and searches follow the rules of UTF-16 and of missing places', { timeout: 600000 }, t => compare(t, `
	const texts: string[] = ['', 'a', 'abcdef', 'abcdefg', 'the quick brown fox', 'aü', 'üa', 'grün und blau', 'x\\u{1F600}y', 'a\\0b'], words: string[] = ['', 'a', 'ab', 'fox', 'ü', 'y', '\\0', 'a longer word than all'];
	for (const text of texts) {
		let line = '';
		for (const word of words) for (let from = -3; from < 21; from += 4)
			line += text.indexOf(word, from) + (text.includes(word, from) ? 'i' : '-') + (text.startsWith(word, from) ? 's' : '-') + (text.endsWith(word, from) ? 'e' : '-') + (text.endsWith(word) ? 'E ' : '- ');
		console.log(line);
	}
	for (const text of texts) if (text.length !== 4) {
		let line = '';
		for (let a = -9; a < 21; a += 3) { line += text.slice(a) + '|' + text.substring(a) + '|'; for (let b = -8; b < 28; b += 5) line += text.slice(a, b) + '|' + text.substring(a, b) + ';'; }
		console.log(line);
	}
`));

test('a piece can replace its own text and stays with others', { timeout: 600000 }, t => compare(t, `
	let text = 'one,two,three,four,five,six,seven thousand,eight', kept = '';
	const all: string[] = [];
	let at = text.indexOf(',');
	while (at >= 0) { all.push(text.slice(0, at)); text = text.slice(at + 1); if (all.length === 3) kept = text; at = text.indexOf(','); }
	console.log(all.join('+'), text, kept);
	let own = 'abcdefghijklmnopqrst';
	for (let i = 0; i < 8; i++) { own = own.slice(1, -1); if (own === 'efghijklmnop') console.log(i, own.length); }
	function* parts(t: string): Generator<string, void, void> { for (let i = 0; i < t.length; i += 7) yield t.slice(i, i + 7); }
	for (const part of parts('a generator keeps its pieces')) if (part.endsWith('s') || part.startsWith('a')) console.log(part);
	async function walk(t: string): Promise<i32> { let n = 0; for (let i = 0; i < 6; i++) { const p = t.slice(i, i + 2); await Promise.resolve(); if (p === 'cd') n += 10; if (t.startsWith(p, i)) n++; } return n; }
	walk('abcdab').then(n => console.log(n));
	function caught(t: string): i32 { let n = 0; try { for (let k = 0; k < 5; k++) { const p = t.slice(k, k + 2); if (p === 'cd') throw new Error(p + p); n += p.length; } } catch (e) { n += e.message.length * 100; } return n; }
	console.log(caught('abcdef'), caught('ab'));
`));

test('texts and lists behind one type have the right length', { timeout: 600000 }, t => compare(t, `
	interface Box { name: string; list: i32[] }
	const boxes: Box[] = [{ name: 'ab', list: [1] }, { name: '', list: [] }, { name: 'größer als', list: [1, 2, 3] }];
	let n = 0;
	for (let i = 0; i < 9; i++) { const box = boxes[i % 3]; n += box.name.length * 10 + box.list.length; box.list.push(i); box.name += 'é'; }
	function size(v: string | i32[]): i32 { let all = 0; for (let i = 0; i < 3; i++) { all += v.length; if (typeof v !== 'string') v.push(i); } return all; }
	console.log(n, size('abc'), size([1, 2]), size(''), size('a longer text'));
	const list: i32[] = [3, 1, 4, 1, 5], text = 'the cat sat on the mat';
	for (let i = 0; i < list.length; i++) { n += list[i] * text.indexOf('at', i * 4); if (text.slice(i, i + 3) === 'cat') list.push(9); if (i > 4 && text.toUpperCase().startsWith('THE')) list.pop(); }
	console.log(n, list.join());
`));

test('a switch reads characters and variables themselves', { timeout: 600000 }, t => compare(t, `
	let mode: string = 'idle';
	function count(text: string): i32 {
		let n = 1001;
		for (const c of text) switch (c) { case '+': n += 1; break; case '-': n -= 1; break; case '*': n *= 2; break; case '/': n += 7; break; case 'ä': n += 50; break; case ' ': break; default: n += 3; }
		return n;
	}
	function steps(count: i32): i32 {
		let n = 1002;
		for (let i = 0; i < count; i++) switch (mode) { case 'idle': mode = 'run'; break; case 'run': mode = 'stop'; n++; break; case 'stop': mode = 'maintenance'; break; case 'maintenance': mode = 'x'; break; default: mode = 'idle'; n += 100; }
		return n;
	}
	function words(all: (string | i32 | undefined)[]): i32 { let n = 1003; for (const w of all) switch (w) { case 'on': n++; break; case 'off': n--; break; case 'toggle': n += 20; break; case 'hold': n += 500; break; default: n += 7000; } return n; }
	for (const text of ['a + b - c * d / e', '', 'ä\\u{1F600}ä+', '\\0-']) console.log(count(text));
	for (let i = 0; i < 6; i++) console.log(steps(3 + i), mode);
	console.log(words(['on', 5, 'toggle', undefined, 'hold', 'off', '', 'onn']), words([]));
	const kept: string[] = [];
	function keeps(text: string): string {
		let last = '';
		for (const c of text) { switch (c) { case 'a': kept.push(c); break; case 'b': last = c; break; case 'c': last += c; break; case 'd': return last + kept.length; } if (c === 'c') kept.push(c + c); }
		return last;
	}
	console.log(keeps('abcabd'), keeps('äcb'), keeps(''), kept.join());
	async function slow(text: string): Promise<i32> {
		let n = 0;
		for (const c of text) { switch (c) { case 'a': n++; break; case 'b': await Promise.resolve(); n += 2; break; case 'c': n += 10; break; case 'd': n += 20; await Promise.resolve(); if (c === 'd') n += 500; break; } if (c !== 'a') n += c.length; }
		return n;
	}
	slow('abcdädb').then(n => console.log(n));
`, ir => {
	for (const [n, there, gone] of [[1001, /switch i32 %text_\d+_code/, /uvm_aot_switch_string|uvm_str_(?:store|assign)\(/],
		[1002, /call i32 @uvm_str_get\(/, /uvm_aot_switch_string|uvm_aot_cell_[gs]et|uvm_str_(?:store|assign)\(/], [1003, /%sw_\d+_text = icmp eq i8/, /uvm_aot_switch_string/]]) {
		const body = ir.split(/^(?=define )/m).find(part => new RegExp(`^  store i32 ${n}, `, 'm').test(part));
		assert.match(body, there);
		assert.doesNotMatch(body, gone);
	}
}, { expandCalls: false }));

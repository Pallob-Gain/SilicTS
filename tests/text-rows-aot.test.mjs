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

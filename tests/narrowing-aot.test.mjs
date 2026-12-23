// SilicTS narrowing across calls, compared with Node. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { compileSource } from '../compiler/index.mjs';
import { nodeLogs } from './list-programs.mjs';
import { compareTyped } from './typed-executors.mjs';

const compile = source => compileSource(source, { fileName: 'fixture.ts' });
const LOST = /This narrowing is invalid after a call/;

// TypeScript keeps the narrowed type of a field and a shared variable across
// a call. Every test of the value has to look at what the call left.
const types = [['i32', '1', '7'], ['f64', '0.5', '7.5'], ['u64', '3', '4'], ['boolean', 'true', 'false'], ['string', "'a'", "'z'"],
	['i32 | string', '1', "'z'"], ['i32 | boolean', '1', 'false'], ['i32[]', '[1, 2]', '[3]']];
function guards(empty, place) {
	const x = place === 'field' ? 'this.v' : place === 'element' ? 'this.v[0]' : 'v';
	return types.map(([type, value, other], id) => {
		const list = type.endsWith('[]');
		const uses = [
			`text(${x} ?? ${other})`, `text(${x} || ${other})`, `(${x} ? 'yes' : 'no')`, `(!${x} ? 'no' : 'yes')`, `String(${x} !== ${empty})`, `typeof ${x}`,
			`(${x} && n > 2 ? 'yes' : 'no')`, `(n > 2 && ${x} ? 'yes' : 'no')`, `(n > 5 || ${x} ? 'yes' : 'no')`, `(n > 2 && !${x} ? 'no' : 'yes')`,
			...list ? [] : [`String(${x} === ${value})`, `String(${value} !== ${x})`],
		];
		const run = `run(use: i32, lose: boolean): string {
			const n: i32 = 3;
			if (${x} === ${empty}) return 'none';
			${place === 'variable' ? '' : 'this.'}change(lose);
			switch (use) { ${uses.map((use, k) => `case ${k}: return ${use};`).join(' ')} default: return ''; }
		}`;
		const text = `function text${id}(value: ${type}): string { return ${list ? 'value.join()' : 'String(value)'}; }`;
		const show = (made, count) => `for (let use: i32 = 0; use < ${count}; use++) for (const lose of [true, false]) console.log(${id}, use, lose, ${made}.run(use, lose));`;
		const body = run.replaceAll('text(', `text${id}(`);
		if (place === 'variable') return `${text}
			function make${id}(): { run(use: i32, lose: boolean): string } {
				let v: ${type} | ${empty} = ${value};
				const change = (lose: boolean): void => { if (lose) v = ${empty}; };
				return { ${body} };
			}
			${show(`make${id}()`, uses.length)}`;
		return `${text}
			class Holder${id} {
				v: ${place === 'field' ? `${type} | ${empty} = ${value}` : `(${type} | ${empty})[] = [${value}]`};
				change(lose: boolean): void { if (lose) ${x} = ${empty}; }
				${body}
			}
			${show(`new Holder${id}()`, uses.length)}`;
	}).join('\n');
}
for (const empty of ['undefined', 'null']) for (const place of ['field', 'variable', 'element'])
	test(`a guard of a ${place} tests the value after a call, ${empty}`, { timeout: 300000 }, t => {
		const source = guards(empty, place);
		return compareTyped(t, source, nodeLogs(source), () => {});
	});

const programs = {
	'a value that a callback finds': `
		interface Item { x: i32; }
		function number(list: i32[]): i32 { let best: i32 | undefined = undefined; list.forEach(x => { if (x > 2) best = x; }); return best ?? -1; }
		function other(list: i32[]): i32 { let best: i32 | null = null; const fill = (x: i32): void => { if (x > 2) best = x; }; for (const x of list) fill(x); return best || -1; }
		function item(list: i32[]): i32 { let best: Item | undefined = undefined; list.forEach(x => { if (x > 2) best = { x }; }); return (best ?? { x: -1 }).x; }
		function flag(list: i32[]): string { let on: boolean | undefined = undefined; list.forEach(x => { on = x > 2; }); return on ? 'on' : on === undefined ? 'unknown' : 'off'; }
		for (const list of [[1, 5, 2], [1, 2], [2, 9]]) console.log(number(list), other(list), item(list), flag(list));
		console.log(flag([]));`,
	'a store followed by a test of the same field': `
		class Tank {
			level: i32 | undefined; on: boolean | undefined; name: string | undefined;
			read(n: i32): i32 { return n; }
			fill(n: i32): string {
				this.level = this.read(n);
				if (this.level === 3) return 'three';
				if (this.on === undefined) this.on = n > 4;
				if (this.on) return 'on';
				console.log('checked');
				if (!this.on) return 'off';
				return 'never';
			}
			label(): string { this.name ??= 'tank'; return this.name; }
		}
		for (let n: i32 = 3; n < 6; n++) { const tank = new Tank(); console.log(tank.fill(n), tank.label()); }`,
	'a loop that loses the value': `
		class Queue {
			head: i32 | undefined = 1; left: i32 = 3;
			step(): void { this.left--; this.head = this.left > 1 ? this.left : undefined; }
			all(list: i32[]): string {
				let out = '';
				if (this.head !== undefined) for (const x of list) { out += String(this.head ?? x); this.step(); }
				return out;
			}
			drain(): i32 { let sum: i32 = 0; while (this.head !== undefined) { sum += this.head; this.step(); } return sum; }
			most(): i32 { let sum: i32 = 0; while (true) { if (this.head === undefined) break; sum += this.head; this.step(); } return sum; }
		}
		console.log(new Queue().all([7, 8, 9]), new Queue().drain(), new Queue().most());`,
	'a kind that changes': `
		class Cell {
			v: i32 | string = 5;
			set(): void { this.v = 'five'; }
			test(): string { if (typeof this.v === 'string') return this.v; this.set(); if (this.v === 5) return 'number'; return typeof this.v; }
			pick(): string { if (typeof this.v === 'string') return this.v; this.set(); switch (this.v) { case 5: return 'number'; default: return 'other'; } }
		}
		console.log(new Cell().test(), new Cell().pick());`,
};
for (const [name, source] of Object.entries(programs))
	test(`${name} matches Node`, { timeout: 300000 }, t => compareTyped(t, source, nodeLogs(source), () => {}));

test('a use of a value that a call can lose needs a const', () => {
	const body = (code, type = 'i32 | undefined') => `class A { v: ${type} = 1; list: i32[] = [1]; lose(): void { this.v = ${type.includes('string') ? "'a'" : 'undefined'}; }
		run(): i32 { ${code} return 0; } }\nconsole.log(new A().run());`;
	const test = 'if (this.v !== undefined) ';
	for (const code of [
		`${test}{ this.lose(); return this.v; }`,
		`${test}{ this.lose(); return this.v + 1; }`,
		`${test}for (const x of this.list) { console.log(this.v + x); this.lose(); }`,
		`${test}while (true) { console.log(this.v + 1); this.lose(); }`,
		`${test}{ this.lose(); if (this.v !== null) return this.v; }`,
		`${test}try { this.lose(); return 1; } finally { console.log(this.v + 1); }`,
		`${test}{ try { this.lose(); throw new Error('x'); } catch { return this.v; } }`,
		`${test}{ new Promise<void>(done => { this.lose(); done(); }); return this.v; }`,
		`for (let i: i32 = 0; this.v !== undefined && i < 3; i += this.v) this.lose();`,
	]) assert.throws(() => compile(body(code)), LOST, code);
	for (const code of [
		`${test}{ const v = this.v; this.lose(); return v; }`,
		`${test}{ this.lose(); if (this.v !== undefined) return this.v; }`,
		`${test}{ if (this.list.length > 5) { this.lose(); return 1; } return this.v; }`,
		`if (this.v === undefined) return 4; for (const x of this.list) { if (x > 5) { this.lose(); break; } console.log(this.v + x); }`,
		`this.v ??= 4; return this.v;`,
		`${test}{ console.log('found', this.list.length); this.list.push(3); return this.v; }`,
		`${test}for (const x of this.list) console.log(this.v + Math.max(x, 2));`,
		`${test}for (let i: i32 = 0; i < 1; i++) { this.list[i] = this.v; for (const x of this.list) i += x; }`,
		`${test}try { if (this.list.length > 4) { this.lose(); return 1; } return this.v; } catch { return 2; }`,
		`${test}{ class B { n: i32 = 2; } const b = new B(); return this.v + b.n; }`,
	]) assert.doesNotThrow(() => compile(body(code)), code);
	assert.throws(() => compile(body(`if (typeof this.v !== 'string') { this.lose(); return this.v; }`, 'i32 | string')), LOST);
	// The text of an object can come from application code.
	assert.throws(() => compile(`let v: i32 | undefined = 1; class T { toString(): string { v = undefined; return 't'; } }
		function f(t: T): i32 { if (v !== undefined) { console.log(String(t)); return v; } return 0; }\nconsole.log(f(new T()));`), LOST);
	// The result would show the lost part.
	assert.throws(() => compile(`class A { v: string | undefined = 'a'; lose(): void { this.v = undefined; }
		run(): string { if (this.v !== undefined) { this.lose(); return this.v && 'b'; } return ''; } }\nconsole.log(new A().run());`), LOST);
	assert.throws(() => compile(`class A { list: (i32 | undefined)[] = [1]; lose(): void { this.list[0] = undefined; }
		run(): i32 { if (this.list[0] !== undefined) { this.lose(); return this.list[0]; } return 0; } }\nconsole.log(new A().run());`), LOST);
});

test('a switch clause cannot use a name that another clause declares', () => {
	const f = clauses => `function f(x: i32): i32 { switch (x) { ${clauses} default: return 0; } }\nconsole.log(f(1));`;
	for (const clauses of [
		'case 1: class A { v: i32 = 1; } return new A().v; case 2: return new A().v + 1;',
		'case 1: let [a, b] = [1, 2]; return a + b; case 2: a = 4; return a;',
		'case 1: let q: i32 = 5; return q; case 2: const set = (): void => { q = 3; }; set(); return 1;',
	]) assert.throws(() => compile(f(clauses)), /This switch clause can run before the declaration/, clauses);
	for (const clauses of [
		'case 1: { class A { v: i32 = 1; } return new A().v; } case 2: { class A { v: i32 = 2; } return new A().v; }',
		'case 1: const [a, b] = [1, 2]; return a + b; case 2: const [c, d] = [3, 4]; return c + d;',
		'case 1: let q: i32 = 5; const set = (): void => { q = 3; }; set(); return q;',
		'case 1: function three(): i32 { return 3; } return three(); case 2: return three() + 1;',
	]) assert.doesNotThrow(() => compile(f(clauses)), clauses);
});

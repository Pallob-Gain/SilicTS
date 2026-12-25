// SilicTS default exports against Node. Project license not selected.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { compileSource } from '../compiler/index.mjs';
import { compareTyped } from './typed-executors.mjs';

// Every row is a module, what a program does with its exports d, up and v,
// and the language of the module.
const later = 'export function up(): void { v += 1; }';
const groups = {
	'copies the value of a variable': [
		[`export let v: i32 = 4; ${later} export default v;`, 'up(); console.log(d, v, d + 1);'],
		[`export let v = 4; ${later} export default v;`, 'up(); let x = d; x += 3; console.log(d, x);'],
		[`export let v: f64 = 0.1; ${later} export default v;`, 'up(); console.log(d + 0.2, [d, 0.3][0]);'],
		[`export let v: i32 = 4; ${later} v = 7; export default v; v = 9;`, 'up(); console.log(d, v);'],
		["export let v = 'a'; export function up(): void { v += 'b'; } export default v;", 'up(); console.log(d, v);'],
		['export let v = { n: 4 as i32 }; export function up(): void { v.n += 1; v = { n: 9 }; } export default v;', 'up(); console.log(d.n, v.n); up(); console.log(d.n);'],
		['export let v = (x: i32): i32 => x + 1; export function up(): void { v = (x: i32): i32 => x * 10; } export default v;', 'up(); console.log(d(3), v(3));'],
		['export let v: i32 | undefined = 4; export function up(): void { v = undefined; } export default v;', 'up(); console.log(d ?? -1, v ?? -1);'],
		['export const v = { n: 4 as i32 }; export function up(): void { v.n += 1; } export default v.n;', 'up(); console.log(d, v.n);'],
		['class C { count: i32 = 0; get next(): i32 { this.count += 1; return this.count; } } export const v = new C(); export function up(): void {} export default v.next;', 'up(); console.log(d, d, v.count);'],
		['export let v = 4; export function up() { v += 0.5; } export default v;', 'up(); console.log(d, v);', 'js'],
		['/** @type {{ n: int }} */ const o = { n: 4 }; export let { n: v } = o; export function up() { v += 0.5; } export default v;', 'up(); console.log(d, v);', 'js'],
	],
	'names a constant, a function, a class or a type': [
		[`export let v: i32 = 4; ${later} export { v as default };`, 'up(); console.log(d, v);'],
		['export const v = { n: 4 as i32 }; export function up(): void { v.n += 1; } export default v;', 'up(); console.log(d.n, d === v);'],
		['export let v: i32 = 1; export function up(): void { v += 1; } export default up;', 'd(); up(); console.log(v);'],
		['class P { x: i32 = 3; } export let v = 0; export function up(): void {} export default P;', 'up(); const p: d = new d(); console.log(p.x + v);'],
		['interface P { x: i32 } export let v = 0; export function up(): void {} export default P;', 'up(); const p: d = { x: 4 }; console.log(p.x + v);'],
		['enum E { A, B } export let v = E.A; export function up(): void {} export default E;', 'up(); console.log(d.B, v);'],
		["const C = { Red: 'red', Blue: 'blue' } as const; type C = typeof C[keyof typeof C]; export const v = 0, up = v; export default C;", 'const c: d = d.Red; console.log(c, up);'],
		['interface P { x: i32 } const P = { make(x: i32): P { return { x }; } }; export const v = 0, up = v; export default P;', 'const p: d = d.make(4); console.log(p.x, up);'],
	],
	'reads a built-in field once': [
		["class C { get list(): i32[] { console.log('read'); return [1, 2]; } } export const v = new C(), up = 0; export default v.list.length;", 'console.log(d, d + 1, up);'],
		["export const v = 'abc', up = 0; export default v.length;", 'console.log(d, up);', 'js'],
		['export const v = [1, 2, 3], up = 0; export default v.length;', 'v.push(4); console.log(d, up);', 'js'],
		['export const v = new Map([[1, 2]]), up = 0; export default v.size;', 'console.log(d, up);', 'js'],
		['export const v = 0, up = 0; export default Math.PI;', 'console.log(d > 3, up);', 'js'],
	],
	'has the type of its value': [
		['export const v = 0, up = v; export default [];', "const l: string[] = [... d, 'a']; for (const x of d) console.log(x); console.log(l.length, up);"],
		['export default 5; export const v = 0, up = v;', 'let x = d; x += 3; console.log(x, d / 2 | 0, up);'],
		['export default 0.5; export const v = 0, up = v;', 'let x = d; x += 0.25; console.log(x, d + 1, up);'],
		['export const v: i32 = 4, up = v; export default v * 0.5;', 'let x = d; x += 0.25; console.log(x, up);'],
		['export const v = 0, up = v; export default [1, 2, 3];', 'const m = d.map(x => x + 1); d.push(9); console.log(m.join(), d.length, d[3], up);'],
		['export const v = 0, up = v; export default [[1, 2], [3, 4]];', 'd[0]!.push(5); d.push([6]); let s = 0; for (const r of d) for (const x of r) s += x; console.log(s, up);'],
		['export const v = [1, 2], up = v; export default { l: v, m: { k: 3 } };', 'd.l.push(5); d.m.k += 1; console.log(v.join(), d.m.k + d.l[2]!, up.length);'],
		['export const v = 0, up = v; export default new Map([[1, 2], [3, 4]]);', 'd.set(5, 6); let s = 0; for (const [k, x] of d) s += k * x; console.log(s, d.get(5)! + 1, up);'],
		['const _default = 3, _default$ = 4; export const v = _default + _default$, up = v; export default v + 1;', 'console.log(d, up);'],
		['export let v = 2; export const up = v; export default { v, w: v * 1.5 }; v = 9;', 'console.log(d.v, d.w, up);', 'js'],
	],
};

async function inNode(t, { source, files }) {
	await mkdir(resolve('out'), { recursive: true });
	const dir = await mkdtemp(resolve('out', 'default-exports-')), options = { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext };
	t.after(() => rm(dir, { recursive: true, force: true }));
	await writeFile(join(dir, 'package.json'), '{ "type": "module" }');
	for (const [name, text] of Object.entries({ ...files, 'main.ts': source }))
		await writeFile(join(dir, name.replace('.ts', '.js')), ts.transpile(text, options).replace(/(from '\.\/\w+)'/g, "$1.js'"));
	return execFileSync(process.execPath, [join(dir, 'main.js')], { encoding: 'utf8' }).trimEnd().split('\n');
}

for (const [name, rows] of Object.entries(groups)) test(`a default export ${name}`, async t => {
	const files = Object.fromEntries(rows.map(([text, , language = 'ts'], i) => [`m${i}.${language}`, text]));
	const source = rows.map(([, , language], i) => `import d${i}, { v as v${i}, up as up${i} } from './m${i}${language ? '.js' : ''}';`).join('\n') + '\n' +
		rows.map(([, use], i) => use.replace(/\b(d|v|up)\b(?!:)/g, (all, key, at) => use[at - 1] === '.' ? all : key + i)).map(use => `{ ${use} }`).join('\n');
	const app = { source, files };
	return compareTyped(t, app, await inNode(t, app), () => {});
});

test('a default export passes through other modules', async t => {
	const app = {
		source: "import c, { first } from './c';\nimport * as a from './a';\na.up(); console.log(c, first, a.default);",
		files: {
			'a.ts': 'let n: i32 = 1; export function up(): void { n += 1; } n = 5; export default n;',
			'b.ts': "import a from './a'; let k = a; k += 1; export default k; k = 0;",
			'c.ts': "import b from './b'; export { default as first } from './a'; export default b * 2;",
		},
	};
	return compareTyped(t, app, await inNode(t, app), () => {});
});

test('a default export keeps the errors of its value', () => {
	const compile = text => compileSource("import d from './a'; console.log(d);", { fileName: 'main.ts', files: { 'a.ts': text } });
	assert.throws(() => compile('const n: i32 = 1;\nexport default n + missing;'), /a\.ts:2:20: Cannot find name 'missing'/);
	assert.throws(() => compile('export = 5;'), /export assignment|Export assignment/i);
});

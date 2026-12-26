// SilicTS number types that an await delivers. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { compareTyped } from './typed-executors.mjs';

const compile = source => compileSourceArtifact(source, { fileName: 'literals.ts' });
// TypeScript shows a union of literals for these results. A $ marks what only the async form has.
const functions = {
	missing: 'return b ? undefined : 1;',
	fraction: 'return b ? undefined : 1.5;',
	numbers: 'return b ? 3 : 4;',
	mixed: 'return b ? 3 : 2.5;',
	text: 'if (b) return "s"; return 6;',
	large: 'return b ? 5000000000 : 1;',
	byte: 'const k: u8 = 250; return b ? k : 1;',
};
const show = value => `(typeof ${value} === 'number' ? String(${value} / 2) + ' ' + String(${value} + 1) : String(${value}))`;
const uses = {
	direct: call => `const r = $await ${call}; out(${show('r')});`,
	held: call => `const p = ${call}; const r = $await p; out(${show('r')});`,
	variable: call => `let p = ${call}; const r = $await p; out(${show('r')});`,
	fallback: call => `const r = ($await ${call}) ?? 5; out(${show('r')});`,
	record: call => `const o = { v: $await ${call} }; out(${show('o.v')});`,
	list: call => `const l = [$await ${call}, $await ${call}]; out(${show('l[1]')});`,
	choice: call => `const r = $await (n > 0 ? ${call} : ${call}); out(${show('r')});`,
	assigned: call => `let r = $await ${call}; r = $await ${call}; out(${show('r')});`,
};
const program = `let n: i32 = 1, all = ''; function out(t: string) { all += t + ' '; }
${Object.entries(functions).map(([name, body]) => `$async function ${name}(b: boolean) { ${body} }
function ${name}Pass(b: boolean) { return ${name}(b); }`).join('\n')}
${Object.entries(uses).map(([name, use]) => `$async function ${name}Use(b: boolean) { ${Object.keys(functions).flatMap(fn => [fn, fn + 'Pass']).map(fn => `{ ${use(fn + '(b)')} }`).join(' ')} console.log(all); all = ''; }`).join('\n')}
$async function main() { for (const b of [true, false]) { ${Object.keys(uses).map(name => `$await ${name}Use(b);`).join(' ')} } }
main();`;
const results = [['undefined', 'undefined', '1 4', '1.5 4', 's', '2500000000 5000000001', '125 251'],
	['0 2', '0.75 2.5', '2 5', '1.25 3.5', '3 7', '0 2', '0 2']];
// 5 takes the type of the value that it replaces.
const replaced = ['2 6', '2.5 6', ...results[0].slice(2)];
const line = row => row.flatMap(text => [text, text]).join(' ') + ' ';
const expected = results.flatMap((row, i) => Object.keys(uses).map(name => line(name === 'fallback' && !i ? replaced : row)));

for (const form of ['async', 'ordinary']) test(`an ${form} result with literals keeps its stored number type`, { timeout: 420000 }, t =>
	compareTyped(t, form === 'async' ? program.replaceAll('$', '') : program.replace(/\$(async|await) /g, ''), expected, () => {}));

test('a promise in a field, a list, a callback or a declared type delivers its number type', { timeout: 420000 }, t => compareTyped(t, `
async function g(b: boolean) { return b ? 3.5 : undefined; }
async function k(b: boolean) { return b ? 3 : 4; }
async function declared(b: boolean): Promise<1 | 2> { return b ? 1 : 2; }
class A { p = g(true); get q() { return g(false); } async run(b: boolean) { return b ? 3 : undefined; } }
async function main() {
	const a = new A(), o = { p: g(true) }, l = [g(true), g(false)];
	console.log(((await a.p) ?? 5) * 2, ((await a.q) ?? 5) * 2, ((await o.p) ?? 5) * 2, ((await l[1]!) ?? 5) * 2);
	console.log((await k(true).then(v => v / 2)), (await g(false).then(v => v ?? 5)) * 2, (await k(false).finally(() => { console.log('end'); })) + 0.5);
	for await (const v of [g(true), g(false)]) console.log((v ?? 5) * 2);
	const none: A | undefined = l.length > 5 ? a : undefined;
	console.log(((await none?.run(true)) ?? 5) / 2, ((await a.run(true)) ?? 5) / 2, (await declared(true)) + 0.5, (await declared(false)) / 2);
}
main();`, ['7 10 7 10', 'end', '1 10 4.5', '7', '10', '2 1 1.5 1'], () => {}));

test('a choice, a forwarded promise or a helper delivers the number type of its promises', { timeout: 420000 }, t => compareTyped(t, `
async function load(id: int) { return id > 0 ? 3 : undefined; }
async function half(id: int) { return id > 0 ? 1.5 : undefined; }
function get(id: int) { if (id === 0) return Promise.resolve(undefined); return load(id); }
function again(id: int) { return id > 5 ? get(id) : get(id - 1); }
async function chosen(id: int) { return id > 0 ? load(id) : 7; }
async function retry<T>(f: () => Promise<T>) { return await f(); }
const arrow = async (b: boolean) => b ? 3 : 4;
async function main(id: int, b: boolean) {
	const v = await (id !== 0 ? load(id) : undefined), w = await (b && half(id)), x = await (id > 9 ? load(id) : 5);
	console.log((v ?? 5) / 2, w === false ? 'no' : (w ?? 5) / 2, (x ?? 9) / 2);
	console.log(((await get(id)) ?? 5) / 2, ((await again(id)) ?? 5) / 2, ((await chosen(id)) ?? 9) / 2);
	const l = await Promise.all([1, 0].map(load)), m = await Promise.all([1, 0].map(half));
	console.log((l[0] ?? 5) / 2, (l[1] ?? 5) / 2, (m[0] ?? 5) / 2, (m[1] ?? 5) / 2);
	const r = await retry(async () => 5), q = await retry(async () => b ? 1 : undefined), h = await retry(async () => b ? 0.5 : undefined);
	console.log(r / 2, (q ?? 9) / 2, (h ?? 9) / 2);
	let sum = 0, real = 0.5; sum += await arrow(b); sum += await arrow(!b); real += await arrow(b);
	console.log(sum / 2, real, (await arrow(b)) / 2);
}
main(1, true).then(() => main(0, false));`, ['1 0.75 2', '1 2 1', '1 2 0.75 2.5', '2 0 0.25', '3 3.5 1',
	'2 no 2', '2 2 3', '1 2 0.75 2.5', '2 4 4.5', '3 4.5 2'], () => {}));

test('a number beside a promise takes the type of its place', { timeout: 420000 }, t => compareTyped(t, `
async function text(id: int): Promise<string> { return 's' + id; }
async function real(id: int): Promise<f64> { if (id < 0) throw new Error('low'); return id; }
async function reals(id: int): Promise<f64[]> { return [id]; }
async function point(id: int): Promise<{ v: f64 }> { return { v: id }; }
function half(v: Promise<string> | f64): f64 { return typeof v === 'number' ? v / 2 : 0; }
function literal(b: boolean): Promise<string> | f64 { return b ? 7 : text(1); }
function typed(b: boolean, n: int): Promise<string> | f64 { return b ? n : text(1); }
function either(b: boolean, n: int) { if (b) return real(1); return n; }
async function result(b: boolean): Promise<f64 | string> { return b ? 7 : text(1); }
async function nested(a: boolean, b: boolean, n: int, k: int) { const x = await (a ? (b ? n : k) : real(3)); return x / 2; }
async function three(k: int, n: int, x: f64): Promise<f64> { const v = await (k === 0 ? n : k === 1 ? x : text(1)); return typeof v === 'string' ? 0 : v / 2; }
async function main() {
	const a = literal(true), b = typed(true, 9), c = either(false, 5), d = await result(true), kept: (Promise<f64> | f64)[] = [];
	console.log(half(true ? 7 : text(1)), typeof a === 'number' ? a / 2 : 0, typeof b === 'number' ? b / 2 : 0, typeof c === 'number' ? c / 2 : 0, typeof d === 'number' ? d / 2 : 0);
	console.log(await nested(true, true, 5, 7), await nested(true, false, 5, 7), await nested(false, true, 5, 7), await three(0, 7, 2.5), await three(1, 7, 2.5), await three(2, 7, 2.5));
	for (const id of [1, -1]) kept.push(id > 0 ? 6.5 : real(3));
	for (const item of kept) console.log((await item) / 2);
	for await (const x of [real(3), 2, 2.5]) console.log(x / 4);
	const list = [real(3), 1]; list.push(5); for (const item of list) { const v = await item; console.log(v / 2); }
	for (const ok of [true, false]) { const l = await (ok ? reals(3) : [5, 6]), o = await (ok ? point(3) : { v: 5 }); console.log(l[0]! / 2, o.v / 2); }
	const cache = new Map<string, f64>([['a', 0.5]]); console.log(await (cache.get('a') ?? real(3)), (await (cache.get('b') ?? real(3))) / 2);
	console.log((await real(-1).catch(() => 1)) / 2, (await real(3).catch(() => 1)) / 2, (await real(-1).then(v => v + 1, () => 5)) / 2, (await real(-1).catch(async () => { await 0; return 5; })) / 2);
	console.log((await real(-1).catch(e => { console.log(e.message); return e.message === 'low' ? 3 : 0; })) / 2, (await real(3).then(v => { if (v > 2) return real(5); return v; })) / 2);
	const all = await Promise.all([real(3), real(-1).catch(() => 1)]); console.log(all.map(v => v / 2).join());
}
main();
`, ['3.5 3.5 4.5 2.5 3.5', '2.5 3.5 1.5 3.5 1.25 0', '3.25', '1.5', '0.75', '0.5', '0.625', '1.5', '0.5', '2.5', '1.5 1.5', '2.5 2.5',
	'0.5 1.5', '0.5 1.5 2.5 2.5', 'low', '1.5 2.5', '1.5,0.5'], () => {}));

test('a number or a fallback that the promise beside it cannot store is an error', () => {
	const whole = 'async function whole(id: int): Promise<int> { return id; } async function real(id: int): Promise<f64> { return id; }\n';
	const lost = /The Promises beside this value deliver 'i32', which cannot store it\. Convert the value/;
	for (const [source, message] of [
		['async function f(b: boolean) { return await (b ? whole(1) : 6.5); }', lost],
		['async function f(b: boolean, w: i64) { return await (b ? whole(1) : w); }', lost],
		['const cache = new Map<string, f64>(); async function f() { return await (cache.get("a") ?? whole(1)); }', lost],
		['async function f() { return await whole(1).catch(() => 0.5) / 2.0; } f();', /The numeric type of an operand is not known here\. Declare the type of the variable, record or callback/],
		['async function f(k: int) { return await real(1).catch(() => k) / 2.0; } f(1);', /The numeric type of an operand is not known here\. Declare the type of the variable, record or callback/],
	]) assert.throws(() => compile(whole + source), message, source);
	// Text takes both types, and so does a result that nothing calculates with.
	compile(whole + 'async function f() { return await whole(1).catch(() => 0.5); } f().then(v => console.log(v));');
	compile(whole + 'async function f(k: int) { console.log(await real(1).catch(() => k)); } f(1);');
	compile(whole + 'async function f(k: int) { return await real(1).catch((): f64 => k); }');
});

test('promises with different number types cannot take the place of each other', () => {
	const pair = `async function g(b: boolean) { return b ? 3 : undefined; } async function h(b: boolean) { return b ? undefined : 4.5; }`;
	const same = /These Promises deliver different numeric types\. Declare the same result type/;
	for (const [use, message = same] of [['const r = await (b ? g(b) : h(b));'], ['const p = b ? g(b) : h(b); const r = await p;'], ['const r = await either(b);'],
		['const p = none() ?? h(b); const r = await p;'], ['const p = b && g(b) || h(b); const r = await p;'],
		['const r = await mixed(b);', /This Promise delivers 'i32', but the function returns 'f32'\. Return the awaited value/]])
		assert.throws(() => compile(`${pair} function either(b: boolean) { if (b) return g(b); return h(b); }
function none(): undefined | ReturnType<typeof g> { return undefined; }
${use.includes('mixed') ? 'async function whole(b: boolean) { return b ? 3 : 4; } async function mixed(b: boolean) { if (b) return whole(b); return 0.5; }' : ''}
async function main(b: boolean) { ${use} console.log((r ? r : 5) / 2); } main(true);`), message, use);
	// The awaited value converts.
	compile('async function whole(b: boolean) { return b ? 3 : 4; } async function mixed(b: boolean) { if (b) return await whole(b); return 0.5; } mixed(true);');
});

// Chains such as p2 = b ? p1 : p1 and function f2(b) { return b ? f1(b) : f1(!b); } visit each value once.
test('the time to compile functions that forward promises grows with their number', { timeout: 60000 }, () => {
	compile(`async function f0(b: boolean) { return b ? 3 : undefined; }
${Array.from({ length: 40 }, (_, i) => `function f${i + 1}(b: boolean) { return b ? f${i}(b) : f${i}(!b); }`).join('\n')}
async function main() { console.log((await f40(true)) ?? 5); } main();`);
	for (const [type, use] of [['Promise<f64[]>', '(await p40)'], ['f64[]', 'p40']]) compile(`${type[0] === 'P' ? 'async ' : ''}function p(id: int): ${type} { return [id]; }
async function main(k: int) { const p0 = p(1); ${Array.from({ length: 40 }, (_, i) => `const p${i + 1} = k === ${i} ? p${i} : p${i};`).join(' ')} console.log(${use}[0]! / 2); } main(1);`);
});

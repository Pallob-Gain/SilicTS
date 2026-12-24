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

test('promises with different number types cannot take the place of each other', () => {
	const pair = `async function g(b: boolean) { return b ? 3 : undefined; } async function h(b: boolean) { return b ? undefined : 4.5; }`;
	for (const use of ['const r = await (b ? g(b) : h(b));', 'const p = b ? g(b) : h(b); const r = await p;', 'const r = await either(b);'])
		assert.throws(() => compile(`${pair} function either(b: boolean) { if (b) return g(b); return h(b); }
async function main(b: boolean) { ${use} console.log((r ?? 5) / 2); } main(true);`), /number|numeric type of this value is not known here/, use);
});

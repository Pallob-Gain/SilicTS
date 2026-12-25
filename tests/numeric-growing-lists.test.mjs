// SilicTS lists that get their number type from the values they receive. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSource } from '../compiler/index.mjs';
import { compareTyped } from './typed-executors.mjs';

const refused = (source, message) => assert.throws(() => compileSource(source, { fileName: 'lists.ts' }), message);

// Each form delivers [3, 6], or [0.5, 1], from the numbers [1, 2].
const bodies = {
	returned: '{ return [1, 2].map(x => x * F); }',
	variable: '{ const list = [1, 2].map(x => x * F); return list; }',
	filtered: '{ return [1, 2, 90].map(x => x * F).filter(x => x < 7); }',
	grown: '{ const list = []; for (const x of [1, 2]) list.push(x * F); return list; }',
	'two results': '{ if (n > 5) return [7]; return [1, 2].map(x => x * F); }',
	record: '{ return { list: [1, 2].map(x => x * F) }.list; }',
};
const owners = {
	function: (body, async) => [`${async}function make(n: int) ${body}`, 'make(3)'],
	arrow: (body, async) => [`const make = ${async}(n: int) => ${body};`, 'make(3)'],
	method: (body, async) => [`class Maker { ${async}make(n: int) ${body} } const maker = new Maker();`, 'maker.make(3)'],
	forwarded: (body, async) => [`${async}function first(n: int) ${body} ${async}function make(n: int) { return first(n); }`, 'make(3)'],
};
const reads = [
	['let total: f64 = 0; for (const x of LIST) total += x; console.log(total);', v => v[0] + v[1]],
	['const list = LIST; list.push(4); console.log(list.map(x => x + 1).join());', v => [...v, 4].map(x => x + 1).join()],
	['console.log(LIST[1]! / 4);', (v, whole) => whole ? Math.trunc(v[1] / 4) : v[1] / 4],
	['console.log([...LIST, 5].reduce((a, b) => a + b));', v => v[0] + v[1] + 5],
];
for (const async of ['', 'async ']) test(`${async || 'ordinary '}functions deliver a computed list with its number type`, async t => {
	const source = [], expected = [];
	for (const [i, owner] of Object.values(owners).entries()) for (const [j, body] of Object.values(bodies).entries()) for (const factor of ['3', '0.5']) {
		const whole = factor === '3' || body.includes('return [7]'), [read, model] = reads[(i + j + (whole ? 0 : 1)) % reads.length];
		const [declaration, call] = owner(body.replaceAll('F', whole ? '3' : factor), async);
		source.push(`{ ${declaration} ${read.replace('LIST', async ? `(await ${call})` : call)} }`);
		expected.push(String(model(whole ? [3, 6] : [0.5, 1], whole)));
	}
	// Every block of a program has its own functions.
	for (let i = 0; i < source.length; i += 24) await compareTyped(t, source.slice(i, i + 24).join('\n'), expected.slice(i, i + 24), () => {});
});

test('a list declared by [] alone takes the type of all values that it receives', t => compareTyped(t, `
	let total: f64 = 0;
	const n: i32 = 3, w: i64 = 5000000000, b: u8 = 200;
	enum Mode { Off, On }
	class Item { size: int = 4; }
	const whole = []; whole.push(n); whole.push(1);
	const exact: i32[] = whole;
	console.log(exact.length, whole[0]! / 2);
	const wide = []; wide.push(w); wide.push(1);
	for (const x of wide) if (x === 5000000000) console.log('wide', wide.length);
	const bytes = []; bytes.push(b); bytes.push(1);
	for (const x of bytes) total += x + x;
	console.log(total);
	const mixed = []; mixed.push(1); mixed.push(2.5);
	for (const x of mixed) total += x;
	console.log(total, mixed.map(x => x * 2).join());
	const modes = []; for (const mode of [Mode.Off, Mode.On]) modes.push(mode);
	const same: Mode[] = modes;
	console.log(same.length, modes[1] === Mode.On);
	const rows = []; for (const x of [1, 2]) rows.push([x, 2].map(v => v * 2));
	for (const row of rows) for (const x of row) total += x;
	console.log(total, rows.length);
	const parts = []; for (const x of [1, 2]) { parts.push(x * 2); parts.push(new Item()); }
	for (const part of parts) total += part instanceof Item ? part.size : part;
	console.log(total);
	const holes = []; for (const x of [1, 2]) holes.push(x > 1 ? x * 2 : undefined);
	for (const x of holes) if (x !== undefined) total += x;
	console.log(total, holes.length);
	const late = []; for (const x of [1, 2]) late.push(x * 2);
	for (const x of late) total += x;
	late.push(9.5);
	for (const x of late) total += x;
	console.log(total, late.length);
	const front = []; front.push(2); front.unshift(7);
	console.log(front.join(), front[0]! / 2);
	const slots = [1, 2.5, 3] as const, unclear = [];
	for (const x of slots) unclear.push(x);
	total = 0;
	for (const x of unclear) total += x;
	unclear.forEach(x => { total += x; });
	console.log(total, unclear.join(), unclear.includes(2.5));
`, ['2 1', 'wide 2', '402', '405.5 2,5', '2 true', '419.5 2', '433.5', '437.5 2', '459 3', '7,2 3', '13 1,2.5,3 true'], () => {}));

test('a list of constants with different types needs a declared type', () => {
	const fill = 'const slots = [1, 2.5, 3] as const; let total: f64 = 0; const list = []; for (const x of slots) list.push(x);';
	const message = /The numeric type of this value is not known here/;
	refused(`${fill} for (const x of list) total = total + x;`, message);
	refused(`${fill} for (const x of [...list]) total = total + x;`, message);
	refused(`${fill} const alias = list; for (const x of alias) total = total + x;`, message);
	refused(`${fill} list.forEach(x => { total = total * 2 + x; }); console.log(list.map(x => x + 1).join());`, message);
	// Text and equality need no number type.
	compileSource(`${fill} console.log(list.join(), list.length, list.includes(2.5));`, { fileName: 'lists.ts' });
});

test('a list made by map() takes the type of its callback beside a list of this type', async t => {
	await compareTyped(t, `
		function run(l: i32[], n: i32): i32 { const a = n > 1 ? l.map(x => x + n) : l; a.push(2147483647); return a.length + a[0] + a[a.length - 1] / 2; }
		console.log(run([1, 2, 3], 4), run([1, 2, 3], 0));
		function size(l: i32[]): i32 { return l.length + l[0]; }
		function cut(l: i32[], n: i32): i32 { return size(l.map(x => x + n).slice(0, 2)); }
		console.log(cut([1, 2, 3], 4));
		const l: u8[] = [250, 7], pair = [l.map(x => u8((x + 10) & 255)), l], m = new Map([[1, l.map(x => u8(x / 2))], [2, l]]);
		console.log(pair[0][1], pair[1][0], m.get(1)![0], m.get(2)![0]);
		const c = l.map((x): u8 => x), d = c.length > 1 ? c.map(x => x / 2.0) : [0.5];
		console.log(d[0], d.map(x => x * 2)[1]);
		function pick(l: f32[]) { return l.length > 1 ? l.map(x => x * 0.5) : l; }
		console.log(pick([0.5, 0.25])[0], pick([0.5])[0]);
		function twice(l: i32[], k: i32) { let r = l; for (let i = 0; i < k; i++) r = r.map(x => x * 2); return r; }
		console.log(twice([1, 2], 3).join());
		function above(l: i32[]) { return l.length > 1 ? l.map(x => x + 1).filter(x => x > 1) : l; }
		console.log(above([3, 9, 4]).join(), above([1]).join());
	`, ['1073741832 1073741828', '7', '17 250 125 250', '125 7', '0.25 0.5', '8,16', '4,10,5 1'], () => {});
	refused('function f(l: i32[], b: boolean) { return b ? l.map(x => x * 0.5) : l; } console.log(f([1, 2], true).join(), f([1], false).join());', /An existing array cannot change its numeric element type/);
});

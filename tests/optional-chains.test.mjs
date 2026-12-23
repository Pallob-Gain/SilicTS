// SilicTS optional chain lowering checks. Project license not selected.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import test from 'node:test';
import { compileSource } from '../compiler/index.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
import { compareTyped } from './typed-executors.mjs';

const compile = (source, fileName = 'main.ts', files = {}) => compileSource(source, { fileName, files });

// Each step runs once after an explicit check and once in a chain. Division
// exposes a wrong numeric kind, since only an integer kind truncates.
const members = {
	sequences: [
		['string', "'hello'", ['.length / 2', '[1]', '[4].length / 1', '.slice(1).length / 3', ".indexOf('l') / 2", ".split('l').length / 2",
			".split('l')[1].length / 1", '.replace(/l/g, "x")', '.search(/l/) / 2', '.at(-1)', '.at(9)', '.charCodeAt(0) / 3']],
		['int[]', '[4, 5, 6]', ['.length / 2', '[1] / 2', '.at(-1)', '.slice(1).length / 2', '.join("-")', '.indexOf(6) / 2',
			'.map((v: int): int => v * 3)[1] / 2', '.reduce((p: int, v: int): int => p + v, 1) / 3', '.push(7) / 3', '.pop()']],
		['[int, string]', "[3, 'abc']", ['[0] / 2', '[1].length / 2']],
		['readonly string[]', "['ab', 'cde']", ['.length / 2', '[1].length / 2']],
		['Map<int, string>', "new Map<int, string>([[1, 'abc']])", ['.size / 1', '.get(1)', '.get(9)', '.has(1)']],
		['Set<int>', 'new Set<int>([1, 2, 3])', ['.size / 2', '.has(2)']],
		['RegExp', '/l+o/', ['.source.length / 3', '.test("hello")', '.exec("hello")!.index / 2']],
		['RegExpExecArray', "/(l)l/.exec('hello')!", ['.index / 2', '.length / 2', '[0].length / 2']],
		['Item', "new Item('abc', [1, 2, 3])", ['.name.length / 2', '.items.length / 2', '.items[1] / 2', '.count / 2', '.add(6) / 2',
			'.self().self().items.length / 2']],
	],
	carriers: [
		['Uint8Array', 'new Uint8Array([4, 5, 6])', ['.length / 2', '.byteLength / 2', '[1] / 2', '.at(9)', '.subarray(1).length / 2',
			'.indexOf(6) / 2', '.map((v: u8) => v)[1] / 2', '.join("-")', '.buffer.byteLength / 2']],
		['Float32Array', 'new Float32Array([1.5, 2])', ['.length / 2', '[0] / 2', '.byteLength / 3']],
		['Float64Array', 'new Float64Array([1.5, 2])', ['.length / 2', '[0] / 2']],
		['PackedArray<u32>', 'new PackedArray<u32>([1, 7])', ['.length / 2', '[1] / 2']],
		['Buffer', "Buffer.from('hello')", ['.length / 2', '[0] / 3', '.toString("hex")', '.readUInt16LE(0) / 5']],
		['ArrayBuffer', 'new ArrayBuffer(9)', ['.byteLength / 2', '.slice(2).byteLength / 2']],
		['DataView', 'new DataView(new ArrayBuffer(9))', ['.byteLength / 2', '.getInt16(0) / 2']],
		['Date', 'new Date(86400000)', ['.getTime()', '.getUTCFullYear() / 4', '.toISOString().length / 5']],
		['Error', "new Error('boom')", ['.message', '.message.length / 3', '.name.length / 2']],
		['bigint', '12345n', ['.toString().length / 2']],
	],
};

function parity(rows) {
	const functions = rows.map(([type, value, steps], i) => {
		const plain = steps.map(step => `\${v${step}}`);
		const chain = steps.map(step => {
			const [, read, rest] = /^(.*?)( \/ \d+)?$/.exec(step), open = read[0] === '.' ? '?' : '?.';
			return rest ? `\${(v${open}${read} ?? 0)${rest}}` : `\${v${open}${read}}`;
		});
		return `function make${i}(x: boolean): ${type} | undefined { return x ? ${value} : undefined; }
			function plain${i}(v: ${type}): string { return \`${plain.join(' ')}\`; }
			function chain${i}(v: ${type} | undefined): string { return \`${chain.join(' ')}\`; }
			console.log('${i} ' + (plain${i}(make${i}(true)!) === chain${i}(make${i}(true))) + ' ' + chain${i}(make${i}(false)));`;
	});
	return `import { Buffer } from '@silicts/buffer';
		class Item {
			name: string; items: int[];
			constructor(name: string, items: int[]) { this.name = name; this.items = items; }
			get count(): int { return this.items.length; }
			add(n: int): int { return this.items.length + n; }
			self(): Item { return this; }
		}
		${functions.join('\n')}`;
}

for (const [name, rows] of Object.entries(members)) test(`${name}: a chain step has the value of the step after a check`, t =>
	compareTyped(t, parity(rows), rows.map(([, , steps], i) =>
		`${i} true ${steps.map(step => / \/ \d+$/.test(step) ? '0' : 'undefined').join(' ')}`), () => {}));

// Reactive bindings and received buffers need a host, not a native build.
async function checkHosts({ input, runtime }) {
	async function run(source, commands, fileName, status = 0, files = {}) {
		await writeFile(input, compile(source, fileName, files));
		const result = spawnSync(runtime, [input], { input: `${commands}\nquit\n`, encoding: 'latin1', windowsHide: true, timeout: 15000 });
		assert.ifError(result.error);
		assert.equal(result.status, status, result.stderr);
		return decodeOutput(result.stdout);
	}
	const view = `import { state } from '@silicts/core';
		import { createDisplay } from '@silicts/display';
		import { View, Text, Button, render } from '@silicts/ui';
		const display = createDisplay({ width: 320, height: 240 });
		function text(n: int): string | undefined { return n > 0 ? 'hello' : undefined; }
		function App() {
			const n = state(0), s = state('ab');
			return <View><Button onClick={() => { n.value++; s.value = 'abcdef'; }}>go</Button>
				<Text>{(text(n.value)?.length ?? 9) / 2}</Text><Text>{text(n.value)?.length === 5 ? 'equal' : 'other'}</Text>
				<Text>{text(n.value)?.slice(1) ?? 'none'}</Text><Text>{text(n.value)?.[n.value] ?? '-'}</Text><Text>{s.value?.length / 2}</Text></View>;
		}
		render(App, { display });`;
	const [first] = await run(view, '', 'main.tsx');
	const labels = frame => frame.widgets.filter(widget => widget.kind === 'Text').map(widget => widget.text);
	assert.deepEqual(labels(first), ['4', 'other', 'none', '-', '1']);
	const button = first.widgets.find(widget => widget.kind === 'Button');
	const clicked = await run(view, `click ${button.id}`, 'main.tsx');
	assert.deepEqual(labels(clicked.at(-1)), ['2', 'equal', 'ello', 'e', '3']);

	const frames = await run(`import { spi, uart } from '@silicts/hardware';
		const serial = uart.open({ port: 'UART1', pins: { tx: 17, rx: 18 }, baudRate: 115200 });
		const bus = spi.open({ port: 'SPI2', pins: { sck: 12, mosi: 11, miso: 13 } });
		serial.onData(input => {
			const reply = bus.transfer(new Uint8Array([1, 2, 3]), 1000000, 0), none = bus.transfer(new Uint8Array([1]), 1000000, 0);
			console.log(\`\${reply?.length === 3} \${reply?.[2]} \${reply?.[3]} \${reply?.[-1]} \${(reply?.[0] ?? 1) / 4} \${reply?.toString('hex').length} \${none?.length} \${input?.length === 1}\`);
		});`, 'spi 2 aabbcc\nserial 1 7f', 'main.ts');
	assert.deepEqual(frames.flatMap(frame => frame.logs), ['true 204 undefined undefined 42 6 undefined true']);

	// The type of an asserted member has no undefined, whatever follows it.
	const [asserted] = await run(`function f(x: boolean): { run?: () => int } | undefined { return x ? { run: (): int => 4 } : undefined; }
		const v: int = f(true)?.run!?.(); console.log('' + v / 2); const w: int = f(false)?.run!?.(); console.log('' + w);`, '', 'main.ts', 1);
	assert.deepEqual([asserted.logs, asserted.failure?.message], [['2'], 'panic: unwrap of null or undefined']);

	// A JavaScript library cannot annotate a local variable.
	const library = `/** @param {f64[]} l @param {int} i @returns {string} */
		export function has(l, i) { if (l?.[i]) return 'yes'; return 'no'; }
		/** @param {f64[]} l @param {int} i @returns {f64} */
		export function half(l, i) { const v = l?.[i]; if (v === undefined) return -1; return (v ?? 5) / 2; }
		/** @param {f64[]} l @param {int} i @returns {f64} */
		export function read(l, i) { const v = l?.[i]; return v; }`;
	const [script] = await run(`import { half, has, read } from './library.js'; const l: f64[] = [1, 3];
		console.log(has(l, 1) + has(l, 9) + half(l, 1) + half(l, 9) + read(l, 1)); read(l, 9);`, '', 'main.ts', 1, { 'library.js': library });
	assert.deepEqual([script.logs, script.failure?.message], [['yesno1.5-13'], 'panic: unwrap of null or undefined']);
}

// One program covers all contexts, since each native comparison links twice.
test('a chain keeps kinds, order and effects in conditions, calls, await and yield', t => compareTyped(t, `
	interface Item { name: string; items: int[]; big: i64 }
	interface Task { run?: (x: int) => int; next?: Task }
	interface Scale { by: int; run?(x: int): int }
	interface Bound { by: int; run?: (this: Bound, x: int) => int }
	function text(x: boolean): string | undefined { return x ? 'hello' : undefined; }
	function item(x: boolean): Item | undefined { return x ? { name: 'abc', items: [1, 2], big: 9007199254740993 } : undefined; }
	function list(x: boolean): string[] | undefined { return x ? ['ab', 'cde'] : undefined; }
	function task(x: boolean): Task | undefined { return x ? { next: { run: (x: int): int => x * 3 } } : undefined; }
	function half(n?: int): int { return (n ?? 8) / 2; }
	function kinds(): void {
		const a = text(true), b = text(false);
		if (a?.length === 5) console.log('equal'); else console.log('WRONG');
		console.log(\`\${a?.length !== 5} \${b?.length === 5} \${b?.length === undefined} \${5 === a?.length} \${a?.length === a?.length}\`);
		console.log('' + (a?.length ?? 0));
		switch (a?.length) { case 5: console.log('five'); break; default: console.log('WRONG'); }
		console.log(\`\${half(a?.length)} \${half(b?.length)} \${a?.length ? 'yes' : 'no'} \${b?.length ? 'yes' : 'no'} \${typeof a?.length} \${typeof b?.length}\`);
		const wide: f32 | undefined = a?.length; const byte: u8 = a?.length ?? 3; const long: i64 = a?.length ?? 2;
		console.log(\`\${(wide ?? 0) / 2} \${byte / 2} \${long / 2}\`);
		console.log(\`\${(item(true)?.name.length ?? 0) / 2} \${item(true)?.items.length! / 2} \${item(false)?.items.length ?? 7} \${item(true)?.big}\`);
		const table = new Map<int, string>([[1, 'xyz']]);
		console.log(\`\${table.get(1)?.length === 3} \${table.get(2)?.length === 3} \${(table.get(1)?.length ?? 0) / 2}\`);
		const pair: [int, string] | undefined = table.size === 1 ? [7, 'ab'] : undefined;
		console.log(\`\${pair?.length === 2} \${(pair?.length ?? 0) / 2}\`);
	}
	function order(): void {
		let log = '';
		function rows(x: boolean): int[][] | undefined { log += 'b'; return x ? [[4, 5], [6]] : undefined; }
		function key(k: int): int { log += k; return k; }
		const c = rows(true)?.[key(0)][key(1)], d = rows(false)?.[key(0)][key(1)], e = rows(true)?.[key(1)].slice(key(0), key(1)).length;
		console.log(\`\${(c ?? 0) / 2} \${d === undefined} \${e === 1} \${log}\`);
		let reads = 0;
		class Source { get items(): int[] | undefined { reads++; return reads < 3 ? [1, 2, 3, 4, 5] : undefined; } }
		const source = new Source();
		console.log(\`\${(source.items?.length ?? 0) / 2} \${(source?.items?.[1] ?? 0) / 2} \${(source.items?.length ?? 8) / 2} \${reads}\`);
		let numbers: int[] | undefined = [1, 2, 3, 4];
		function drop(): int { numbers = undefined; return 1; }
		console.log(\`\${numbers?.slice(drop()).length === 3} \${numbers === undefined}\`);
		log = '';
		console.log(\`\${('x' + key(1))?.length / 2} \${log}\`);
		const scale: Scale = { by: 4, run(x: int): int { return this.by * x; } }, none: Scale = { by: 1 };
		function pick(x: Scale): Scale { log += 'p'; return x; }
		console.log(\`\${(pick(scale).run?.(key(3)) ?? 0) / 5} \${pick(none).run?.(key(3))} \${'abc'.slice?.(1).length} \${log}\`);
	}
	async function wait(n: int): Promise<int> { return n; }
	async function run(): Promise<int> {
		const names = list(true), n = names?.[await wait(1)].length ?? 0, m = names?.slice(await wait(1)).length ?? 9;
		const absent = list(false)?.slice(await wait(1)).length ?? 7;
		return n * 100 + m * 10 + absent / 2;
	}
	function* generate(): Generator<int, undefined, undefined> { yield (list(true)?.length ?? 0) / 2; yield (list(false)?.length ?? 6) / 4; return undefined; }
	function calls(): void {
		for (const value of generate()) console.log('' + value);
		const names = list(true);
		console.log('' + names?.map((v: string): int => (names?.length ?? 0) * v.length).join('-'));
		console.log(\`\${task(true)?.run?.(2)} \${task(true)?.next?.run?.(3)} \${task(true)?.next?.run!(4)} \${(task(true)?.next?.run)!(5)} \${task(false)?.next?.run?.(3)}\`);
		const bound: Bound = { by: 3, run: function (this: Bound, x: int): int { return this.by * x; } };
		function find(x: boolean): Bound | undefined { return x ? bound : undefined; }
		console.log(\`\${find(true)?.run!?.(5)} \${(find(true)?.run)!(5)} \${(find(true)?.run)?.(5)} \${(find(false)?.run)?.(5)} \${bound.run?.(5)}\`);
	}
	kinds(); order(); calls();
	run().then((v: int) => { console.log('' + v); });
`, ['equal', 'false false true true true', '5', 'five', '2 4 yes no number undefined', '2.5 2 2',
	'1 1 7 9007199254740993', 'true false 1', 'true 1',
	'2 true true b01bb101', '2 1 4 3', 'true true', '1 1', '2 undefined 2 1p3p',
	'1', '1', '4-6', 'undefined 9 12 15 undefined', '15 15 15 undefined 15', '313'], () => {}));

// TypeScript shows an f64 as number and adds undefined to a chain, so only
// the declaration still has the width of a field read with a string key.
test('a string key or a tuple slot in a chain has its declared width', t => compareTyped(t, `
	class Row {
		n: int = 7; f: f32 = 0.1; d: f64 = 0.1; big: u64 = 18446744073709551615; maybe?: int = 9; none: f64 | null = 0.1;
		get half(): f64 { return this.d / 2; }
	}
	type Slots = [int, f32, i64, u64];
	const wide: i64 = 9007199254740993, most: u64 = 18446744073709551615, seven: f64 = 7, point: f32 = 0.5;
	const same: int | undefined = [7][0], slots: Slots = [7, 0.1, wide, most];
	function row(x: boolean): Row | undefined { return x ? new Row() : undefined; }
	function tuple(x: boolean): Slots | undefined { return x ? slots : undefined; }
	function scale(x: f32): f32 { return x / 2; }
	function show(x?: f32): string { return x === undefined ? 'none' : '' + x / 2; }
	const w = row(true), z = row(false), t = tuple(true), u = tuple(false), list: f32[] = [];
	function compare(): void {
		console.log(\`\${w?.['d'] === 0.1} \${w?.['d'] !== 0.1} \${w?.['big'] === 18446744073709551615} \${z?.['d'] === 0.1} \${w?.['half'] === 0.05} \${(w?.['d'])! === 0.1}\`);
		if (w?.['d'] === 0.1) console.log('equal'); else console.log('WRONG');
		console.log(\`\${w?.['n'] === seven} \${w?.['n'] === same} \${w?.['n'] === point} \${w?.['none'] === 0.1} \${w?.['maybe']! / 2}\`);
		console.log(\`\${t?.[1] === point} \${t?.[2] === 9007199254740993} \${t?.[3] === 18446744073709551615} \${t?.[0] === seven} \${t?.[0] === point} \${u?.[3] === most}\`);
	}
	function convert(): void {
		console.log(\`\${w?.['n']! / 2} \${(w?.['n'] ?? 0) / 2} \${(w?.['f'] ?? 0) / 2} \${(z?.['f'] ?? 3) / 2} \${t?.[0]! / 2} \${(t?.[1] ?? 0) / 2} \${(u?.[2] ?? 9) / 2}\`);
		const a: f32 = w?.['n'] ?? 0, b: f32 = t?.[0] ?? 0, c: f32 | undefined = w?.['n'], d: f32 | undefined = u?.[0];
		list.push(w?.['n'] ?? 0); list.push(t?.[0] ?? 0);
		console.log(\`\${a / 2} \${b / 2} \${(c ?? 0) / 2} \${d} \${list[0] / 2} \${list[1] / 2} \${scale(w?.['n'] ?? 0)} \${scale(t?.[0] ?? 0)}\`);
		console.log(\`\${show(w?.['n'])} \${show(z?.['n'])} \${show(t?.[0])} \${show(u?.[0])}\`);
		const plain = new Row();
		console.log(\`\${(plain['maybe'] ?? 0) / 2} \${plain['none'] === 0.1} \${scale(plain['maybe'] ?? 0)}\`);
	}
	compare(); convert();
`, ['true false true false true true', 'equal', 'true true false true 4', 'false true true true false false',
	'3 3 0.05 1.5 3 0.05 4', '3.5 3.5 3.5 undefined 3.5 3.5 3.5 3.5', '3.5 none 3.5 none', '4 true 4.5'], () => {}));

test('an optional index keeps a missing element undefined until a step needs it', t => compareTyped(t, `
	const wide: i64 = 4294967297, unsigned: u64 = 2, low: i8 = -1, least: int = -2147483648;
	function bytes(): Uint8Array | undefined { return new Uint8Array([4, 5, 6]); }
	function list(): int[] | undefined { return [4, 5, 6]; }
	function text(): string | undefined { return 'abc'; }
	const a = bytes(), b = list(), c = text();
	console.log(\`\${a?.[wide]} \${(a?.[unsigned] ?? 0) / 4} \${a?.[low]} \${a?.[least]} \${a?.[3]} \${a?.[2]}\`);
	console.log(\`\${b?.[wide]} \${(b?.[unsigned] ?? 0) / 4} \${b?.[low]} \${b?.[least]} \${b?.[3]} \${b?.[2]}\`);
	console.log(\`\${c?.[wide]} \${c?.[unsigned]} \${c?.[low]} \${c?.[least]} \${c?.[3]} \${c?.[3]?.length}\`);
	const record: Record<string, int> = { one: 9 }, xs: int[] = [7], names: string[] = ['ab'];
	console.log(\`\${(record?.['six'] ?? 5) / 2} \${(record?.one ?? 4) / 2} \${(xs?.[9] ?? 3) / 2} \${xs?.[9] === undefined} \${xs?.[0] === 7}\`);
	console.log(\`\${(names?.[9]?.length ?? 6) / 4} \${names?.[0]?.length === 2} \${names?.[0].length / 2} \${names?.[0]!.length / 2}\`);
	console.log('' + names?.[3].length);
`, ['undefined 1 undefined undefined undefined 6', 'undefined 1 undefined undefined undefined 6', 'undefined c undefined undefined undefined undefined',
	'2 4 1 true true', '1 true 1 1'], () => {}, 'panic: index 3.0 outside sequence of length 1', checkHosts));

// TypeScript gives these reads the plain element type, and narrows an
// annotated variable to it. Undefined must still survive every later test.
const reads = `
	interface Row { t: string; n: int }
	type Work = (x: int) => int;
	const l: int[] = [4, 5, 6], reals: f64[] = [0.1, 2.5], rows: Row[] = [{ t: 'x', n: 7 }], flags: boolean[] = [true, false];
	const h: Record<string, int> = { a: 1 }, bytes = new Uint8Array([8]), names: string[] = ['ab'];
	const works: Work[] = [(x: int): int => { console.log('work ' + x); return x; }], table: Record<string, Work> = { k: works[0] };
	function need(q: int): int { return q / 2; }
	function half(q?: int): int { return (q ?? 9) / 2; }`;
test('a missing element can be tested, dropped or stored where undefined is allowed', t => compareTyped(t, `${reads}
	class Mark { id: int = 1; }
	const marks: Mark[] = [new Mark()], jobs: Promise<int>[] = [Promise.resolve(3)];
	function tests(): void {
		let i: int = 0;
		while (l?.[i]) i++;
		for (let j: int = 0; l?.[j]; j++) i += l[j];
		if (h?.['a'] && !h?.['b'] && !flags?.[9] && flags?.[0]) console.log('' + i);
		if (flags?.[9] || names?.[4] || rows?.[2]) console.log('WRONG');
		console.log(\`\${l?.[5] ? 'y' : 'n'} \${h?.['b'] || 'none'} \${(h?.['b'] || 7) / 2} \${((h?.['b'] && 3) ?? 5) / 2} \${l?.[0] && rows?.[0]?.t && !rows?.[1]?.t}\`);
		console.log(\`\${typeof l?.[3]} \${typeof l?.[0]} \${bytes?.[9] ? 'y' : 'n'} \${(l.length > 2 ? l?.[9] : 1) ?? 8} \${l?.[3]} \` + rows?.[9]?.t);
		console.log(l?.[7], reals?.[0], flags?.[9], names?.[0]);
		switch (l?.[9]) { case 4: console.log('WRONG'); break; case undefined: console.log('absent'); }
		if (marks?.[3] instanceof Mark || !(marks?.[0] instanceof Mark)) console.log('WRONG');
		void l?.[4]; l?.[7]; works?.[4]?.(1); works?.[0]?.(2); table?.['z']?.(3); table?.['k']?.(4);
	}
	function first<T>(list: T[]): T | undefined { return list?.[0]; }
	function at(list: int[], i: int): int | undefined { return list?.[i]; }
	function narrow(list: int[] | undefined, i: int): int { if (!list) return 0; const v: int | undefined = list?.[i]; return (v ?? 9) / 2; }
	function start(q: int | undefined = l?.[9]): int { return (q ?? 5) / 2; }
	function stores(): void {
		const empty: int[] = [], v: int | undefined = l?.[3], w: int | undefined = v, wide: f64 | undefined = l?.[1], none: f64 | undefined = l?.[9];
		console.log(\`\${v} \${(v ?? 5) / 2} \${(v || 7) / 2} \${v && v > 3 ? 'y' : 'n'} \${half(v)} \${half(l?.[1])} \${(w ?? 7) / 2} \${(wide ?? 1) / 2} \${(none ?? 1) / 2}\`);
		console.log(\`\${first(l)} \${first(empty)} \${at(l, 3)} \${(at(l, 1) ?? 0) / 2} \${narrow(l, 9)} \${narrow(l, 1)} \${start()} \${start(8)}\`);
		const list: (int | undefined)[] = [v, l?.[1]], box: { v: int | undefined } = { v }, flag: boolean | undefined = flags?.[9], row: Row | undefined = rows?.[9];
		list.push(l?.[9]);
		console.log(\`\${(list[0] ?? 5) / 2} \${(list[1] ?? 9) / 2} \${list[2]} \${(box.v ?? 6) / 4} \${flag ? 'y' : 'n'} \${flag ?? true} \${(row?.n ?? 5) / 2} \${row?.t}\`);
		let next: int | undefined, sum: int = 0, i: int = 0;
		while ((next = l?.[i++]) !== undefined) sum += next;
		const read = (): int => next ?? 3;
		console.log(\`\${sum / 2} \${(next ?? 5) / 2} \${read() / 2} \${v === undefined ? 'absent' : need(v)}\`);
		const guarded: int | undefined = l?.[2];
		if (guarded !== undefined) console.log(\`\${need(guarded)} \${guarded / 4}\`);
	}
	async function later(): Promise<int | undefined> { const v: int | undefined = l?.[9]; await Promise.resolve(1); console.log(\`\${(v ?? 5) / 2} \${((await jobs?.[4]) ?? 7) / 2} \${(await jobs?.[0]) === 3}\`); return l?.[8]; }
	function* each(): Generator<int | undefined, void, void> { yield l?.[1]; yield l?.[9]; }
	tests(); stores();
	for (const v of each()) console.log('' + v);
	later().then(v => { console.log('' + v); });
`, ['18', 'n none 3 2 true', 'undefined number n 8 undefined undefined', 'undefined 0.1 undefined ab', 'absent', 'work 2', 'work 4',
	'undefined 2 3 n 4 2 3 2.5 0.5', '4 undefined undefined 2 4 2 2 4', '2 2 undefined 1 n true 2 undefined', '7 2 1 absent', '3 1',
	'5', 'undefined', '2 3 true', 'undefined'], () => {}));

test('a variable that holds a missing element is checked where the element is needed', t => compareTyped(t, `${reads}
	const hit: Row | undefined = rows?.[0], miss: Row | undefined = rows?.[9];
	console.log(\`\${hit.t} \${hit.n / 2} \${miss?.t ?? 'none'}\`);
	console.log(miss.t);
`, ['x 3 none'], () => {}, 'panic: unwrap of null or undefined'));

// Each literal has one known shape, so the access itself is a record field.
test('a missing record or list panics as an unwrap before a direct access', async t => {
	for (const use of ['console.log(point.x);', 'point.x += 3;', 'console.log(row[0]);', 'row.push(1);', 'for (const v of row) console.log(v);'])
		await compareTyped(t, `
			const points: { x: f64 }[] = [{ x: 1 }], grid: i32[][] = [[1, 2]];
			const point: { x: f64 } | undefined = points?.[4], row: i32[] | undefined = grid?.[4];
			console.log(points[0].x, grid[0][1]);
			${use}
		`, ['1 2'], () => {}, 'panic: unwrap of null or undefined');
});

test('an unsupported or misleading chain is a compile error', () => {
	const hidden = /type hides a missing element/;
	assert.throws(() => compile("const xs: int[] = [1]; const v: int = xs?.[9]; console.log('' + v);"), hidden);
	assert.throws(() => compile("const xs: string[] = ['ab']; const v: int = xs?.[9]?.length; console.log('' + v);"), hidden);
	assert.throws(() => compile("const r: Record<string, int> = { one: 1 }; const v: int = r?.one; console.log('' + v);"), hidden);
	for (const leak of ['const v = xs?.[9];', 'let v: int = 1; v = xs?.[9];', 'const v: int = xs?.[9] && 3;', 'const v: int = xs?.[9] ?? xs?.[8];', 'const v = xs?.[9] + 1;',
		'const v = xs?.[9] < 1;', 'const v = need(xs?.[9]);', 'const v: int[] = [xs?.[9]];', 'const v = all(1, xs?.[9]);', 'const v: { n?: int } = { n: xs?.[9] };', 'const f = (): int => xs?.[9]; const v = f();',
		'let w: int | undefined; const v: int = w = xs?.[9];', 'const v = xs?.[9] as int;', 'const v = xs[xs?.[9]];', 'async function f(): Promise<int> { return await [Promise.resolve(1)]?.[9]; } const v = f();'])
		assert.throws(() => compile(`const xs: int[] = [1]; function need(q: int): int { return q; } function all(...q: int[]): int { return q.length; } ${leak} console.log(typeof v);`), hidden, leak);
	const number = 'function f(x: boolean): int | undefined { return x ? 5 : undefined; } const n = f(true);';
	assert.throws(() => compile(`${number} console.log(n?.toString() ?? 'none');`), /source or static-namespace calls are executable/);
	assert.throws(() => compile(`import { spi, type SpiBus } from '@silicts/hardware';
		const bus = spi.open({ port: 'SPI2', pins: { sck: 12, mosi: 11, miso: 13 } });
		function f(b?: SpiBus): int { return b?.transfer(new Uint8Array([1]), 1000000, 0)?.length ?? 7; } console.log('' + f(bus));`), /opaque SDK hardware handles/);
	assert.throws(() => compile(`class K { n: int = 4; f(): int { return this.n; } } function g(): K | undefined { return new K(); }
		const h = g()?.['f']; console.log('' + (h !== undefined));`), /this-using method cannot be extracted/);
});

test('a built-in method on a mixed value is a compile error with and without a chain', () => {
	const value = `const texts: string[] = ['abc'], list: int[] = [4, 5, 6];
		class Mark { toString(): string { return 'mark'; } }
		function pick(x: boolean): string | int[] { return x ? list : texts[0]; }
		function lists(x: boolean): string[] | int[] { return x ? list : texts; }
		function mark(x: boolean): string | Mark { return x ? new Mark() : 'text'; }
		const v = pick(true), maybe: string | int[] | undefined = pick(false);`;
	const rejected = /is a built-in operation for some types of this value/;
	for (const use of ['v.slice(1)', 'v?.slice(1)', 'maybe?.slice(1).length', 'v.at(0)', 'v?.at(0)', 'v.toString()', 'lists(true).slice(1)', 'lists(true)?.slice(1)', 'mark(true).toString()', 'mark(true)?.toString()'])
		assert.throws(() => compile(`${value} console.log('' + ${use});`), rejected, use);
	assert.throws(() => compile(`${value} function tail<T extends string | int[]>(x: T): int { return x.slice(1).length; } console.log('' + tail(list));`), rejected);
	compile(`${value} if (typeof v === 'string') console.log(v.slice(1)); else console.log('' + v.slice(1).length + v?.slice(1).length);
		if (Array.isArray(maybe)) console.log('' + maybe.slice(1).length); console.log('' + v.length + v?.length);`);
});

test('a member of a union of built-in types names the union, however it is read', () => {
	const value = `const bytes = new Uint8Array([1, 2]), on: boolean = bytes.length > 1, text: string = on ? 'abc' : 'b', texts: string[] = ['a', 'b'];
		const either: string | string[] = pick(on), raw: string | Uint8Array = data(on), map: Map<string, int> | Set<string> = table(on), flag: int | boolean = plain(on);
		function pick(x: boolean): string | string[] { return x ? texts : text; }
		function data(x: boolean): string | Uint8Array { return x ? bytes : text; }
		function table(x: boolean): Map<string, int> | Set<string> { return x ? new Map([['a', 1]]) : new Set(['a']); }
		function plain(x: boolean): int | boolean { return x ? 5 : x; }`;
	for (const [use, union] of [['either.slice(0, 1)', 'string | string[]'], ["either.includes('a')", 'string | string[]'], ["either.indexOf('a')", 'string | string[]'],
		['raw.slice(1)', 'string | Uint8Array'], ["map.has('a')", 'Map<string, i32> | Set<string>'], ['map.size', 'Map<string, i32> | Set<string>'], ['flag.toString()', 'i32 | boolean']])
		assert.throws(() => compile(`${value} console.log('' + ${use});`), error => {
			assert.match(error.message, /is a built-in operation for some types of this value \(.*\)\. Narrow the value first/, use);
			for (const arm of union.split(' | ')) assert.ok(error.message.includes(arm.replace(/<.*/, '')), `${use}: ${error.message}`);
			return true;
		});
	assert.throws(() => compile(`${value} console.log([...either].join());`), /A spread reads one type of iterable, not several \(.*string.*\)/);
	for (const use of ["either['slice'](0, 1)", "text['slice'](1)", "map['has']('a')"])
		assert.throws(() => compile(`${value} console.log('' + ${use});`), /needs its name after a dot|is a built-in operation for some types/, use);
});

test('a union of a string and a list works through length, an index and each narrowed type', t => compareTyped(t, `
	const list: string[] = ['ab', 'c'];
	function show(v: string | string[]): string {
		const kept = typeof v === 'string' ? v.slice(0, 1) + v.includes('a') : v.slice(0, 1).join() + v.includes('a');
		return \`\${v.length} \${v[0]} \${kept} \${Array.isArray(v) ? v.indexOf('c') : v.indexOf('c')}\`;
	}
	console.log(show('abc'));
	console.log(show(list));
`, ['3 a atrue 2', '2 ab abfalse 1'], () => {}));

test('a length read from a pattern or from a string or array is the same int', t => compareTyped(t, `
	function text(x: boolean): string | undefined { return x ? 'hello' : undefined; }
	function size({ length }: string): int { return length / 2; }
	function mixed(x: int): string | int[] | undefined { return x === 0 ? 'abcd' : x === 1 ? [1, 2] : undefined; }
	const { length: a } = text(true)!, { length: b } = [1, 2, 3, 4], joined: string | int[] = a > 3 ? 'abcd' : [1];
	console.log(\`\${a / 2} \${a === 5} \${b === 4} \${size('abcd')} \${joined.length / 3}\`);
	console.log(\`\${mixed(0)?.length === 4} \${(mixed(1)?.length ?? 9) / 2} \${mixed(2)?.length}\`);
`, ['2 true true 2 1', 'true 1 undefined'], () => {}));

// SilicTS programs without a cycle collector stay within their limits. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileSource } from '../compiler/index.mjs';
import { firmwareCycleCollector } from '../tools/firmware-features.mjs';
import { buildAot, findClang } from '../tools/aot.mjs';
import { decodeOutput } from '../tools/protocol.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const suffix = process.platform === 'win32' ? '.exe' : '';
const tools = resolve(root, process.env.CARGO_TARGET_DIR ?? 'target', 'debug');
let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }

function run(command, args, input) {
	const result = spawnSync(command, args, { cwd: root, input, encoding: 'latin1', windowsHide: true, timeout: 30000 });
	assert.ifError(result.error);
	assert.equal(result.status, 0, result.stderr || result.stdout);
	return result.stdout;
}

function workspace(t) {
	mkdirSync(join(root, 'out'), { recursive: true });
	const directory = mkdtempSync(join(root, 'out', 'collector-proof-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	return (name, source, target = 'desktop', prune = true, expandCalls = true) => {
		const file = join(directory, name + '.uvm');
		writeFileSync(file, compileSource(source, { fileName: join(directory, name + '.ts'), target, prune, expandCalls }));
		const description = JSON.parse(run(join(tools, 'uvm-aot' + suffix), [file, '--describe']));
		return { file, policy: firmwareCycleCollector({ aotAbiVersion: 10 }, description, []),
			imports: description.nativeImports.map(item => item.name) };
	};
}

const logs = output => decodeOutput(output).flatMap(frame => {
	assert.equal(frame.faulted, false, JSON.stringify(frame));
	return frame.logs;
});
const interpret = file => logs(run(join(tools, 'uvm-runtime' + suffix), [file], ''));

// A settled promise owns the first batch. Only its registry owns the promise,
// and the second batch creates no promise that would replace it.
const batches = {
	closures: ['(() => int)[]', 80, 'trio(i)'],
	cells: ['() => int', 100, 'pair(i)'],
	generators: ['Generator<int, void, void>', 200, 'count(i)'],
	containers: ['int[][]', 450, 'rows(i)'],
	text: ['string', 90, "('x' + String(i)).repeat(10000)"],
};
const pressure = Object.entries(batches).map(([name, [type, count, value]]) => `
async function ${name}Batch(): Promise<(${type})[]> {
	const items: (${type})[] = [];
	for (let i = 0; i < ${count}; i++) items.push(${value});
	return items;
}
async function ${name}First(): Promise<int> { return (await ${name}Batch()).length; }
function ${name}Second(): int {
	const items: (${type})[] = [];
	for (let i = 0; i < ${count}; i++) items.push(${value});
	return items.length;
}
for (let round = 0; round < 3; round++) console.log('${name}', await ${name}First(), ${name}Second());
`);
const pressureSource = `function* count(i: int): Generator<int, void, void> { yield i; }
function pair(i: int): () => int { let a = i, b = i; return () => { a++; b--; return a; }; }
function trio(i: int): (() => int)[] { let a = i; return [() => ++a, () => --a, () => a]; }
function rows(i: int): int[][] { return [[i]]; }
${pressure.join('')}`;
const pressureLogs = Object.entries(batches).flatMap(([name, [, count]]) => Array(3).fill(`${name} ${count} ${count}`));

test('settled promises give way at every storage limit without a collector', { timeout: 300000 }, async t => {
	const compile = workspace(t);
	const { file, policy } = compile('pressure', pressureSource);
	assert.equal(policy, 'omitted-acyclic-promises-v1');
	assert.deepEqual(interpret(file), pressureLogs);
	if (missing) {
		assert.notEqual(process.env.UVM_REQUIRE_LLVM, '1', missing);
		return t.diagnostic(missing);
	}
	const output = file.replace(/uvm$/, process.platform === 'win32' ? 'exe' : 'native');
	await buildAot({ input: file, output, clang }, { quiet: true });
	assert.deepEqual(logs(run(output, [], '')), pressureLogs);
});

// One leaked object in each turn would exceed the limit of 256 closures,
// cells and generators or of 1,024 containers long before the last turn.
const turns = {
	literals: ['interface List { next: List | null }', 'let head: List | null = null; for (let k = 0; k < 4; k++) head = { next: head };'],
	tree: ['interface Tree { kids: Tree[] }\nfunction grow(depth: int): Tree { return { kids: depth === 0 ? [] : [grow(depth - 1), grow(depth - 1)] }; }', 'grow(3);'],
	classes: ['class Item { constructor(public next: Item | null) {} last(): boolean { return this.next === null; } }', 'const item = new Item(new Item(null)); if (item.last()) throw new Error("x");'],
	callbacks: ['const callbacks = new Map<int, () => int>();', 'callbacks.set(i % 8, () => i);'],
	generators: ['function* walk(items: int[][]): Generator<int, void, void> { for (const item of items) yield item.length; }', 'for (const size of walk([[i], [i, i]])) if (size === 2) break;'],
	promises: ['async function wrap(i: int): Promise<int[]> { return [i]; }', 'await wrap(i); await Promise.all([wrap(i), wrap(i + 1)]);'],
	reactions: ['', 'await Promise.resolve([i]).then(value => { throw new Error(String(value.length)); }).catch(error => [error.message]);'],
	timers: ['', 'await new Promise<void>(resolve => setTimeout(resolve, 0));'],
	// The first turn alone creates a cycle through a permanent variable.
	lazy: ['let cached: (() => boolean) | null = null;\nfunction shared(): void { if (cached === null) cached = () => cached === null; }', 'shared();'],
};

test('accepted programs release everything for 10,000 turns', { timeout: 180000 }, async t => {
	const compile = workspace(t);
	for (const [name, [declarations, body]] of Object.entries(turns)) await t.test(name, () => {
		const count = name === 'timers' ? 1000 : 10000;
		for (const expandCalls of [false, true]) {
			const { file, policy } = compile(name, `${declarations}
async function step(i: int): Promise<void> { ${body} }
for (let i = 0; i < ${count}; i++) await step(i);
console.log('done');`, 'desktop', true, expandCalls);
			// The body of step can stand in the loop. A program that then makes no promise needs less.
			if (expandCalls) assert.match(policy, /^omitted-acyclic-(promises-)?v1$/);
			else assert.equal(policy, 'omitted-acyclic-promises-v1');
			assert.deepEqual(interpret(file), ['done']);
		}
	});
});

// Everything that a cycle made once owns would stay until the mount ends. The
// second half of each program then needs the storage that the first half used.
const table = `interface Row { id: int }
function table(count: int): int { const rows: Row[] = []; for (let i = 0; i < count; i++) rows.push({ id: i }); return rows.length; }`;
const tree = 'interface Tree { nodes: Leaf[] }\ninterface Leaf { root: Tree; id: int }';
const onceOnly = {
	tree: [`${tree}
function load(): int {
	const root: Tree = { nodes: [] };
	for (let i = 0; i < 600; i++) root.nodes.push({ root, id: i });
	return root.nodes.length;
}`, 'load()', 600],
	closures: [`class Bus { handlers: (() => int)[] = []; count: int = 0; add(value: int): void { this.handlers.push(() => this.count + value); } }
function load(): int { const bus = new Bus(); for (let i = 0; i < 100; i++) bus.add(i); return bus.handlers.length; }
function later(): int { const all: (() => int)[] = []; for (let i = 0; i < 100; i++) all.push(() => i); return all.length; }`, 'load() + later()', 200],
	phases: [`${tree}
function first(): int { const root: Tree = { nodes: [] }; for (let i = 0; i < 600; i++) root.nodes.push({ root, id: i }); return root.nodes.length; }
function second(): int { const root: Tree = { nodes: [] }; for (let i = 0; i < 600; i++) root.nodes.push({ root, id: i }); return root.nodes.length; }`, 'first() + second()', 1200],
	// The cycles of the next programs pass only objects that exist once.
	statics: [`function load(): int {
	class Cache { static rows: Row[] = []; static add(id: int): void { Cache.rows.push({ id }); } }
	for (let i = 0; i < 600; i++) Cache.add(i);
	return Cache.rows.length;
}`, 'load()', 600],
	owner: [`interface Page { self: Page | null; rows: Row[] }
function load(): int {
	const page: Page = { self: null, rows: [] };
	page.self = page;
	for (let i = 0; i < 600; i++) page.rows.push({ id: i });
	return page.rows.length;
}`, 'load()', 600],
	chain: [`interface Link { next: Link | null }
interface Page { self: Page | null; last: Link | null }
function load(): int {
	const page: Page = { self: null, last: null };
	page.self = page;
	for (let i = 0; i < 600; i++) page.last = { next: page.last };
	return 600;
}`, 'load()', 600],
};

test('a cycle made once cannot use up the storage limits', { timeout: 300000 }, async t => {
	const compile = workspace(t);
	for (const [name, [declarations, call, loaded]] of Object.entries(onceOnly)) await t.test(name, async t => {
		const { file, policy } = compile(name, `${table}\n${declarations}
console.log(${call});
for (let turn = 0; turn < 3; turn++) console.log(table(600));`);
		const expected = [loaded, 600, 600, 600].map(String);
		assert.equal(policy, 'retained');
		assert.deepEqual(interpret(file), expected);
		if (name !== 'tree') return;
		if (missing) {
			assert.notEqual(process.env.UVM_REQUIRE_LLVM, '1', missing);
			return t.diagnostic(missing);
		}
		const output = file.replace(/uvm$/, process.platform === 'win32' ? 'exe' : 'native');
		await buildAot({ input: file, output, clang }, { quiet: true });
		assert.deepEqual(logs(run(output, [], '')), expected);
	});
	// Each callback and captured variable of a single site is one of 256.
	const many = (count, line) => Array.from({ length: count }, (_, i) => line.replaceAll('#', String(i))).join('\n');
	for (const [name, count, line, live, more] of [['callbacks', 150, 'menu.calls.push(() => menu.calls.length + #);', 'live.push(() => i);', 120],
		['variables', 110, 'let n#: int = 0; menu.calls.push(() => { n#++; return menu.calls.length + n#; });', 'live.push(() => i);', 160]]) {
		const { file, policy } = compile(name, `interface Menu { calls: (() => int)[] }
function build(): int { const menu: Menu = { calls: [] }; ${many(count, line)} let sum: int = 0; for (const call of menu.calls) sum += call(); return menu.calls.length; }
console.log(build());
const live: (() => int)[] = [];
for (let i: int = 0; i < ${more}; i++) ${live}
let total: int = 0;
for (const call of live) total += call();
console.log(total);`);
		assert.equal(policy, 'retained');
		assert.deepEqual(interpret(file), [count, more * (more - 1) / 2].map(String));
	}
	// The cycle keeps one row, one closure and one text at a time.
	const { file, policy } = compile('small', `${table}
interface Page { self: Page | null; last: Row | null; text: string; read: (() => int) | null }
function load(): int {
	const page: Page = { self: null, last: null, text: '', read: null };
	page.self = page;
	for (let i = 0; i < 600; i++) { page.last = { id: i }; page.text = 'row ' + String(i); page.read = () => i; }
	return page.text.length;
}
console.log(load());
for (let turn = 0; turn < 3; turn++) console.log(table(1000));`);
	assert.equal(policy, 'omitted-acyclic-v1');
	assert.deepEqual(interpret(file), ['7', '1000', '1000', '1000']);
});

test('a callback that runs in its caller keeps its references in the proof', { timeout: 180000 }, t => {
	const compile = workspace(t), program = (type, body) => `interface Node { next: Node | null; read: (() => int) | null; n: int }
function make(n: int): ${type} { const node: Node = { next: null, read: null, n }; ${body} }
let total: int = 0;
for (let i = 0; i < 2000; i++) { const f = make(i), g = make(i + 1); total = (total + f() + g()) % 1000; }
console.log(total);`;
	// Only the direct call reads the captured record. It closes a cycle in each turn.
	for (const store of ['node.next = node;', 'node.read = () => node.n;', 'const other: Node = { next: node, read: null, n }; node.next = other;']) {
		const { file, policy } = compile('kept', program('() => int', `return () => { ${store} return node.n; };`));
		assert.equal(policy, 'retained', store);
		assert.deepEqual(interpret(file), ['0']);
	}
	const { file, policy } = compile('dropped', program('() => int', 'return () => { node.n++; node.next = { next: null, read: null, n }; return node.next.n; };'));
	assert.equal(policy, 'omitted-acyclic-v1');
	assert.deepEqual(interpret(file), ['0']);
});

test('a store that can resize a list leaves a cycle without a fixed size', t => {
	const compile = workspace(t);
	const node = 'class Node { data: i32[] = [1, 2, 3]; next: Node | null = null; }\nfunction ring(): Node { const node = new Node(); node.next = node; return node; }';
	// Twelve such calls would keep 240,000 elements.
	assert.throws(() => compile('grow', `${node}
function resize(data: i32[], key: 0 | 'length') { data[key] = 20000; }
const node = ring(); resize(node.data, 'length'); console.log(node.data.length);`), /This key can be 'length', and an array length may only shrink/);
	// These stores name the length as an ordinary property. The proof does not read the value.
	for (const [name, declarations, store] of [['union', 'interface Bag { length: i32 }\nfunction clear(x: i32[] | Bag) { x.length = 0; }', 'clear(node.data);'],
		['assign', '', 'Object.assign(node.data, { length: 0 });']]) {
		const { file, policy } = compile(name, `${node}\n${declarations}\nconst node = ring(); ${store} console.log(node.data.length);`);
		assert.equal(policy, 'retained', name);
		assert.deepEqual(interpret(file), ['0']);
	}
	// The store of a list only shrinks it, or adds one element at its end.
	const { file, policy } = compile('shrink', `${node}
function clear(data: i32[], key: i32 | 'length') { data[key] = 0; }
const node = ring(); clear(node.data, 'length'); console.log(node.data.length);`);
	assert.equal(policy, 'omitted-acyclic-v1');
	assert.deepEqual(interpret(file), ['0']);
});

test('the description names the store that repeats a cycle', t => {
	const compile = workspace(t);
	const describe = source => JSON.parse(run(join(tools, 'uvm-aot' + suffix), [compile('explain', source, 'desktop', true, false).file, '--describe-collector']));
	const kept = describe(`interface Node { next: Node | null }
function ring(): Node { const first: Node = { next: null }; first.next = { next: first }; return first; }
for (let i = 0; i < 3; i++) ring();`);
	assert.equal(kept.omitted, false);
	assert.equal(kept.reasons.length, 1);
	assert.match(kept.reasons[0], /^ring@\d+ \(opcode [\d.]+\) can store an object from ring@\d+ .* in an object from ring@\d+ .* in a repeated cycle$/);
	const unknown = describe(`import { Thread } from '@silicts/thread';
const worker = Thread.spawn(() => 'x'); console.log(await worker.join());`);
	assert.equal(unknown.omitted, false);
	assert.match(unknown.reasons[0], /^native import silicts\.thread\.\S+ has no ownership rule$/);
	// A compact list has no references and counts as bytes of its record.
	for (const [type, item, owner] of [['string', "'row ' + i", 'an array'], ['int', 'i', 'an object']]) {
		const array = describe(`interface Page { self: Page | null; rows: ${type}[] }
function load(): void { const page: Page = { self: null, rows: [] }; page.self = page; for (let i = 0; i < 9; i++) page.rows.push(${item}); }
load();`);
		assert.equal(array.omitted, false);
		assert.deepEqual(array.kept, { objects: 0, texts: 0 });
		assert.match(array.reasons.join(), new RegExp(`^load@\\d+ .* in a cycle that keeps ${owner} from load@\\d+ .*, whose contents have no size limit$`));
	}
	assert.deepEqual(describe('console.log(1);'),
		{ omitted: true, promises: false, sites: 0, single: 0, kept: { objects: 0, texts: 0 }, reasons: [] });
	const both = spawnSync(join(tools, 'uvm-aot' + suffix), [compile('both', 'console.log(1);').file, '--describe', '--describe-collector'], { encoding: 'utf8', windowsHide: true });
	assert.notEqual(both.status, 0);
	assert.match(both.stderr, /--describe-collector excludes/);
});

test('opening files repeatedly needs no collector and selects only the used operations', t => {
	const compile = workspace(t);
	const select = (body, prune) => compile('files', `import { mount, open, opendir, stat } from '@silicts/fs';\n${body}`, 'es3c28p', prune);
	const opened = select(`await mount('flash');
for (let i = 0; i < 3; i++) { const file = await open('/flash/a'); await file.read(16); await file.close(); }`);
	assert.equal(opened.policy, 'omitted-acyclic-promises-v1');
	assert.deepEqual(opened.imports.filter(name => name.startsWith('silicts.fs.')).sort(),
		['silicts.fs.close', 'silicts.fs.mount', 'silicts.fs.open', 'silicts.fs.read']);
	const directory = select("const dir = await opendir('/flash'); await dir.read(); await dir.close();");
	assert.deepEqual([...directory.imports].sort(), ['silicts.fs.closedir', 'silicts.fs.dirread', 'silicts.fs.opendir']);
	// Neither handle adds methods when no reachable code constructs one.
	assert.deepEqual(select("console.log((await stat('/flash/a')).size);").imports, ['silicts.fs.stat']);
	assert.deepEqual(select('console.log(1);').imports, []);
	// Disabling pruning retains both handle classes. Their methods never run here.
	const unpruned = select('console.log(1);', false);
	assert.equal(unpruned.policy, 'omitted-acyclic-v1');
	assert.deepEqual([...unpruned.imports].sort(), [
		'silicts.fs.close', 'silicts.fs.closedir', 'silicts.fs.dirread', 'silicts.fs.read', 'silicts.fs.sync', 'silicts.fs.write',
	]);
});

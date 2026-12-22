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
	return (name, source, target = 'desktop') => {
		const file = join(directory, name + '.uvm');
		writeFileSync(file, compileSource(source, { fileName: join(directory, name + '.ts'), target }));
		const description = JSON.parse(run(join(tools, 'uvm-aot' + suffix), [file, '--describe']));
		return { file, policy: firmwareCycleCollector({ aotAbiVersion: 10, legacyLowering: false }, description, []),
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
	text: ['string', 40, "('x' + String(i)).repeat(10000)"],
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
		const { file, policy } = compile(name, `${declarations}
async function step(i: int): Promise<void> { ${body} }
for (let i = 0; i < ${count}; i++) await step(i);
console.log('done');`);
		assert.equal(policy, 'omitted-acyclic-promises-v1');
		assert.deepEqual(interpret(file), ['done']);
	});
});

test('the description names the store that repeats a cycle', t => {
	const compile = workspace(t);
	const describe = source => JSON.parse(run(join(tools, 'uvm-aot' + suffix), [compile('explain', source).file, '--describe-collector']));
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
	assert.deepEqual(describe('console.log(1);'), { omitted: true, promises: false, sites: 0, single: 1, reasons: [] });
	const both = spawnSync(join(tools, 'uvm-aot' + suffix), [compile('both', 'console.log(1);').file, '--describe', '--describe-collector'], { encoding: 'utf8', windowsHide: true });
	assert.notEqual(both.status, 0);
	assert.match(both.stderr, /--describe-collector excludes/);
});

test('opening files repeatedly needs no collector and selects only the used operations', t => {
	const compile = workspace(t);
	const select = body => compile('files', `import { mount, open, stat } from '@silicts/fs';\n${body}`, 'es3c28p');
	const opened = select(`await mount('flash');
for (let i = 0; i < 3; i++) { const file = await open('/flash/a'); await file.read(16); await file.close(); }`);
	assert.equal(opened.policy, 'omitted-acyclic-promises-v1');
	assert.deepEqual(opened.imports.filter(name => name.startsWith('silicts.fs.')).sort(),
		['silicts.fs.close', 'silicts.fs.mount', 'silicts.fs.open', 'silicts.fs.read']);
	// The file class adds nothing while no reachable code constructs it.
	assert.deepEqual(select("console.log((await stat('/flash/a')).size);").imports, ['silicts.fs.stat']);
	assert.deepEqual(select('console.log(1);').imports, []);
});

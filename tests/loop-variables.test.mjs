// SilicTS variables of for-of loops. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { validateSourceMap } from '../tools/aot-debug.mjs';
import { compareAll } from './compare-programs.mjs';
import { packageSections } from './package-sections.mjs';

/** The instructions of one function as numbers. */
function code(source, name) {
	const { binary, sourceMap } = compileSourceArtifact(source, { fileName: 'app.ts', expandCalls: false });
	let at = packageSections(binary).functions + 2;
	for (const fn of validateSourceMap(sourceMap, binary).functions) {
		const count = binary.readUInt32LE(at + 4);
		if (fn.name === name) return Array.from({ length: count }, (_, pc) => {
			const from = at + 8 + pc * 8;
			return [binary[from], binary[from + 1], binary.readUInt16LE(from + 2), binary.readUInt32LE(from + 4)];
		});
		at += 8 + count * 8;
	}
}

// How often a loop reads an element, copies it, or puts it into a new cell.
function steps(loop, data = 'const nodes = [new Node(1), new Node(2)];') {
	const found = { reads: 0, copies: 0, cells: 0 }, values = new Set();
	const instructions = code(`class Node { constructor(public v: i32) {} } ${data}
		let sum = 0; const kept: (() => i32)[] = [];
		function run(k: i32): void { ${loop} }
		run(1); run(2); for (const f of kept) sum += f(); console.log(sum);`, 'run');
	for (const [op, a, b] of instructions) {
		if (op === OP.SEQ_GET || op === OP.VALUE_OP && [214, 216, 217].includes(b)) { found.reads++; values.add(a); }
		else if (op === OP.MOVE && values.has(b)) found.copies++;
		else if (op === OP.CELL && values.has(b)) found.cells++;
	}
	return found;
}

test('a loop reads its element into the variable', () => {
	const direct = { reads: 1, copies: 0, cells: 0 };
	assert.deepEqual(steps('for (const node of nodes) sum += node.v * k;'), direct);
	assert.deepEqual(steps('for (const row of rows) sum += row.v * k;', "const rows = [{ v: 1, tag: 'x' }, { v: 2, tag: 'y' }];"), direct);
	assert.deepEqual(steps('for (const step of calls) sum += step(k);', 'const calls: ((n: i32) => i32)[] = [n => n + 1, n => n * 2];'),
		direct, 'the known functions are compared where the element is');
	// More functions than the compiler compares. The call of a value reads the element where it is.
	assert.deepEqual(steps('for (const step of calls) sum += step(k);', 'const calls: ((n: i32) => i32)[] = [n => n + 1, n => n * 2, n => n * 3, n => n - 1, n => n - 2];'),
		direct);
	assert.deepEqual(steps('for (const node of set) if (node === null) sum += k;', 'const set = new Set<Node | null>([new Node(1), null]);'), direct);
	assert.deepEqual(steps('for (const [key, node] of map) if (node === null) sum += key.length;',
		"const map = new Map<string, Node | null>([['a', null]]);"), { ...direct, reads: 2 });
	// Each trip needs a cell of its own for a function that sees assignments.
	assert.equal(steps('for (let node of nodes) { kept.push(() => node.v); if (node.v > 1) node = nodes[0]; }').cells, 1);
	// An assignment changes only the variable.
	assert.equal(steps('for (let node of nodes) { if (node.v > 1) node = nodes[0]; sum += node.v; }').reads, 2);
});

// The output of the programs is that of Node.
const programs = [
	['lists of objects change during the loop', `
		class Node { next: Node | null = null; constructor(public v: i32, public name: string) {} }
		type Row = { v: i32; tag: string };
		let log = '';
		function walk(list: Node[]): i32 {
			let sum = 0;
			for (const node of list) {
				if (node.v === 2) { list.push(new Node(9, 'late')); list[1] = new Node(70, 'other'); }
				if (node.v === 3) { list.splice(0, 1); continue; }
				sum += node.v; log += node.name;
				if (sum > 90) break;
			}
			return sum;
		}
		function rows(list: Row[]): string {
			let last: Row = { v: 0, tag: '' };
			for (const row of list) { const before = last; last = row; row.v += before.v; log += before.tag; }
			return last.tag + last.v;
		}
		function find(list: Node[], v: i32): Node | null { for (const node of list) if (node.v === v) return node; return null; }
		function link(list: Node[]): Node { let head = list[0]; for (const node of list) { node.next = head; head = node; } return head; }
		const nodes = [new Node(1, 'a'), new Node(2, 'b'), new Node(3, 'c'), new Node(4, 'd')];
		console.log(walk(nodes), log); console.log(walk(nodes), log, nodes.length);
		console.log(rows([{ v: 1, tag: 'x' }, { v: 2, tag: 'y' }, { v: 3, tag: 'z' }]), log);
		console.log(find(nodes, 9)?.name ?? 'none', find(nodes, 100)?.name ?? 'none', link(nodes).name, nodes[0].next?.name ?? 'end');`,
		'12 ablate', '79 ablateotherlate 3', 'z6 ablateotherlatexy', 'late none late c'],
	['captured loop variables keep one cell per trip', `
		type F = () => i32;
		class Node { constructor(public v: i32) {} }
		const made: F[] = [];
		const nodes = [new Node(1), new Node(2), new Node(3)];
		for (const node of nodes) made.push(() => { node.v += 10; return node.v; });
		for (let node of nodes) { made.push(() => node.v); if (node.v > 1) node = new Node(-node.v); }
		for (const f of made) console.log(f());
		for (const f of made) { const g = f; nodes[0].v = g(); }
		console.log(nodes.map(node => node.v).join());`,
		'11', '12', '13', '11', '-2', '-3', '-3,22,23'],
	['exceptions waits and cleanups in a loop over objects', `
		class Job { runs = 0; constructor(public name: string, public fails: boolean) {} run(): string { this.runs++; if (this.fails) throw new Error(this.name); return this.name + this.runs; } }
		const jobs = [new Job('a', false), new Job('b', true), new Job('c', false)];
		let log = '';
		async function all(list: Job[]): Promise<i32> {
			let good = 0;
			for (const job of list) {
				try { await null; log += job.run(); good++; await Promise.resolve(good); log += job.name; }
				catch (error) { log += '!' + error.message; if (good > 2) return -1; }
				finally { log += ';' + job.runs; }
			}
			return good;
		}
		async function other(): Promise<void> { for (const job of jobs) { await null; job.name += '.'; } }
		const results = await Promise.all([all(jobs), other(), all([...jobs].reverse())]);
		console.log(results[0], results[2], log);
		function first(list: Job[]): string { for (const job of list) { try { return job.run(); } catch { continue; } finally { log = job.name; } } return 'none'; }
		console.log(first([jobs[1], jobs[2]]), log, first([jobs[1]]));`,
		'2 2 a1c1a.;1c;1!b.;1!b.;2c.2a.2c.;2a.;2', 'c.3 c. none'],
	['maps and sets of objects change during the loop', `
		class Node { constructor(public v: i32) {} }
		const a = new Node(1), b = new Node(2), c = new Node(3);
		const set = new Set<Node>([a, b, c]), map = new Map<string, Node>([['a', a], ['b', b], ['c', c]]), kinds = new Map<i32, string>([[1, 'one'], [2, 'two']]);
		let log = '';
		for (const node of set) { log += node.v; if (node === a) set.delete(b); if (node.v === 3) { set.add(new Node(4)); set.delete(node); } }
		for (const [key, node] of map) { log += key + node.v; if (key === 'a') { map.delete('b'); map.set('d', b); } }
		for (const node of map.values()) { log += node.v; map.set('a', new Node(node.v + 5)); }
		for (const key of map.keys()) { log += key; if (key === 'c') map.delete('d'); }
		for (const [id, name] of kinds) { log += id + name; if (id < 4) kinds.set(id + 2, name + 'x'); }
		for (const [, node] of map) log += node.v;
		for (const [key] of map) log += key;
		const later: (() => string)[] = [];
		for (const [key, node] of map) later.push(() => key + node.v);
		for (const f of later) log += f();
		console.log(log, set.size, map.size, kinds.size);`,
		'134a1c3d2132ac1one2two3onex4twox5onexx73aca7c3 2 2 5'],
	['loops in generators and over nested lists', `
		class Node { constructor(public v: i32, public parts: i32[]) {} }
		function* each(list: Node[]): Generator<Node, void, void> { for (const node of list) { if (node.v === 2) continue; yield node; node.v++; } }
		function* pairs(list: Node[]): Generator<i32, void, void> { for (const node of list) for (const part of node.parts) yield part * node.v; }
		const nodes = [new Node(1, [1, 2]), new Node(2, []), new Node(3, [5])];
		let sum = 0;
		for (const node of each(nodes)) sum += node.v;
		for (const n of pairs(nodes)) sum += n;
		const grid: i32[][] = [[1, 2], [3], []];
		for (const row of grid) { if (row.length < 2) row.push(sum); for (const n of row) sum += n; }
		outer: for (const node of nodes) for (const other of nodes) { if (other.v === node.v) continue outer; if (other.v > 3) break outer; sum += other.v * 100; }
		console.log(sum, grid.map(row => row.join('-')).join(), nodes.map(node => node.v).join());`,
		'538 1-2,3-33,69 2,2,4'],
	['a loop that hands on its variable', `
		type Row = { v: i32; next: Row | null };
		const kept: Row[] = [];
		function keep(row: Row): Row { kept.push(row); return row; }
		function build(list: Row[]): Row[] { const out: Row[] = []; for (const row of list) { out.push(keep(row)); out.push({ v: row.v, next: row }); } return out; }
		const list: Row[] = [{ v: 1, next: null }, { v: 2, next: null }];
		let rows = build(list);
		for (const row of rows) { rows = rows.filter(other => other !== row); if (row.next !== null) row.next.v += row.v; }
		console.log(rows.length, kept.length, list[0].v, list[1].v, list[0] === kept[0]);
		let garbage = 0;
		for (let i = 0; i < 600; i++) { const ring: Row[] = [{ v: i, next: null }, { v: i, next: null }]; for (const row of ring) { row.next = ring[row === ring[0] ? 1 : 0]; garbage += row.v; } }
		console.log(garbage);`,
		'0 2 2 4 true', '359400'],
];

test('loops over objects behave like in Node', t => compareAll(t, programs));

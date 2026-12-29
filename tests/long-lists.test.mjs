// SilicTS release of long linked structures. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, readFile, writeFile } from 'node:fs/promises';
import { compareTyped } from './typed-executors.mjs';
import { decodeOutput } from '../tools/protocol.mjs';

// The last owner of a list releases every link of it. No link may cost stack,
// because a worker of an ESP32-S3 has only 40 KB. A program keeps at most 1024
// containers, so the rounds also show that nothing stays behind.
const source = `
interface Link { next: Link | null; name: string; }
interface Tree { left: Tree | null; right: Tree | null; names: string[]; }
interface Holder { inner: Map<string, Holder>; }
type Row = (string | Row)[];
class Node { #next: Node | null; name: string; constructor(next: Node | null, name: string) { this.#next = next; this.name = name; } get next(): Node | null { return this.#next; } }

function list(count: i32, tail: Link | null): Link | null {
	let head = tail;
	for (let i: i32 = 0; i < count; i++) head = { next: head, name: 'n' + i };
	return head;
}
// This releases one link after the other if nothing else has the list.
function length(head: Link | null): i32 {
	let count: i32 = 0;
	for (let at = head; at !== null; at = at.next) count++;
	return count;
}
function rows(count: i32): Row {
	let row: Row = ['end'];
	for (let i: i32 = 1; i < count; i++) row = [row, 'r' + i];
	return row;
}
function nodes(count: i32): Node {
	let node = new Node(null, 'end');
	for (let i: i32 = 1; i < count; i++) node = new Node(node, 'n' + i);
	return node;
}
function maps(count: i32): Holder {
	let holder: Holder = { inner: new Map<string, Holder>() };
	for (let i: i32 = 1; i < count; i++) holder = { inner: new Map<string, Holder>([['k' + i, holder]]) };
	return holder;
}
function steps(count: i32): () => i32 {
	let step: () => i32 = () => 0;
	for (let i: i32 = 1; i < count; i++) { const inner = step; step = () => i > 195 ? inner() + i : 0; }
	return step;
}
// Every link also has a branch.
function tree(count: i32): Tree {
	let tree: Tree = { left: null, right: null, names: [] };
	for (let i: i32 = 1; i < count; i++) {
		const leaf: Tree = { left: null, right: null, names: ['leaf' + i] };
		tree = i % 2 === 0 ? { left: tree, right: leaf, names: [] } : { left: leaf, right: tree, names: [] };
	}
	return tree;
}
function depth(tree: Tree | null): i32 {
	let count: i32 = 0;
	for (let at = tree; at !== null; count++) at = at.left !== null && at.left.names.length === 0 ? at.left : at.right !== null && at.right.names.length === 0 ? at.right : null;
	return count;
}
for (let round: i32 = 0; round < 3; round++) {
	const head = list(1000, null);
	if (head !== null) console.log('list', head.name);
	console.log('rows', rows(900).length);
	console.log('nodes', nodes(900).name);
	console.log('maps', maps(450).inner.size);
	const step = steps(200);
	console.log('steps', step());
	console.log('tree', depth(tree(160)));
}
// Two lists with one tail. The tail outlives the first of them.
const tail = list(300, null);
let first = list(300, tail), second = list(300, tail);
console.log(length(first), length(second));
first = null;
console.log(length(second), length(tail));
second = null;
console.log(length(tail), length(list(700, null)));
// An assignment in the middle releases the rest.
if (tail !== null) tail.next = null;
console.log(length(tail), length(list(1000, null)));
`;
const round = ['list n999', 'rows 2', 'nodes n899', 'maps 1', 'steps 790', 'tree 160'];
const output = [...round, ...round, ...round, '600 600', '600 300', '300 700', '1 1000'];

const STACK = 128 * 1024;

/** Runs an executable whose main thread has a small stack. */
async function onSmallStack(executable, args) {
	const options = { input: 'reset\nquit\n', encoding: 'latin1', windowsHide: true, timeout: 15000 };
	if (process.platform !== 'win32') return spawnSync('sh', ['-c', `ulimit -s ${STACK / 1024} && exec "$@"`, 'sh', executable, ...args], options);
	// The header of the file names the size of the stack.
	const file = await readFile(executable), header = file.readUInt32LE(0x3c) + 24, copy = executable.replace(/\.exe$/, '-small.exe');
	assert.equal(file.readUInt16LE(header), 0x20b);
	file.writeBigUInt64LE(BigInt(STACK), header + 72);
	file.writeBigUInt64LE(4096n, header + 80);
	await writeFile(copy, file); await chmod(copy, 0o755);
	return spawnSync(copy, args, options);
}

test('long lists of every kind need no stack for each link', { timeout: 600000 }, t => compareTyped(t, source, output, () => {}, undefined, async ({ input, output: native, runtime, interpreted }) => {
	assert.equal(interpreted.length, 2);
	// The runtime is shared by all tests, so its copy belongs to the folder of this one.
	const own = input.replace(/app\.uvm$/, process.platform === 'win32' ? 'runtime.exe' : 'runtime');
	await writeFile(own, await readFile(runtime)); await chmod(own, 0o755);
	for (const [executable, args] of [[own, [input]], [native, []]]) {
		const result = await onSmallStack(executable, args);
		assert.equal(result.status, 0, `${result.signal ?? result.status} ${result.stderr}`);
		const frames = decodeOutput(result.stdout);
		assert.deepEqual(frames.flatMap(frame => frame.logs), [...output, ...output]);
	}
}));

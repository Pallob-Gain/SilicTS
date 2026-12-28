// SilicTS managed operand forwarding. No project license selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { buildAot, findClang } from '../tools/aot.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
import { instructionOffset } from './package-sections.mjs';
import { root } from './thread-fixtures.mjs';

let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }

const source = `
	class Item { constructor(public name: string, public size: i32) {} }
	function build(limit: i32): string {
		let text = '';
		while (text.length < limit) text += 'ab';
		return text;
	}
	function classify(kind: string): i32 {
		const own = kind + '!';
		if (own === 'open!') return 1;
		if (own === 'close!') return 2;
		if (own.length === 3) return 3;
		return 0;
	}
	function swap(first: string, second: string): string {
		let a = first + '1';
		const b = second + '2';
		return a + (a = b) + a;
	}
	function increment(first: string): string {
		let a = first + '1';
		const old = a;
		a += '2';
		return old + ':' + a;
	}
	function branch(first: string, flag: boolean): string {
		let a = first + '1';
		const old = a;
		if (flag) a = 'changed';
		return old + a;
	}
	function caught(first: string): string {
		let a = first + '1';
		const old = a;
		try {
			a = first + '2';
			if (a.length > 2) throw new Error(a);
			a += old;
		} catch (error) {
			a += old + error.message;
		}
		return a;
	}
	let shared = 'module';
	function reset(): string { shared = 'reset'; return '!'; }
	function across(first: string): string {
		let a = first + '1';
		const local = a + reset() + shared;
		return shared + reset() + local;
	}
	async function later(value: string): Promise<string> { return value + '?'; }
	async function suspended(first: string): Promise<string> {
		let a = first + '1';
		const joined = a + await later(a);
		a = await later(joined) + a;
		return a;
	}
	function first(items: Item[], index: i32): string {
		const list = items;
		return list[index].name + list[index].size;
	}
	function mixed(value: string | i32): string {
		const copy = value;
		if (typeof copy === 'string') return copy + '.';
		return 'n' + (copy + 1);
	}
	function texts(): void {
		console.log(build(7));
		console.log(swap('a', 'b'));
		console.log(increment('a'));
		console.log(branch('a', true));
		console.log(branch('a', false));
		console.log(caught('a'));
		console.log(caught('abc'));
		console.log(across('a'));
	}
	for (const kind of ['open', 'close', 'ab', 'other']) console.log(classify(kind));
	texts();
	suspended('a').then(value => console.log(value));
	console.log(first([new Item('x', 1), new Item('y', 2)], 1));
	console.log(mixed('text'), mixed(4));
`;

function compile(expandCalls) {
	const { binary, sourceMap } = compileSourceArtifact(source, { fileName: 'forwarding.ts', expandCalls });
	const body = name => {
		const first = instructionOffset(binary, sourceMap.functions.find(fn => fn.name === name).id);
		return Array.from({ length: binary.readUInt32LE(first - 4) }, (_, pc) => {
			const at = first + 8 * pc;
			return { pc, op: binary[at], a: binary[at + 1], b: binary.readUInt16LE(at + 2), c: binary.readUInt32LE(at + 4) };
		});
	};
	return { binary, body };
}

test('operands read the original value unless it can change first', () => {
	const { body } = compile(false);
	// The builder keeps one owner, so its append can extend the storage.
	const build = body('build');
	const append = build.find(i => i.op === OP.ADD), length = build.find(i => i.op === OP.SEQ_OP);
	assert.equal(append.a, append.b);
	assert.equal(length.b, append.a);
	// Every test in an if chain compares the same local.
	const classify = body('classify');
	const compared = classify.filter(i => i.op === OP.EQ).map(i => i.b);
	assert.equal(compared.length, 2);
	assert.equal(new Set([...compared, classify.find(i => i.op === OP.SEQ_OP).b]).size, 1);
	assert.equal(classify.filter(i => i.op === OP.MOVE).length, 1);

	// `a + (a = b)` and `old` need the value from before the write.
	const swap = body('swap'), sum = swap.filter(i => i.op === OP.ADD)[2];
	const saved = swap.find(i => i.op === OP.MOVE && i.a === sum.b);
	assert.ok(saved, 'the left operand is a copy');
	assert.ok(swap.some(i => i.op === OP.MOVE && i.a === saved.b && i.pc > saved.pc && i.pc < sum.pc), 'its source is overwritten');
	const increment = body('increment'), changed = increment.filter(i => i.op === OP.ADD)[1];
	const old = increment.find(i => i.op === OP.MOVE);
	assert.equal(old.b, changed.a);
	assert.equal(increment.filter(i => i.op === OP.ADD)[2].b, old.a);
	// A suspended frame keeps its own copy of an operand saved before await.
	const suspended = body('suspended'), wait = suspended.find(i => i.op === OP.AWAIT);
	const joined = suspended.find(i => i.op === OP.ADD && i.pc > wait.pc);
	assert.ok(suspended.some(i => i.op === OP.MOVE && i.a === joined.b && i.pc < wait.pc));
});

function run(executable, args) {
	const result = spawnSync(executable, args, { cwd: root, windowsHide: true, encoding: 'latin1', input: 'quit\n', timeout: 20000 });
	assert.equal(result.error, undefined, result.error?.message);
	return { status: result.status, stderr: result.stderr, replies: decodeOutput(result.stdout) };
}

test('forwarded operands keep every value, charge and exception', async t => {
	assert.ok(clang, missing);
	mkdirSync(join(root, 'out'), { recursive: true });
	const directory = mkdtempSync(join(root, 'out', 'forwarding-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const input = join(directory, 'app.uvm');
	const output = join(directory, process.platform === 'win32' ? 'app.exe' : 'app.native');
	writeFileSync(input, compile(true).binary);
	for (const [index, options] of [{ fixedShape: true }, { opt: '2' }].entries()) {
		const app = await buildAot({ input, output, clang, ...options }, { build: index === 0, quiet: true });
		const interpreted = run(app.runtime, [input]), native = run(output, []);
		assert.deepEqual(native, interpreted);
		for (const state of native.replies) assert.equal(state.faulted, false, JSON.stringify(state.failure));
		assert.deepEqual(native.replies.flatMap(state => state.logs), ['1', '2', '3', '0', 'abababab', 'a1b2b2', 'a1:a12', 'a1changed', 'a1a1',
			'a2a1', 'abc2abc1abc2', 'reset!a1!reset', 'y2', 'text. n5', 'a1a1??a1']);
		if (!options.fixedShape) for (const budget of [30, 61, 100, 100000])
			assert.deepEqual(run(output, ['--budget', String(budget)]), run(app.runtime, [input, '--budget', String(budget)]));
	}
});

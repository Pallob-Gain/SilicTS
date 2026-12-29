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
import { compareTyped } from './typed-executors.mjs';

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
	assert.equal(classify.filter(i => i.op === OP.MOVE).length, 0);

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

// The compiler expands each helper. Its result then leaves the `try` block by a jump over the handlers.
const results = (open, end) => `
	interface Conf { gain: i32; steps: i32[]; }
	interface Item { id: i32; on: boolean; name: string; }
	function read(text: string): Conf { ${open} return JSON.parse<Conf>(text); ${end} }
	function item(n: i32): Item { ${open} return { id: n, on: n % 2 === 0, name: 'i' + n }; ${end} }
	function label(n: i32): string { ${open} return 'n' + n; ${end} }
	function total(text: string): string {
		const conf = read(text), it = item(text.length); let sum = 0, out = '';
		for (let i = 0; i < conf.steps.length; i++) { sum += conf.steps[i] * conf.gain + it.id; const name = label(i); out += name; out += name.length; }
		return out + it.name + sum;
	}
	console.log(total('{"gain":3,"steps":[1,2,3,4]}')); console.log(total('{"gain":1,"steps":[5]}'));
`;

test('the result of a try block passes no other copies than outside of it', () => {
	const copies = source => {
		const { binary, sourceMap } = compileSourceArtifact(source, { fileName: 'forwarding.ts' }), first = instructionOffset(binary, sourceMap.functions.find(fn => fn.name === 'total').id);
		// Without an error, no handler runs.
		let count = 0;
		for (const seen = new Set([0]), work = [0]; work.length;) {
			const pc = work.pop(), at = first + 8 * pc, op = binary[at], target = binary.readUInt32LE(at + 4);
			if (op === OP.MOVE) count++;
			for (const next of [...op === OP.JUMP || op === OP.RETURN || op === OP.THROW ? [] : [pc + 1], ...op === OP.JUMP || op === OP.JUMP_FALSE ? [target] : []])
				if (!seen.has(next)) { seen.add(next); work.push(next); }
		}
		return count;
	};
	const plain = copies(results('', ''));
	assert.ok(plain > 5);
	assert.equal(copies(results('try {', '} catch (error) { throw error; }')), plain);
});

test('a loop loads a text only if no register holds it already', () => {
	const loads = declaration => {
		const { binary, sourceMap } = compileSourceArtifact(`
			const holder = { word: 'gamma' };
			function same(count: i32): i32 {
				${declaration} word = holder.word;
				let sum = 0;
				for (let i = 0; i < count; i++) { if (word === 'gamma') sum += i; ${declaration === 'let' ? "if (i === 9) word = 'beta';" : ''} }
				return sum;
			}
			console.log(same(5));
		`, { fileName: 'texts.ts', expandCalls: false });
		const first = instructionOffset(binary, sourceMap.functions.find(fn => fn.name === 'same').id);
		const code = Array.from({ length: binary.readUInt32LE(first - 4) }, (_, pc) => first + 8 * pc);
		const poll = code.findIndex(at => binary[at] === OP.POLL), compared = code.findIndex(at => binary[at] === OP.EQ);
		return code.slice(poll, compared).filter(at => binary[at] === OP.CONST).length;
	};
	assert.equal(loads('const'), 0);
	assert.equal(loads('let'), 1);
});

test('a comparison reads a text that a variable holds from the start', { timeout: 420000 }, t => compareTyped(t, `
	const holder = { word: 'gamma' };
	const other = { word: 'beta' };
	function same(count: i32): i32 {
		const word = holder.word;
		let sum = 0;
		for (let i = 0; i < count; i++) if (word === 'gamma') sum += i;
		return sum;
	}
	function changed(count: i32): i32 {
		let word = 'gamma';
		let sum = 0;
		for (let i = 0; i < count; i++) { if (word === 'gamma') sum += i; if (i === 2) word = other.word; }
		return sum;
	}
	function later(on: boolean): string {
		let first = '';
		try {
			if (on) throw new Error('gamma');
			const text = 'gamma';
			first = text + first;
		} catch (error) { if (error.message === 'gamma') first = 'caught'; }
		return first === 'gamma' ? 'same' : first;
	}
	function grown(count: i32): string {
		const start = 'gamma';
		let text = start;
		for (let i = 0; i < count; i++) if (text !== 'gamma' || i < 2) text += i;
		return text + start;
	}
	console.log(same(5), changed(5), later(false), later(true), grown(4));
	`, ['10 3 same caught gamma0123gamma'], ir => assert.match(ir, /@uvm_str_eq\(/)));

test('results of try blocks keep their values and handlers', { timeout: 420000 }, t => compareTyped(t, `
	interface Conf { gain: i32; steps: i32[]; }
	interface Item { id: i32; on: boolean; name: string; }
	let last = 'none';
	function risky(n: i32): i32 { if (n % 3 === 2) throw new Error('bad ' + n); return n * 2; }
	function read(text: string): Conf { try { return JSON.parse<Conf>(text); } catch (e) { throw e; } }
	function item(n: i32): Item { try { risky(n); return { id: n, on: n % 2 === 0, name: 'i' + n }; } finally { last += '.'; } }
	function pick(n: i32): string { try { risky(n); return 'v' + n; } catch (e) { if (n > 5) throw e; return 'c' + last; } }
	function own(n: i32): string { let s = 'own'; try { s = pick(n) + s; risky(n + 1); s += '+'; } catch (e) { s += (e as Error).message; } return s; }
	function total(text: string, n: i32): string {
		const conf = read(text); let sum = 0, out = '';
		for (let i = 0; i < conf.steps.length; i++) sum += conf.steps[i] * conf.gain;
		for (let i = 0; i < n; i++) {
			let it: Item = { id: -1, on: false, name: '' };
			try { it = item(i); it.id += i; out += it.name + it.id; last = pick(i + 3); } catch (e) { out += '[' + it.name + (e as Error).message + ']'; }
			out += last + own(i);
			it = i === 4 ? { id: 1, on: true, name: 'x' } : it;
			sum += it.id;
		}
		return out + sum;
	}
	console.log(total('{"gain":3,"steps":[1,2,3,4]}', 9)); console.log(total('{"gain":1,"steps":[5]}', 2));
`, ['i00v3v0own+i12v4v1ownbad 2[bad 2]v4.cv4.own+i36v6v3own+i48v7v4ownbad 5[bad 5]v7.cv7.own+i612v9v6own+i714v10v7ownbad 8[bad 8]v10.ownbad 862',
	'i00v3v0own+i12v4v1ownbad 27'], ir => assert.match(ir, /@uvm_aot_catch/)));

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

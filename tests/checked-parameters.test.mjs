// SilicTS checked parameters bound to typed registers. No project license selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { REP } from '../compiler/types.mjs';
import { buildAot, findClang } from '../tools/aot.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
import { instructionOffset, packageSections, patchInstruction, withChecksum } from './package-sections.mjs';
import { root } from './thread-fixtures.mjs';

let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }

function compile(source) {
	const { binary, sourceMap } = compileSourceArtifact(source, { fileName: 'parameters.ts' });
	const id = name => sourceMap.functions.find(fn => fn.name === name).id;
	const body = name => {
		const first = instructionOffset(binary, id(name));
		return Array.from({ length: binary.readUInt32LE(first - 4) }, (_, pc) => {
			const at = first + 8 * pc;
			return { pc, op: binary[at], a: binary[at + 1], b: binary.readUInt16LE(at + 2), c: binary.readUInt32LE(at + 4) };
		});
	};
	return { binary, id, body };
}

// The leading argument checks of one function, as [in place, into its own local].
function checks({ body }, name, arity) {
	const code = body(name), found = code.slice(0, code.findIndex(i => i.op !== OP.UNBOX || i.b >= arity));
	return [found.filter(i => i.a === i.b).length, found.filter(i => i.a !== i.b).length];
}

const source = `
	type Step = (count: i32, flag: boolean, scale: f64) => f64;
	function loop(count: i32, flag: boolean, scale: f64): f64 {
		let total: f64 = 0;
		for (let i = 0; i < count; i++) {
			if (flag) total += scale;
			console.log(i);
		}
		return total;
	}
	function assigned(count: i32, flag: boolean, scale: f64): f64 {
		while (count > 0) {
			count--;
			flag = !flag;
			console.log(count, flag);
		}
		return flag ? scale : -scale;
	}
	function captured(count: i32, flag: boolean, scale: f64): f64 {
		counters.push(() => ++count);
		for (const next of counters) console.log(next(), next(), flag);
		return scale;
	}
	function defaulted(count: i32 = 2, flag: boolean = false, scale: f64 = 0.5): f64 {
		console.log(count, flag);
		return scale * count;
	}
	function unused(count: i32, flag: boolean, scale: f64): f64 {
		console.log('unused');
		return 1;
	}
	function guarded(count: i32, flag: boolean, scale: f64): f64 {
		try {
			if (count > 2) throw new Error('large');
			console.log('small', scale);
			return scale;
		} catch (error) {
			console.log(error.message, count);
			count = 1;
			return count;
		} finally {
			console.log('done', count);
		}
	}
	const counters: (() => i32)[] = [];
	class Runner {
		private calls = 0;
		constructor(private readonly base: f64) {}
		run(count: i32, flag: boolean, scale: f64): f64 {
			for (let i = 0; i < count; i++) this.calls += flag ? 1 : 2;
			return this.base + this.calls * scale;
		}
	}
	const runner = new Runner(10);
	const steps: Step[] = [loop, assigned, captured, defaulted, unused, guarded,
		(count, flag, scale) => runner.run(count, flag, scale)];
	function all(count: i32, flag: boolean, scale: f64) {
		for (const step of steps) console.log(step(count, flag, scale));
	}
	all(3, true, 0.25);
	all(0, false, -0.0);
	all(1, false, 1e300);
	function last(): f64 { return steps[0](2, false, 7); }
	console.log(last());
`;

test('checked arguments give their locals exact registers', () => {
	const program = compile(source);
	assert.deepEqual(checks(program, 'loop', 3), [0, 3]);
	const loop = program.body('loop');
	assert.deepEqual(loop.slice(0, 3).map(i => [i.op, i.b, i.c]),
		[[OP.UNBOX, 0, REP.I32], [OP.UNBOX, 1, REP.BOOL], [OP.UNBOX, 2, REP.NUMBER]]);
	const locals = loop.slice(0, 3).map(i => i.a);
	assert.equal(new Set(locals).size, 3);
	assert.ok(!loop.slice(3).some(i => i.b < 3 && i.op === OP.MOVE), 'the opaque arguments have no later reader');
	assert.deepEqual(checks(program, 'assigned', 3), [0, 3]);
	// Only typed operations need the check. Logging `scale` accepts any value.
	assert.deepEqual(checks(program, 'guarded', 3), [0, 1]);
	// A cell, a default and an unread argument keep their ordinary binding.
	assert.deepEqual(checks(program, 'captured', 3), [0, 0]);
	assert.deepEqual(checks(program, 'defaulted', 3), [0, 0]);
	assert.deepEqual(checks(program, 'unused', 3), [0, 0]);
});

function run(executable, args) {
	const result = spawnSync(executable, args, { cwd: root, windowsHide: true, encoding: 'latin1', input: 'quit\n', timeout: 20000 });
	assert.equal(result.error, undefined, result.error?.message);
	return { status: result.status, stderr: result.stderr, replies: decodeOutput(result.stdout) };
}

test('typed parameters keep results, charges and the position of a failed check', async t => {
	assert.ok(clang, missing);
	mkdirSync(join(root, 'out'), { recursive: true });
	const directory = mkdtempSync(join(root, 'out', 'checked-parameters-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const program = compile(source), input = join(directory, 'app.uvm'), emitIr = join(directory, 'app.ll');
	const output = join(directory, process.platform === 'win32' ? 'app.exe' : 'app.native');
	writeFileSync(input, program.binary);
	const fixed = await buildAot({ input, output, emitIr, clang, fixedShape: true }, { quiet: true });
	const ir = readFileSync(emitIr, 'utf8');
	const native = ir.split(`define i32 @uvm_aot_fn_${program.id('loop')}(ptr %ctx)`)[1].split('\n}')[0];
	assert.match(native, /@uvm_aot_enter_scalars\(/);
	assert.doesNotMatch(native, /@uvm_aot_(?:primitive_scalar|try_get_\w+|condition)\(/);
	assert.match(native, / fadd double /);
	const compare = (package_, executable, args = []) => {
		const interpreted = run(fixed.runtime, [package_, ...args]), compiled = run(executable, args);
		assert.deepEqual(compiled, interpreted);
		return compiled.replies[0];
	};
	const normal = compare(input, output);
	assert.equal(normal.faulted, false, JSON.stringify(normal.failure));
	assert.ok(normal.logs.includes('large 3') && normal.logs.includes('small 1e+300'));
	await buildAot({ input, output, clang }, { build: false, quiet: true });
	compare(input, output);
	for (const budget of [40, 47, 90, 100000]) compare(input, output, ['--budget', String(budget)]);

	// Replace one argument of the last call by a string, with a matching slot
	// type. An indirect call verifies, so the callee's check must stop it.
	const last = program.body('last'), call = last.find(i => i.op === OP.INVOKE_METHOD);
	const loop = program.body('loop');
	const text = program.body('unused').find(i => i.op === OP.CONST).b;
	for (const [index, position] of [[0, 0], [1, 1], [2, 2]]) {
		const slot = (call.c & 0xffff) + 1 + index;
		const source = last.find(i => i.op === OP.MOVE && i.a === slot);
		assert.ok(source, 'the receiver and arguments form a window');
		const changed = join(directory, `wrong-${index}.uvm`);
		const wrong = patchInstruction(program.binary, program.id('last'), source.pc, [OP.CONST, slot, text]);
		let types = packageSections(wrong).types + 6;
		for (let id = 0; id < program.id('last'); id++) types += 2 + 2 * wrong.readUInt16LE(types);
		wrong.writeUInt16LE(REP.STRING, types + 2 + 2 * slot);
		writeFileSync(changed, withChecksum(wrong));
		await buildAot({ input: changed, output, clang }, { build: false, quiet: true });
		const failed = compare(changed, output);
		assert.equal(failed.failure.function, 'loop');
		assert.equal(failed.failure.pc, position);
		assert.equal(failed.failure.message, 'panic: typed violation');
		assert.equal(loop[position].op, OP.UNBOX);
		await buildAot({ input: changed, output, clang, fixedShape: true }, { build: false, quiet: true });
		compare(changed, output);
	}
});

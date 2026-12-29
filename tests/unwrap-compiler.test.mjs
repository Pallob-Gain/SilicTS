// SilicTS UVM40 non-null checks and register operands. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP, writes } from '../compiler/opcodes.mjs';
import { allocateFunction } from '../compiler/registers.mjs';
import { REP, registerRepresentations } from '../compiler/types.mjs';
import { instructionOffset } from './package-sections.mjs';

function compile(source, options = {}) {
	const { binary, sourceMap } = compileSourceArtifact(source, { fileName: 'app.ts', packageVersion: 40, ...options });
	return name => {
		const fn = sourceMap.functions.find(f => f.name === name);
		assert.ok(fn, name);
		const first = instructionOffset(binary, fn.id);
		return Array.from({ length: binary.readUInt32LE(first - 4) }, (_, pc) => {
			const offset = first + pc * 8;
			return { op: binary[offset], a: binary[offset + 1], b: binary.readUInt16LE(offset + 2),
				c: binary.readUInt32LE(offset + 4), source: fn.positions.find(p => p.pc === pc) };
		});
	};
}

const checks = code => code.filter(i => i.op === OP.UNWRAP);

test('UVM40 checks one evaluated register in place with the assertion location', () => {
	const input = `function next(): int | null { return null; }
function read() {
	return (next()! as int);
}
console.log(read());`;
	const body = compile(input, { expandCalls: false })('read');
	assert.equal(body.filter(i => i.op === OP.CALL).length, 1);
	const call = body.find(i => i.op === OP.CALL), [guard] = checks(body);
	assert.equal(checks(body).length, 1);
	assert.equal(guard.a, call.a);
	assert.equal(guard.b, 0);
	assert.equal(guard.c, 0);
	assert.equal(body.find(i => i.op === OP.RETURN).a, guard.a);
	// The check keeps its place when the body of next replaces the call.
	const expanded = compile(input)('read');
	assert.ok(!expanded.some(i => i.op === OP.CALL));
	assert.equal(checks(expanded).length, 1);
	for (const { source } of [guard, ...checks(expanded)]) assert.deepEqual([source.line, source.column], [3, 10]);
	assert.throws(() => compile(input, { packageVersion: 38 }), /Package version/);
});

test('discarding values, folding startup constants and lowering primitive operations preserve checks', () => {
	const program = compile(`
		const missing = null!;
		const folded = null! === null;
		function bump(n?: u8) { n!++; }
		function read(x?: int) {
			x!;
			const bytes = new Uint8Array([x!]);
			return bytes;
		}
		bump(); read();
	`);
	assert.equal(checks(program('startup')).length, 2);
	assert.equal(checks(program('read')).length, 2);
	const bump = program('bump');
	assert.equal(checks(bump).length, 1);
	assert.ok(bump.findIndex(i => i.op === OP.UNWRAP) < bump.findIndex(i => i.op === OP.PRIMITIVE));
});

test('optional-chain short circuits skip internal assertions, outer assertions check the joined value', () => {
	const program = compile(`
		function inside(x?: { list?: int[] }) { return x?.list!.join(','); }
		function outside(x?: { name?: string }) { return (x?.name)!; }
		function optional(x?: { name?: string }) { return x?.name; }
		inside(); outside(); optional();
	`);
	const internal = program('inside'), external = program('outside');
	assert.equal(checks(internal).length, 1);
	assert.equal(checks(external).length, 1);
	assert.equal(checks(program('optional')).length, 0);
	assert.ok(internal.find(i => i.op === OP.JUMP).c > internal.findIndex(i => i.op === OP.UNWRAP));
	assert.equal(external.find(i => i.op === OP.JUMP).c, external.findIndex(i => i.op === OP.UNWRAP));
});

test('asserted callbacks check before arguments and methods preserve their receiver', () => {
	const program = compile(`
		function argument() { return 1; }
		function callback(fn?: (n: int) => int) { return fn!(argument()); }
		function method(obj?: { run?: () => int }) { return obj!.run!(); }
		function conditional(obj?: { run?: () => int }) { return obj?.run!?.(); }
		function update(obj?: { count?: int }) { return obj!.count!++; }
		callback(); method(); conditional(); update();
	`);
	const callback = program('callback');
	assert.equal(checks(callback).length, 1);
	assert.ok(callback.findIndex(i => i.op === OP.UNWRAP) < callback.findIndex(i => i.op === OP.CALL));
	assert.ok(callback.some(i => i.op === OP.INVOKE));
	const method = program('method');
	assert.equal(checks(method).length, 2);
	assert.equal(method.filter(i => i.op === OP.INVOKE_METHOD).length, 1);
	assert.equal(checks(program('conditional')).length, 1);
	assert.ok(program('conditional').some(i => i.op === OP.INVOKE_METHOD));
	assert.equal(checks(program('update')).length, 2);
});

test('a non-null assertion cannot bypass source typing or convert another union member', () => {
	assert.throws(() => compile('function f(x?: unknown) { return x!; } f();'), /unknown is not supported/);
	assert.throws(() => compile('function f(x?: any) { return x!; } f();'), /any is not supported/);
	assert.throws(() => compile('function f(x?: string | int) { return x! as int; } f();'), /Unsafe type assertion/);
});

test('UVM40 register allocation remaps check, sequence and truncation operands independently of immediate kinds', () => {
	const fn = { id: 0, registers: 32, instructions: [
		[OP.CONST, 14, 0, 0], [OP.CONST, 17, 1, 0], [OP.UNWRAP, 14, 0, 0],
		[OP.SEQ_GET, 18, 14, 17], [OP.SEQ_SET, 14, 17, 18], [OP.SEQ_AT, 22, 14, 17],
		[OP.SEQ_OP, 23, 14, 0], [OP.SEQ_OP, 24, 14, 18], [OP.PANIC, 3, 0, 0],
	] };
	const constants = [null, 0];
	const allocated = allocateFunction(fn, { packageVersion: 40, constants, functions: [fn] });
	assert.ok(allocated.registers < 14);
	const [seq, index, guard, read, write, at, length, truncate, panic] = allocated.instructions;
	assert.deepEqual(guard, [OP.UNWRAP, seq[1], 0, 0]);
	assert.deepEqual(read.slice(2), [seq[1], index[1]]);
	assert.deepEqual(write, [OP.SEQ_SET, seq[1], index[1], read[1]]);
	assert.deepEqual(at.slice(2), [seq[1], index[1]]);
	assert.deepEqual(length.slice(2), [seq[1], 0]);
	assert.deepEqual(truncate.slice(2), [seq[1], index[1] + 1]);
	assert.deepEqual(panic, [OP.PANIC, 3, 0, 0]);
	for (const instruction of [guard, write, panic]) assert.deepEqual(writes(instruction), []);
	const reps = registerRepresentations(allocated, constants, 0, []);
	assert.equal(reps[read[1]], REP.DYN);
	assert.equal(reps[at[1]], REP.DYN);
	assert.equal(reps[length[1]], REP.NUMBER);
	assert.equal(reps[truncate[1]], REP.NUMBER);
});

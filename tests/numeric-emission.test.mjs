// SilicTS private machine expression lowering. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { createBuiltinRegistry } from '../compiler/builtins.mjs';
import { check } from './helpers/numeric-machine.mjs';
import { NumericEmission } from '../compiler/numeric-emission.mjs';
import { MACHINE_OP as M, MACHINE_PACKAGE_VERSION } from '../compiler/numeric-bytecode.mjs';
import { CURRENT_PACKAGE_VERSION, OP, REP } from '../compiler/opcodes.mjs';
import { allocateFunction } from '../compiler/registers.mjs';
import { programTypes } from '../compiler/types.mjs';

const scalar = (primitive, bits = '1') => ({ primitive, bits });

// Compile actual checked ASTs without passing the public package switch.
// The register sink supplies fixed inputs in place of a caller's argument window.
function fixtures(text, pointer = 32) {
	const { codes, source, raw, program } = check(`function f(b:u8, i:i32, u:u64, d:f64, x:f32, p:usize,
		buf:Uint8Array, v:DataView, t:string, flag:boolean) { ${text} }`, { pointer });
	assert.deepEqual(codes, []);
	const machine = new NumericEmission(raw, pointer);
	const sdk = path.dirname(program.getSourceFiles().find(f => path.basename(f.fileName) === 'primitives.d.ts').fileName);
	const builtins = createBuiltinRegistry(program, { sdk, numerics: 'machine' });
	const inputs = { t: '25', flag: true, b: scalar(1), i: scalar(6), u: scalar(7, '18446744073709551615'), d: 1.25, x: scalar(9),
		p: scalar(pointer === 32 ? 5 : 7) };
	const nodes = Object.fromEntries(source.statements[0].body.statements.map(s => {
		const d = s.declarationList.declarations[0];
		return [d.name.text, d.initializer];
	}));
	return (name, packageVersion = MACHINE_PACKAGE_VERSION) => {
		const reads = [], stores = [], instructions = [], constants = [], sources = [];
		const compiler = { packageVersion, builtins, checker: program.getTypeChecker(), startup: 0, constants, handlers: [], callables: [],
			primitiveLanguage: { reference: (fn, node) => ({ get: () => fn.expression(node), set: reg => stores.push(reg) }) },
			libraryLanguage: { undefined: fn => fn.loadConstant(undefined) } };
		const fn = { compiler, registers: 0, id: 0, instructions,
			fail(node, message) { throw new Error(message); },
			condition(node) { return this.expression(node); },
			register() { return this.registers++; },
			emit(op, a = 0, b = 0, c = 0, node) {
				sources.push(node?.getText());
				return instructions.push([op, a, b, c]) - 1;
			},
			patch(pc) { instructions[pc][3] = instructions.length; },
			loadConstant(value) {
				const r = this.register();
				this.emit(OP.CONST, r, constants.push(value) - 1);
				return r;
			},
			callValues(op, selector, args) {
				const base = this.registers;
				for (const reg of args) this.emit(OP.MOVE, this.register(), reg);
				const dest = this.register();
				this.emit(op, dest, selector, args.length << 16 | base);
				return dest;
			},
			expression(node, expected, skip) {
				const result = skip ? undefined : machine.expression(this, node);
				if (result !== undefined) return result;
				const key = node.getText();
				if (key === 'buf[u]') return machine.viewRead(this, node, this.register(), this.expression(node.argumentExpression));
				if (key === 'v.getFloat64(i,true)') return machine.viewRead(this, node, this.register(),
					this.expression(node.arguments[0]), this.loadConstant(true));
				assert.ok(Object.hasOwn(inputs, key), 'Unhandled expression ' + key);
				reads.push(key);
				return this.loadConstant(inputs[key]);
			},
		};
		compiler.functions = [fn];
		const result = fn.expression(nodes[name]);
		fn.emit(OP.RETURN, result);
		const reps = programTypes(compiler).registers[0];
		const words = instructions.filter(([op]) => op === OP.PRIMITIVE);
		const ops = words.map(([, , , c]) => [(c >>> 8) & 255, c & 255]);
		return { ops, instructions, words, constants, result, reads, stores, sources, rep: reps[result] };
	};
}

test('usual conversions and final stores use the checker decisions exactly once', () => {
	const run = fixtures('const a = b+i; const c:u8=i+u; const q:u32=d; const s=f32(x); const e=x+d; const n=~b;');
	assert.deepEqual(run('a').ops, [[M.WRAP, 6], [M.ADD, 6]]);
	assert.deepEqual(run('c').ops, [[M.WRAP, 7], [M.ADD, 7], [M.WRAP, 1]]);
	assert.equal(run('c').rep, REP.U8);
	assert.deepEqual(run('q').ops, [[M.SATURATE, 5]]);
	assert.deepEqual(run('s').ops, []);
	assert.deepEqual(run('e').ops, [[M.CONVERT, 0], [M.ADD, 0]]);
	assert.equal(run('e').rep, REP.NUMBER);
	assert.deepEqual(run('n').ops, [[M.WRAP, 6], [M.NOT, 6]]);
	assert.throws(() => run('a', CURRENT_PACKAGE_VERSION), /UVM39/);
});

test('checked literals, implicit constants, f32 rounding and tryFrom preserve their own semantics', () => {
	const run = fixtures(`const a:u8=300; const b1=u8(300); const c=u8.wrap(300.75);
		const e=u8.saturate(300); const t=u8.trunc(d); const g=u8.tryFrom(d);
		const hi:u64=18446744073709551615; const exact:f32=9223372586610589697;
		const staged=f32(f64(9223372586610589697));`);
	assert.deepEqual(run('a').constants, [scalar(1, '44')]);
	assert.deepEqual(run('b1').ops, [[M.CONVERT, 1]]);
	assert.equal(run('b1').sources[1], 'u8(300)');
	assert.deepEqual(run('c').constants, [scalar(1, '44')]);
	assert.deepEqual(run('e').constants, [scalar(1, '255')]);
	assert.deepEqual(run('t').ops, [[M.TRUNC, 1]]);
	const g = run('g');
	assert.deepEqual(g.reads, ['d']);
	assert.deepEqual(g.ops, [[M.FITS, 1], [M.CONVERT, 1]]);
	assert.deepEqual(g.instructions.map(([op]) => op), [OP.CONST, OP.PRIMITIVE, OP.JUMP_FALSE,
		OP.PRIMITIVE, OP.JUMP, OP.CONST, OP.MOVE, OP.RETURN]);
	assert.equal(g.instructions[2][3], 5);
	assert.equal(g.instructions[4][3], 7);
	assert.equal(g.rep, REP.DYN);
	assert.deepEqual(run('hi').constants, [scalar(7, '18446744073709551615')]);
	assert.deepEqual(run('exact').constants, [scalar(9, String(0x5f000001))]);
	assert.deepEqual(run('staged').ops, [[M.CONVERT, 9]]);
	assert.equal(Math.fround(run('staged').constants[0]), 2 ** 63);
});

test('text arguments use the trusted conversion and optional values pass through unchanged', () => {
	const run = fixtures('const a = u64(t); const c:u16|undefined=u8.tryFrom(d); const n:u8=flag ? b : i;');
	assert.deepEqual(run('a').ops, [[M.CONVERT, 7]]);
	const c = run('c');
	assert.deepEqual(c.ops, [[M.FITS, 1], [M.CONVERT, 1], [M.WRAP, 3]]);
	const tag = c.instructions.find(([op]) => op === OP.TAG_TEST);
	assert.equal(tag[3], (1 << REP.UNDEFINED) | (1 << REP.NULL));
	assert.equal(c.rep, REP.DYN);
	assert.deepEqual(run('n').ops, [[M.WRAP, 6], [M.WRAP, 1]]);
	assert.equal(run('n').rep, REP.U8);
});

test('shifts retain the right width and pointer widths follow the target', () => {
	for (const pointer of [32, 64]) {
		const run = fixtures('const a=i>>>u; const c=b<<u; const s=i>>b; const r=p&i;', pointer);
		assert.deepEqual(run('a').ops, [[M.WRAP, 5], [M.SHR, 5]]);
		assert.deepEqual(run('c').ops, [[M.WRAP, 6], [M.SHL, 6]]);
		assert.deepEqual(run('s').ops, [[M.SHR, 6]]);
		assert.equal(run('r').rep, pointer === 32 ? REP.U32 : REP.U64);
	}
});

test('comparisons preserve magnitude and source order when reversing operands', () => {
	const run = fixtures('const a=u>d; const c=i<=u; const n=u!==d; const q=i>=i;');
	const a = run('a');
	assert.deepEqual(a.reads, ['u', 'd']);
	assert.deepEqual(a.ops, [[M.MIXED_LT, 0]]);
	assert.equal(a.words[0][2], 1);
	assert.equal(a.words[0][3] >>> 16, 0);
	assert.deepEqual(run('c').ops, [[M.MIXED_LE, 6]]);
	assert.deepEqual(run('n').ops, [[M.MIXED_EQ, 7]]);
	assert.equal(run('n').instructions.at(-2)[0], OP.NOT);
	assert.equal(run('n').rep, REP.BOOL);
	assert.deepEqual(run('q').ops, [[M.LE, 6]]);
});

test('updates promote the saved value and write the target once', () => {
	const run = fixtures('const a=b++; const c=++b; const e=(b+=u);');
	for (const key of ['a', 'c', 'e']) {
		const out = run(key);
		assert.deepEqual(out.reads, key === 'e' ? ['b', 'u'] : ['b']);
		const promoted = key === 'e' ? 7 : 6;
		assert.deepEqual(out.ops, [[M.WRAP, promoted], [M.ADD, promoted], [M.WRAP, 1]]);
		assert.deepEqual(out.stores, [out.words[2][1]]);
		assert.equal(out.result, key === 'a' ? 0 : out.stores[0]);
	}
});

test('extrema compare before unsigned wrap, including contextual constants and multiple arguments', () => {
	const run = fixtures('const a=Math.min(-1,u,5); const c=Math.max(i,u,b); const e=Math.min(b,b); const g=Math.min();');
	const min = run('a');
	assert.deepEqual(min.constants, [scalar(8, '18446744073709551615'), scalar(7, '18446744073709551615'), scalar(7, '5')]);
	assert.deepEqual(min.ops, [[M.MIN, 7], [M.MIXED_LT, 8], [M.WRAP, 7]]);
	assert.equal(min.words[1][2], 0);
	assert.equal(min.words[1][3] >>> 16, min.words[0][1]);
	assert.equal(min.words[2][2], 0);
	assert.equal(min.instructions.find(([op]) => op === OP.JUMP_FALSE)[3], min.instructions.length - 1);
	assert.equal(min.rep, REP.U64);
	const max = run('c');
	assert.deepEqual(max.reads, ['i', 'u', 'b']);
	assert.deepEqual(max.ops, [[M.WRAP, 8], [M.WRAP, 7], [M.MAX, 7], [M.MIXED_LT, 7], [M.WRAP, 7]]);
	assert.equal(max.words[3][2], max.words[2][1]);
	assert.equal(max.words[3][3] >>> 16, max.words[0][1]);
	assert.deepEqual(run('e').ops, [[M.MIN, 1]]);
	assert.throws(() => run('g'), /at least one argument/);
});

test('float extrema retain negative zero and NaN in native min/max selectors', () => {
	const run = fixtures('const a=Math.max(x,-0.0,NaN); const c=Math.min(x,d,u); const g=Math.min(x);');
	const max = run('a');
	assert.deepEqual(max.ops, [[M.MAX, 9], [M.MAX, 9]]);
	assert.equal(max.constants[1].bits, '2147483648');
	assert.equal(Number(max.constants[2].bits) & 0x7f800000, 0x7f800000);
	assert.notEqual(Number(max.constants[2].bits) & 0x007fffff, 0);
	assert.deepEqual(run('c').ops, [[M.CONVERT, 0], [M.MIN, 0], [M.CONVERT, 0], [M.MIN, 0]]);
	assert.deepEqual(run('g').ops, []);
});

test('integer Math stays native for rounding, sign and multiplication and wraps clz32 input', () => {
	const run = fixtures(`const a=Math.floor(Math.round(Math.ceil(Math.trunc(u)))); const b1=Math.sign(u);
		const c=Math.sign(i); const e=Math.imul(u,b); const g=Math.clz32(u);`);
	assert.deepEqual(run('a').ops, []);
	assert.equal(run('a').rep, REP.U64);
	assert.deepEqual(run('b1').ops, [[M.MIN, 7], [M.WRAP, 6]]);
	assert.deepEqual(run('c').ops, [[M.MIN, 6], [M.MAX, 6]]);
	assert.deepEqual(run('e').ops, [[M.WRAP, 6], [M.WRAP, 6], [M.MUL, 6]]);
	assert.deepEqual(run('g').ops, [[M.WRAP, 5]]);
	assert.equal(run('g').instructions.at(-2)[2], 111);
	assert.equal(run('g').rep, REP.I32);
});

test('typed reads distinguish binary64 storage from a scalar Number', () => {
	const run = fixtures('const a=buf[u]; const c=v.getFloat64(i,true);');
	assert.equal(run('a').instructions.at(-2)[2], 58);
	assert.equal(run('a').rep, REP.U8);
	assert.equal(run('c').instructions.at(-2)[2], 77);
	assert.equal(run('c').rep, REP.NUMBER);
});

test('allocation never reads or rewrites a phantom right register for unary selectors', () => {
	for (const selector of [M.WRAP, M.TRUNC, M.SATURATE, M.FITS, M.ABS]) {
		const fn = { id: 0, registers: 5, instructions: [
			[OP.CONST, 3, 0, 0], [OP.CONST, 0, 0, 0], [OP.PRIMITIVE, 4, 3, selector << 8 | 6], [OP.RETURN, 4, 0, 0],
		] };
		const compiler = { packageVersion: MACHINE_PACKAGE_VERSION, functions: [fn], constants: [scalar(6)] };
		const allocated = allocateFunction(fn, compiler);
		assert.ok(allocated);
		assert.notEqual(allocated.instructions[1][1], 0);
		assert.equal(allocated.instructions[2][3], selector << 8 | 6);
	}
});

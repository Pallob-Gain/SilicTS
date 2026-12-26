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
function single(value) {
	const bytes = Buffer.alloc(4);
	bytes.writeFloatLE(value);
	return scalar(9, String(bytes.readUInt32LE()));
}

// Compile actual checked ASTs without passing the public package switch.
// The register sink supplies fixed inputs in place of a caller's argument window.
function fixtures(text, pointer = 32) {
	const { codes, source, raw, program } = check(`function f(b:u8, i:i32, u:u64, d:f64, x:f32, p:usize,
		buf:Uint8Array, v:DataView, t:string, flag:boolean, n:u8|null, z:u8|undefined, f:f64|null, mixed:u8|string|null, signed:i64) { ${text} }`, { pointer });
	assert.deepEqual(codes, []);
	const machine = new NumericEmission(raw, pointer);
	const sdk = path.dirname(program.getSourceFiles().find(f => path.basename(f.fileName) === 'primitives.d.ts').fileName);
	const builtins = createBuiltinRegistry(program, { sdk, numerics: 'machine' });
	const inputs = { t: '25', flag: true, signed: scalar(8, '9223372036854775808'), b: scalar(1), i: scalar(6), u: scalar(7, '18446744073709551615'), d: 1.25, x: scalar(9),
		p: scalar(pointer === 32 ? 5 : 7), n: null, z: undefined, f: null,
		'mixed===mixed': true, 'mixed!=b': false };
	const nodes = Object.fromEntries(source.statements[0].body.statements.map(s => {
		const d = s.declarationList.declarations[0];
		return [d.name.text, d.initializer];
	}));
	return (name, packageVersion = MACHINE_PACKAGE_VERSION, values = {}) => {
		const reads = [], stores = [], instructions = [], constants = [], sources = [];
		const compiler = { packageVersion, builtins, machine, checker: program.getTypeChecker(), startup: 0, constants, handlers: [], callables: [],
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
				return this.loadConstant(Object.hasOwn(values, key) ? values[key] : inputs[key]);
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
	assert.deepEqual(run('c').ops, [[M.WRAP, 6], [M.ADD, 6], [M.WRAP, 1]]);
	assert.equal(run('c').rep, REP.U8);
	assert.deepEqual(run('q').ops, [[M.SATURATE, 5]]);
	assert.deepEqual(run('s').ops, []);
	assert.deepEqual(run('e').ops, [[M.CONVERT, 0], [M.ADD, 0]]);
	assert.equal(run('e').rep, REP.NUMBER);
	assert.deepEqual(run('n').ops, [[M.WRAP, 6], [M.NOT, 6]]);
	assert.deepEqual(run('a', CURRENT_PACKAGE_VERSION).ops, run('a').ops);
	assert.throws(() => run('a', 38), /UVM40/);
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
	assert.equal(tag[3], 1 << REP.U8);
	assert.equal(c.rep, REP.DYN);
	assert.deepEqual(run('n').ops, [[M.WRAP, 6], [M.WRAP, 1]]);
	assert.equal(run('n').rep, REP.U8);
});

test('numeric short circuits test before narrowing and materialize only the selected constant arm', () => {
	const run = fixtures(`const a:u8=256||1; const c:u8=0.5&&3; const e=0&&i++; const g=1||i++;
		const h=u8.tryFrom(300)??d; const j=u8.tryFrom(25)??d; const k=0.0||i; const l=NaN||i;`);
	assert.deepEqual(run('a').constants, [scalar(1, '0')]);
	assert.deepEqual(run('c').constants, [scalar(1, '3')]);
	for (const id of ['e', 'g']) assert.deepEqual(run(id).stores, []);
	assert.deepEqual(run('h').reads, ['d']);
	assert.deepEqual(run('j').reads, []);
	assert.equal(run('j').rep, REP.NUMBER);
	for (const id of ['k', 'l']) assert.deepEqual(run(id).reads, ['i']);
});

test('typed numeric branches select before conversion and preserve nullable fallbacks', () => {
	const run = fixtures(`const a=i++||d; const c=i&&d; const e=(n??b)+i; const g=u8.tryFrom(i)??d;`);
	const a = run('a'), c = run('c');
	assert.deepEqual(a.reads, ['i', 'd']);
	assert.equal(a.stores.length, 1);
	assert.deepEqual(a.ops, [[M.ADD, 6], [M.EQ, 6], [M.CONVERT, 0]]);
	assert.deepEqual(c.ops, [[M.EQ, 6], [M.CONVERT, 0]]);
	for (const r of [a, c]) {
		const branch = r.instructions.find(([op]) => op === OP.JUMP_FALSE);
		assert.equal(r.instructions.indexOf(r.words.at(-1)) >= branch[3], r === a);
		assert.equal(r.rep, REP.NUMBER);
	}
	const e = run('e');
	assert.ok(e.instructions.some(([op]) => op === OP.UNBOX));
	assert.equal(e.rep, REP.I32);
	const g = run('g');
	assert.deepEqual(g.reads, ['i', 'd']);
	assert.deepEqual(g.ops, [[M.FITS, 1], [M.CONVERT, 1], [M.CONVERT, 0]]);
	assert.equal(g.rep, REP.NUMBER);
});

test('only direct primitive calls can omit receiver evaluation', () => {
	for (const method of ['wrap', 'tryFrom', 'trunc', 'saturate']) {
		const r = check('function f(i:i32) { return (i++ ? u8 : u8).' + method + '(i); }');
		assert.ok(r.codes.includes(98028), method);
		assert.equal(r.casts.size, 0);
	}
	const packed = check('function f(a:PackedArray<f32>,i:i32) { const n=a.at(i); const sum=a.reduce((x,y)=>x+y); }');
	assert.deepEqual(packed.codes, []);
	assert.equal(packed.casts.size, 0);
	assert.equal(packed.bindings.sum, 'f32');
	const run = fixtures('const a=(u8).wrap(i); const c=(u8.wrap)(i); const e=(i32)(t);');
	assert.deepEqual(run('a').ops, [[M.WRAP, 1]]);
	assert.deepEqual(run('c').ops, [[M.WRAP, 1]]);
	assert.deepEqual(run('e').ops, [[M.CONVERT, 6]]);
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

// Trace only the control flow around numeric equality. The scalar test
// operands here are small nonnegative integers with exact bit patterns.
function equalityResult({ instructions, constants, rep }) {
	assert.equal(rep, REP.BOOL);
	const regs = [];
	const tag = v => v === null ? REP.NULL : v === undefined ? REP.UNDEFINED : REP.U8 + v.primitive - 1;
	for (let pc = 0; pc < instructions.length;) {
		const [op, a, b, c] = instructions[pc++];
		switch (op) {
			case OP.CONST: regs[a] = constants[b]; break;
			case OP.TAG_TEST: regs[a] = Boolean(c & (1 << tag(regs[b]))); break;
			case OP.JUMP_FALSE: if (!regs[a]) pc = c; break;
			case OP.JUMP: pc = c; break;
			case OP.UNBOX: assert.equal(tag(regs[b]), c); regs[a] = regs[b]; break;
			case OP.EQ: regs[a] = tag(regs[b]) === tag(regs[c]) && regs[b]?.bits === regs[c]?.bits; break;
			case OP.PRIMITIVE:
				assert.ok([M.EQ, M.MIXED_EQ].includes(c >>> 8 & 255));
				regs[a] = regs[b].bits === regs[c >>> 16].bits;
				break;
			case OP.NOT: regs[a] = !regs[b]; break;
			case OP.RETURN: return regs[a];
			default: assert.fail('Unexpected comparison instruction ' + op);
		}
	}
	assert.fail('Missing comparison result');
}

test('nullable equality preserves nullish semantics and reaches typed equality only for present values', () => {
	const run = fixtures(`const a=u8.tryFrom(300)===b; const c=b!=u8.tryFrom(300);
		const e=n===z; const g=n==z; const h=z!==n; const j=z!=n; const k=n===n;
		const l=u8.tryFrom(300)===i32.tryFrom(1.25); const m=u8.tryFrom(1)==i32.tryFrom(1);
		const o=u8.tryFrom(2)!==b; const q=u8.tryFrom(1)===z; const r=f==b;
		const s=b===i; const w:u16|undefined=u8.tryFrom(300);`);
	for (const name of ['a', 'e', 'j', 'q', 'r']) assert.equal(equalityResult(run(name)), false, name);
	for (const name of ['c', 'g', 'h', 'k', 'l', 'm', 'o']) assert.equal(equalityResult(run(name)), true, name);
	for (const n of [null, scalar(1), scalar(1, '2')]) {
		for (const z of [undefined, scalar(1), scalar(1, '2')]) {
			const a = n === null ? null : Number(n.bits), b = z === undefined ? undefined : Number(z.bits);
			for (const [name, expected] of [['e', a === b], ['g', a == b], ['h', b !== a], ['j', b != a]])
				assert.equal(equalityResult(run(name, MACHINE_PACKAGE_VERSION, { n, z })), expected, name);
		}
	}
	assert.deepEqual(run('m').ops, [[M.MIXED_EQ, 1]]);
	assert.equal(run('r').instructions.find(([op]) => op === OP.TAG_TEST)[3], 1 << REP.NUMBER);
	assert.ok(!run('s').instructions.some(([op]) => op === OP.TAG_TEST || op === OP.UNBOX));
	assert.equal(run('w').rep, REP.UNDEFINED);
	assert.deepEqual(run('w').ops, []);
	assert.deepEqual(run('a').ops, []);
	assert.ok(!run('m').instructions.some(([op]) => op === OP.TAG_TEST || op === OP.UNBOX));
});

test('a nonnumeric union arm leaves equality to the ordinary dispatcher before reading either side', () => {
	const run = fixtures('const a=mixed===mixed; const c=mixed!=b;');
	assert.deepEqual(run('a').reads, ['mixed===mixed']);
	assert.deepEqual(run('c').reads, ['mixed!=b']);
});

test('failed dynamic conversions cannot skip or repeat evaluation of the other operand', () => {
	const run = fixtures('const a=u8.tryFrom(d)===b; const c=i!==u8.tryFrom(d); const e=u8.tryFrom(d)==i32.tryFrom(x);');
	// Two values of one type need no guard. One instruction compares their tags and bits.
	const same = run('a');
	assert.deepEqual([same.reads, same.ops.some(([op]) => op === M.EQ), same.instructions.at(-2)[0]], [['d', 'b'], false, OP.EQ]);
	for (const [key, reads, selector] of [['c', ['i', 'd'], M.MIXED_EQ], ['e', ['d', 'x'], M.MIXED_EQ]]) {
		const out = run(key);
		assert.deepEqual(out.reads, reads);
		assert.equal(out.ops.at(-1)[0], selector);
		assert.equal(out.rep, REP.BOOL);
		const guard = out.instructions.findIndex(([op]) => op === OP.TAG_TEST);
		assert.ok(guard > out.instructions.findLastIndex(([op]) => op === OP.CONST));
		assert.equal(out.instructions.at(-2)[0], key === 'c' ? OP.NOT : OP.PRIMITIVE);
	}
});

test('fractional bounds become exact integer comparisons in either operand order', () => {
	const run = fixtures(`const a=i<2.5; const c=i<=-2.5; const e=2.5<i; const g=-2.5<=i;
		const h=i===2.5; const j=2.5!=i; const k=u>9007199254740992.0; const l=b===-0.0;
		const m=u<18446744073709551616.0; const q=i>=Infinity; const r=NaN<i;
		const s=b++ > -0.1; const t1=b<=255.5; const v1=x<2.5; const w=n===1.5;`);
	for (const [name, op, bound, reverse] of [
		['a', M.LT, 3, false], ['c', M.LE, -3, false], ['e', M.LT, 2, true], ['g', M.LE, -2, true],
	]) {
		const out = run(name);
		assert.deepEqual(out.ops, [[op, 6]]);
		assert.deepEqual(out.reads, ['i']);
		assert.deepEqual(out.constants[1], scalar(6, String(bound >>> 0)));
		assert.equal(out.words[0][2], reverse ? 1 : 0);
		assert.equal(out.words[0][3] >>> 16, reverse ? 0 : 1);
	}
	assert.deepEqual(run('k').ops, [[M.LT, 7]]);
	assert.deepEqual(run('k').constants[1], scalar(7, '9007199254740992'));
	assert.deepEqual(run('l').ops, [[M.EQ, 1]]);
	assert.deepEqual(run('l').constants[1], scalar(1, '0'));
	for (const [name, value] of [['h', false], ['m', true], ['q', false], ['r', false], ['t1', true]]) {
		assert.deepEqual(run(name).ops, []);
		assert.equal(run(name).constants.at(-1), value);
	}
	assert.equal(run('j').instructions.at(-2)[0], OP.NOT);
	assert.equal(run('s').stores.length, 1);
	assert.equal(run('s').constants.at(-1), true);
	assert.deepEqual(run('v1').ops, [[M.LT, 9]]);
	assert.deepEqual(run('w').ops, [[M.MIXED_EQ, 1]]);
});

test('updates promote the saved value and write the target once', () => {
	const run = fixtures('const a=b++; const c=++b; const e=(b+=u);');
	for (const key of ['a', 'c', 'e']) {
		const out = run(key);
		assert.deepEqual(out.reads, key === 'e' ? ['b', 'u'] : ['b']);
		const inputs = key === 'e' ? [[M.WRAP, 6], [M.WRAP, 6]] : [[M.WRAP, 6]];
		assert.deepEqual(out.ops, [...inputs, [M.ADD, 6], [M.WRAP, 1]]);
		assert.deepEqual(out.stores, [out.words.at(-1)[1]]);
		assert.equal(out.result, key === 'a' ? 0 : out.stores[0]);
	}
});

test('implicit narrow stores use 32-bit modular arithmetic and fold wide constants', () => {
	const run = fixtures(`const a:u16=u*9007199254740993; const c:u32=(u+3); const e:u8=u-i;
		const l:i32=u&i; const m:u16=i|u; const n1:i8=i^u; const w:u32=u<<9007199254740993;
		const z1:u32=u<<-64; const p1:usize=u*7; const ss:i16=signed*(-3); const neg:i32=signed<<-1;`);
	assert.deepEqual(run('a').ops, [[M.WRAP, 6], [M.MUL, 6], [M.WRAP, 3]]);
	assert.deepEqual(run('a').constants.at(-1), scalar(6, '1'));
	assert.deepEqual(run('c').ops, [[M.WRAP, 5], [M.ADD, 5]]);
	assert.deepEqual(run('e').ops, [[M.WRAP, 6], [M.SUB, 6], [M.WRAP, 1]]);
	assert.deepEqual(run('l').ops, [[M.WRAP, 6], [M.AND, 6]]);
	assert.deepEqual(run('m').ops, [[M.WRAP, 6], [M.OR, 6], [M.WRAP, 3]]);
	assert.deepEqual(run('n1').ops, [[M.WRAP, 6], [M.XOR, 6], [M.WRAP, 2]]);
	for (const name of ['w', 'z1']) assert.deepEqual(run(name).ops, [[M.WRAP, 5], [M.SHL, 5]]);
	assert.deepEqual(run('p1').ops, [[M.WRAP, 5], [M.MUL, 5]]);
	assert.equal(fixtures('const p1:usize=u*7;', 64)('p1').rep, REP.U64);
	assert.deepEqual(run('ss').ops, [[M.WRAP, 6], [M.MUL, 6], [M.WRAP, 4]]);
	assert.deepEqual(run('ss').constants.at(-1), scalar(6, String(0xfffffffd)));
	assert.deepEqual(run('neg').ops, [[M.SHL, 8], [M.WRAP, 6]]);
});

test('high bits survive shifts, division, checked casts and wide compound stores', () => {
	const run = fixtures(`const a:u32=u<<32; const c:u8=u<<i; const e:u16=u>>1;
		const g:u8=u/3; const h:u8=u%3; const j=u8(u*i); const k=u8.tryFrom(u*i);
		const l=u8.saturate(u*i); const m:u8=u+=i; const q:u32=(b+=u); const r:f32=u*i;`);
	for (const [key, op] of [['a', M.SHL], ['c', M.SHL], ['e', M.SHR], ['g', M.DIV], ['h', M.MOD],
		['j', M.MUL], ['k', M.MUL], ['l', M.MUL], ['m', M.ADD], ['r', M.MUL]]) {
		assert.ok(run(key).ops.some(([selector, kind]) => selector === op && kind === 7), key);
	}
	const wide = run('m'), narrow = run('q');
	assert.deepEqual(wide.reads, ['u', 'i']);
	assert.deepEqual(wide.stores, [wide.words.find(word => (word[3] >>> 8 & 255) === M.ADD)[1]]);
	assert.equal(wide.rep, REP.U8);
	assert.deepEqual(narrow.reads, ['b', 'u']);
	assert.deepEqual(narrow.stores, [narrow.words.at(-2)[1]]);
	assert.equal(narrow.rep, REP.U32);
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

test('floating rounding and sign keep the source width until the final store', () => {
	const ops = { floor: M.FLOOR, ceil: M.CEIL, trunc: M.TRUNC_FLOAT, round: M.ROUND, sign: M.SIGN };
	const run = fixtures(Object.keys(ops).map(op =>
		`const ${op}x=Math.${op}(x); const ${op}d=Math.${op}(d);`).join('\n') +
		'const narrow:u8=Math.round(x); const nested=Math.sign(Math.trunc(d));');
	for (const [name, selector] of Object.entries(ops)) {
		for (const [arg, kind, rep] of [['x', 9, REP.F32], ['d', 0, REP.NUMBER]]) {
			const out = run(name + arg);
			assert.deepEqual(out.reads, [arg]);
			assert.deepEqual(out.ops, [[selector, kind]]);
			assert.equal(out.words[0][3] >>> 16, 0);
			assert.equal(out.rep, rep);
		}
	}
	assert.deepEqual(run('narrow').ops, [[M.ROUND, 9], [M.SATURATE, 1]]);
	assert.deepEqual(run('nested').ops, [[M.TRUNC_FLOAT, 0], [M.SIGN, 0]]);
});

test('real Math emits the selected hardware width and never folds using host Math', () => {
	const run = fixtures(`const a=Math.sin(0.25); const c=Math.cos(d); const e=Math.tan(x);
		const g=Math.sqrt(i); const h:f64=Math.sqrt(i); const j:f64=Math.exp(x); const k=Math.log(u);
		const l=Math.sqrt(Math.sin(x)+Math.cos(x)); const r=Math.sin(0.0);`);
	assert.deepEqual(run('a').constants, [single(0.25)]);
	assert.deepEqual(run('a').ops, [[M.SIN, 9]]);
	assert.deepEqual(run('c').ops, [[M.COS, 0]]);
	assert.deepEqual(run('e').ops, [[M.TAN, 9]]);
	assert.deepEqual(run('g').ops, [[M.CONVERT, 9], [M.SQRT, 9]]);
	assert.deepEqual(run('h').ops, [[M.CONVERT, 0], [M.SQRT, 0]]);
	assert.deepEqual(run('j').ops, [[M.CONVERT, 0], [M.EXP, 0]]);
	assert.deepEqual(run('k').ops, [[M.CONVERT, 9], [M.LOG, 9]]);
	assert.deepEqual(run('l').ops, [[M.SIN, 9], [M.COS, 9], [M.ADD, 9], [M.SQRT, 9]]);
	assert.deepEqual(run('r').ops, [[M.SIN, 9]]);
});

test('Math precision follows the checked result and constant inputs need no runtime cast', () => {
	const run = fixtures(`const a=Math.sqrt(3); const c:f64=Math.sqrt(3);
		const e=Math.pow(2,3); const g:f64=Math.pow(i,2); const h=2**x;
		const j=Math.sin(Math.sqrt(3)); const k:f64=Math.sin(Math.sqrt(3));
		const l=Math.log(4611686293305294849); const r=Math.exp(0.125);`);
	for (const [name, k] of [['a',9], ['c',0]]) {
		assert.deepEqual(run(name).ops, [[M.SQRT, k]]);
		assert.deepEqual(run(name).constants, [k === 9 ? single(3) : 3]);
	}
	assert.deepEqual(run('e').ops, [[M.POW, 9]]);
	assert.deepEqual(run('e').constants, [single(2), single(3)]);
	assert.deepEqual(run('g').ops, [[M.CONVERT, 0], [M.POW, 0]]);
	assert.deepEqual(run('h').ops, [[M.POW, 9]]);
	assert.deepEqual(run('j').ops, [[M.SQRT, 9], [M.SIN, 9]]);
	assert.deepEqual(run('k').ops, [[M.SQRT, 0], [M.SIN, 0]]);
	// 2^62 + 2^38 + 1 rounds up once but down if converted via binary64.
	assert.deepEqual(run('l').constants, [scalar(9, String(0x5e800001))]);
	assert.deepEqual(run('r').ops, [[M.EXP, 9]]);
});

test('a double destination selects real Math precision before rounding any operand', () => {
	const run = fixtures(`const a:f64=Math.pow(x,16777217); const c:f64=16777217**x;
		const e:f64=Math.sqrt(Math.sin(x)); const g:f64=Math.sqrt(f32(3));
		const h:f32=Math.sqrt(d); const j=Math.sqrt(x); const k:f64=Math.floor(x);`);
	for (const name of ['a', 'c']) {
		assert.deepEqual(run(name).ops, [[M.CONVERT, 0], [M.POW, 0]]);
		assert.deepEqual(run(name).constants, name === 'a' ? [scalar(9), 16777217] : [16777217, scalar(9)]);
	}
	assert.deepEqual(run('e').ops, [[M.CONVERT, 0], [M.SIN, 0], [M.SQRT, 0]]);
	assert.deepEqual(run('g').ops, [[M.CONVERT, 0], [M.SQRT, 0]]);
	assert.deepEqual(run('h').ops, [[M.SQRT, 0], [M.CONVERT, 9]]);
	assert.deepEqual(run('j').ops, [[M.SQRT, 9]]);
	assert.deepEqual(run('k').ops, [[M.FLOOR, 9], [M.CONVERT, 0]]);
});

test('declared destinations propagate into Math arguments, writes, fields and returns', () => {
	const r = check(`function consume(v:f64):void {}
		function f(i:i32, x:f32, d:f64):f64 {
			const a=Math.sqrt(i);
			consume(Math.sin(i));
			let v:f64=0.0;
			v=Math.exp(i);
			const o:{v:f64}={v:Math.log(i)};
			const samples:f64[]=[Math.tan(i)];
			const single:f32=Math.cos(d);
			const wide:f64=Math.cos(x);
			return Math.sqrt(Math.sin(i));
		}`);
	assert.deepEqual(r.codes, []);
	assert.deepEqual([...r.raw.operations].map(([node, o]) => [node.getText(), o.result]), [
		['Math.sqrt(i)', 'f32'], ['Math.sin(i)', 'f64'], ['Math.exp(i)', 'f64'], ['Math.log(i)', 'f64'],
		['Math.tan(i)', 'f64'], ['Math.cos(d)', 'f64'], ['Math.cos(x)', 'f64'],
		['Math.sin(i)', 'f64'], ['Math.sqrt(Math.sin(i))', 'f64'],
	]);
});

test('pow, exponentiation and compound power preserve order, rounding and integer constant powers', () => {
	const run = fixtures(`const a=Math.pow(x,i); const c=x**i; const e=Math.pow(i,u); const g=d**x;
		const h:f64=Math.pow(i,b); const j=i**=b; const k=2**8; const l=2.5**0.5; const r=Math.pow(2.5,0.5);`);
	for (const name of ['a', 'c']) {
		assert.deepEqual(run(name).reads, ['x', 'i']);
		assert.deepEqual(run(name).ops, [[M.CONVERT, 9], [M.POW, 9]]);
	}
	assert.deepEqual(run('e').ops, [[M.CONVERT, 9], [M.CONVERT, 9], [M.POW, 9]]);
	assert.deepEqual(run('g').ops, [[M.CONVERT, 0], [M.POW, 0]]);
	assert.deepEqual(run('h').ops, [[M.CONVERT, 0], [M.CONVERT, 0], [M.POW, 0]]);
	const compound = run('j');
	assert.deepEqual(compound.ops, [[M.CONVERT, 9], [M.CONVERT, 9], [M.POW, 9], [M.SATURATE, 6]]);
	assert.deepEqual(compound.reads, ['i', 'b']);
	assert.deepEqual(compound.stores, [compound.result]);
	assert.deepEqual(run('k').constants, [scalar(6, '256')]);
	for (const name of ['l', 'r']) assert.deepEqual(run(name).ops, [[M.POW, 9]]);
});

test('floating Math folds literals at their selected width including negative zero and half ties', () => {
	const run = fixtures(`const a=Math.round(-0.5); const c=Math.round(-1.5); const e=Math.ceil(-0.2);
		const g=Math.floor(-0.2); const h=Math.sign(-0.0); const j=Math.trunc(-0.8);
		const k=Math.round(0.499999999); const l:f64=Math.round(0.499999999); const r:f64=Math.sign(-0.0);`);
	for (const [name, value] of Object.entries({ a: -0, c: -1, e: -0, g: -1, h: -0, j: -0 })) {
		assert.deepEqual(run(name).ops, []);
		assert.deepEqual(run(name).constants, [single(value)]);
	}
	assert.deepEqual(run('k').constants, [single(1)]);
	assert.deepEqual(run('l').constants, [0]);
	assert.deepEqual(run('r').constants, [-0]);
});

test('inferred decimals and wide integer mixing stay single unless double precision is requested', () => {
	const run = fixtures(`const a=0.1; const c=u*0.25; const e:f64=i+0.125; const g=d+0.25;
		const h=x+0.1; const j:f64=x*0.5; const k=i<16777217.0; const l=u+0.0001;`);
	assert.deepEqual(run('a').constants, [single(0.1)]);
	assert.deepEqual(run('c').ops, [[M.CONVERT, 9], [M.MUL, 9]]);
	assert.deepEqual(run('e').ops, [[M.CONVERT, 0], [M.ADD, 0]]);
	assert.deepEqual(run('g').ops, [[M.ADD, 0]]);
	assert.deepEqual(run('h').ops, [[M.ADD, 9]]);
	assert.deepEqual(run('j').ops, [[M.MUL, 9], [M.CONVERT, 0]]);
	assert.deepEqual(run('k').constants[1], scalar(6, '16777216'));
	assert.equal(run('l').rep, REP.F32);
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
	for (const selector of [M.WRAP, M.TRUNC, M.SATURATE, M.FITS, M.ABS, M.FLOOR, M.CEIL, M.TRUNC_FLOAT, M.ROUND, M.SIGN, M.SIN, M.COS, M.TAN, M.SQRT, M.EXP, M.LOG]) {
		const kind = selector >= M.FLOOR ? 9 : 6;
		const fn = { id: 0, registers: 5, instructions: [
			[OP.CONST, 3, 0, 0], [OP.CONST, 0, 0, 0], [OP.PRIMITIVE, 4, 3, selector << 8 | kind], [OP.RETURN, 4, 0, 0],
		] };
		const compiler = { packageVersion: MACHINE_PACKAGE_VERSION, functions: [fn], constants: [scalar(kind)] };
		const allocated = allocateFunction(fn, compiler);
		assert.ok(allocated);
		assert.notEqual(allocated.instructions[1][1], 0);
		assert.equal(allocated.instructions[2][3], selector << 8 | kind);
	}
});

test('integer bounds use the floating operand width only after an exact round trip', () => {
	const run = fixtures('const a=d<9; const c=9>=d; const e=x===16777216; const g=x<16777217; const h=d<=9007199254740993; const j=f===0;');
	for (const [name, selector] of [['a', M.LT], ['c', M.LE]]) {
		const out = run(name);
		assert.deepEqual(out.ops, [[selector, 0]]);
		assert.deepEqual(out.reads, ['d']);
		assert.equal(out.constants[1], 9);
		assert.equal(out.words[0][2], 0);
	}
	assert.deepEqual(run('e').ops, [[M.EQ, 9]]);
	assert.deepEqual(run('g').ops, [[M.MIXED_LT, 9]]);
	assert.deepEqual(run('h').ops, [[M.MIXED_LE, 0]]);
	assert.deepEqual(run('j').ops, [[M.MIXED_EQ, 0]]);
});

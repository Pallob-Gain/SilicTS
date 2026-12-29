// SilicTS typed boundary programs shared by the checked and native tests. Project license not selected.
import { compileSourceArtifact } from '../compiler/index.mjs';
import { CURRENT_PACKAGE_VERSION } from '../compiler/opcodes.mjs';
import { instructionOffset, packageSections } from './package-sections.mjs';

export function compile(source, packageVersion = CURRENT_PACKAGE_VERSION, options = {}) {
	const { binary, sourceMap } = compileSourceArtifact(source, { fileName: 'app.ts', packageVersion, ...options });
	let signature = packageSections(binary).signatures;
	const functions = sourceMap.functions.map(({ name, id }) => {
		const first = instructionOffset(binary, id), start = signature;
		signature += 4 + binary[signature] * 2;
		const code = Array.from({ length: binary.readUInt32LE(first - 4) }, (_, pc) => {
			const offset = first + 8 * pc;
			return { pc, offset, op: binary[offset], a: binary[offset+1], b: binary.readUInt16LE(offset+2), c: binary.readUInt32LE(offset+4) };
		});
		return { name, id, code, signature: start };
	});
	return { binary, functions, body: name => functions.find(f => f.name === name).code };
}

export const source = `
	function label(x: string | boolean): string {
		if (typeof x === 'string') return x;
		return 'fallback';
	}
	function add(a: f64, b: f64) { return a + b; }
	function twice(a: f64) { return add(a, a); }
	function choose(flag: boolean) { return flag ? 7 : 'x'; }
	function optional(x: string | undefined) { return x ?? 'missing'; }
	function numeric(n: f64) { return typeof n === 'number'; }
	let checks = 0;
	function get(): string { checks++; return 'x'; }
	class Scaler { times(n: f64) { return n * 2; } }
	const scaler = new Scaler();
	function once(n: f64) { return scaler.times(n); }
	function sum(n: f64) {
		const target = scaler;
		let total: f64 = 0;
		for (let i = 0; i < n; i++) total += target.times(i);
		return total;
	}
	console.log(twice(21), choose(false), choose(true), optional(undefined), sum(4), once(7));
	console.log('string' === typeof get(), checks, typeof u8(4) === 'number', numeric(10), typeof false !== 'boolean');
	class Base {
		constructor(public offset: f64) {}
		run(x: f64) { return this.offset + x; }
	}
	class Child extends Base { override run(x: f64) { return x - this.offset; } }
	class Inherited extends Base {}
	class ViaSuper extends Base { override run(x: f64) { return 3 * super.run(x); } }
	const original = new Base(2);
	const sub: Base = new Child(2);
	const inherited = new Inherited(2);
	function dispatch(obj: Base) { return obj.run(5); }
	function exact() {
		const copy = sub;
		return original.run(5) + copy.run(5) + inherited.run(5);
	}
	function same(flag: boolean) { return (flag ? original : inherited).run(5); }
	function mixed(flag: boolean) { return (flag ? original : sub).run(5); }
	let order = 0;
	function mark() { return ++order; }
	function fresh() { return new Child(mark()).run(mark()); }
	function withSuper() { return new ViaSuper(2).run(5); }
	console.log(exact(), dispatch(original), dispatch(sub), same(false), mixed(true), mixed(false), fresh(), order, withSuper());
	class Pair {
		left: f64;
		right: f64;
		constructor(x: f64, y: f64) { this.left = x; this.right = y; }
	}
	function copyLoop() {
		let result: f64 = 0;
		for (let i = 0; i < 2; i++) {
			const pair = new Pair(mark(), mark());
			result += pair.left * 10 + pair.right;
		}
		return result;
	}
	function secondLoop() {
		let result: f64 = 0;
		for (let i = 0; i < 2; i++) result += new Pair(1, i).right;
		return result;
	}
	console.log(copyLoop(), order, secondLoop());
	function beforeMutation() {
		return new Pair(mark(), mark()).left;
	}
	console.log(beforeMutation(), order);
	function makeOffset() {
		let initial = 7;
		const snapshot = initial;
		initial++;
		return (n:f64) => snapshot + n;
	}
	function makeScaled() {
		const x = u16(10), y = u16(3);
		return (z:u16):u16 => x*y+z;
	}
	const offset = makeOffset(), scaled = makeScaled();
	console.log(offset(2), scaled(u16(1)), offset === makeOffset());
	function accumulate(count: f64, positive: boolean) {
		let total: f64 = 0;
		for (let i = 0; i < count; i++) total += positive ? i : -i;
		return total;
	}
	function applyLoop(run: (n: f64, sign: boolean) => f64, start: f64, count: f64, positive: boolean) {
		return start + run(count, positive);
	}
	// Two distinct targets keep this call indirect. A single known callback
	// can use CALL and omit the entry checks exercised by the mutation below.
	function signed(n: f64, positive: boolean): f64 { return positive ? n : -n; }
	console.log(applyLoop(accumulate, 2, 4, true), applyLoop(signed, 0, 3, false));
	try { console.log(label('ok'), label(true)); } catch { console.log('caught'); }
`;

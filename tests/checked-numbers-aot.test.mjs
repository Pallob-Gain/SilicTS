// SilicTS divisions and conversions that generated code checks in place. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compareTyped } from './typed-executors.mjs';

// The runtime call only follows a failed test of the operands.
function inPlace(ir, least) {
	const bodies = ir.split(/^define /m).filter(body => !/^[^\n]*_strict\(/.test(body));
	let calls = 0;
	for (const body of bodies) {
		for (const { index } of body.matchAll(/call i32 @uvm_aot_primitive_(?:scalar|op)\(/g)) {
			const pc = body.slice(0, index).match(/.*; silicts-pc (\d+)/s)[1];
			assert.ok(body.includes(`label %byte_checked_${pc},`), `the operation at ${pc} has no native form`);
			calls++;
		}
	}
	assert.ok(calls >= least, `${calls} checked operations`);
}

const integers = {
	i8: [8, true], u8: [8, false], i16: [16, true], u16: [16, false],
	i32: [32, true], u32: [32, false], i64: [64, true], u64: [64, false],
};
const limits = ([bits, signed]) => signed ? [-(1n << BigInt(bits - 1)), (1n << BigInt(bits - 1)) - 1n] : [0n, (1n << BigInt(bits)) - 1n];

test('integer divisions by a variable agree with exact arithmetic for every type', { timeout: 600000 }, t => {
	const source = [], expected = [];
	for (const [kind, shape] of Object.entries(integers)) {
		// Operands below 32 bits convert to i32 first, so their quotient cannot wrap.
		const [low, high] = limits(shape), signed = shape[1], bits = Math.max(shape[0], 32), wrap = signed ? BigInt.asIntN : BigInt.asUintN;
		const lefts = [low, low + 1n, 7n, high - 1n, high], divisors = signed ? [-1n, 1n, -3n, 7n, low, high] : [1n, 3n, 7n, high];
		const list = values => values.map(value => value < 0n && value === low && shape[0] === 64 ? `${kind}(${value + 1n}) - ${kind}(1)` : `${kind}(${value})`).join(', ');
		source.push(`const left_${kind}: ${kind}[] = [${list(lefts)}], by_${kind}: ${kind}[] = [${list(divisors)}];
			function quotients_${kind}(a: ${kind}): string {
				let text = '';
				for (const d of by_${kind}) text += String(a / d) + ',' + String(a % d) + ' ';
				return text;
			}
			for (const a of left_${kind}) console.log(quotients_${kind}(a));`);
		for (const a of lefts) expected.push(divisors.map(d => `${wrap(bits, a / d)},${wrap(bits, a % d)} `).join(''));
	}
	return compareTyped(t, source.join('\n'), expected, ir => inPlace(ir, 16));
});

test('conversions keep the exact limits of every type', { timeout: 600000 }, t => {
	const source = [], expected = [], values = [0, -0.75, 0.75, 1.5, 99.999, 126.5];
	for (const [kind, shape] of Object.entries(integers)) {
		const [low, high] = limits(shape), fits = values.filter(value => BigInt(Math.trunc(value)) >= low && BigInt(Math.trunc(value)) <= high);
		source.push(`function convert_${kind}(values: f64[]): string {
				let text = '';
				for (const v of values) text += String(${kind}.trunc(v)) + ',' + String(${kind}(Math.floor(v < 0.0 ? -v : v))) + ' ';
				return text;
			}
			console.log(convert_${kind}([${fits.map(value => Object.is(Math.trunc(value), value) ? `${value}.0` : value).join(', ')}]));`);
		expected.push(fits.map(value => `${Math.trunc(value) || 0},${Math.floor(Math.abs(value))} `).join(''));
	}
	// The narrowing checks an integer, and its input is another checked result.
	source.push(`function narrow(n: i32, m: i32): i32 { let s = 0; for (let i = 0; i < n; i++) s += u8(i % m) + i8(i / m); return s; }
		console.log(narrow(1000, 200));
		const edges: i32[] = [-128, 127, 0, 255, 65535, -32768, 32767];
		console.log(i8(edges[0]), i8(edges[1]), u8(edges[2]), u8(edges[3]), u16(edges[4]), i16(edges[5]), i16(edges[6]));`);
	let sum = 0;
	for (let i = 0; i < 1000; i++) sum += i % 200 + Math.trunc(i / 200);
	expected.push(String(sum), '-128 127 0 255 65535 -32768 32767');
	return compareTyped(t, source.join('\n'), expected, ir => inPlace(ir, 16));
});

test('every reader of an in-place result finds the value', { timeout: 600000 }, t => compareTyped(t, `
	class Ring {
		head: i32 = 0; size: i32; items: i32[] = [];
		constructor(size: i32) { this.size = size; for (let i = 0; i < size; i++) this.items.push(0); }
		push(v: i32): void { this.items[this.head] = v; this.head = (this.head + 1) % this.size; }
		at(i: i32): i32 { return this.items[(this.head + i) % this.size]; }
		mean(): i32 { let s = 0; for (const v of this.items) s += v; return s / this.items.length; }
	}
	// The result is the next operand of the same operation, and text reads it.
	function digits(n: i32, base: i32): string { let s = ''; while (n > 0) { s = String(n % base) + s; n = n / base; s = n + s; } return s; }
	function shrink(n: i32, by: i32): string { let s = ''; for (let i = 0; i < 4; i++) { n = n / by; s += n; if (i == 1) by = by + n; s += by; } return s; }
	function gcd(a: i32, b: i32): i32 { while (b != 0) { const t = a % b; a = b; b = t; } return a; }
	let modulus = 7, step = 0;
	function tick(): i32 { step = (step + 1) % modulus; return step; }
	function guarded(a: i32, b: i32): i32 { let r = 0; try { r = a / b; if (r > 3) throw new Error('large'); } catch (error) { r = r % b - 1; } finally { step += r; } return r; }
	async function later(a: i32, b: i32): Promise<i32> { const q = a / b; await Promise.resolve(); return q + a % b; }
	function* parts(a: i32, b: i32): Generator<i32> { while (a > 0) { const rest = a % b; yield rest; a = a / b; } }
	const seen = new Map<i32, i32>();
	const ring = new Ring(4);
	for (let i = 0; i < 9; i++) { ring.push(i); seen.set(i % ring.size, i / ring.size); }
	console.log(ring.at(0), ring.mean(), ring.head, seen.get(3), seen.size);
	console.log(digits(1234, 10), shrink(9000, 3), gcd(84, 36), tick(), tick());
	console.log(guarded(9, 4), guarded(9, 2), step);
	let text = '';
	for (const part of parts(1234, 10)) text += part;
	const scale = (x: i32) => (y: i32) => x * y / ring.size;
	const triple = scale(3);
	console.log(text, triple(9), [10, 20, 30].map(v => v % ring.size + v / 7).join());
	later(17, 5).then(v => console.log(v));
`, (() => {
	const digits = (n, base) => { let s = ''; while (n > 0) { s = String(n % base) + s; n = Math.trunc(n / base); s = n + s; } return s; };
	const shrink = (n, by) => { let s = ''; for (let i = 0; i < 4; i++) { n = Math.trunc(n / by); s += n; if (i === 1) by += n; s += by; } return s; };
	return ['5 6 1 1 4', `${digits(1234, 10)} ${shrink(9000, 3)} 12 1 2`, '2 -1 3', '4321 6 3,2,6', '5'];
})(), ir => inPlace(ir, 12)));

for (const [name, source, expected, trap] of [
	['a zero divisor in a loop', `
		function sum(d: i32): i32 { let s = 0; for (let i = 0; i < 9; i++) { s += 100 % d; d--; console.log(s); } return s; }
		console.log(sum(3));`, ['1', '1', '1'], 'primitive integer division by zero'],
	['a value outside the type', `
		function level(v: f32): u8 { return u8.trunc(v * 255.0); }
		try { console.log(level(1.0), level(0.5)); console.log(level(1.01)); } catch (error) { console.log('no'); } finally { console.log('never'); }`, ['255 127'], 'primitive integer conversion is out of range or inexact'],
	['NaN', `
		const list: f64[] = [4.0, 0.0];
		console.log(i32(list[0])); console.log(i32(list[1] / list[1]));`, ['4'], 'primitive integer conversion requires a finite integral value'],
	['a zero divisor in a resumed generator', `
		function* halves(a: i32, b: i32): Generator<i32> { while (true) { yield a / b; b--; } }
		for (const v of halves(8, 2)) console.log(v);`, ['4', '8'], 'primitive integer division by zero'],
]) test(`${name} still stops the program`, { timeout: 360000 }, t => compareTyped(t, source, expected, ir => inPlace(ir, 1), trap));

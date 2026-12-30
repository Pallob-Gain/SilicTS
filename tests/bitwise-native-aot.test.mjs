// SilicTS UVM40 machine-integer bitwise parity. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { aotLoweringMetadata } from '../tools/aot-lowering.mjs';
import { compareTyped } from './typed-executors.mjs';

// UVM40 encodes machine bit operations directly. The nativeBitwise
// metadata flag only discharges legacy VALUE_OP selectors, so verify
// both the LLVM instructions and the absence of managed bit operators.
function assertMachineBits(ir) {
	assert.doesNotMatch(ir, /@uvm_aot_value_(?:op|scalar)\([^,]*, i32 \d+, i32 (?:3[7-9]|4[0-3]),/);
	assert.doesNotMatch(ir, /@silicts_to_uint32/);
}
const funnelShift = / = call i32 @llvm\.fshr\.i32\(i32 0, i32 %left_\d+, i32 %right_\d+\)/;

test('typed shifts and division drop only proven guards in emitted code', { timeout: 300000 }, async t => {
	await compareTyped(t, `
		function bounded(x: u32, n: u32): u32 {
			return x << (n & u32(31));
		}
		function wrapped(x: u32, n: u32): u32 {
			return x >> n;
		}
		function divide(x: i32, flag: boolean): i32 {
			const divisor = flag ? i32(1) : i32(3);
			return x / divisor;
		}
		function negative(x: i32, flag: boolean): i32 {
			const divisor = flag ? i32(-1) : i32(3);
			return x / divisor;
		}
		function maskedRemainder(x: i32, flag: boolean): i32 {
			const divisor = flag ? i32(-1) : i32(3);
			return (x & i32(255)) % divisor;
		}
		function remainder(x: i32, flag: boolean): i32 {
			const divisor = flag ? i32(-1) : i32(3);
			return x % divisor;
		}
		console.log(bounded(u32(1), u32(63)), bounded(u32(7), u32(32)));
		console.log(wrapped(u32(4294967295), u32(63)), wrapped(u32(17), u32(32)));
		console.log(divide(i32(-2147483648), true), divide(i32(-19), false));
		console.log(negative(i32(-2147483648), true), negative(i32(20), false));
		console.log(maskedRemainder(i32(-2147483648), true), maskedRemainder(i32(-2), false));
		console.log(remainder(i32(-2147483648), true), remainder(i32(-2), false));
	`, ['2147483648 7', '1 17', '-2147483648 -6', '-2147483648 6', '0 2', '0 -2'], ir => {
		assert.match(ir, / = shl i32 %left_\d+, %right_\d+/);
		assert.match(ir, funnelShift);
		assert.match(ir, / = sdiv i32 %left_\d+, %right_\d+/);
		assert.match(ir, / = sdiv i32 %left_\d+, %primitive_divisor_\d+/);
		assert.match(ir, / = srem i32 %left_\d+, %right_\d+/);
		assert.match(ir, / = srem i32 %left_\d+, %primitive_divisor_\d+/);
	});
});

test('a bounded loop passes i & 1 to a local callback as native arithmetic', { timeout: 300000 }, async t => {
	await compareTyped(t, `
		function count(seed: i32): i32 {
			let total = seed;
			{
				const add = (n: i32) => { total += n; return total; };
				for (let i = 0; i < 17; i++) add(i & 1);
			}
			return total;
		}
		console.log(count(3), count(-4));
	`, ['11 4'], ir => {
		assert.match(ir, / = and i32 %left_\d+, %right_\d+/);
		assert.doesNotMatch(ir, /call i32 @uvm_aot_(?:invoke|unbox|cell_get|cell_set|primitive_op)\(/);
		assertMachineBits(ir);
	});
});

test('explicit i32.wrap retains Number bitwise semantics and masks shift counts', { timeout: 300000 }, async t => {
	const cases = [
		[-9.75, 1.9], [-1, 0], [1, -1], [0x80000000, 31], [0xffffffff, 32],
		[0x100000003, 33], [-0x100000003, -33.5], [Number.MAX_SAFE_INTEGER, 0x100000001],
		[2 ** 20 + 0.75, 3], [2 ** 21 + 5, -1], [2 ** 51 + 17, 9],
		[2 ** 52 + 7, 32], [2 ** 83 + 2 ** 31, 0], [2 ** 84, 0],
		[1e100, 7], [NaN, 5], [Infinity, -1], [-Infinity, 0], [-3, NaN], [7, Infinity],
	];
	const expected = cases.map(([a, b]) => [a & b, a | b, a ^ b, ~a, a << b, a >> b, a >>> b].join(' '));
	await compareTyped(t, `
		function show(left: f64, right: f64) {
			const a = i32.wrap(left), b = i32.wrap(right);
			console.log(a & b, a | b, a ^ b, ~a, a << b, a >> b, a >>> b);
		}
		${cases.map(([a, b]) => `show(${a}, ${b});`).join('\n')}
	`, expected, ir => {
		for (const op of ['and', 'or', 'xor', 'shl', 'ashr']) assert.ok(ir.includes('= ' + op + ' i32 %left_'), op);
		assert.match(ir, / = xor i32 %left_\d+, -1/);
		assert.match(ir, / = and i32 %right_\d+, 31/);
		assert.match(ir, funnelShift);
		assertMachineBits(ir);
	});
});

test('signed chains reuse low words and fold wrapped and fractional constants', { timeout: 300000 }, async t => {
	await compareTyped(t, `
		function chain(low: i32) {
			const signed = (low | i32.wrap(-2147483648.25)) >> 1;
			const packed = ((signed << -31) | 1) >>> 0;
			console.log(signed, packed, i32.wrap(packed) | 0, ~(i32.wrap(packed) & -3));
		}
		chain(i32.wrap(0x100000003));
	`, ['-1073741823 2147483651 -2147483645 2147483646'], ir => {
		assert.doesNotMatch(ir, /call i32 @uvm_aot_primitive_op\(/);
		assert.match(ir, /ashr i32 %left_\d+,/);
		assert.match(ir, /lshr i32 %left_\d+,/);
		assertMachineBits(ir);
	});
});

test('dense map and reduce preserve unsigned elements and signed accumulators', { timeout: 300000 }, async t => {
	await compareTyped(t, `
		function checksum() {
			const values: f64[] = [0x80000003, -1.75, 0x100000001, 8];
			const words = values.map((x: f64): u32 => u32.wrap(x));
			const hash = words.reduce((sum: i32, x: u32): i32 => (sum << 8) ^ i32.wrap(x), i32(0));
			console.log(words[0], words[1], words[2], words[3], hash);
		}
		checksum();
	`, ['2147483651 4294967295 1 8 -50396920'], ir => {
		// Both callbacks must retain a dense read, even with a signed accumulator.
		assert.equal(ir.match(/load double, ptr %list_addr_\d+,/g)?.length, 1);
		assert.doesNotMatch(ir, /zext i32 %list_input_\d+ to i64/);
		assert.match(ir, /store i32 %list_input_\d+, ptr %list_addr_/);
		assert.equal(ir.match(/load i32, ptr %list_addr_\d+,/g)?.length, 1);
		assert.match(ir, /getelementptr i32, ptr %byte_ptr_/);
		assert.match(ir, /xor i32 %left_\d+,/);
		assert.doesNotMatch(ir, /call i32 @uvm_aot_(?:invoke|primitive_op)\(/);
		assertMachineBits(ir);
	});
});

test('bitwise assignments preserve the previous value, evaluate references once and keep BigInt width', { timeout: 300000 }, async t => {
	await compareTyped(t, `
		function update(n: i32) {
			const a = n &= 63;
			const b = n |= 64;
			const c = n ^= 32;
			const d = n <<= 31;
			const e = n >>= 1;
			n >>>= 0;
			// Assignment wraps the unsigned shift back into the i32 slot.
			console.log(a, b, c, d, e, n, n >>> 0);
		}
		update(243);
		class Bits {
			value = -9;
			get bits(): i32 { console.log('get'); return this.value; }
			set bits(n: i32) { console.log('set', n); this.value = n; }
		}
		const box = new Bits();
		function receiver(): Bits { console.log('receiver'); return box; }
		function shift(): i32 { console.log('shift'); box.value = 5; return 33; }
		const result = receiver().bits >>>= shift();
		console.log(result, box.value);
		let wide = 1n << 65n;
		wide |= 3n;
		console.log(wide, ~wide, wide >> 64n);
	`, [
		'51 115 83 -2147483648 -1073741824 -1073741824 3221225472',
		'receiver', 'get', 'shift', 'set 2147483643', '2147483643 2147483643',
		'36893488147419103235 -36893488147419103236 2',
	], ir => {
		assert.match(ir, /@uvm_aot_value_op\([^,]*, i32 \d+, i32 (?:3[7-9]|4[0-3]),/);
		assert.equal(aotLoweringMetadata(ir, 40).nativeBitwise, undefined);
	});
});

// SilicTS native typed conversion calls. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compareTyped } from './typed-executors.mjs';

test('proven numeric conversions use typed signatures and preserve checked boundaries', { timeout: 300000 }, async t => {
	// At 2^62 + 2^38 + 1 a single integer-to-float conversion rounds up.
	// Passing through binary64 first would round the tie down to 2^62.
	await compareTyped(t, `
		function expand(code: u8): u32 { return u32(code) * u32(257); }
		function signed(n: i8): i32 { return i32(n) + i32(1); }
		function join(a: u8, b: i8): f64 {
			return Number(expand(a)) + Number(signed(b));
		}
		function rounded(value: u64): f32 { return f32(value); }
		function gain(value: f64): f32 { return f32(value); }
		function lift(value: f32): f64 { return f64(value); }
		function risky(value: i16): u32 { return u32(value); }
		console.log(join(u8(255), i8(-3)), risky(i16(12)));
		console.log(rounded(u64('4611686293305294849')) === f32('4611686568183201792'));
		console.log(1 / Number(lift(gain(-0.0))), Number(lift(gain(0.25))));
	`, ['65533 12', 'true', '-Infinity 0.25'], ir => {
		const body = ir.match(/define internal (?:fastcc )?double @uvm_aot_scalar_kernel_\d+\(i8 %arg0, i8 %arg1\)[^}]+}/)?.[0];
		assert.ok(body, 'join should accept two unboxed bytes');
		assert.equal(body.match(/call (?:fastcc )?i32 @uvm_aot_scalar_kernel_\d+\(i8 /g)?.length, 2);
		assert.doesNotMatch(body, /@uvm_aot_(?:prepare_call|finish_call|value_op|primitive)\(/);
		assert.match(body, /uitofp i32 .* to double/);
		assert.match(body, /sitofp i32 .* to double/);
		assert.match(ir, /zext i8 %left_\d+ to i32/);
		assert.match(ir, /sext i8 %left_\d+ to i32/);
		assert.match(ir, /fpext float %left_\d+ to double/);
		assert.match(ir, /fptrunc double %left_\d+ to float/);
		assert.match(ir, /uitofp i64 %left_\d+ to float/);
		assert.doesNotMatch(ir, /uitofp i64 %left_\d+ to double\n\s+%converted_\d+ = fptrunc double %wide_\d+ to float/);
		// An i16 could be negative, even when this run supplies a positive input.
		assert.doesNotMatch(ir, /define internal (?:fastcc )?i32 @uvm_aot_scalar_kernel_\d+\(i16 /);
	});
});

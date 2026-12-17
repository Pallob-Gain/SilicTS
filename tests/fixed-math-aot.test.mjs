// SilicTS direct fixed-arity Math operations. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compareTyped } from './typed-executors.mjs';

test('fixed Math entries preserve results and argument order across executors', {
	timeout: 360000,
}, t => compareTyped(t, `
	function calculate(x: f64, text: string) {
		console.log(Math.round(x - 0.5), Math.sqrt(x), Math.sign(-x), Math.imul(i32(x), -2), Math.clz32(u32(x)));
		console.log(Math.sin(x - 9), Math.cos(x - 9), Math.tan(x - 9), Math.log(x - 8), Math.exp(x - 9));
		console.log(parseInt(text, 16), parseFloat(text));
	}
	function leading(x: u32) {
		const count = Math.clz32(x);
		console.log(count, count + 1);
	}
	calculate(9, '12.5px');
	leading(0); leading(1); leading(u32(0x80000000));
	`, ['9 3 -1 -18 28', '0 1 0 0 1', '18 12.5', '32 33', '31 32', '0 1'], ir => {
		for (const op of ['trunc', 'sqrt', 'copysign'])
			assert.ok(ir.includes('call double @llvm.' + op + '.f64('), op);
		assert.match(ir, /fcmp oge double [^\n]+, 0\.5/);
		assert.match(ir, /fcmp olt double [^\n]+, -0\.5/);
		assert.match(ir, /%primitive_\d+ = mul i32 /);
		for (const op of ['sin', 'cos', 'tan', 'log', 'exp'])
			assert.ok(ir.includes('call double @uvm_machine_' + op + '_f64('), op);
		assert.match(ir, /call i32 @llvm\.ctlz\.i32\(i32 %left_\d+, i1 false\)/);
		for (const selector of ['parse_int', 'parse_float'])
			assert.ok(ir.includes('call i32 @uvm_aot_math_' + selector + '('), selector);
		assert.doesNotMatch(ir, /call i32 @uvm_aot_value_op\(/);
	}));

test('proven unary Math handles signs, subnormals, infinities and NaNs at the operand width', {
	timeout: 300000,
}, t => compareTyped(t, `
	function inspect(x: f64) {
		console.log(Math.abs(x), Math.sign(x), Number.isFinite(x), Number.isNaN(x));
	}
	function single(x: f32) {
		console.log(Math.abs(x), Math.sign(x), Number.isFinite(x), Number.isNaN(x));
	}
	inspect(-3.25); inspect(Infinity); inspect(-Infinity); inspect(NaN);
	single(f32(-0.25)); single(f32(0)); single(f32(NaN));
	console.log(1.0 / Math.sign(-0.0), 1.0 / Math.abs(-0.0), Math.sign(f64(5e-324)));
	`, ['3.25 -1 true false', 'Infinity 1 false false', 'Infinity -1 false false', 'NaN NaN false true',
		'0.25 -1 true false', '0 0 true false', 'NaN NaN false true', '-Infinity Infinity 1'], ir => {
		for (const [type, width] of [['float', 32], ['double', 64]]) {
			assert.ok(ir.includes('call ' + type + ' @llvm.fabs.f' + width + '('));
			assert.ok(ir.includes('call ' + type + ' @llvm.copysign.f' + width + '('));
			assert.match(ir, new RegExp('%machine_\\d+_\\d+ = select i1 [^\\n]+, ' + type + ' '));
		}
		assert.doesNotMatch(ir, /call i32 @uvm_aot_(?:math_sign|value_op)\(/);
		for (const bits of [32, 64]) {
			assert.match(ir, new RegExp('%math_abs_\\d+ = and i' + bits));
			assert.match(ir, new RegExp('%math_test_\\d+ = icmp ult i' + bits));
			assert.match(ir, new RegExp('%math_test_\\d+ = icmp ugt i' + bits));
		}
	}));

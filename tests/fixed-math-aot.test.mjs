// SilicTS direct fixed-arity Math operations. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compareTyped } from './typed-executors.mjs';

test('fixed Math entries preserve results and argument order across executors', {
	timeout: 360000,
}, t => compareTyped(t, `
	function calculate(x: number, text: string) {
		console.log(Math.round(x - 0.5), Math.sqrt(x), Math.sign(-x), Math.imul(x, -2), Math.clz32(x));
		console.log(Math.sin(x - 9), Math.cos(x - 9), Math.tan(x - 9), Math.log(x - 8), Math.exp(x - 9));
		console.log(parseInt(text, 16), parseFloat(text));
	}
	calculate(9, '12.5px');
	`, ['9 3 -1 -18 28', '0 1 0 0 1', '18 12.5'], ir => {
		for (const selector of ['round', 'sqrt', 'sign', 'imul', 'clz32', 'sin', 'cos', 'tan', 'log', 'exp', 'parse_int', 'parse_float'])
			assert.ok(ir.includes('call i32 @uvm_aot_math_' + selector + '('), selector);
		assert.doesNotMatch(ir, /call i32 @uvm_aot_value_op\(/);
	}));

test('proven unary Math handles signs, subnormals, infinities and NaNs at the operand width', {
	timeout: 300000,
}, t => compareTyped(t, `
	function inspect(x: number) {
		console.log(Math.abs(x), Math.sign(x), Number.isFinite(x), Number.isNaN(x));
	}
	function single(x: f32) {
		console.log(Math.abs(Number(x)), Math.sign(Number(x)), Number.isFinite(x), Number.isNaN(x));
	}
	inspect(-3.25); inspect(Infinity); inspect(-Infinity); inspect(NaN);
	single(f32(-0.25)); single(f32(0)); single(f32(NaN));
	console.log(1 / Math.sign(-0), 1 / Math.abs(-0), Math.sign(5e-324));
	`, ['3.25 -1 true false', 'Infinity 1 false false', 'Infinity -1 false false', 'NaN NaN false true',
		'0.25 -1 true false', '0 0 true false', 'NaN NaN false true', '-Infinity Infinity 1'], ir => {
		assert.match(ir, /%math_select_\d+ = select i1/);
		assert.doesNotMatch(ir, /call i32 @uvm_aot_(?:math_sign|value_op)\(/);
		for (const bits of [32, 64]) {
			assert.match(ir, new RegExp('%math_abs_\\d+ = and i' + bits));
			assert.match(ir, new RegExp('%math_test_\\d+ = icmp ult i' + bits));
			assert.match(ir, new RegExp('%math_test_\\d+ = icmp ugt i' + bits));
		}
	}));

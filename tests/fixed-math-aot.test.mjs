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

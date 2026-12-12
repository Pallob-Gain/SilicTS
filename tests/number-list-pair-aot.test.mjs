// SilicTS verified number-list stack forwarding. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compareTyped } from './typed-executors.mjs';

test('only an unobserved balanced push/pop forwards its native value after the first checked pass', {
	timeout: 360000,
}, t => compareTyped(t, `
	const stack: number[] = [];
	stack.push(40);
	function balanced(count: number) {
		const list = stack;
		let sum = 0;
		for (let i = 0; i < count; i++) {
			list.push(i);
			sum += list.pop() ?? 99;
		}
		return sum;
	}
	function observed(count: number) {
		const list: number[] = [];
		let sum = 0;
		for (let i = 0; i < count; i++) {
			sum += list.push(i);
			sum += list.pop() ?? 99;
		}
		return sum;
	}
	function mutated(count: number) {
		const list: number[] = [];
		const alias = list;
		let sum = 0;
		for (let i = 0; i < count; i++) {
			list.push(i);
			alias.push(11);
			sum += list.pop() ?? 99;
		}
		return sum + list.length;
	}
	console.log(balanced(0), balanced(1), balanced(5), stack.length, stack[0]);
	console.log(observed(5), mutated(5));
	`, ['0 0 10 1 40', '15 60'], ir => {
		assert.equal(ir.match(/call i32 @uvm_aot_list_pair_room\(/g)?.length, 1);
		assert.match(ir, /store double %stack_value_\d+, ptr %r\d+/);
		assert.match(ir, /call i32 @uvm_aot_seq_op\(/);
		assert.match(ir, /call i32 @uvm_aot_value_scalar\([^\n]*i32 213,/);
	}));

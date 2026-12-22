// SilicTS verified number-list stack forwarding. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compareTyped } from './typed-executors.mjs';

test('only an unobserved balanced push/pop forwards its native value after the first checked pass', {
	timeout: 360000,
}, t => compareTyped(t, `
	const stack: i32[] = [];
	stack.push(40);
	function balanced(count: i32) {
		const list = stack;
		let sum: i32 = 0;
		for (let i = 0; i < count; i++) {
			list.push(i);
			sum += list.pop() ?? 99;
		}
		return sum;
	}
	function observed(count: i32) {
		const list: i32[] = [];
		let sum: i32 = 0;
		for (let i = 0; i < count; i++) {
			sum += list.push(i);
			sum += list.pop() ?? 99;
		}
		return sum;
	}
	function mutated(count: i32) {
		const list: i32[] = [];
		const alias = list;
		let sum: i32 = 0;
		for (let i = 0; i < count; i++) {
			list.push(i);
			alias.push(11);
			sum += list.pop() ?? 99;
		}
		return sum + list.length;
	}
	function replaced(count: i32) {
		let list: i32[] = [];
		const other: i32[] = [7];
		let sum: i32 = 0;
		for (let i = 0; i < count; i++) {
			list.push(i);
			list = other;
			sum += list.pop() ?? 99;
		}
		return sum + list.length;
	}
	console.log(balanced(0), balanced(1), balanced(5), balanced(1000), stack.length, stack[0]);
	console.log(observed(5), mutated(5), replaced(5));
	`, ['0 0 10 499500 1 40', '15 60 17'], ir => {
		assert.equal(ir.match(/call i32 @uvm_aot_list_pair_room2\(/g)?.length, 1);
		// The only forwarded pair starts with a real reservation. A successful
		// probe is cached until a taken checkpoint, failure or loop exit.
		const [, id] = ir.match(/%room_(\d+) = call i32 @uvm_aot_list_pair_room2\(ptr %ctx, i32 %pair_poll_\1\)/);
		assert.ok(ir.includes('br i1 %room_known_' + id + ', label %pair_native_' + id + ', label %pair_quota_' + id));
		assert.ok(ir.includes('pair_checked_' + id + ':\n  store i8 1, ptr %pair_state_' + id));
		assert.ok(ir.includes('%needs_poll_' + id + ' = icmp eq i8 %pair_status_' + id + ', 1'));
		assert.match(ir, /after_checkpoint_group_(\d+):\n  store i32 0, ptr %pending\n  %prior_pair_\1 = load i8, ptr %pair_state_\d+\n  %had_room_\1 = icmp eq i8 %prior_pair_\1, 3\n  %expire_pair_\1 = select i1 %had_room_\1, i8 2, i8 %prior_pair_\1\n  store i8 %expire_pair_\1, ptr %pair_state_/);
		assert.equal(ir.split('store i8 0, ptr %pair_state_' + id + '\n').length - 1, 2);
		assert.match(ir, /store i32 %stack_value_\d+, ptr %r\d+/);
		assert.match(ir, /call i32 @uvm_aot_seq_op\(/);
		assert.match(ir, /call i32 @uvm_aot_number_pop_or_scalar\(/);
	}));

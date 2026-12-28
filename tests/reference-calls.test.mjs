// SilicTS direct reference calls. Project license not selected.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sourceLocation } from '../tools/aot-debug.mjs';
import { compileSourceArtifact } from '../compiler/index.mjs';
import test from 'node:test';
import { compareTyped } from './typed-executors.mjs';
import { nativeFunctions } from './native-ir.mjs';
import { borrowedSource, borrowedLogs } from './fixtures/borrowed-loads.mjs';

test('native reference windows keep identity through aliases, retries and unwind', async t => {
	await compareTyped(t, { expandCalls: false, source: `
		function select(first: string, chosen: string, last: string) { return chosen; }
		function repeat(first: string, chosen: string, last: string) {
			let result = '';
			for (let i = 0; i < 8; i++) result = select(first, chosen, last);
			return result;
		}
		function update(values: int[], fail: boolean) {
			values[0] = values[0] + 1;
			if (fail) throw new Error('again');
			return values;
		}
		const data = [1];
		for (let i = 0; i < 3; i++) {
			try {
				update(data, i === 1);
				update(data, i === 2);
			} catch (error) { console.log('retry'); }
		}
		console.log(repeat('left', 'second', 'right'), data[0]);
	` }, ['retry', 'retry', 'second 6'], ir => {
		assert.equal(ir.match(/call i32 @uvm_aot_catch\(/g)?.length, 1);
		assert.match(ir, /call i32 @uvm_aot_forward_ref\(/);
		assert.match(ir, /br i1 %already_\d+, label %pc_\d+, label %stage_\d+/);
	});
});

test('native string joins reuse only unchanged inputs and output across loop edges', async t => {
	await compareTyped(t, { expandCalls: false, source: `
		function stable(left: string, right: string, count: int) {
			let result = '';
			for (let i = 0; i < count; i++) result = left + right;
			return result;
		}
		function changed(left: string, right: string) {
			let result = '';
			for (let j = 0; j < 2; j++) {
				for (let i = 0; i < 4; i++) {
					if (i === 2) left = 'more';
					result = left + right;
					if (i === 1) result = 'overwritten';
					console.log(result);
				}
				right = '🎵';
			}
			for (let i = 0; i < 2; i++) result = result + right;
			return result;
		}
		function preserveAlias(left: string, right: string) {
			let first = '';
			let joined = '';
			for (let i = 0; i < 6; i++) {
				if (i === 2) right = ' winter';
				if (i === 4) left = 'second-long';
				joined = left + right;
				if (i === 0) first = joined;
				if (i === 3) console.log(first, joined);
			}
			console.log(first, joined);
		}
		// An empty suffix may share a non-inline payload with the left operand.
		preserveAlias('first-long', '');
		console.log(stable('prefix-', 'suffix', 0).length, stable('prefix-', 'suffix', 5));
		console.log(changed('first', ' here'));
	` }, ['first-long first-long winter', 'first-long second-long winter',
		'0 prefix-suffix', 'first here', 'overwritten', 'more here', 'more here',
		'more🎵', 'overwritten', 'more🎵', 'more🎵', 'more🎵🎵🎵'], ir => {
		const bodies = [...nativeFunctions(ir).values()];
		assert.ok(bodies.some(body =>
			[...body.matchAll(/%joined_(\d+) = call i32 @uvm_str_add\(/g)].some(([, pc]) =>
				body.includes('br i1 %already_' + pc + ', label %pc_' + (+pc + 1) + ', label %stage_' + pc))));
	});
});

test('native typed JSON stages invariant inputs without caching results or changed strings', async t => {
	await compareTyped(t, { expandCalls: false, source: `
		interface Sample { count: int }
		function read(source: string) {
			let result = 0;
			for (let i = 0; i < 5; i++) {
				const sample = JSON.parse<Sample>(source);
				result += sample.count;
				sample.count = 99;
			}
			return result;
		}
		function change(source: string) {
			let result = 0;
			for (let i = 0; i < 3; i++) {
				result += JSON.parse<Sample>(source).count;
				source = '{"count":4}';
			}
			return result;
		}
		console.log(read('{"count":3}'), read('{"count":2}'), change('{"count":1}'));
	` }, ['15 10 9'], ir => {
		assert.match(ir, /br i1 %already_\d+, label %pc_\d+, label %stage_\d+/);
	});
});

// The selected operand retains the original argument, RETURN PC, work
// before the return, and the checked scratch reservation (AOT ABI 10).
function forwardArm(value) {
	const operand = Number(value);
	return [operand & 255, (operand >>> 8 & 15) | (operand >>> 25 << 4),
		operand >>> 13 & 63, operand >>> 19 & 63];
}

test('conditional reference results preserve aliases, side effects and selection across calls', async t => {
	await compareTyped(t, { expandCalls: false, source: `
		function choose(flag:boolean, a:string, b:string){if(flag)return a;return b;}
		function select(flag:boolean, a:int[], b:int[]){return flag?a:b;}
		function observable(flag:boolean, a:int[], b:int[]){
			if(flag){a[0]++;return a;}
			return b;
		}
		const left=[1], right=[9];
		const selected=select(false,left,right);
		selected[0]++;
		console.log(choose(true,'left','right'),choose(false,'left','right'));
		console.log(selected===right,select(true,left,right)===left,observable(true,left,right)[0],right[0]);
	` }, ['left right','true true 2 10'], ir => {
		const choices = [...ir.matchAll(/%ref_slot_(\d+) = select i1 %ref_test_\1, i32 (\d+), i32 (\d+)/g)];
		// Both array calls and both string calls are pure. The fifth
		// call mutates a value and cannot use the eager selector.
		assert.equal(choices.length, 4);
		const array = [[1, 7, 6, 2], [2, 7, 5, 2]], string = [[1, 5, 5, 2], [2, 7, 5, 2]];
		assert.deepEqual(choices.map(([, pc, yes, no]) => {
			assert.match(ir, new RegExp('%forward_' + pc + ' = call i32 @uvm_aot_forward_ref\\([^\\n]+%ref_slot_' + pc + '\\)'));
			assert.ok(ir.includes('label %ref_cold_' + pc + ', label %ref_done_' + pc));
			return [forwardArm(yes), forwardArm(no)];
		}), [array, string, string, array]);
	});
});

test('multi-branch reference calls keep alias identity on every path, including shared returns', async t => {
	await compareTyped(t, { expandCalls: false, source: `
		function route(x:boolean,y:boolean,z:boolean,a:int[],b:int[],c:int[],d:int[]) {
			return x ? (y ? a : b) : (z ? c : d);
		}
		function chain(x:boolean,y:boolean,a:string,b:string,c:string) {
			if (x) return a;
			if (y) return b;
			return c;
		}
		const a=[11], b=[21], c=[31], d=[41];
		for (let i=0; i<8; i++) {
			const v=route((i&1)===0,(i&2)===0,(i&4)===0,a,b,c,d);
			v[0]++;
		}
		console.log(a[0],b[0],c[0],d[0]);
		console.log(chain(true,true,'a','b','c'),chain(false,true,'a','b','c'),chain(false,false,'a','b','c'));
	` }, ['13 23 33 43','a b c'], ir => {
		assert.match(ir, /%ref_slot_(\d+) = select i1 %ref_test_\1, i32 %ref_slot_\1_1, i32 %ref_slot_\1_4/);
		const arms = [...ir.matchAll(/%ref_slot_(\d+_[14]) = select i1 %ref_test_\1, i32 (\d+), i32 (\d+)/g)];
		assert.deepEqual(arms.flatMap(([, , yes, no]) => [forwardArm(yes), forwardArm(no)]),
			[[3, 21, 14, 5], [4, 21, 13, 5], [5, 21, 13, 5], [6, 21, 12, 5]]);
		assert.match(ir, /%ref_slot_\d+ = select i1 %ref_test_\d+, i32 \d+, i32 %ref_slot_\d+_2/);
		assert.ok((ir.match(/call i32 @uvm_aot_forward_ref\([^\n]+%ref_slot_/g) ?? []).length >= 4);
	});
});

test('mutable and throwing arms do not become eager borrowed projections', async t => {
	await compareTyped(t, { expandCalls: false, source: `
		function mutate(first:boolean,second:boolean,a:int[],b:int[]) {
			if (first) return a;
			if (second) { b[0]++; return b; }
			throw new Error('failed');
		}
		const a=[2], b=[4];
		console.log(mutate(true,true,a,b)[0],b[0]);
		try { mutate(false,false,a,b); } catch (e) { console.log('caught',b[0]); }
		console.log(mutate(false,true,a,b)===b,b[0]);
	` }, ['2 4','caught 4','true 5'], ir => {
		assert.doesNotMatch(ir, /%ref_slot_\d+ = select/);
		const miss = ir.match(/alias_(\d+)_\d+:\r?\n  br label %ref_cold_\1\b/);
		assert.ok(miss, 'the unprojected arm must enter the original function');
		assert.ok(ir.includes('%forward_' + miss[1] + ' = call i32 @uvm_aot_forward_ref('));
		assert.ok(ir.includes('%prepare_' + miss[1] + ' = call i32 @uvm_aot_open_call('));
	});
});

test('a shared suffix selects the original argument and charges the extra branch only on the longer edge', async t => {
	await compareTyped(t, { expandCalls: false, source: `
		function select(x:boolean,y:boolean,z:boolean,a:int[],b:int[],c:int[]) {
			if (x) {
				if (y) return a;
			}
			if (z) return b;
			return c;
		}
		const a=[1], b=[2], c=[3];
		for(let i=0;i<8;i++){
			const got=select((i&1)===0,(i&2)===0,(i&4)===0,a,b,c);
			got[0]++;
		}
		console.log(a[0],b[0],c[0]);
	` }, ['3 5 6'], ir => {
		const path = ir.match(/%ref_path_(\d+)_1_3 = add i32 %ref_slot_\1_3, 16384/);
		assert.ok(path, 'the longer edge carries a Boolean copy and its test');
		assert.ok(ir.includes('%ref_slot_' + path[1] + ' = select i1 %ref_test_' + path[1] +
			', i32 %ref_slot_' + path[1] + '_1, i32 %ref_slot_' + path[1] + '_3'));
	});
});

test('borrowed owners converge through distinct temporary slots but a changed arm keeps the copy', async t => {
	await compareTyped(t, { expandCalls: false, source: `
		function check(a: int[], other: int[], flag: boolean) {
			let item = other;
			if (flag) item = a; else item = a;
			item = a;
			item[0]++;
			if (flag) item = other;
			item = a;
			item[0]++;
			return item === a;
		}
		const data = [10], other = [0];
		console.log(check(data, other, true), check(data, other, false), data[0], other[0]);
	` }, ['true true 14 0'], ir => {
		// Six assignments to item. The first join proves a redundant
		// assignment. At the second join one arm has changed owners.
		const body = [...nativeFunctions(ir).values()].find(part =>
			part.match(/call i32 @uvm_aot_seq_set\(/g)?.length === 2);
		assert.ok(body);
		const writes = new Map();
		for (const [, slot] of body.matchAll(/%value_\d+ = call i32 @uvm_aot_move\(ptr %ctx, i32 (\d+),/g)) {
			writes.set(slot, (writes.get(slot) ?? 0) + 1);
		}
		assert.equal(Math.max(...writes.values()), 5);
		assert.match(body, /%counted_(\d+) = add i32 %count_\1, 1\s+store i32 %counted_\1, ptr %pending\s+; silicts-pc \1\s+br label %pc_\d+/);
	});
});

test('conflicting origins in a short-circuit join cannot become a shared input slot', async t => {
	await compareTyped(t, { expandCalls: false, source: `
		function select(x:boolean,y:boolean,a:string,b:string) {
			if (x && y) return a;
			return b;
		}
		console.log(select(false,true,'a','b'),select(true,true,'a','b'),select(true,false,'a','b'));
	` }, ['b a b'], ir => {
		assert.doesNotMatch(ir, /%ref_path_|%ref_slot_/);
	});
});

test('multiple shared suffixes compose path costs without duplicating the tails', async t => {
	await compareTyped(t, { expandCalls: false, source: `
		function route(x:boolean,y:boolean,z:boolean,u:boolean,v:boolean,a:int[],b:int[],c:int[],d:int[]) {
			if (x) { if (y) return a; }
			if (z) { if (u) return b; }
			if (v) return c;
			return d;
		}
		const a=[0], b=[0], c=[0], d=[0];
		for (let i = 0; i < 32; i++) {
			const selected=route((i&1)===0,(i&2)===0,(i&4)===0,(i&8)===0,(i&16)===0,a,b,c,d);
			selected[0]++;
		}
		console.log(a[0],b[0],c[0],d[0]);
	` }, ['8 6 9 9'], ir => {
		assert.match(ir, /%ref_path_(\d+)_4_6 = add i32 %ref_slot_\1_6, 16384/);
		assert.match(ir, /%ref_path_(\d+)_1_3 = add i32 %ref_slot_\1_3, 16384/);
	});
});

test('borrowed terminal wrappers forward reordered and duplicate parameters without entering their copies', async t => {
	await compareTyped(t, { expandCalls: false, source: `
		function choose(a:string,b:string) { return b; }
		function swap(a:string,b:string) { return choose(b,a); }
		function twice(a:string,b:string) { return choose(b,b); }
		console.log(swap('A','B'), twice('A','B'));
	` }, ['A B'], ir => {
		assert.equal(ir.match(/%terminal_status = call i32 @uvm_aot_forward_ref/g)?.length, 2);
		assert.match(ir, /br i1 %terminal_retry, label %ref_cold_0, label %terminal_done/);
		assert.match(ir, /terminal_done:\r?\n  store i32 5, ptr %pending/);
		assert.match(ir, /%joined_return = call i32 @uvm_aot_return_counted\(ptr %ctx, i32 %terminal_owner, i32 6\)/);
	});
});

test('post-call reference joins select real owners and charge only the chosen path', async t => {
	await compareTyped(t, { expandCalls: false, source: `
		function choose(flag:boolean, a:string, b:string) { if (flag) return a; return b; }
		function select(flag:boolean, a:string, b:string) {
			const reply = choose(flag,b,a);
			let result = a;
			if (flag) result = reply;
			return result;
		}
		function changed(flag:boolean, a:string, b:string) {
			const reply = choose(flag,b,a);
			if (flag) console.log('changed');
			return reply;
		}
		console.log(select(true,'red','green'),select(false,'red','green'));
		console.log(changed(true,'one','two'));
	` }, ['green red','changed','two'], ir => {
		assert.equal(ir.match(/%joined_return = call i32 @uvm_aot_return_counted/g)?.length, 1);
		assert.match(ir, /%joined_slot = select i1 %joined_flag, i32 %terminal_owner, i32 \d+/);
		const costs = ir.match(/%joined_cost = select i1 %joined_flag, i32 (\d+), i32 (\d+)/);
		assert.equal(+costs[1] - +costs[2], 1);
	});
});

test('borrowed joins feed one checked scalar read, length or comparison without copying the result', async t => {
	await compareTyped(t, { expandCalls: false, source: `
		function choose(flag:boolean, a:string, b:string){ if(flag) return a; return b; }
		// Keep the caller window wider than the machine selector's nine
		// registers. This exercises base trimming and alias slot rebasing.
		function length(y:boolean, x:boolean, a:string, b:string,
			p:boolean, q:boolean, r:boolean, s:boolean, t:boolean, u:boolean){
			const result = choose(x,b,a);
			let selected = a;
			if(x) selected = result;
			if(y) selected = b;
			return selected.length;
		}
		function check(x:boolean, a:string, b:string){
			const reply = choose(x,b,a);
			let selected = a;
			if(x) selected = reply;
			return b === selected;
		}
		interface Box { count:int }
		function pick(flag:boolean, a:Box, b:Box){ if(flag) return a; return b; }
		function read(x:boolean, a:Box, b:Box){
			const got = pick(x,b,a);
			let src = a;
			if(x) src = got;
			return src.count;
		}
		for(let i=0; i<4; i++){
			const x = (i&1) === 1, y = (i&2) === 2;
			console.log(length(y,x,'red','blue',x,y,x,y,x,y),check(x,'red','blue'),read(x,{count:11},{count:22}));
		}
	` }, ['3 false 11','4 true 22','4 false 11','4 true 22'], ir => {
		assert.equal(ir.match(/%joined_read = call i32 @uvm_aot_/g)?.length, 3);
		assert.match(ir, /%terminal_operand = sub i32 %alias_selected_0, 1/);
		assert.match(ir, /%terminal_status = call i32 @uvm_aot_forward_ref\(ptr %ctx, i32 \d+, i32 %terminal_owner, i32 \d+, i32 %terminal_operand\)/);
		assert.match(ir, /%joined_slot = select i1 %joined_flag, i32 %joined_slot_1, i32 %joined_slot_2/);
		assert.match(ir, /%joined_read = call i32 @uvm_aot_seq_op\(ptr %ctx, i32 \d+, i32 %joined_slot, i32 0\)/);
		assert.match(ir, /%joined_read = call i32 @uvm_aot_eq\(ptr %ctx, i32 \d+, i32 \d+, i32 %joined_rhs\)/);
		assert.match(ir, /%joined_read = call i32 @uvm_aot_field_get\(ptr %ctx, i32 \d+, i32 %joined_slot, i32 \d+\)/);
		assert.equal(ir.match(/%joined_total = add i32 %joined_cost, 1/g)?.length, 3);
	});
});

test('private length selectors fold UTF-16 literals and evaluate the flag once on every branch', async t => {
	await compareTyped(t, { expandCalls: false, source: `
		let calls = 0;
		function condition() { return ++calls === 1; }
		function pick(x: boolean, a: string, b: string) { return x ? b : a; }
		function size(x: boolean, a: string, b: string) {
			const answer = pick(x, a, b);
			let selected = a;
			if (x) selected = answer;
			return selected.length;
		}
		for (let i = 0; i < 2; i++)
			console.log(size(condition(), 'x', 'a🚀'), size(condition(), 'xy', '🚀'), calls);
	` }, ['3 2 2','1 2 4'], ir => {
		assert.doesNotMatch(ir, /call i32 @uvm_aot_try_length_call\(/);
	});
});

test('direct reads borrow caller roots across joins and keep effectful calls on real frames', async t => {
	await compareTyped(t, { expandCalls: false, source: `
		interface Reading { ticks: u64 }
		function exact(x: boolean, a: Reading, b: Reading) {
			let selected = b;
			if (x) selected = a;
			return selected.ticks;
		}
		function size(x: boolean, a: string, b: string) {
			let selected = a;
			if (x) selected = b;
			return selected.length;
		}
		function observed(a: Reading) { console.log('read'); return a.ticks; }
		const a: Reading = { ticks: u64(9) };
		const b: Reading = { ticks: u64(23) };
		const strings = ['ok', 'a🚀'];
		for (let i = 0; i < 2; i++) {
			console.log(exact(i === 0, a, b), size(i === 0, strings[0], strings[1]), observed(a));
			a.ticks = u64(17);
		}
	` }, ['read', '9 3 9', 'read', '23 2 17'], ir => {
		assert.equal(ir.match(/call i32 @uvm_aot_try_field_call\(/g)?.length, 1);
		assert.match(ir, /call i32 @uvm_aot_try_field_call\(ptr %ctx, i32 (\d+), i32 \d+, i32 \d+, i32 \1, i32 64, i32 %joined_slot_call_/);
		assert.match(ir, /call i32 @uvm_aot_try_length_call\(ptr %ctx, i32 (\d+), i32 \d+, i32 \d+, i32 \1, i32 64, i32 %joined_slot_call_/);
		assert.doesNotMatch(ir, /%selector_path_\d+ =/);
	});
});

test('separate borrowed read exits preserve the selected PC, field, work and cold effects', async t => {
	await compareTyped(t, { expandCalls: false, source: `
		interface Entry { x: int; y: int }
		function pick(f: boolean, a: Entry, b: Entry) { if (f) return b; return a; }
		function nested(f: boolean, a: Entry, b: Entry) {
			const selected = pick(f, a, b);
			if (f) return selected.x;
			return a.y;
		}
		function size(f: boolean, a: string, b: string) {
			if (f) return a.length;
			const copy = b;
			return copy.length;
		}
		function observed(f: boolean, g: boolean, a: string, b: string) {
			if (f) {
				if (g) return a.length;
				console.log('cold');
				return b.length;
			}
			return b.length;
		}
		const a: Entry = { x: 12, y: 34 };
		const b: Entry = { y: 78, x: 56 };
		const strings = ['hi', 'a🚀'];
		for (let i = 0; i < 4; i++) {
			const f = (i & 1) === 0, g = (i & 2) === 0;
			console.log(nested(f, a, b), size(f, strings[0], strings[1]),
				observed(f, g, strings[0], strings[1]));
			b.x = b.x + 1;
		}
	` }, ['56 2 2', '34 3 3', 'cold', '58 2 3', '34 3 3'], ir => {
		assert.match(ir, /call i32 @uvm_aot_try_field_call\([^\n]+i32 %joined_pc_call_(\d+)_0, i32 %wrapper_work_\1, i32 %joined_rhs_call_\1_0,/);
		assert.match(ir, /call i32 @uvm_aot_try_length_call\([^\n]+i32 %joined_pc_call_(\d+)_0, i32 %joined_cost_call_\1_0\)/);
		assert.match(ir, /%joined_hot_call_(\d+)_0 = select i1 %joined_flag_call_\1_0, i1 %joined_hot_call_\1_1, i1 true/);
		assert.match(ir, /br i1 %joined_hot_call_(\d+)_0, label %length_hot_\1, label %length_slow_\1/);
	});
});

test('nested length calls select caller roots and leave effectful wrappers on real frames', async t => {
	await compareTyped(t, { expandCalls: false, source: `
		function select(x: boolean, a: string, b: string) { if (x) return a; return b; }
		function size(x: boolean, a: string, b: string) {
			const reply = select(x, b, a);
			let value = a;
			if (x) value = reply;
			return value.length;
		}
		function observed(x: boolean, a: string, b: string) {
			const reply = select(x, b, a);
			console.log(reply);
			return reply.length;
		}
		function noisy(x: boolean, a: string, b: string) {
			if (x) return a;
			console.log('side');
			return b;
		}
		function retry(x: boolean, a: string, b: string) { return noisy(x, a, b).length; }
		const strings = ['x', 'a🚀', 'abcdef', ''];
		for (let i = 0; i < 2; i++) {
			console.log(size(i === 0, strings[0], strings[1]), size(i !== 0, strings[2], strings[3]),
				retry(i === 0, strings[2], strings[1]));
		}
		console.log(observed(true, 'x', 'test'));
	` }, ['3 6 6', 'side', '1 0 3', 'test', '4'], ir => {
		assert.equal(ir.match(/call i32 @uvm_aot_try_length_call\(/g)?.length, 3);
		assert.match(ir, /alias_(\d+)_\d+:\r?\n  br label %length_slow_\1\b/);
		assert.match(ir, /%joined_slot_call_\d+_0 = select i1 %joined_flag_call_\d+_0, i32 %terminal_owner_\d+, i32 1/);
		assert.match(ir, /%wrapper_work_\d+ = add i32 %selector_work_\d+, %joined_cost_call_/);
		assert.match(ir, /br i1 %length_retry_\d+, label %length_slow_\d+, label %length_done_/);
		assert.match(ir, /length_slow_(\d+):\r?\n(?:  %argument_\1_[^\n]*\n)*  %prepare_\1 = call i32 @uvm_aot_open_call/);
	});
});

test('successive selectors keep physical roots through argument permutations and a final native read', async t => {
	await compareTyped(t, { expandCalls: false, source: borrowedSource }, borrowedLogs, ir => {
		const functions = [...nativeFunctions(ir).values()];
		const chain = functions.find(body => body.includes('%terminal_status_1 ='));
		assert.ok(chain, 'both selector calls should use SSA owners');
		assert.match(chain, /%joined_slot = select i1 %joined_flag, i32 %terminal_owner_1, i32 %terminal_owner\b/);
		assert.match(chain, /%joined_address = call ptr @uvm_aot_try_scalar_field\(ptr %ctx, i32 %joined_slot,/);
		assert.equal(chain.match(/%terminal_retry = icmp/g)?.length, 1);
		assert.doesNotMatch(chain.split('terminal_done:')[1].split('joined_load:')[0], /@uvm_aot_(?:move|prepare_call|open_call)\(/);
		// UVM40 f64 fields use the native binary64 value tag (11).
		// A function that a direct call enters hands the bits to its caller.
		assert.match(chain, /  store i64 %joined_bits, ptr %returned/);
		// The two byte kinds, the two wide kinds and the f32 read their exact width.
		for (const [width, readers] of [[8, 2], [64, 2], [32, 1]]) {
			assert.equal(functions.filter(body => body.includes('%joined_bits = load i' + width + ', ptr %joined_address')).length, readers, 'i' + width);
		}
	});
});

test('a later selector can retry only before the first call and preserves earlier owners', async t => {
	await compareTyped(t, { expandCalls: false, source: `
		function choose(flag:boolean, a:string, b:string) { if (flag) return a; return b; }
		function reuse(x:boolean, y:boolean, z:boolean, a:string, b:string) {
			const one = choose(x, a, b);
			const two = choose(y, b, one);
			const three = choose(z, one, two);
			return three;
		}
		function first(flag:boolean, a:int[], b:int[]) { if (flag) return b; return a; }
		function retry(ok:boolean, a:int[], b:int[]) {
			if (ok) return a;
			a[0]++;
			throw new Error('once');
		}
		function second(x:boolean, ok:boolean, a:int[], b:int[]) {
			const row = first(x, a, b);
			return retry(ok, row, a);
		}
		console.log(reuse(true,true,true,'a','b'), reuse(true,true,false,'a','b'), reuse(true,false,false,'a','b'));
		const left=[1], right=[2];
		console.log(second(true,true,left,right)===right, second(false,true,left,right)===left);
		try { second(true,false,left,right); } catch (e) { console.log('caught',left[0],right[0]); }
	` }, ['a b a','true true','caught 1 3'], ir => {
		const bodies = [...nativeFunctions(ir).values()];
		const three = bodies.find(body => body.includes('%terminal_status_2 ='));
		assert.ok(three, 'a third selector may reuse either earlier SSA owner');
		assert.match(three, /%joined_return = call i32 @uvm_aot_return_counted\(ptr %ctx, i32 %terminal_owner_2,/);
		const retry = bodies.find(body => body.includes('%terminal_status_1 =') && /alias_\d+_\d+:\r?\n  br label %ref_cold_0/.test(body));
		assert.ok(retry, 'a mutable arm needs its original instructions');
		const [select, executed] = retry.split('%terminal_status =');
		assert.match(select, /br label %ref_cold_0/);
		assert.doesNotMatch(executed.split('terminal_done:')[1].split('ref_cold_0:')[0], /label %ref_cold_0/);
	});
});

test('borrowed named returns need no local copy and keep real continuation effects', async t => {
	await compareTyped(t, { expandCalls: false, source: `
		function choose(a:string,b:string) { return b; }
		function named(a:string,b:string) { const out = choose(b,a); return out; }
		function observed(a:string,b:string) {
			const out = choose(b,a);
			console.log(out);
			return out;
		}
		console.log(named('first','last'), observed('read','other'));
	` }, ['read','first read'], ir => {
		assert.equal(ir.match(/%terminal_status = call i32 @uvm_aot_forward_ref/g)?.length, 1);
		const success = ir.match(/terminal_done:\r?\n  store i32 (\d+), ptr %pending[^]*?%joined_return = call i32 @uvm_aot_return_counted\(ptr %ctx, i32 %terminal_owner, i32 (\d+)\)/);
		assert.equal(+success[2] - +success[1], 1, 'the call names its result, and the return counts only after success');
		assert.match(ir, /br i1 %terminal_retry, label %ref_cold_0, label %terminal_done/);
	});
});

test('dual-entry methods keep the depth guard when invoked through a recursive callback', async t => {
	await compareTyped(t, { expandCalls: false, source: `
		function leaf(n: int): int { return n + 1; }
		class Ops { both(): int { return leaf(2); } }
		function shallow(): int { return leaf(8); }
		function descend(depth: int, invoke: () => int): int {
			if (depth === 0) return invoke();
			return descend(depth - 1, invoke);
		}
		const ops = new Ops();
		const viaBoth = ops.both;
		console.log(shallow(), ops.both(), descend(28, viaBoth));
		console.log(descend(29, viaBoth));
	` }, ['9 3 3'], ir => {
		// At depth 28 leaf enters frame 32. One more recursive call puts both itself there.
		const bodies = [...nativeFunctions(ir)].map(([id, body]) => [body, String(id)]);
		const closures = new Set([...ir.matchAll(/call i32 @uvm_aot_closure\(ptr %ctx, i32 \d+, i32 (\d+),/g)].map(m => m[1]));
		const method = bodies.find(([body, id]) => closures.has(id) && body.includes('@uvm_aot_scalar_kernel_'));
		assert.ok(method, 'a closure calls the scalar leaf');
		assert.ok(bodies.some(([body]) => body.includes('call i32 @uvm_aot_fn_' + method[1] + '_body(') ||
			body.includes('@uvm_aot_scalar_kernel_' + method[1] + '(')), 'the same method is called directly');
		assert.match(method[0], /%depth_ok_\d+ = icmp ule i32 %call_depth, 31/);
		const leaf = method[0].match(/@uvm_aot_scalar_kernel_\d+\(/)[0];
		assert.ok(bodies.some(([body]) => body.includes(leaf) && !body.includes('@uvm_aot_call_depth(')),
			'shallow can call the same leaf without a depth guard');
	}, 'call stack depth exceeds 32 frames');
});

test('counted callbacks reuse native control flow and report actual branch work', async t => {
	await compareTyped(t, { expandCalls: false, source: `
		const values = [-3,0,4,9];
		const adjust = (x:int) => x < 3 ? x * 2 : x + 3;
		console.log(values.map(adjust).join(','));
	` }, ['-6,0,7,12'], ir => {
		const adapters = [...ir.matchAll(/define i32 @uvm_aot_scalar_adapter_(\d+)\([^]*?\n\}/g)];
		const counted = adapters.find(([body]) => body.includes('%callback_work'));
		assert.ok(counted, 'a single-return scalar callback has a counted adapter');
		assert.ok(counted[0].includes('@uvm_aot_scalar_kernel_' + counted[1] + '('));
		assert.ok(counted[0].includes('store i32 %charged, ptr %reserved'));
	});
});

test('borrowed selector joins keep native Booleans and scan only the managed arguments', async t => {
	await compareTyped(t, { expandCalls: false, source: `
		function pick(x:boolean,y:boolean,z:boolean,a:int[],b:int[]) {
			let flag = y;
			if (x) flag = z;
			if (flag) return a;
			return b;
		}
		const a=[0], b=[0];
		for (let i=0; i<8; i++) {
			const selected = pick((i&1)===0,(i&2)===0,(i&4)===0,a,b);
			selected[0] += i+1;
		}
		console.log(a[0],b[0]);
	` }, ['12 24'], ir => {
		const join = ir.match(/(%alias_(\d+)_\d+_bool\d+) = phi i1/);
		assert.ok(join, 'the two possible flag registers supply a native predicate');
		assert.ok(ir.includes('br i1 ' + join[1] + ','));
		const call = ir.split('%forward_' + join[2] + ' = call i32 @uvm_aot_forward_ref(')[1];
		const window = Number(call.match(/^ptr %ctx, i32 \d+, i32 \d+, i32 (\d+),/)[1]);
		assert.ok(window & (1 << 22));
		assert.equal((window >>> 8) & 255, 0b11000);
	});
});

test('borrowed aliases choose actual roots with partial overwrites at consecutive joins', async t => {
	await compareTyped(t, { expandCalls: false, source: `
		function alias(x:boolean,y:boolean,a:int[],b:int[],c:int[]) {
			let selected=a;
			if (x) selected=b;
			if (y) selected=c;
			return selected;
		}
		const a=[0], b=[0], c=[0];
		for (let i=0; i<4; i++) {
			const selected = alias((i&1)===0, (i&2)===0, a, b, c);
			selected[0]++;
		}
		console.log(a[0],b[0],c[0]);
	` }, ['1 1 2'], ir => {
		assert.match(ir, /%alias_\d+_\d+_r\d+ = phi i32/);
		assert.match(ir, /%alias_\d+_\d+_work = phi i32/);
		assert.match(ir, /call i32 @uvm_aot_forward_ref\(ptr %ctx,[^\n]*%alias_(?:selected|quota)_\d+\)/);
	});
});

test('shared call arguments keep their owner across a thrown read and a retry', async t => {
	await compareTyped(t, { expandCalls: false, source: `
		interface Box { count: int }
		// Keep this a real call so both shared-window paths stay under test.
		// The fully inlined variant is covered by guarded-references.test.mjs.
		function choose(read: Box, selected: Box) {
			const count = read.count;
			if (count === 1) throw new Error('again');
			return selected;
		}
		function repeat(input: Box) {
			let selected = input;
			for (let i = 0; i < 5; i++) {
				try { selected = choose(input, input); }
				catch (e) { console.log('caught', selected === input); }
				input.count++;
			}
			console.log(selected === input, selected.count);
		}
		function change(input: Box, other: Box) {
			let selected = input;
			for (let i = 0; i < 5; i++) {
				try { selected = choose(input, input); }
				catch (e) { input = other; }
				input.count++;
			}
			console.log(selected === other, selected.count);
		}
		repeat({ count: 0 });
		change({ count: 0 }, { count: 10 });
	` }, ['caught true', 'true 5', 'true 14'], ir => {
		// Find the two argument copies by their source and window rather than
		// fixing register IDs. A changed root invalidates both staged arguments.
		const staged = [];
		for (const body of nativeFunctions(ir).values()) {
			const moves = new Map(Array.from(body.matchAll(/%value_(\d+) = call i32 @uvm_aot_move\(ptr %ctx, i32 (\d+), i32 (\d+), i32 0\)/g),
				([, pc, slot, source]) => [Number(pc), { slot: Number(slot), source }]));
			// The low byte is the first argument and 0x83 lends both.
			for (const [, pc, frame] of body.matchAll(/%prepare_(\d+) = call i32 @uvm_aot_open_call\(ptr %ctx, i32 \d+, i32 \d+, i32 (\d+), i32 \d+\)/g)) {
				const a = moves.get(pc - 2), b = moves.get(pc - 1);
				if (!a || !b || a.source !== b.source || b.slot !== a.slot + 1 || (frame & 0xffff) !== 0x8300 + a.slot) continue;
				staged.push([pc - 2, pc - 1].filter(index => body.includes('%already_' + index + ' = load i1')).length);
			}
		}
		assert.deepEqual(staged.sort(), [2, 2]);
	});
});

test('selector wrappers read fields on caller roots and leave noisy selectors alone', async t => {
	await compareTyped(t, { expandCalls: false, source: `
		interface Reading { count: int; ok: boolean; ticks: u64 }
		function choose(x: boolean, a: Reading, b: Reading) { if (x) return b; return a; }
		function count(x: boolean, a: Reading, b: Reading) {
			const selected = choose(x, b, a);
			let picked = b;
			if (x) picked = selected;
			return picked.count;
		}
		function exact(x: boolean, a: Reading, b: Reading) { return choose(x, b, a).ticks; }
		function enabled(x: boolean, a: Reading, b: Reading) { return choose(x, a, b).ok; }
		function noisy(x: boolean, a: Reading, b: Reading) { console.log('choose'); return x ? a : b; }
		function observed(x: boolean, a: Reading, b: Reading) { return noisy(x, a, b).count; }
		function maybe(x: boolean, a: Reading, b: Reading) {
			if (x) return a;
			console.log('fallback');
			return b;
		}
		function read(x: boolean, a: Reading, b: Reading) { return maybe(x, a, b).count; }
		const a: Reading = { count: 3, ok: false, ticks: u64(9) };
		const b: Reading = { ok: true, ticks: u64(21), count: 8 };
		for (let i = 0; i < 2; i++) {
			const on = i === 0;
			console.log(count(on, a, b) + 1, exact(on, a, b), enabled(on, a, b), count(on, a, a), read(on, a, b) + 1);
		}
		console.log(observed(true, b, a));
	` }, ['4 9 true 3 4', 'fallback', '9 21 false 3 9', 'choose', '8'], ir => {
		assert.equal(ir.match(/call i32 @uvm_aot_try_field_call\(/g)?.length, 5);
		assert.match(ir, /alias_(\d+)_\d+:\r?\n  br label %field_slow_\1\b/);
		assert.match(ir, /br i1 %field_retry_\d+, label %field_slow_\d+, label %field_done_/);
		assert.match(ir, /field_slow_(\d+):\r?\n(?:  %argument_\1_[^\n]*\n)*  %prepare_\1 = call i32 @uvm_aot_open_call/);
	});
});

const escaped = readFileSync(new URL('./fixtures/escaping-record/quota.ts', import.meta.url), 'utf8').replace(/:\s*number\b/g, ': int');

for (const [name, expected, trap, line] of [
	['containers', ['row 0', 'row 256', 'row 512', 'row 768'],
		'ordinary object/array/collection/iterator limit exceeded (1024)', 'new RecordItem'],
	['lengthLimit', [], 'produced string exceeds 65536 bytes', 'text + text'],
	['storageLimit', ['string 0', 'string 32', 'string 64', 'string 96'],
		'managed value storage exceeds 4 MiB', 'rows.push'],
]) {
	test('escaping record quota parity for ' + name, async t => {
		const source = escaped + '\ntry { ' + name + "(); } finally { console.log('finally must not run'); }";
		const { sourceMap } = compileSourceArtifact(source, { fileName: 'fixture.ts', expandCalls: false });
		await compareTyped(t, { expandCalls: false, source }, expected, (_, failure) => {
			const location = sourceLocation(sourceMap, failure.function, failure.pc);
			assert.ok(source.split('\n')[location.line - 1].includes(line), JSON.stringify(location));
		}, trap);
	});
}

test('escaping record aliases release in time for two thousand replacements', async t => {
	await compareTyped(t, { expandCalls: false, source: escaped + '\nreleased();' }, ['1999 2000'], () => {});
});

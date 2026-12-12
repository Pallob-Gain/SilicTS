// SilicTS direct reference calls. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compareTyped } from './typed-executors.mjs';

test('native reference windows keep identity through aliases, retries and unwind', async t => {
	await compareTyped(t, `
		function select(first: string, chosen: string, last: string) { return chosen; }
		function repeat(first: string, chosen: string, last: string) {
			let result = '';
			for (let i = 0; i < 8; i++) result = select(first, chosen, last);
			return result;
		}
		function update(values: number[], fail: boolean) {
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
	`, ['retry', 'retry', 'second 6'], ir => {
		assert.equal(ir.match(/call i32 @uvm_aot_catch\(/g)?.length, 1);
		assert.match(ir, /call i32 @uvm_aot_forward_ref\(/);
		assert.match(ir, /br i1 %already_\d+, label %pc_\d+, label %stage_\d+/);
	});
});

test('native typed JSON stages invariant inputs without caching results or changed strings', async t => {
	await compareTyped(t, `
		interface Sample { count: number }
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
	`, ['15 10 9'], ir => {
		assert.match(ir, /br i1 %already_\d+, label %pc_\d+, label %stage_\d+/);
	});
});

test('conditional reference results preserve aliases, side effects and selection across calls', async t => {
	await compareTyped(t, `
		function choose(flag:boolean, a:string, b:string){if(flag)return a;return b;}
		function select(flag:boolean, a:number[], b:number[]){return flag?a:b;}
		function observable(flag:boolean, a:number[], b:number[]){
			if(flag){a[0]++;return a;}
			return b;
		}
		const left=[1], right=[9];
		const selected=select(false,left,right);
		selected[0]++;
		console.log(choose(true,'left','right'),choose(false,'left','right'));
		console.log(selected===right,select(true,left,right)===left,observable(true,left,right)[0],right[0]);
	`, ['left right','true true 2 10'], ir => {
		assert.match(ir, /%ref_slot_\d+ = select i1 %ref_test_/);
		assert.match(ir, /call i32 @uvm_aot_forward_ref\([^\n]+%ref_slot_/);
	});
});

test('multi-branch reference calls keep alias identity on every path, including shared returns', async t => {
	await compareTyped(t, `
		function route(x:boolean,y:boolean,z:boolean,a:number[],b:number[],c:number[],d:number[]) {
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
	`, ['13 23 33 43','a b c'], ir => {
		assert.match(ir, /%ref_slot_\d+ = select i1 %ref_test_\d+, i32 %ref_slot_\d+_1, i32 %ref_slot_\d+_4/);
		assert.match(ir, /%ref_slot_\d+ = select i1 %ref_test_\d+, i32 \d+, i32 %ref_slot_\d+_2/);
		assert.ok((ir.match(/call i32 @uvm_aot_forward_ref\([^\n]+%ref_slot_/g) ?? []).length >= 4);
	});
});

test('mutable and throwing arms do not become eager borrowed projections', async t => {
	await compareTyped(t, `
		function mutate(first:boolean,second:boolean,a:number[],b:number[]) {
			if (first) return a;
			if (second) { b[0]++; return b; }
			throw new Error('failed');
		}
		const a=[2], b=[4];
		console.log(mutate(true,true,a,b)[0],b[0]);
		try { mutate(false,false,a,b); } catch (e) { console.log('caught',b[0]); }
		console.log(mutate(false,true,a,b)===b,b[0]);
	`, ['2 4','caught 4','true 5'], ir => {
		assert.doesNotMatch(ir, /%ref_slot_\d+ = select/);
	});
});

test('a shared suffix selects the original argument and charges the extra branch only on the longer edge', async t => {
	await compareTyped(t, `
		function select(x:boolean,y:boolean,z:boolean,a:number[],b:number[],c:number[]) {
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
	`, ['3 5 6'], ir => {
		const path = ir.match(/%ref_path_(\d+)_1_3 = add i32 %ref_slot_\1_3, 8192/);
		assert.ok(path, 'the longer edge carries one more test');
		assert.ok(ir.includes('%ref_slot_' + path[1] + ' = select i1 %ref_test_' + path[1] +
			', i32 %ref_slot_' + path[1] + '_1, i32 %ref_slot_' + path[1] + '_3'));
	});
});

test('conflicting origins in a short-circuit join cannot become a shared input slot', async t => {
	await compareTyped(t, `
		function select(x:boolean,y:boolean,a:string,b:string) {
			if (x && y) return a;
			return b;
		}
		console.log(select(false,true,'a','b'),select(true,true,'a','b'),select(true,false,'a','b'));
	`, ['b a b'], ir => {
		assert.doesNotMatch(ir, /%ref_path_/);
	});
});

test('multiple shared suffixes compose path costs without duplicating the tails', async t => {
	await compareTyped(t, `
		function route(x:boolean,y:boolean,z:boolean,u:boolean,v:boolean,a:number[],b:number[],c:number[],d:number[]) {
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
	`, ['8 6 9 9'], ir => {
		assert.match(ir, /%ref_path_(\d+)_4_6 = add i32 %ref_slot_\1_6, 8192/);
		assert.match(ir, /%ref_path_(\d+)_1_3 = add i32 %ref_slot_\1_3, 8192/);
	});
});

// SilicTS fixed storage parity. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { compareTyped } from './typed-executors.mjs';

test('native fills preserve packed widths, exact bits, subview offsets and empty windows', { timeout: 300000 }, async t => {
	const cases = [
		['u8', '255'], ['i8', '-7'], ['u16', '65535'], ['i16', '-30000'],
		['u32', '4294967295'], ['i32', '-2147483648'], ['u64', '9007199254740993'],
		['i64', '-9007199254740993'], ['f32', '1.5'], ['f64', '-1.25'],
	];
	const code = cases.map(([type, value]) => `
		function fill_${type}(dst: PackedArray<${type}>, x: ${type}) {
			for (let i=0; i<dst.length; i++) dst[i]=x;
		}
		function exercise_${type}() {
			const a = new PackedArray<${type}>(4);
			fill_${type}(a.subarray(1,3), ${type}(${type.endsWith('64') && type !== 'f64' ? "'"+value+"'" : value}));
			fill_${type}(a.subarray(0,0), ${type}(1));
			console.log(a[0],a[1],a[2],a[3]);
		}
		exercise_${type}();
	`).join('\n');
	await compareTyped(t, code, cases.map(([,v]) => '0 '+v+' '+v+' 0'), ir => {
		assert.deepEqual([...ir.matchAll(/store (\w+) %write_in_\d+, ptr %write_ptr_\d+, align 1/g)].map(m => m[1]),
			['i8','i8','i16','i16','i32','i32','i64','i64','float','double']);
		assert.match(ir, /call ptr @uvm_aot_numeric_window\(/);
	});
});

test('counted JavaScript views keep Number conversion, slow-path clamping and signed loads', { timeout: 300000 }, async t => {
	const views = ['Int8Array','Uint8Array','Uint8ClampedArray','Int16Array','Uint16Array','Int32Array','Uint32Array','Float32Array','Float64Array'];
	const source = views.map(v => `
		function run_${v}(dst: ${v}) {
			for (let i=0; i<dst.length; i++) dst[i]=i;
			let sum${v === 'Float32Array' ? ':f32' : v === 'Float64Array' ? ':f64' : ''}=0;
			for (let i=0; i<dst.length; i++) sum+=dst[i];
			return sum;
		}
		const a_${v}=new ${v}(6);
		console.log(run_${v}(a_${v}.subarray(1,5)),a_${v}[0],a_${v}[4],a_${v}[5]);
	`).join('\n');
	await compareTyped(t, source + `
		function fill(dst: Uint8ClampedArray, x:f64) {
			for(let i=0; i<dst.length; i++) dst[i]=x;
		}
		const a = new Uint8ClampedArray(3);
		fill(a, -1); console.log(a[2]);
		fill(a, 300); console.log(a[1]);
		fill(a, 2.5); console.log(a[0]);
		fill(a, 3.5); console.log(a[1]);
		function sum(src: Int16Array) {
			let n=0;
			for(let i=0;i<src.length;i++) n+=src[i];
			return n;
		}
		console.log(sum(new Int16Array([-1,-2,3,-4])));
	`, [...views.map(() => '6 0 3 0'),'0','255','2','4','-4'], ir => {
		assert.match(ir, /store i16 .*ptr %write_ptr_\d+, align 1/);
		assert.match(ir, /store float .*ptr %write_ptr_\d+, align 1/);
		assert.match(ir, /load i16, ptr .*align 1/);
	});
});

test('a signed store index leaving a pinned view traps at the checked setter', { timeout: 300000 }, async t => {
	await compareTyped(t, `
		function fill(dst: Int16Array, x: i16) {
			for (let i=0; i<dst.length; i-=2147483647) dst[i]=x;
		}
		fill(new Int16Array(2), i16(7));
	`, [], (ir, failure) => {
		assert.equal(failure.function, 'fill');
		assert.match(ir, new RegExp('icmp ult i32 %byte_index_' + failure.pc + ', %byte_limit_' + failure.pc));
		assert.match(ir, /store i16 .*ptr %write_ptr_\d+, align 1/);
	}, 'panic: index -2147483647.0 outside sequence of length 2');
});

test('sealed scalar class initialization stores fields directly and retains previous aliases', { timeout: 300000 }, async t => {
	await compareTyped(t, `
		class Point {
			x:f64; y:f64; z:f64;
			constructor(x:f64,y:f64,z:f64){this.x=x;this.y=y;this.z=z;}
		}
		const first=new Point(12,13,14);
		function run(count:f64) {
			let current=first;
			for(let i=0;i<count;i++) current=new Point(i,1,2);
			return current.x+current.y+current.z;
		}
		console.log(run(0),run(6),first.x);
		const shared=new Point(1,2,3);
		function step(){const local=shared;local.x++;return local.x;}
		function total(n:f64){return shared.x+shared.y+shared.z+n;}
		function advance(){return total(step());}
		console.log(advance(),advance(),shared.x);
	`, ['39 8 12', '9 11 3'], ir => {
		assert.match(ir, /call ptr @uvm_aot_alloc_scalar\(/);
		assert.ok((ir.match(/store double .*ptr %init_ptr_/g) ?? []).length >= 3);
	});
});

test('forward scalar branches stay native on both arms and retain exact source charges', { timeout: 300000 }, async t => {
	await compareTyped(t, `
		function max(a:f64, b:f64) {return a>b ? a : b;}
		function choose(flag:boolean, a:f64, b:f64) {if(flag) return a; return b;}
		function abs(x:f64) {return x<0 ? -x : x;}
		function cap(x:f64, hi:f64) {let y=x; if(x>hi) y=hi; return y;}
		console.log(max(2,1), max(1,3), choose(false,2,4), choose(true,5,0), abs(-6), abs(7), cap(4,2), cap(3,4));
	`, ['2 3 4 5 6 7 2 3'], ir => {
		const bodies = [...ir.matchAll(/define internal .*? @uvm_aot_scalar_kernel_\d+\(.*ptr %pending\)[^{]*\{([\s\S]*?)\n\}/g)];
		assert.equal(bodies.length, 4);
		for (const [, body] of bodies) {
			assert.match(body, /br i1 %take/);
			assert.match(body, /store i32 %total\d+, ptr %pending/);
			assert.doesNotMatch(body, /@uvm_aot_(?:prepare_call|move|set_number|condition)\(/);
		}
	});
});

test('last-use releases retain call, branch, catch and resumed aliases', { timeout: 300000 }, async t => {
	await compareTyped(t, `
		function join(x:string, y:string) { return x+y; }
		async function demo(b:boolean) {
			const saved = join('A','B');
			let a=saved;
			try {
				a=join(a, 'C');
				if (b) throw new Error(a);
				const d=await Promise.resolve(join(a,'D'));
				return join(saved,d);
			} catch(e) {
				return join(a,saved);
			}
		}
		console.log(await demo(true), await demo(false));
	`, ['ABCAB ABABCD'], ir => {
		assert.match(ir, /call void @uvm_aot_release\(ptr %ctx, i32 \d+, i32 [1-9]/);
	});
});

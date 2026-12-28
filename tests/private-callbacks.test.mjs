// SilicTS private callback and machine method projections. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { instructionOffset } from './package-sections.mjs';
import { compareTyped } from './typed-executors.mjs';

// These functions are small enough to disappear in their callers. The checks of their code keep the calls.
function inspect(source) {
	const { binary, sourceMap } = compileSourceArtifact(source, { fileName: 'fixture.ts', expandCalls: false });
	const code = new Map();
	for (const { id, name } of sourceMap.functions) {
		const start = instructionOffset(binary, id);
		code.set(name, Array.from({ length: binary.readUInt32LE(start - 4) }, (_, i) =>
			binary[start + i * 8]));
	}
	return code;
}

const direct = `
class Base {
	constructor(public x:i32, public y:i32) {}
	weight(k:i32):i32 { if(k>1) return this.x*k+this.y; else return this.y*k+this.x; }
}
class Point extends Base {}
function step(x:i32):i32 {
	const p=new Point(x,3);
	const alias=p;
	return p.weight(1)+alias.weight(2)+p.weight(alias.y++);
}
type Op = (n:i32)=>i32;
function sum(cb:Op,n:i32):i32 {
	let total:i32=0;
	for(let i:i32=0;i<n;i++) total+=cb(i);
	return total;
}
function twice(n:i32):i32 {return n*2;}
function run(x:i32):i32 {return sum(twice,x)+sum(twice,x+1);}
function invoke(cb:Op,x:i32):i32 {return cb(x);}
interface Pair { x:i32; y:i32 }
function apply(n:i32):i32 {
	return invoke((x:i32):i32=>{
		const pair:Pair={x,y:4};
		return pair.x*pair.x+pair.y;
	},n);
}
class Root {
	constructor(public x:i32, public y:i32) {}
	sum(k:i32):i32 { return k>1 ? this.x*k+this.y : this.y*k+this.x; }
}
class Left extends Root {}
class Right extends Root {}
class Special extends Root {override sum(k:i32):i32 { return this.x*k-this.y; }}
function siblings(n:i32):i32 {
	const left=new Left(n,1);
	const right=new Right(n,2);
	const special=new Special(n,3);
	return left.sum(2) + right.sum(1) + special.sum(3);
}
class Meter {
	#value = 0;
	constructor(initial:int){this.#value=initial;}
	step(delta:int){this.#value+=delta;return this.#value;}
	get scaled(){return this.#value*10;}
}
function privateLoop(n:int):int {
	let sum:int=0;
	for(let i:int=0;i<n;i++) {
		const meter=new Meter(3);
		const alias=meter;
		const before=alias.scaled;
		sum+=meter.step(2)+before+meter.scaled;
	}
	return sum;
}
console.log(step(4),run(4),apply(5),siblings(4),privateLoop(3));
`;

test('repeated inherited arithmetic shares one scalar body and private callbacks take direct calls', () => {
	const code = inspect(direct);
	const methods = [...code.keys()].filter(name => name.startsWith('__fields_weight_'));
	assert.equal(methods.length, 1);
	assert.equal(code.get(methods[0]).filter(op => op === OP.RETURN).length, 2);
	assert.equal([...code.keys()].filter(name => name.startsWith('__fields_sum_')).length, 1);
	assert.equal(code.get('siblings').filter(op => op === OP.CALL).length, 2);
	assert.ok(!code.get('privateLoop').includes(OP.CALL));
	assert.equal(code.get('step').filter(op => op === OP.CALL).length, 3);
	for (const name of ['invoke','sum']) assert.ok(code.get(name).includes(OP.CALL));
	for (const [name, ops] of code) for (const op of [
		OP.CELL, OP.CLOSURE, OP.INVOKE, OP.INVOKE_METHOD, OP.STRUCT_NEW, OP.FIELD_GET, OP.FIELD_SET,
	]) assert.ok(!ops.includes(op), name+' opcode '+op);
});

test('alias writes precede field snapshots and typed callbacks run through LLVM', async t => {
	await compareTyped(t, direct, ['34 32 29 24 255'], () => {});
	await compareTyped(t, { source: direct, expandCalls: false }, ['34 32 29 24 255'], ir => {
		assert.match(ir, /call (?:fastcc )?i32 @uvm_aot_scalar_kernel_\d+\(i32 [^,]+, i32 [^,]+, i32 [^,]+, ptr %pending\)/);
	});
});

const updates = `
interface Pair { x:i32; y:i32; }
function accumulate(p:Pair,k:i32):i32 { p.x=p.x+k; return p.x; }
function run(n:i32):i32 {
	const p:Pair={x:n,y:5};
	const alias=p;
	const first=accumulate(p,alias.x++);
	return first+accumulate(alias,2)+p.x;
}
class Base {
	constructor(public x:i32, public y:i32) {}
	bump(k:i32):i32 { this.x+=k; return this.x; }
}
class Child extends Base {}
function child(n:i32):i32 {
	const p=new Child(n,5);
	const alias=p;
	const first=p.bump(alias.x++);
	return first+alias.bump(2)+p.x;
}
console.log(run(2),child(2));
function store(p:Pair,k:i32):i32 {p.x=p.x*k;return p.x;}
function observed(n:i32):i32 {
	const p:Pair={x:n,y:4};
	const alias=p;
	const a=store(alias,p.x++);
	return p===alias ? a+p.x : -1;
}
function other(p:Pair,k:i32):i32 { p.x=p.x+k; return p.y; }
function keep(n:i32):i32 {
	const p:Pair={x:n,y:5};
	return other(p,1)+p.x;
}
function many(p:Pair,k:i32):i32 {p.x=p.x+k;return p.x;}
function shared(n:i32):i32 {
	const p:Pair={x:n,y:5};
	return many(p,1)+many(p,2)+many(p,3);
}
console.log(observed(3),keep(2),shared(1));
class Counter {
	constructor(public x:i32, public y:i32) {}
	bump(n:i32):i32 { this.x*=n; return this.x; }
}
function forwarded(c:Counter):i32 { return c.bump(2); }
function wrapper(n:i32):i32 {
	const c=new Counter(n,2);
	const alias=c;
	const result=forwarded(alias);
	return result+c.x;
}
function subtract(p:Pair,k:i32):i32 { p.y-=k; return p.y; }
function step(n:i32):i32 {
	const p:Pair={x:n,y:5};
	return subtract(p,n)+p.y;
}
class Small {
	constructor(public x:u8) {}
	bump(k:u8):u8 { this.x+=k; return this.x; }
}
function wrap(n:u8):u8 {
	const s=new Small(n);
	const value=s.bump(2);
	return value+s.x;
}
console.log(wrapper(3),step(2),wrap(255));
`;

test('small numeric updates write through local aliases after argument evaluation', t => {
	const code = inspect(updates);
	for (const name of ['run','child','step','wrap']) {
		for (const op of [OP.CALL, OP.STRUCT_NEW, OP.FIELD_GET, OP.FIELD_SET])
			assert.ok(!code.get(name).includes(op), name+' opcode '+op);
	}
	assert.ok(code.get('forwarded').includes(OP.FIELD_SET));
	assert.equal(code.get('observed').filter(op => op === OP.FIELD_SET).length, 2);
	assert.ok(code.get('keep').includes(OP.CALL));
	assert.equal(code.get('shared').filter(op => op === OP.CALL).length, 3);
	return compareTyped(t, updates, ['19 19','24 8 13','12 6 2'], () => {});
});

const numericBranch = `
class Point {
	constructor(public x:i32, public y:i32) {}
	select(k:i32):i32 {
		if (k) return this.x + this.y;
		else return this.y - this.x;
	}
}
function choose(n:i32):i32 {
	const p = new Point(1,4);
	return p.select(0) + p.select(n);
}
console.log(choose(0), choose(2), choose(-1));
`;

test('shared field methods convert numeric branch conditions before jumping', t => {
	const code = inspect(numericBranch);
	assert.ok([...code.keys()].some(name => name.startsWith('__fields_select_')));
	return compareTyped(t, numericBranch, ['6 8 8'], () => {});
});

const terminalBranches = `
function clamp(x:i32,lo:i32,hi:i32):i32 {
	if(x<lo) {return lo;}
	else if(x>hi) {return hi;}
	else {return x;}
}
function run(a:i32,b:i32,c:i32):i32 {
	return clamp(a,2,8)+clamp(b,2,8)+clamp(c,2,8);
}
function split(x:i32,y:i32,flag:boolean):i32 {
	let z:i32;
	if(flag) z=x+1; else z=y-1;
	return z*2;
}
console.log(run(1,5,10),run(9,0,6),split(3,8,true),split(3,9,false));
`;
test('terminal if/else arms share a typed native callee with exact branch costs', t =>
	compareTyped(t, terminalBranches, ['15 16 8 16'], ir => {
		const bodies = ir.matchAll(/define internal fastcc i32 @uvm_aot_scalar_kernel_(\d+)\(i32 %arg0, i32 %arg1, i32 %arg2, ptr %pending\) \{[\s\S]*?\n\}/g);
		const body = [...bodies].find(([code]) => code.match(/ret i32/g)?.length === 3);
		assert.ok(body, 'shared unboxed clamp');
		assert.match(ir, /call (?:fastcc )?i32 @uvm_aot_scalar_kernel_\d+\(i32 [^,]+, i32 [^,]+, i1 [^,]+, ptr %pending\)/);
		assert.ok(ir.split('call fastcc i32 @uvm_aot_scalar_kernel_' + body[1] + '(').length >= 4);
	}));

const cells = `
function repeat(k:i32, cb:(n:i32)=>i32, x:i32):i32{return k*cb(x)+cb(x+1);}
function outer(n:i32):i32 {
 const factor:i32=3;
 let total:i32=n;
 const result=repeat(2,(v:i32):i32=>{total+=factor*v; return total;},total++);
 console.log(total);
 return result;
}
console.log(outer(4));
`;
test('inline arrows pass live captures without building closure objects', t => {
	const code = inspect(cells);
	assert.ok(code.get('outer').includes(OP.CELL));
	assert.ok(!code.get('outer').includes(OP.CLOSURE));
	assert.equal(code.get('repeat').filter(op => op===OP.CALL).length, 2);
	return compareTyped(t, cells, ['32', '66'], () => {});
});

const escaped = `
function apply(cb:(x:i32)=>i32, arg:i32):i32 {return cb(arg);}
function escape(fn:(x:i32)=>i32): (x:i32)=>i32 { return fn; }
function switcher(cb:(x:i32)=>i32, arg:i32):i32 {return cb(arg);}
function a(n:i32):i32 {return n+1;}
function b(n:i32):i32 {return n*2;}
function test(n:i32):i32 {
	const y = switcher(a,n) + switcher(b,n);
	const z = escape(b);
	return y+z(n)+apply((n:i32):i32=>{const x={v:n};return x.v+1;},n);
}
console.log(test(4));
`;
test('opaque callback identity and multiple targets keep the general invocation path', t => {
	const code = inspect(escaped);
	assert.ok(code.get('test').includes(OP.INVOKE));
	assert.ok(code.get('switcher').includes(OP.INVOKE));
	return compareTyped(t, escaped, ['26'], () => {});
});

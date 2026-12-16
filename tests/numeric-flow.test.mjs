// SilicTS source range proof mutations (§12). Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import ts from 'typescript';
import { check, checkFiles } from './helpers/numeric-machine.mjs';

function warnings(text) {
	const result = check(text);
	assert.deepEqual(result.codes, [], text);
	return result.diagnostics.map(d => [d.code, text.slice(d.start, d.start + d.length)]);
}

test('bounds, signedness, captures and writes are part of the proof', () => {
	const guarded = 'function f(x:i32){if(x>=0&&x<=255){const n:u8=x;}}';
	assert.deepEqual(warnings(guarded), []);
	assert.deepEqual(warnings(guarded.replace('&&', '||')), [[98120, 'x<=255'], [98101, 'x']]);
	assert.deepEqual(warnings(guarded.replace('x<=255', 'Math.abs(x)<=100')), []);
	for (const change of [
		guarded.replace('255', '256'), guarded.replace('x>=0&&', ''),
		guarded.replace('const n', 'x=256;const n'), guarded.replace('const n', '({x}={x:256});const n'),
		guarded.replace('const n', 'const mutate=()=>x++;const n'),
		guarded.replace('x<=255', 'x+1<=255'), guarded.replace('x>=0&&x<=255', 'Math.abs(x)<=100').replace('n:u8', 'n:i8'),
	]) assert.deepEqual(warnings(change), [[98101, 'x']], change);
	const early = 'function f(x:i32){if(x<0||x>=256)return;const n:u8=x;}';
	assert.deepEqual(warnings(early), []);
	assert.deepEqual(warnings(early.replace('>=', '>')), [[98101, 'x']]);
	assert.deepEqual(warnings('function f(x:u32){const n:u8=x%10;}'), []);
	assert.deepEqual(warnings('function f(x:i32){const n:u8=x%10;}'), [[98101, 'x%10']]);
	assert.deepEqual(warnings('function f(x:u8){const n:u8=x<<32;}'), [[98101, 'x<<32'], [98116, '32']]);
	assert.deepEqual(warnings('function f(x:i32){if(x>=0&&x<=255){const v=x;const use=()=>{const n:u8=v;};}}'), []);
});

test('a property guard cannot survive an accessor, alias, callback or asynchronous interruption', () => {
	const source = `
		interface Box {readonly level:i32}
		declare function mutate():void;
		async function f(p:{inner:Box},other:Box,alias:{level:i32},obj:{toString():string},promise:Promise<void>){
			if(p.inner.level>=0&&p.inner.level<=255){/*guard*/const n:u8=p.inner.level;}
		}`;
	const hit = [[98101, 'p.inner.level']];
	assert.deepEqual(warnings(source), []);
	for (const mutation of ['p.inner=other;', 'alias.level=256;', 'mutate();', 'await promise;',
		'const s=""+obj;', 'const t=`${obj}`;', 'const a=new Array<i32>();'])
		assert.deepEqual(warnings(source.replace('/*guard*/', mutation)), hit, mutation);
	assert.deepEqual(warnings(source+'class Adapter {get level():i32{return 400;}}'), hit);
	const files = { 'main.ts': "import './adapter';"+source, 'adapter.d.ts': 'export class Adapter {get level():i32;}' };
	assert.deepEqual(checkFiles('main.ts', files).diagnostics.map(d => d.code), [98101]);
});

test('integer array stores kill length facts and custom iterator steps can invalidate all fields', () => {
	const grow = 'function f(list:i32[],p:{x:i32}){if(list.length<=255&&p.x>=0&&p.x<=255){/*insert*/const n:u8=list.length;const m:u8=p.x;}}';
	assert.deepEqual(warnings(grow), []);
	assert.deepEqual(warnings(grow.replace('/*insert*/', 'list[list.length]=1;')), [[98101, 'list.length']]);
	const iterate = 'function f(list:i32[],p:{level:i32}){if(p.level>=0&&p.level<=255){for(const x of list){const n:u8=p.level;}}}';
	assert.deepEqual(warnings(iterate), []);
	assert.deepEqual(warnings(iterate.replace('i32[]', 'Iterable<i32>')), [[98101, 'p.level']]);
});

test('catch and finally retain untouched locals only, including abrupt exits from try', () => {
	const local = 'function f(x:i32){if(x>=0&&x<=255){try{throw 0;}catch{const n:u8=x;}finally{const m:u8=x;}}}';
	assert.deepEqual(warnings(local), []);
	assert.deepEqual(warnings(local.replace('throw', 'x=400;throw')), [[98101, 'x'], [98101, 'x']]);
	assert.deepEqual(warnings(local.replace('catch{', 'catch{x=400;')), [[98101, 'x'], [98101, 'x']]);
	const loop = 'function f(x:i32){if(x>=0&&x<=255){while(true){try{WRITE EXIT;}finally{const n:u8=x;}}}}';
	for (const exit of ['return', 'throw 0', 'break', 'continue']) {
		assert.deepEqual(warnings(loop.replace('WRITE', '').replace('EXIT', exit)), []);
		for (const write of ['x=400;', '({x}={x:400});', 'x++;'])
			assert.deepEqual(warnings(loop.replace('WRITE', write).replace('EXIT', exit)), [[98101, 'x']], write+exit);
	}
});

test('literal unions retain exact source bounds, including 64-bit literals', () => {
	assert.deepEqual(warnings('type Flags=1|2|4; function f(x:Flags,y:7){const a:u8=x;const b:u8=y;}'), []);
	assert.deepEqual(warnings('type Flags=1|256; function f(x:Flags){const a:u8=x;}'), [[98101, 'x']]);
	assert.deepEqual(warnings('function f(x:9007199254740993){const a:f64=x;}'), [[98108, 'x']]);
	assert.deepEqual(warnings('function f(x:9007199254740992){const a:f64=x;}'), []);
	for (const test of ['u8.tryFrom(x)!==undefined', 'undefined!==u8.tryFrom(x)'])
		assert.deepEqual(warnings('function f(x:f32){if('+test+'){const n:u8=x;}}'), []);
});

test('seeded small programs keep every observed value within its joined, loop and alias facts', () => {
	// Generated i32 arithmetic is deliberately bounded. Executing the same
	// source after type erasure supplies an independent integer oracle.
	let seed = 0x1eaf;
	function draw(bound) {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
		return (seed >>> 12) % bound;
	}
	let source = '', runs = '';
	for (let i=0;i<24;i++) {
		const initial = draw(49)-24, a = draw(29)+1, b = draw(31)+1;
		const start = draw(7)-3, limit = draw(36)+6, step = 1+draw(3);
		const changed = 256+draw(512), skip = start+draw(5);
		source += `
			function f${i}(take:boolean,p:{v:i32},alias:{v:i32}) {
				let x:i32=${initial};
				if(take)x+=${a};else x-=${b};
				const seen${i}a=x;
				for(let i=${start};i<${limit};i+=${step}){
					const seen${i}b=i;
					if(i===${skip})continue;
					if(take)x+=${b};else x-=${a};
					const seen${i}c=x;
				}
				const seen${i}d=x;
				if(p.v>=0&&p.v<=255){
					const seen${i}e=p.v;
					alias.v=${changed};
					const seen${i}f=p.v;
				}
			}`;
		runs += `{const p={v:${draw(256)}};f${i}(true,p,p);f${i}(false,{v:0},{v:0});}\n`;
	}
	const result = check(source);
	assert.deepEqual(result.codes, []);
	const observed = new Map();
	function collect(node) {
		if (ts.isVariableDeclaration(node) && node.name.text.startsWith('seen')) {
			const fact = result.facts.get(node.initializer);
			assert.ok(fact, node.getText());
			observed.set(node.name.text, fact);
		}
		ts.forEachChild(node, collect);
	}
	collect(result.source);
	assert.equal(observed.size, 24*6);
	const instrumented = source.replace(/const (seen\w+)=(\w+(?:\.v)?);/g, 'sample("$1",$2);');
	const js = ts.transpile(instrumented+runs, { target: ts.ScriptTarget.ESNext });
	const visited = new Set();
	vm.runInNewContext(js, {
		sample(id, n) {
			const fact = observed.get(id);
			const value = BigInt(n);
			assert.ok(fact.lo<=value && value<=fact.hi, `${id} = ${n} outside ${fact.lo}..${fact.hi}`);
			assert.equal(value % fact.factor, 0n, id);
			visited.add(id);
		}
	});
	assert.equal(visited.size, observed.size);
});

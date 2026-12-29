// SilicTS single-use string joins and numeric formatting. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { compareAll } from './compare-programs.mjs';
import { instructionOffset } from './package-sections.mjs';
import { compareTyped } from './typed-executors.mjs';

const fixture = `
	function build(count:int, n:u64){
		let s='seven!!';
		let saved='';
		for(let i=0;i<count;++i) {
			if (i===2) saved=s;
			s+='🎵';
			s+=i;
		}
		console.log(saved,s,s.length);
		return n+'='+s+n;
	}
	function mutate(flag:boolean){
		let s='long-prefix';
		try {
			if(flag) throw new Error('first');
			s+=(s='replacement');
		} catch(e) { s+=e.message; }
		return s;
	}
	console.log(build(4,u64('18446744073709551615')));
	console.log(mutate(false),mutate(true));
`;

test('builders publish directly into their owner and preserve side effects, branches and saved aliases', async t => {
	const { binary, sourceMap } = compileSourceArtifact(fixture,{fileName:'joins.ts'});
	const { id } = sourceMap.functions.find(f=>f.name==='build');
	const start = instructionOffset(binary,id);
	const body = Array.from({length:binary.readUInt32LE(start-4)},(_,i)=>{
		const p=start+8*i;
		return [binary[p],binary[p+1],binary.readUInt16LE(p+2)];
	});
	assert.equal(body.filter(([op,dst,left])=>op===OP.ADD && dst===left).length,2);
	const saved='seven!!🎵0🎵1', s=saved+'🎵2🎵3', n='18446744073709551615';
	await compareTyped(t,fixture,[saved+' '+s+' '+s.length,n+'='+s+n,'long-prefixreplacement long-prefixfirst'], ir=>{
		assert.match(ir,/call i32 @uvm_str_add\([^)]+i32 57\)/);
		assert.match(ir,/call i32 @uvm_str_add\([^)]+i32 58\)/);
	});
});

test('float joins preserve the source precision and share the native append path', async t => {
	const source = `
		function label(a:f32, b:f64) {
			let text='µ=';
			text+=a;
			console.log(text, a+'!', 'x='+b, b+'é');
		}
		label(f32(0.5), f64(-2.25));
		label(f32(-0.015625), f64(0.015625));
		label(f32(0.1), f64(0.1));
		label(f32(16777216), f64(1e25));
		label(-f32(0), -f64(0));
		label(f32(0)/0, f64(0)/0);
		label(f32(1)/0, -f64(1)/0);
		label(f32(1000000.5), f64(1e-7));
	`;
	const expected=[
		'µ=0.5 0.5! x=-2.25 -2.25é',
		'µ=-0.015625 -0.015625! x=0.015625 0.015625é',
		'µ=0.1 0.1! x=0.1 0.1é',
		'µ=16777216 16777216! x=1e+25 1e+25é',
		'µ=0 0! x=0 0é',
		'µ=NaN NaN! x=NaN NaNé',
		'µ=Infinity Infinity! x=-Infinity -Infinityé',
		'µ=1000000.5 1000000.5! x=1e-7 1e-7é',
	];
	const previous=process.env.SILICTS_REGISTER_ALLOCATION;
	try {
		process.env.SILICTS_REGISTER_ALLOCATION='1';
		await compareTyped(t,source,expected,ir=>{
			assert.match(ir,/call i32 @uvm_str_add\([^)]+i32 74\)/);
			assert.match(ir,/call i32 @uvm_str_add\([^)]+i32 2\)/);
		});
		process.env.SILICTS_REGISTER_ALLOCATION='0';
		await compareTyped(t,source,expected,ir=>{
			assert.match(ir,/call i32 @uvm_aot_text\(/);
		});
	} finally {
		if (previous===undefined) delete process.env.SILICTS_REGISTER_ALLOCATION;
		else process.env.SILICTS_REGISTER_ALLOCATION=previous;
	}
});

// Each call hands the type of the text on one proof round later.
const steps = 'let steps: i32 = 0; function step(): void { for (let i: i32 = 0; i < 3; i++) steps++; }';
const plain = 'function plain(a: string, n: i32): string { step(); return a + n; }';
const chains = [
	['a function with a captured text', `${steps} ${plain}
		function outer(k: i32): string { let text = 'x'; function say(n: i32): string { step(); text += '-'; return text + n; } return say(k); }
		console.log(plain(outer(1), 2), steps);`, 'x-12 6'],
	['an arrow function', `${steps} ${plain}
		function outer(k: i32): string { let text = 'x'; const say = (n: i32): string => { step(); text += '-'; return text + n; }; return say(k); }
		console.log(plain(outer(1), 2), steps);`, 'x-12 6'],
	['a nested function', `${steps} ${plain}
		function outer(k: i32): string { function say(n: i32): string { step(); return 'x' + n; } return say(k); }
		console.log(plain(outer(1), 2), steps);`, 'x12 6'],
	['functions of a module', `${steps} ${plain} function say(n: i32): string { step(); return 'x' + n; } function outer(k: i32): string { step(); return say(k); }
		console.log(plain(outer(1), 2), steps);`, 'x12 9'],
	['a captured variable and a template', `${steps} ${plain}
		function say(n: f64): string { step(); let t = \`<\${n}\`; const add = (m: f64): void => { step(); t += m; }; add(n); return t; }
		function outer(k: f64): string { step(); return say(k / 2) + '>'; }
		console.log(plain(outer(1), 2), plain(outer(5), 4), steps);`, '<0.50.5>2 <2.52.5>4 24'],
];

test('a join leaves the conversion of a number to TEXT if another function would know the type of the text too late', async t => {
	for (const expandCalls of [true, false]) for (const [title, source] of chains)
		assert.doesNotThrow(() => compileSourceArtifact(source, { fileName: 'fixture.ts', expandCalls }), title);
	await compareAll(t, chains);
	// The joins whose text stays in its function convert the number themselves.
	const { binary, sourceMap } = compileSourceArtifact(`${chains[3][1]} function show(n: i32): void { step(); console.log('n=' + n); } show(4); show(5);`, { fileName: 'joins.ts', expandCalls: false });
	const conversions = name => {
		const start = instructionOffset(binary, sourceMap.functions.find(fn => fn.name === name).id);
		return Array.from({ length: binary.readUInt32LE(start - 4) }, (_, i) => binary[start + 8 * i]).filter(op => op === OP.TEXT).length;
	};
	assert.deepEqual(['say', 'plain', 'show'].map(conversions), [1, 0, 0]);
});

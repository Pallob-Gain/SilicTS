// SilicTS single-use string joins and numeric formatting. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP } from '../compiler/opcodes.mjs';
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

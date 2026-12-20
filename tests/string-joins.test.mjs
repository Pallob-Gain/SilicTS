// SilicTS single-use string joins and exact integer formatting. Project license not selected.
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

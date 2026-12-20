// SilicTS machine numeric table lowering. Project license not selected.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { COLLECTION as C } from '../compiler/collections.mjs';
import { previewSdk } from '../tools/numeric-codemod.mjs';
import { instructionOffset } from './package-sections.mjs';

test('UVM40 keeps Map/Set literals, keys and private cursor projections native', t => {
	const sdkDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'silicts-n1-tables-'));
	t.after(() => fs.rmSync(sdkDirectory, { recursive: true, force: true }));
	for (const [file, source] of previewSdk().files) {
		const dest = path.join(sdkDirectory, file);
		fs.mkdirSync(path.dirname(dest), { recursive: true });
		fs.writeFileSync(dest, source);
	}
	const options = { fileName: 'main.ts', numerics: 'machine', sdkDirectory, packageVersion: 40, target: 'desktop' };
	const { binary, sourceMap } = compileSourceArtifact(`
		function scan() {
			const m = new Map<u8,i32>([[257,3],[1,8]]);
			const s = new Set<u8>([258,3,2]);
			let sum:i32 = 0;
			for (const [k,v] of m) sum += k+v;
			for (const k of s) sum += k;
			return sum;
		}
		function copies() {
			const keys:u8[] = [258,3];
			const s = new Set<u8>(keys);
			keys[0] = 1;
			return s.has(2);
		}
		function visible() {
			const m = new Map<u8,i32>();
			m.set(1,2);
			const item = m.entries().next();
			console.log(item.done, item.value);
		}
		function escaped() {
			const m = new Map<u8,i32>();
			m.set(1,2);
			return m.entries().next();
		}
		function stable() {
			const m = new Map<u8,u64>();
			const alias = m;
			alias.set(257,9007199254740993);
			let sum:u64 = 0;
			for (let i:i32 = 0; i < 4; i++) sum += m.get(1) ?? 0;
			return sum;
		}
		function changing() {
			const m = new Map<u8,u64>();
			const alias = m;
			alias.set(257,9007199254740993);
			let sum:u64 = 0;
			for (let i:i32 = 0; i < 4; i++) {
				sum += m.get(1) ?? 0;
				alias.set(257,i);
			}
			return sum;
		}
		visible();
		console.log(escaped());
		console.log(scan(), copies(), stable(), changing());
	`, options);
	const step = 'const m=new Map<i32,u64>([[1,3]]);const it=m.entries();const item=it.next();';
	const unpack = 'const [key,v]=item.value; console.log(key,v);';
	assert.doesNotThrow(() => compileSourceArtifact(step+'if(!item.done){'+unpack+'}', options));
	assert.throws(() => compileSourceArtifact(step+unpack, options), /undefined|iterator/);
	assert.throws(() => compileSourceArtifact(step+'if(item.done){'+unpack+'}', options), /undefined|iterator/);
	function instructions(name) {
		const { id } = sourceMap.functions.find(fn => fn.name === name);
		const base = instructionOffset(binary, id);
		return Array.from({ length: binary.readUInt32LE(base - 4) }, (_, pc) => {
			const p = base + pc * 8;
			return { op: binary[p], selector: binary.readUInt16LE(p + 2), target: binary.readUInt32LE(p + 4) };
		});
	}
	const selectors = name => instructions(name).filter(i => i.op === OP.VALUE_OP).map(i => i.selector);
	assert.deepEqual(selectors('scan'), [
		C.MAP_NEW, C.MAP_SET, C.MAP_SET, C.SET_NEW, C.SET_ADD, C.SET_ADD, C.SET_ADD,
		C.ITERATOR, C.CURSOR_KEY, C.CURSOR_DONE, C.CURSOR_VALUE, C.ITERATOR, C.CURSOR_NEXT, C.CURSOR_DONE,
	]);
	assert.ok(!instructions('scan').some(i => i.op === OP.CALL));
	// Reading only .done and .value can use the private cursor. An
	// escaping result still needs its own object and a stable entry.
	assert.deepEqual(selectors('visible').slice(-3), [C.ITERATOR, C.CURSOR_NEXT, C.CURSOR_DONE]);
	assert.ok(selectors('escaped').includes(C.NEXT), 'observable iterator result must survive');
	assert.ok(instructions('copies').some(i => i.op === OP.CALL));
	assert.ok(selectors('__construct_set').includes(C.CURSOR_NEXT));
	// A read-once fast path branches past the lookup but stays inside the loop.
	// An aliased writer makes that branch unsound.
	function skipsRead(name) {
		const code = instructions(name);
		const get = code.findIndex(i => i.op === OP.VALUE_OP && i.selector === C.MAP_GET);
		assert.ok(get >= 0);
		const exit = code.findLastIndex(i => i.op === OP.JUMP && i.target < get);
		return code.slice(0, get).some(i => i.op === OP.JUMP_FALSE && i.target > get && i.target <= exit);
	}
	assert.equal(skipsRead('stable'), true);
	assert.equal(skipsRead('changing'), false);
	for (const source of [
		'const keys:i32[] = [258,3]; new Set<u8>(keys);',
		'const rows:[i32,i32][] = [[257,3]]; new Map<u8,i32>(rows);',
	]) assert.throws(() => compileSourceArtifact(source, options),
		/iterable element: (?:element: )?native numeric kinds are disjoint: i32 cannot become u8/);
});

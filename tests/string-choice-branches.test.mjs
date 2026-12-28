// SilicTS compiler-only text decisions. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, unlinkSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { MACHINE_OP } from '../compiler/numeric-bytecode.mjs';
import { OP } from '../compiler/bytecode.mjs';
import { instructionOffset } from './package-sections.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
import { root, runtime } from './thread-fixtures.mjs';

const compile = (source, expandCalls) => compileSourceArtifact(source, { fileName:'main.ts', target:'desktop', expandCalls });

/** Run the program with and without its calls. The result reads the code with calls. */
function check(source, expected) {
	execute(compile(source, true).binary, expected);
	const { binary, sourceMap } = compile(source, false);
	execute(binary, expected);
	function ops(name, project = offset => binary[offset]) {
		const { id } = sourceMap.functions.find(fn => fn.name === name);
		const first = instructionOffset(binary, id);
		return Array.from({ length: binary.readUInt32LE(first - 4) }, (_, pc) => project(first + pc * 8));
	}
	return { binary, ops };
}

function execute(binary, expected) {
	mkdirSync(join(root, 'out'), { recursive: true });
	const dir = mkdtempSync(join(root, 'out', 'switch-choice-')), file = join(dir, 'main.uvm');
	writeFileSync(file, binary);
	try {
		const run = spawnSync(runtime, [file], { cwd: root, windowsHide: true, encoding: 'latin1', input: 'quit\n', timeout: 10000 });
		assert.ifError(run.error);
		assert.equal(run.status, 0, run.stderr || run.stdout);
		const result = decodeOutput(run.stdout)[0];
		assert.equal(result.faulted, false, JSON.stringify(result));
		assert.deepEqual(result.logs, expected);
	} finally {
		unlinkSync(file);
		rmdirSync(dir);
	}
}

test('inline string choices branch at their leaves, including default fallthrough and unmatched exits', () => {
	const { binary, ops } = check(`
		let calls = 0;
		function mark(i:i32) { calls++; return i===0; }
		function pick(i:i32) {
			let total=0;
			sw:switch ((mark(i) ? 'sw_inline_'+'a' : (mark(i-1) ? 'sw_inline_c' : 'sw_inline_unknown'))) {
				case 'sw_inline_a': total+=1;
				case 'sw_inline_b': total+=2; break sw;
				default: total+=4;
				case 'sw_inline_'+'c': total+=8;
			}
			return total;
		}
		function route(i:i32) {
			const key:string=(mark(i) ? 'sw_local_a' : 'sw_local_b');
			switch(key) { case 'sw_local_a': return 10; case 'sw_local_b': return 20; }
			return 0;
		}
		function unmatched(i:i32) {
			let out=0;
			switch (mark(i) ? 'sw_nomatch_a' : 'sw_nomatch_other') {
				case 'sw_nomatch_a': out++; break;
				case 'sw_nomatch_'+'c': out+=2;
			}
			return out;
		}
		console.log(pick(0),pick(1),pick(2),route(0),route(1),unmatched(0),unmatched(1),calls);`,
	['3 8 12 10 20 1 0 9']);
	assert.equal(binary.includes('sw_'), false, 'no case text, join fragments or selector table');
	for (const name of ['pick', 'unmatched']) {
		assert.ok(!ops(name).some(op => op === OP.EQ || op === OP.VALUE_OP));
		// The i32 counter updates and mark(i-1) are machine arithmetic.
		// Require exactly those operations and no numeric selector comparisons.
		const selectors = ops(name, at => binary[at] === OP.PRIMITIVE ? binary[at + 5] : undefined);
		assert.deepEqual(selectors.filter(op => op !== undefined), name === 'pick'
			? [MACHINE_OP.SUB, ...Array(4).fill(MACHINE_OP.ADD)] : [MACHINE_OP.ADD, MACHINE_OP.ADD]);
	}
	assert.ok(ops('route').filter(op => op === OP.JUMP_FALSE).length <= 2, 'exhaustive ordinals need no miss comparison');
});

test('exhaustive ordinals still honor a missing label in one switch and fold literal table keys', () => {
	const { binary, ops } = check(`
		function partial(left:boolean) {
			const key:string=left?'pair_absent_a':'pair_absent_b';
			let total=0;
			switch (key) {
				case 'pair_absent_a': total=1; break;
				case 'pair_absent_extra': total=2; break;
				default: total=3;
			}
			switch (key) {
				case 'pair_absent_b': total+=10; break;
				case 'pair_absent_extra': total+=20; break;
			}
			return total;
		}
		function lookup(text:string) {
			switch (text) {
				case 'device_'+'red': return 1;
				case 'device_'+'green': return 2;
				case 'device_'+'blue': return 3;
				case 'device_'+'off': return 4;
			}
			return 0;
		}
		console.log(partial(true),partial(false),lookup('device_red'),lookup('device_blue'),lookup('device_xyz'));`,
	['1 13 1 3 0']);
	assert.equal(binary.includes('pair_absent_'), false);
	assert.ok(!ops('lookup').some(op => op === OP.ADD || op === OP.EQ));
});

test('conditional switches retain case effects and switch-scope captures', () => {
	check(`
		let calls=0;
		function suffix(){ calls++; return "b"; }
		function side(first:boolean){
			switch(first?"mode_a":"mode_b"){
				case "mode_a": return 7;
				case "mode_"+suffix(): return 9;
			}
			return 0;
		}
		function scoped(first:boolean){
			switch(first?"mode_a":"mode_b"){
				case "mode_a":
					const captured=17;
					function get(){ return captured; }
					return get();
				case "mode_b": return 19;
			}
			return 0;
		}
		console.log(side(true),calls,side(false),calls,scoped(true),scoped(false));`,
	['7 0 9 1 17 19']);
});

test('switch concatenation cannot pair invalid UTF-16 string operands', () => {
	assert.throws(() => compile(String.raw`
		function invalid(first:boolean){
			switch(first?"a":"b"){
				case "a": return 1;
				case "\ud800"+"\udc00": return 2;
			}
			return 0;
		}
		console.log(invalid(false));`), /unpaired UTF-16/);
});

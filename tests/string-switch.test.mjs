// SilicTS literal string switch conformance. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, unlinkSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP } from '../compiler/bytecode.mjs';
import { compareTyped } from './typed-executors.mjs';
import { firmwareFeatures, firmwareComponents } from '../tools/firmware-features.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
import { root, runtime } from './thread-fixtures.mjs';
import { instructionOffset } from './package-sections.mjs';

function check(source, fast, logs) {
	const { binary, sourceMap } = compileSourceArtifact(source, { fileName: 'main.ts', target: 'desktop' });
	const selectors = [];
	for (const { id } of sourceMap.functions) {
		const first = instructionOffset(binary, id);
		for (let pc = 0; pc < binary.readUInt32LE(first - 4); pc++) {
			const pos = first + pc * 8;
			if (binary[pos] === OP.VALUE_OP && binary.readUInt16LE(pos + 2) === 211) selectors.push(pos);
		}
	}
	assert.equal(selectors.length, fast ? 1 : 0);
	for (const pos of selectors) {
		assert.notEqual(binary[pos + 8], OP.UNBOX, 'the selector produces an exact u8 ordinal');
	}
	mkdirSync(join(root, 'out'), { recursive: true });
	const directory = mkdtempSync(join(root, 'out', 'switch-')), file = join(directory, 'main.uvm');
	writeFileSync(file, binary);
	try {
		const run = spawnSync(runtime, [file], { cwd: root, windowsHide: true, encoding: 'latin1', input: 'quit\n', timeout: 10000 });
		assert.equal(run.status, 0, run.stderr || run.stdout);
		const result = decodeOutput(run.stdout)[0];
		assert.equal(result.faulted, false, JSON.stringify(result));
		assert.deepEqual(result.logs, logs);
		return { binary, selectors };
	} finally {
		unlinkSync(file);
		rmdirSync(directory);
	}
}

const source = [
	'let calls=0;',
	'function once(s:string|i32) { calls++; return s; }',
	'function run(s:string|i32) {',
	'  let out="";',
	'  outer:switch(once(s)){',
	'    case "alpha": out+="a";',
	'    case "beta": out+="b"; break outer;',
	'    default: out+="d";',
	'    case "delta": out+="x"; break;',
	'    case "epsilon": return "e";',
	'    case "zeta": out+="z"; break;',
	'    case "gamma": out+="g"; break;',
	'  }',
	'  return out;',
	'}',
	'console.log(run("alpha"),run("beta"),run("delta"),run("epsilon"),run("zeta"),run("gamma"));',
	'console.log(run("apple"),run(""),run(0),calls);',
].join('\n');

test('literal string switch evaluates once and preserves source-order fallthrough and labels', () => {
	const expected = ['ab b x e z g', 'dx dx dx 9'];
	check(source, true, expected);
	assert.throws(() => compileSourceArtifact(source, { packageVersion: 37 }), /Package version must be/);
});

test('literal string selector compares UTF-8, NUL, and empty keys exactly', () => {
	check('function choose(x:string){ switch(x){' +
		'case "":return 1; case "a\\0":return 2; case "\\u00e9":return 3; case "b":return 4;' +
		'} return -1;} console.log(choose(""),choose("a\\0"),choose("\\u00e9"),choose("b"),choose("ab"));',
	true, ['1 2 3 4 -1']);
});

test('cached UTF-8 fingerprints select cases without a unique byte and reject nonmembers', () => {
	check([
		'function code(s:string){switch(s){case "aa":return 1;case "ab":return 2;case "ba":return 3;case "bb":return 4;}return 0;}',
		'console.log(code("aa"),code("ab"),code("ba"),code("bb"),code("ac"),code("ca"),code(""));',
		'function join(a:string,b:string){return a+b;} console.log(code(join("b","a")),code(join("c","a")));',
	].join('\n'), true, ['1 2 3 4 0 0 0','3 0']);
});

test('duplicates, mixed keys, and effectful test expressions keep ordered comparisons', () => {
	check([
		'let count=0; function test(){ count++;return "b"; }',
		'function duplicate(s:string){switch(s){case "a":return 1;case "b":return 2;case "a":return 3;case "c":return 4;case "d":return 5;}return 0;}',
		'function mixed(s:string|i32){switch(s){case "1":return 1;case 1:return 2;case "c":return 3;case "d":return 4;case "e":return 5;}return 0;}',
		'function dynamic(s:string){switch(s){case "a":return 1;case test():return 2;case "c":return 3;case "d":return 4;case "e":return 5;}return 0;}',
		'console.log(duplicate("a"), mixed("1"), mixed(1), dynamic("a"), dynamic("b"), count);',
	].join('\n'), false, ['1 1 2 1 2 1']);
});

test('loop dispatch caches only an outer immutable local and resets on re-entry', () => {
	const body = 'case "a":n+=1;break;case "b":n+=2;break;case "c":n+=3;break;case "d":n+=4;break;default:n+=5;';
	check(`function count(names:string[]) {
		let n=0;
		for(let j=0;j<names.length;j++) {
			const name=names[j];
			for(let i=0;i<4;i++){ if(i===0) continue; switch(name){${body}} }
		}
		return n;
	} console.log(count(["a","b","z","c"]));`, true, ['33']);
	check(`function count() {
		let n=0, name='a';
		for(let i=0;i<4;i++){ switch(name){${body}} name='b'; }
		return n;
	} console.log(count());`, true, ['7']);
	check(`function count(first:string) {
		let n=0;
		for(let i=0;i<4;i++){ const name=i===0?first:'c'; switch(name){${body}} }
		return n;
	} console.log(count("d"));`, true, ['13']);
});

test('private conditional strings become ordinals at declaration, preserving fallthrough and unmatched defaults', async t => {
	const source = `
		const enum Code { A='S5_absent_A', B='S5_absent_B', C='S5_absent_C', D='S5_absent_D' }
		let calls=0;
		function mark(i:i32){ calls++; return i===0; }
		function pick(i:i32){
			const key:string = mark(i) ? Code.A : (mark(i-1) ? Code['C'] : 'S5_absent_miss');
			if(i===3) return calls;
			let n = 100*calls;
			switch(key){
				case Code.A: n+=1;
				case Code.B: n+=2; break;
				default: n+=4;
				case Code.C: n+=8; break;
				case Code.D: n+=16;
			}
			switch(key){
				case Code.A: n++; break;
				case Code.B: n+=2; break;
				case Code.C: n+=3; break;
				case Code.D: n+=4; break;
			}
			return n;
		}
		console.log(pick(0),pick(1),pick(2),pick(3));`;
	const expected = ['104 311 512 7'];
	const { binary } = check(source, false, expected);
	await compareTyped(t, source, expected, ir => assert.ok(!ir.includes('S5_absent_')));
	assert.equal(binary.includes('S5_absent_'), false, 'neither the selected text nor the case keys should survive');
});

test('private choices share an ordinal across reordered, missing and fallthrough labels', () => {
	const source = `
		function route(n:i32) {
			const key:string = n===1?'ord_one':n===2?'ord_two':n===3?'ord_three':'ord_neither';
			let total=0;
			switch(key) {
				case 'ord_one': total+=1;
				case 'ord_three': total+=3; break;
				default: total+=8; break;
				case 'ord_four': total+=4;
				case 'ord_five': total+=5;
			}
			switch(key) {
				case 'ord_two': total+=20; break;
				case 'ord_one': total+=10; break;
				case 'ord_five': total+=50;
				case 'ord_four': total+=40;
			}
			return total;
		}
		console.log(route(1),route(2),route(3),route(4));`;
	const { binary } = check(source, false, ['14 28 3 8']);
	assert.equal(binary.includes('ord_'), false);
});

test('enum labels select one string table', () => {
	const program = `enum Code { A='red', B='green', C='blue', D='white' }
		function color(key:string){
			switch(key){case Code.A:return 1;case Code['B']:return 2;case Code.C:return 3;case Code.D:return 4;}
			return -1;
		}
		console.log(color('green'),color('blue'),color('missing'));`;
	check('const ' + program, true, ['2 3 -1']);
	check(program, true, ['2 3 -1']);
	// The object of the enum does not change its members.
	check(program + " console.log(Object.keys(Code).join());", true, ['2 3 -1','A,B,C,D']);
});

test('escaping and mutable conditional strings keep their observable values', () => {
	const body = 'case "a":return 1;case "b":return 2;case "c":return 3;case "d":return 4;default:return 5;';
	check(`function pick(i:i32){
		const key:string=i===0?"a":"b"; const box={key};
		console.log(box.key);
		switch(key){${body}}
	} console.log(pick(0),pick(1));`, true, ['a','b','1 2']);
	check(`function pick(i:i32){
		let key:string=i===0?"a":"b"; if(i===1)key="d";
		switch(key){${body}}
	} console.log(pick(0),pick(1));`, true, ['1 4']);
});

test('loop selector cache admits unmodified parameters and rejects writes', () => {
	const body = 'case "a":n+=1;break;case "b":n+=2;break;case "c":n+=3;break;case "d":n+=4;break;default:n+=5;';
	const program = change => `function count(key:string) {
		let n=0;
		for(let i=0;i<4;i++){ if(i===0)continue; switch(key){${body}} ${change} }
		return n;
	} console.log(count("a"),count("z"));`;
	const { binary, selectors } = check(program(''), true, ['3 15']);
	assert.equal(binary[selectors[0]+8], OP.MOVE, 'cache the selector result');
	assert.equal(binary[selectors[0]+16], OP.CONST, 'clear the first-read marker');
	check(program('key="b";'), true, ['5 9']);
});

test('firmware only selects the string switch extension for reachable selector 211', () => {
	const features = firmwareFeatures({ application: { display: null, touch: null } });
	assert.deepEqual(firmwareComponents(features).cargoFeatures, []);
	assert.deepEqual(firmwareComponents(features, { valueOperations: [211] }).cargoFeatures, ['string-switch']);
});

// SilicTS literal string switch conformance. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, unlinkSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP } from '../compiler/bytecode.mjs';
import { firmwareFeatures, firmwareComponents } from '../tools/firmware-features.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
import { root, runtime } from './thread-fixtures.mjs';
import { instructionOffset } from './package-sections.mjs';

function check(source, version, fast, logs) {
	const { binary, sourceMap } = compileSourceArtifact(source, { fileName: 'main.ts', target: 'desktop', packageVersion: version });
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
	} finally {
		unlinkSync(file);
		rmdirSync(directory);
	}
}

const source = [
	'let calls=0;',
	'function once(s:string|number) { calls++; return s; }',
	'function run(s:string|number) {',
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
	check(source, 38, true, expected);
	check(source, 37, false, expected);
});

test('literal string selector compares UTF-8, NUL, and empty keys exactly', () => {
	check('function choose(x:string){ switch(x){' +
		'case "":return 1; case "a\\0":return 2; case "\\u00e9":return 3; case "b":return 4;' +
		'} return -1;} console.log(choose(""),choose("a\\0"),choose("\\u00e9"),choose("b"),choose("ab"));',
	38, true, ['1 2 3 4 -1']);
});

test('cached UTF-8 fingerprints select cases without a unique byte and reject nonmembers', () => {
	check([
		'function code(s:string){switch(s){case "aa":return 1;case "ab":return 2;case "ba":return 3;case "bb":return 4;}return 0;}',
		'console.log(code("aa"),code("ab"),code("ba"),code("bb"),code("ac"),code("ca"),code(""));',
		'function join(a:string,b:string){return a+b;} console.log(code(join("b","a")),code(join("c","a")));',
	].join('\n'), 38, true, ['1 2 3 4 0 0 0','3 0']);
});

test('duplicates, mixed keys, and effectful test expressions keep ordered comparisons', () => {
	check([
		'let count=0; function test(){ count++;return "b"; }',
		'function duplicate(s:string){switch(s){case "a":return 1;case "b":return 2;case "a":return 3;case "c":return 4;case "d":return 5;}return 0;}',
		'function mixed(s:string|number){switch(s){case "1":return 1;case 1:return 2;case "c":return 3;case "d":return 4;case "e":return 5;}return 0;}',
		'function dynamic(s:string){switch(s){case "a":return 1;case test():return 2;case "c":return 3;case "d":return 4;case "e":return 5;}return 0;}',
		'console.log(duplicate("a"), mixed("1"), mixed(1), dynamic("a"), dynamic("b"), count);',
	].join('\n'), 38, false, ['1 1 2 1 2 1']);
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
	} console.log(count(["a","b","z","c"]));`, 38, true, ['33']);
	check(`function count() {
		let n=0, name='a';
		for(let i=0;i<4;i++){ switch(name){${body}} name='b'; }
		return n;
	} console.log(count());`, 38, true, ['7']);
	check(`function count(first:string) {
		let n=0;
		for(let i=0;i<4;i++){ const name=i===0?first:'c'; switch(name){${body}} }
		return n;
	} console.log(count("d"));`, 38, true, ['13']);
});

test('firmware only selects the string switch extension for reachable selector 211', () => {
	const features = firmwareFeatures({ application: { display: null, touch: null } });
	assert.deepEqual(firmwareComponents(features).cargoFeatures, []);
	assert.deepEqual(firmwareComponents(features, { valueOperations: [211] }).cargoFeatures, ['string-switch']);
});

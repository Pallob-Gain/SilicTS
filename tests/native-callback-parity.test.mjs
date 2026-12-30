// SilicTS interpreter and LLVM parity for borrowed ABI2 callbacks. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compileSource } from '../compiler/index.mjs';
import { buildAot, findClang } from '../tools/aot.mjs';
import { bindLibrary } from '../tools/libraries.mjs';
import { buildHostNatives } from '../tools/native-host.mjs';
import { decodeOutput } from '../tools/protocol.mjs';

let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }

const header = `
	#include <stdint.h>
	int32_t echoValue(int32_t value);
	int32_t twice(int32_t input, int32_t (*fn)(int32_t, void*), void* context);
	void visit(void (*fn)(int, void*), void* context);
	int32_t rawTwice(int32_t input, int32_t (*fn)(int32_t));
	void rawVisit(void (*fn)(int32_t));
`;
const implementation = `
	#include "demo.h"
	int32_t echoValue(int32_t value) { return value; }
	int32_t twice(int32_t input, int32_t (*fn)(int32_t, void*), void* context) {
		return fn(fn(input, context), context);
	}
	void visit(void (*fn)(int, void*), void* context) {
		fn(-7, context);
		fn(12, context);
	}
	int32_t rawTwice(int32_t input, int32_t (*fn)(int32_t)) {
		return fn(fn(input));
	}
	void rawVisit(void (*fn)(int32_t)) {
		fn(-7);
		fn(12);
	}
`;

function run(command, args, input) {
	const result = spawnSync(command, args, {windowsHide:true, timeout:20000, input});
	if (result.error) throw result.error;
	const snapshots = decodeOutput(result.stdout);
	assert.ok(snapshots.length, result.stderr.toString());
	return {status:result.status, snapshots};
}

test('native callbacks retain exact signed values, owner captures and error ordering in both executors', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false, timeout: 300000,
}, async t => {
	assert.ok(clang, missing);
	const projectRoot = mkdtempSync(join(tmpdir(),'silicts-callback-parity-'));
	t.after(() => rmSync(projectRoot, {recursive:true,force:true}));
	writeFileSync(join(projectRoot,'demo.h'),header);
	writeFileSync(join(projectRoot,'demo.cpp'),implementation);
	const library = await bindLibrary(projectRoot, {header:'demo.h', sources:['demo.cpp'],
		clang, syncCallbacks:['twice','visit','rawTwice','rawVisit']});
	const host = await buildHostNatives(projectRoot, {usedImports:library.exports.map(binding=>binding.id),
		clang, cacheRoot:join(projectRoot,'load'), quiet:true});
	let build = process.env.UVM_TEST_AOT_NO_BUILD !== '1';
	async function parity(name, source, commands) {
		const input = join(projectRoot,name+'.uvm');
		const output = join(projectRoot,name+(process.platform==='win32'?'.exe':''));
		writeFileSync(input,compileSource(source,{fileName:join(projectRoot,name+'.ts'),target:'desktop'}));
		const emitIr = join(projectRoot,name+'.ll');
		const app = await buildAot({input,output,clang,projectRoot,emitIr},{quiet:true,build});
		// The plain export keeps its direct entry even inside a callback.
		const ir = readFileSync(emitIr,'utf8');
		assert.equal(/call i32 @uvm_aot_abi2_\d+\(/.test(ir), name === 'signed');
		build = false;
		const interpreted = run(app.runtime,[input,'--native-registry',host.registry],commands);
		const compiled = run(app.output,[],commands);
		assert.deepEqual(compiled,interpreted);
		return compiled.snapshots;
	}
	const frames = await parity('signed', `
		import {echoValue,twice,visit,rawTwice,rawVisit} from '@silicts-libs/demo';
		function exercise(step:i32):void {
			let calls:i32 = 0;
			const next = (v:i32):i32 => {
				console.log('input',v);
				calls++;
				return echoValue(v) + step;
			};
			const output = twice(2147483647,next);
			let total:i32 = 0;
			visit((v:i32):void => { total += v; });
			console.log('output',output,calls,total);
			const scaled = rawTwice(10,(v:i32):i32 => v * 2);
			const shifted = rawTwice(2147483647,(v:i32):i32 => v + step);
			let seen:i32 = 0;
			rawVisit((v:i32):void => { seen = seen * 10 + v * step; });
			console.log('raw',scaled,shifted,seen);
		}
		exercise(1);
		exercise(-1);
	`, 'reset\nquit\n');
	assert.equal(frames.length,2);
	for (const snapshot of frames) {
		assert.equal(snapshot.faulted,false,JSON.stringify(snapshot.failure));
		assert.deepEqual(snapshot.logs,[
			'input 2147483647','input -2147483648','output -2147483647 2 5','raw 40 -2147483647 -58',
			'input 2147483647','input 2147483646','output 2147483645 2 5','raw 40 2147483645 58',
		]);
	}
	const [failed] = await parity('nested', `
		import {twice} from '@silicts-libs/demo';
		twice(2,(value:i32):i32 => {
			console.log('outer',value);
			return twice(value,(inner:i32):i32 => inner + 1);
		});
		console.log('unreachable');
	`, 'quit\n');
	assert.equal(failed.faulted,true);
	assert.equal(failed.failure.message,'nested native callback registration is unsupported');
	assert.deepEqual(failed.logs,['outer 2']);
	for (const name of ['visit','rawVisit']) {
		const [thrown] = await parity('throwing-'+name, `
			import {${name}} from '@silicts-libs/demo';
			${name}((value:i32):void => {
				console.log('first',value);
				throw new Error('callback stopped');
			});
			console.log('unreachable');
		`, 'quit\n');
		assert.equal(thrown.faulted,true);
		assert.equal(thrown.failure.message,'native callback threw: Error: callback stopped');
		assert.deepEqual(thrown.logs,['first -7']);
	}
});

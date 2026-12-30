// SilicTS synchronous native callback wrapper tests. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { compileSource } from '../compiler/index.mjs';
import { findClang } from '../tools/aot.mjs';
import { discoverBindings, wrappers } from '../tools/bindgen.mjs';
import { libraryCommand, prepareNativeBuild } from '../tools/libraries.mjs';
import { hostRegistryRows } from '../tools/native-host.mjs';

let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }
const options = { skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false, timeout: 120000 };

function project(t, text) {
	assert.ok(clang, missing);
	const directory = mkdtempSync(join(tmpdir(), 'silicts-callback-'));
	t.after(() => rmSync(directory, {recursive:true, force:true}));
	writeFileSync(join(directory, 'demo.h'), text);
	return directory;
}

test('callbacks are explicit, unambiguous trailing pairs on ABI2 free functions', options, t => {
	const directory = project(t, `
		int ordinary(int x);
		int apply(int (*cb)(int, void*), void* context);
		int noContext(int (*cb)(int, void*));
		int wrongOrder(void* user, int (*cb)(int, void*));
		int wrongContext(int (*cb)(int, void*), const void* user);
		int wrongInput(void (*cb)(unsigned, void*), void* context);
		int wrongOutput(float (*cb)(int, void*), void* context);
		int (*pointerResult(int (*cb)(int, void*), void* context))(int);
		int noUser(int (*cb)(int), void* context);
		int twoPairs(int (*cb)(int, void*), void* a, void (*next)(int, void*), void* b);
		int trailing(void (*cb)(int, void*), void* context, int extra);
		int text(const char* name, void (*cb)(int, void*), void* context);
		int overloaded(void (*cb)(int, void*), void* context);
		int overloaded(int x);
	`);
	const discover = (syncCallbacks, extra={}) => discoverBindings(join(directory,'demo.h'),
		{clang, numeric:{abiVersion:2}, syncCallbacks, ...extra});
	const plain = discover([]);
	assert.deepEqual(plain.exports.map(symbol=>symbol.name), ['ordinary','overloaded']);
	assert.doesNotMatch(wrappers({id:'demo', header:'demo.h', abiVersion:2, exports:plain.exports}).source, /CallbackState|invoke_callback/);
	const explicit = discover(['apply']);
	assert.deepEqual(explicit.exports.map(symbol=>symbol.name), ['ordinary','apply','overloaded']);
	assert.deepEqual(explicit.exports[0], plain.exports[0]);
	for (const rejected of ['ordinary','missing','noContext','wrongOrder','wrongContext','wrongInput',
		'wrongOutput','pointerResult','noUser','twoPairs','trailing','text','overloaded'])
		assert.throws(() => discover([rejected]), new RegExp('--sync-callback ' + rejected + ':'));
	assert.throws(() => discover(['apply'], {numeric:{abiVersion:1}}), /ABI 2/);
	assert.throws(() => discover(['apply'], {className:'Device'}), /free functions/);
	assert.throws(() => discover(['apply','apply']), /distinct/);
});

test('generated C callbacks use stack state, latch failures and link only selected firmware callbacks', options, async t => {
	const directory = project(t, `
		#include <stdint.h>
		typedef int32_t (*Transform)(int32_t, void*);
		static inline int plain(int x) { return x; }
		static inline int32_t apply(int32_t x, Transform cb, void* context) {
			int32_t a = cb(x, context);
			int32_t b = cb(x + 1, context);
			int32_t c = cb(x + 2, context);
			if (x == 4 && (b || c)) __builtin_trap();
			return a + b + c;
		}
		static inline void visit(void (*cb)(int, void*), void* context) {
			cb(-7, context);
			cb(12, context);
		}
	`);
	const bind = ['bind','demo.h','--language','c','--clang',clang,'--target','host','--target','esp32s3'];
	const plainApp = () => compileSource("import {plain} from '@silicts-libs/demo'; console.log(plain(7));",
		{fileName:join(directory,'main.ts'),target:'ES3C28P'});
	const original = await libraryCommand(bind, directory);
	const plainPackage = plainApp(), plainWrapper = readFileSync(join(original.directory,'wrapper.cpp'),'utf8');
	const binding = await libraryCommand([...bind,'--sync-callback','apply','--sync-callback','visit'], directory);
	assert.deepEqual(plainApp(), plainPackage);
	const [plain, apply, visit] = binding.exports;
	assert.deepEqual(apply.parameters.map(p=>p.type), ['i32','callback_i32_i32']);
	assert.deepEqual(visit.parameters.map(p=>p.type), ['callback_i32_void']);
	const declarations = readFileSync(join(binding.directory,'index.d.ts'),'utf8');
	assert.match(declarations,/apply\(x: i32, cb: \(value: i32\) => i32\): i32/);
	assert.match(declarations,/visit\(cb: \(value: i32\) => void\): void/);
	assert.match(hostRegistryRows([binding]).join('\n'), /\ti32,callback_i32_i32\ti32\t2\t/);
	assert.throws(() => hostRegistryRows([{...binding, className:'State'}]), /cannot be loaded/);
	assert.throws(() => hostRegistryRows([{...binding, abiVersion:1}]), /cannot be loaded/);
	const firmware = async (...used) => prepareNativeBuild(directory,{target:'esp32s3',
		directory:join(directory,'firmware'), usedImports:used.map(symbol=>symbol.id)});
	const unused = await firmware(plain);
	assert.doesNotMatch(readFileSync(unused.registryRust,'utf8'), /Callback|_apply|_visit/);
	const plainSource = readFileSync(unused.sources[0],'utf8');
	assert.equal(plainSource, plainWrapper);
	assert.match(plainSource,/uvm_library_demo_plain/);
	assert.doesNotMatch(plainSource,/CallbackState|invoke_callback|uvm_native_callback|_apply|_visit|Native callback/);
	assert.match(readFileSync(join(binding.directory,'wrapper.cpp'),'utf8'),/CallbackState/);
	const selected = await firmware(apply);
	const selectedSource = readFileSync(selected.sources[0],'utf8');
	assert.match(selectedSource,/uvm_library_demo_apply/);
	assert.doesNotMatch(selectedSource,/uvm_library_demo_plain|uvm_library_demo_visit/);
	assert.match(readFileSync(selected.registryRust,'utf8'), /Type::CallbackI32I32/);
	assert.doesNotMatch(readFileSync(selected.registryTsv,'utf8'), /callback_i32_void/);
	const all = await firmware(apply,visit);
	assert.match(readFileSync(all.registryRust,'utf8'), /Type::CallbackI32Void/);

	const runner = join(directory,'runner.cpp'), exe = join(directory, process.platform==='win32'?'check.exe':'check');
	writeFileSync(runner, `
		#include "uvm_native.h"
		extern "C" int32_t uvm_library_demo_apply(uvm_native_call_v2*);
		extern "C" int32_t uvm_library_demo_visit(uvm_native_call_v2*);
		struct State { int count, sum, fail; };
		static int32_t invoke(void* ctx, int32_t x, int32_t* output) {
			auto& state = *static_cast<State*>(ctx);
			state.sum += x;
			*output = x * 2;
			return ++state.count == state.fail ? 7 : 0;
		}
		int main() {
			State state{};
			uvm_native_callback_i32_v2 bridge{&state, invoke};
			uvm_native_value_v2 args[] = {{22, 1, nullptr, 0}, {32, 0, reinterpret_cast<const uint8_t*>(&bridge), sizeof(bridge)}};
			uvm_native_call_v2 call{2, args, 2};
			if (uvm_library_demo_apply(&call) || call.result.kind != 22 || call.result.bits != 12 || state.count != 3) return 1;
			state = {0, 0, 2};
			args[0].bits = 4;
			if (!uvm_library_demo_apply(&call) || !call.error || state.count != 2 || state.sum != 9) return 2;
			call = {2, args + 1, 1};
			if (!uvm_library_demo_visit(&call)) return 3;
			args[1].kind = 33;
			state = {0, 0, 1};
			if (!uvm_library_demo_visit(&call) || state.count != 1) return 4;
			state = {};
			if (uvm_library_demo_visit(&call) || state.count != 2 || state.sum != 5) return 5;
			args[1].len--;
			if (!uvm_library_demo_visit(&call)) return 6;
			args[1].len++;
			bridge.invoke = nullptr;
			if (!uvm_library_demo_visit(&call)) return 7;
			args[1].data = nullptr;
			if (!uvm_library_demo_visit(&call)) return 8;
			return 0;
		}
	`);
	const run = (cmd,args) => {
		const result = spawnSync(cmd,args,{cwd:directory,windowsHide:true,encoding:'utf8',timeout:60000});
		assert.equal(result.status,0,result.error?.message ?? result.stderr);
	};
	run(clang,['--driver-mode=g++','-std=c++17','-fno-exceptions',
		...(process.platform==='win32'?['-fuse-ld=lld','-fms-runtime-lib=dll']:[]),
		...all.includeDirectories.flatMap(file=>['-I',file]),...all.sources,runner,'-o',exe]);
	run(exe,[]);
});

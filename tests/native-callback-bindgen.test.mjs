// SilicTS synchronous native callback wrapper tests. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { compileSource } from '../compiler/index.mjs';
import { findClang } from '../tools/aot.mjs';
import { discoverBindings, wrappers } from '../tools/bindgen.mjs';
import { libraryCommand, prepareNativeBuild } from '../tools/libraries.mjs';
import { hostRegistryRows } from '../tools/native-host.mjs';
import { directCallbackEntries } from '../tools/firmware-native-callbacks.mjs';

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

test('callbacks require explicit, unambiguous trailing signatures on ABI2 free functions', options, t => {
	const directory = project(t, `
		int ordinary(int x);
		int apply(int (*cb)(int, void*), void* context);
		int rawApply(int (*cb)(int));
		int rawBool(bool (*cb)(int));
		int rawUnsigned(void (*cb)(unsigned));
		int noArgs(int (*cb)(void));
		int twoArgs(int (*cb)(int, int));
		int variadic(void (*cb)(int, ...));
		int twoCallbacks(int (*cb)(int), void (*next)(int));
		int notLast(int (*cb)(int), int extra);
		int borrowed(const char* text, void (*cb)(int));
		int (*unsafeResult(int (*cb)(int)))(int);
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
	assert.deepEqual(discover(['rawApply']).exports.map(symbol=>symbol.name), ['ordinary','rawApply','overloaded']);
	for (const rejected of ['ordinary','missing','noContext','wrongOrder','wrongContext','wrongInput',
		'wrongOutput','pointerResult','noUser','twoPairs','trailing','text','overloaded',
		'rawBool','rawUnsigned','noArgs','twoArgs','variadic','twoCallbacks','notLast','borrowed','unsafeResult'])
		assert.throws(() => discover([rejected]), new RegExp('--sync-callback ' + rejected + ':'));
	assert.throws(() => discover(['apply'], {numeric:{abiVersion:1}}), /ABI 2/);
	assert.throws(() => discover(['apply'], {className:'Device'}), /free functions/);
	assert.throws(() => discover(['apply','apply']), /distinct/);
});

test('generated C callbacks use stack state, latch failures and link only selected firmware callbacks', options, async t => {
	const directory = project(t, `
		#include <stdint.h>
		typedef int32_t (*Transform)(int32_t, void*);
		typedef int32_t (*Unary)(int32_t);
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
		int32_t rawApply(int32_t x, Unary cb);
		static inline void rawVisit(void (*cb)(int32_t)) {
			cb(-7);
			cb(12);
		}
	`);
	const bind = ['bind','demo.h','--language','c','--clang',clang,'--target','host','--target','esp32s3'];
	const plainApp = () => compileSource("import {plain} from '@silicts-libs/demo'; console.log(plain(7));",
		{fileName:join(directory,'main.ts'),target:'ES3C28P'});
	const original = await libraryCommand(bind, directory);
	const plainPackage = plainApp(), plainWrapper = readFileSync(join(original.directory,'wrapper.cpp'),'utf8');
	const callbacks = ['apply','visit','rawApply','rawVisit'];
	const binding = await libraryCommand([...bind,...callbacks.flatMap(name=>['--sync-callback',name])], directory);
	assert.deepEqual(plainApp(), plainPackage);
	const [plain, apply, visit, rawApply, rawVisit] = binding.exports;
	assert.deepEqual(apply.parameters.map(p=>p.type), ['i32','callback_i32_i32']);
	assert.deepEqual(visit.parameters.map(p=>p.type), ['callback_i32_void']);
	assert.deepEqual(rawApply.parameters.map(p=>p.type), ['i32','callback_i32_i32']);
	assert.deepEqual(rawVisit.parameters.map(p=>p.type), ['callback_i32_void']);
	const declarations = readFileSync(join(binding.directory,'index.d.ts'),'utf8');
	assert.match(declarations,/apply\(x: i32, cb: \(value: i32\) => i32\): i32/);
	assert.match(declarations,/visit\(cb: \(value: i32\) => void\): void/);
	assert.match(declarations,/rawApply\(x: i32, cb: \(value: i32\) => i32\): i32/);
	assert.match(declarations,/rawVisit\(cb: \(value: i32\) => void\): void/);
	assert.match(hostRegistryRows([binding]).join('\n'), /\ti32,callback_i32_i32\ti32\t2\t/);
	assert.throws(() => hostRegistryRows([{...binding, className:'State'}]), /cannot be loaded/);
	assert.throws(() => hostRegistryRows([{...binding, abiVersion:1}]), /cannot be loaded/);
	const firmware = async (...used) => prepareNativeBuild(directory,{target:'esp32s3',
		directory:join(directory,'firmware'), usedImports:used.map(symbol=>symbol.id)});
	const unused = await firmware(plain);
	assert.doesNotMatch(readFileSync(unused.registryRust,'utf8'), /Callback|_apply|_visit|_rawApply|_rawVisit/);
	const plainSource = readFileSync(unused.sources[0],'utf8');
	assert.equal(plainSource, plainWrapper);
	assert.match(plainSource,/uvm_library_demo_plain/);
	assert.doesNotMatch(plainSource,/CallbackState|invoke_callback|uvm_native_callback|_apply|_visit|Native callback/);
	assert.match(readFileSync(join(binding.directory,'wrapper.cpp'),'utf8'),/CallbackState/);
	const rawAdapter = /thread_local|CallbackScope|invoke_plain_callback/;
	assert.doesNotMatch(plainSource,rawAdapter);
	const selected = await firmware(apply);
	const selectedSource = readFileSync(selected.sources[0],'utf8');
	assert.match(selectedSource,/uvm_library_demo_apply/);
	assert.doesNotMatch(selectedSource,rawAdapter);
	assert.doesNotMatch(selectedSource,/uvm_library_demo_(plain|visit|rawApply|rawVisit)/);
	assert.match(readFileSync(selected.registryRust,'utf8'), /Type::CallbackI32I32/);
	assert.doesNotMatch(readFileSync(selected.registryTsv,'utf8'), /callback_i32_void/);
	const selectedRaw = await firmware(rawVisit);
	const rawVisitSource = readFileSync(selectedRaw.sources[0],'utf8');
	assert.match(rawVisitSource,/thread_local/);
	assert.match(rawVisitSource,/uvm_library_demo_rawVisit/);
	assert.doesNotMatch(rawVisitSource,/uvm_library_demo_(apply|visit|rawApply)/);
	const all = await firmware(apply,visit,rawApply,rawVisit);
	assert.match(readFileSync(all.registryRust,'utf8'), /Type::CallbackI32Void/);

	const runner = join(directory,'runner.cpp'), exe = join(directory, process.platform==='win32'?'check.exe':'check');
	writeFileSync(runner, `
		#include <thread>
		#include "uvm_native.h"
		extern "C" int32_t uvm_library_demo_apply(uvm_native_call_v2*);
		extern "C" int32_t uvm_library_demo_visit(uvm_native_call_v2*);
		extern "C" int32_t uvm_library_demo_rawApply(uvm_native_call_v2*);
		extern "C" int32_t uvm_library_demo_rawVisit(uvm_native_call_v2*);
		struct State { int count, sum, fail; int32_t (*probe)(int32_t); };
		static int32_t invoke(void* ctx, int32_t x, int32_t* output) {
			auto& state = *static_cast<State*>(ctx);
			// The native adapter must be inactive while control is back in the owner.
			if (x == 4 && state.probe && state.probe(99)) __builtin_trap();
			state.sum += x;
			*output = x * 2;
			return ++state.count == state.fail ? 7 : 0;
		}
		extern "C" int32_t rawApply(int32_t x, int32_t (*cb)(int32_t)) {
			#ifdef TEST_EXCEPTIONS
			if (x == 7) throw 7;
			#endif
			int32_t a = cb(x);
			if (x == 1) {
				// A different thread has no active callback, even while this call is live.
				std::thread([cb] { if (cb(99)) __builtin_trap(); }).join();
				// A nested wrapper failure must restore the outer callback and its latch.
				State inner{0, 0, 2, cb};
				uvm_native_callback_i32_v2 bridge{&inner, invoke};
				uvm_native_value_v2 args[] = {{22, 4}, {32, 0, reinterpret_cast<const uint8_t*>(&bridge), sizeof(bridge)}};
				uvm_native_call_v2 call{2, args, 2};
				if (!uvm_library_demo_rawApply(&call) || !call.error || inner.count != 2 || inner.sum != 9) __builtin_trap();
				#ifdef TEST_EXCEPTIONS
				args[0].bits = 7;
				call = {2, args, 2};
				if (!uvm_library_demo_rawApply(&call) || !call.error || inner.count != 2) __builtin_trap();
				#endif
			}
			int32_t b = cb(x + 1), c = cb(x + 2);
			if (x == 4 && (b || c)) __builtin_trap();
			return a + b + c;
		}
		using Wrapper = int32_t (*)(uvm_native_call_v2*);
		static int check(Wrapper apply, Wrapper visit) {
			State state{};
			uvm_native_callback_i32_v2 bridge{&state, invoke};
			uvm_native_value_v2 args[] = {{22, 1, nullptr, 0}, {32, 0, reinterpret_cast<const uint8_t*>(&bridge), sizeof(bridge)}};
			uvm_native_call_v2 call{2, args, 2};
			if (apply(&call) || call.result.kind != 22 || call.result.bits != 12 || state.count != 3) return 1;
			state = {0, 0, 2};
			args[0].bits = 4;
			if (!apply(&call) || !call.error || state.count != 2 || state.sum != 9) return 2;
			call = {2, args + 1, 1};
			if (!visit(&call)) return 3;
			args[1].kind = 33;
			state = {0, 0, 1};
			if (!visit(&call) || state.count != 1) return 4;
			state = {};
			if (visit(&call) || state.count != 2 || state.sum != 5) return 5;
			args[1].len--;
			if (!visit(&call)) return 6;
			args[1].len++;
			bridge.invoke = nullptr;
			if (!visit(&call)) return 7;
			args[1].data = nullptr;
			if (!visit(&call)) return 8;
			return 0;
		}
		int main() {
			if (int error = check(uvm_library_demo_apply, uvm_library_demo_visit)) return error;
			if (int error = check(uvm_library_demo_rawApply, uvm_library_demo_rawVisit)) return 10 + error;
			return 0;
		}
	`);
	const run = (cmd,args) => {
		const result = spawnSync(cmd,args,{cwd:directory,windowsHide:true,encoding:'utf8',timeout:60000});
		assert.equal(result.status,0,result.error?.message ?? result.stderr);
	};
	for (const flags of [['-fno-exceptions'], ['-fexceptions','-DTEST_EXCEPTIONS']]) {
		run(clang,['--driver-mode=g++','-std=c++17',...flags,
			...(process.platform==='win32'?['-fuse-ld=lld','-fms-runtime-lib=dll']:['-pthread']),
			...all.includeDirectories.flatMap(file=>['-I',file]),...all.sources,runner,'-o',exe]);
		run(exe,[]);
	}
});

test('fixed plain callbacks require the same proven pure leaf on every call', options, async t => {
	const directory = project(t, `
		#include <stdint.h>
		static inline int32_t twice(int32_t x, int32_t (*fn)(int32_t)) { return fn(fn(x)); }
	`);
	const binding = await libraryCommand(['bind','demo.h','--clang',clang,'--target','esp32s3',
		'--sync-callback','twice','--platform-needs','none'], directory);
	const name = binding.exports[0].id;
	const native = await prepareNativeBuild(directory,{target:'esp32s3',directory:join(directory,'firmware'),usedImports:[name]});
	assert.deepEqual([...native.plainCallbacks], [name]);
	const target = resolve(process.env.CARGO_TARGET_DIR || 'target');
	const emitter = ['debug','release'].map(build=>join(target,build,process.platform==='win32'?'uvm-aot.exe':'uvm-aot'))
		.filter(existsSync).sort((a,b)=>statSync(b).mtimeMs-statSync(a).mtimeMs)[0];
	assert.ok(emitter,'build uvm-aot before running fixed callback checks');
	const run = (command, args) => {
		const result = spawnSync(command, args, {cwd:directory,windowsHide:true,encoding:'utf8',timeout:30000});
		assert.equal(result.status,0,result.error?.message ?? result.stderr);
	};
	const emit = (body, direct=true) => {
		const input = join(directory,'app.uvm'), ir = join(directory,'app.ll');
		writeFileSync(input,compileSource("import {twice} from '@silicts-libs/demo';\n"+body,
			{fileName:join(directory,'main.ts'),target:'ES3C28P'}));
		run(emitter,[input,'--native-registry',native.registryTsv,'--native-module',native.registryRust,
			'--emit-llvm',ir,'--target-triple','xtensa-esp-elf','--fixed-firmware','--emit-registration',join(directory,'app.rs'),
			...(direct?['--no-instruction-count','--plain-callback','0']:[])]);
		return readFileSync(ir,'utf8');
	};
	const pure = 'console.log(twice(10, (x: i32): i32 => x + 3));';
	for (const source of [
		'function f(step:i32):i32 {return twice(10, x => x + step);} console.log(f(2));',
		'let n:i32=0; console.log(twice(10, x => {n++; return x;}),n);',
		'console.log(twice(10, x => {console.log(x); return x;}));',
		pure+'console.log(twice(15, x => x + 4));',
		'function recurse(n:i32):i32 {if (n > 0) return recurse(n-1); return twice(1,x=>x+3);} console.log(recurse(5));',
	]) assert.doesNotMatch(emit(source), /@silicts_ffi_leaf_/, source);
	assert.doesNotMatch(emit(pure,false), /@silicts_ffi_leaf_/);
	const llvm = emit(pure);
	const selected = directCallbackEntries(llvm,[0],[{name}]);
	assert.equal(selected.get(name),0);
	native.specializeCallbacks(selected);
	const wrapper = readFileSync(native.sources[0],'utf8');
	assert.match(wrapper,/::twice\(argument_0,&silicts_ffi_leaf_0\)/);
	assert.doesNotMatch(wrapper,/thread_local|CallbackScope|invoke_plain_callback|CallbackState/);

	// Execute the actual generated scalar body and C entry on the host. Both
	// are target-independent i32 arithmetic with no platform dependencies.
	const entry = llvm.match(/^define i32 @silicts_ffi_leaf_0\([^]*?^\}/m)[0];
	const kernel = entry.match(/@uvm_aot_scalar_kernel_\d+/)[0];
	const body = [...llvm.matchAll(/^define internal i32 (@uvm_aot_scalar_kernel_\d+)\([^]*?^\}/gm)].find(match => match[1] === kernel)[0];
	writeFileSync(join(directory,'leaf.ll'),body+'\n'+entry+'\n');
	run(clang,['-O2','-c','leaf.ll','-o','leaf.o']);
	writeFileSync(join(directory,'main.cpp'), `
		#include "uvm_native.h"
		extern "C" int32_t uvm_library_demo_twice(uvm_native_call_v2*);
		static int32_t unexpected(void*, int32_t, int32_t*) { return 1; }
		int main() {
			uvm_native_callback_i32_v2 bridge{};
			uvm_native_value_v2 args[] = {{22,10}, {32,0,reinterpret_cast<const uint8_t*>(&bridge),sizeof(bridge)}};
			uvm_native_call_v2 call{2,args,2};
			if (!uvm_library_demo_twice(&call)) return 1;
			bridge.context = &call;
			if (!uvm_library_demo_twice(&call)) return 2;
			bridge.invoke = unexpected;
			if (uvm_library_demo_twice(&call) || call.result.kind != 22 || call.result.bits != 16) return 3;
			args[0].bits = 2147483647;
			return uvm_library_demo_twice(&call) || call.result.bits != 0x80000005u;
		}
	`);
	const exe = join(directory,process.platform==='win32'?'leaf.exe':'leaf');
	run(clang,['--driver-mode=g++','-std=c++17','-fno-exceptions',
		...(process.platform==='win32'?['-fuse-ld=lld','-fms-runtime-lib=dll']:[]),
		...native.includeDirectories.flatMap(file=>['-I',file]),...native.sources,'main.cpp','leaf.o','-o',exe]);
	run(exe,[]);
});

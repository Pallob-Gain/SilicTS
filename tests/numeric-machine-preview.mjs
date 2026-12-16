// SilicTS opt-in N1 parity probe. Project license not selected.
// Run after node tools/numeric-codemod.mjs --sdk. Never replace public host binaries.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { bindLibrary, prepareNativeBuild } from '../tools/libraries.mjs';
import { buildHostNatives } from '../tools/native-host.mjs';
import { compileSource } from '../compiler/index.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
import { findClang, cargoNativeLinkPaths } from '../tools/aot.mjs';
import { buildPrelude, layoutHeader } from '../tools/aot-layout.mjs';

const root = resolve(import.meta.dirname, '..');
const preview = resolve(root, process.env.CARGO_TARGET_DIR ?? 'target', 'n1-preview');
const target = join(preview, 'debug');
const sdkDirectory = join(root, 'out/n1/sdk');
const suffix = process.platform === 'win32' ? '.exe' : '';
const runtime = join(target, 'uvm-runtime' + suffix), emitter = join(target, 'uvm-aot' + suffix);
const rustc = process.env.RUSTC ?? 'rustc';
const clang = findClang();
function run(exe, args) {
	const result = spawnSync(exe, args, { encoding: 'utf8', cwd: root, windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
	if (result.error) throw result.error;
	if (result.status !== 0) {
		const diagnostic = exe === 'cargo' ? result.stdout.split('\n').flatMap(line => {
			if (!line.startsWith('{')) return [];
			const d = JSON.parse(line).message;
			return d?.level === 'error' ? [d.rendered] : [];
		}).join('\n') : result.stdout.slice(-250);
		throw new Error(exe + ' exited ' + result.status + '\n' + result.stderr.slice(-1200) + diagnostic);
	}
	return result.stdout.trim();
}
const messages = run('cargo', ['build','--target-dir',preview,'--locked','--offline','--message-format=json','--features','machine-preview','-p','uvm-runtime','-p','uvm-aot']);
const native = cargoNativeLinkPaths(messages).flatMap(p => ['-L',p]);
const triple = /^host: (\S+)/m.exec(run(rustc, ['-vV']))[1];
assert.ok(existsSync(sdkDirectory), 'Generate the isolated preview SDK first.');
mkdirSync(join(root, 'out/n1'), { recursive: true });
const work = mkdtempSync(join(root, 'out/n1/host-'));
console.log(work);
writeFileSync(join(work,'probe.h'), `#include <stdint.h>
#include <stddef.h>
uint64_t exactWord(uint64_t x);
int64_t exactSigned(int64_t x);
double exactDouble(double x);
float exactSingle(float x);
size_t exactSize(size_t x);
ptrdiff_t exactOffset(ptrdiff_t x);
int32_t exactInt(int32_t x);
`);
writeFileSync(join(work,'probe.cpp'), `#include "probe.h"
uint64_t exactWord(uint64_t x) { return x - 1; }
int64_t exactSigned(int64_t x) { return x; }
double exactDouble(double x) { return x; }
float exactSingle(float x) { return x; }
size_t exactSize(size_t x) { return x; }
ptrdiff_t exactOffset(ptrdiff_t x) { return x; }
int32_t exactInt(int32_t x) { return x; }
`);
const ffi = await bindLibrary(work,{header:'probe.h',sources:['probe.cpp'],name:'probe',clang});
const word = (manifest,name) => manifest.exports.find(binding => binding.name === name).result.type;
const host64 = !['ia32','arm','mips','mipsel','ppc'].includes(process.arch);
assert.equal(word(ffi,'exactSize'),host64 ? 'u64' : 'u32');
assert.equal(word(ffi,'exactOffset'),host64 ? 'i64' : 'i32');
const esp = await bindLibrary(work,{header:'probe.h',sources:['probe.cpp'],name:'board',clang,targets:['esp32s3']});
assert.equal(word(esp,'exactSize'),'u32');
assert.equal(word(esp,'exactOffset'),'i32');
await assert.rejects(bindLibrary(work,{header:'probe.h',sources:['probe.cpp'],name:'both',clang,targets:['host','esp32s3']}), /separate host and ESP32-S3/);
writeFileSync(join(work,'legacy.h'),'double legacyDouble(double x);\n');
writeFileSync(join(work,'legacy.cpp'),'#include "legacy.h"\ndouble legacyDouble(double x) { return x; }\n');
const legacy = await bindLibrary(work,{header:'legacy.h',sources:['legacy.cpp'],name:'legacy',abiVersion:1,clang});
const usedImports = [...ffi.exports,...legacy.exports].map(binding => binding.id);
const shared = await buildHostNatives(work,{usedImports,clang,cacheRoot:join(work,'load'),quiet:true});
const linked = await prepareNativeBuild(work,{directory:join(work,'link'),usedImports,clang});
const source = `
import { legacyDouble } from '@silicts-libs/legacy';
import { exactWord, exactSigned, exactDouble, exactSingle, exactSize, exactOffset, exactInt } from '@silicts-libs/probe';
function total(n:i32):u8 {
	let j:i32=0;
	for(let i:i32=0;i<n;i++) j+=i;
	return j;
}
function square(x:f32):f64 { return Math.pow(x,2); }
function root(x:f32):f32 { return Math.sqrt(x); }
function difference(a:u64,b:i64):boolean { return b < a; }
function sine(x:f32):f32 { return Math.sin(x); }
console.log(total(5), square(4097), root(9), difference(18446744073709551615,-1), sine(0));
console.log(exactWord(18446744073709551615),exactSigned(-9223372036854775808),exactSize(${host64 ? 4294967297 : 4294967295}));
console.log(exactDouble(16777217),exactSingle(16777217),exactInt(-1));
console.log(legacyDouble(16777217),exactOffset(-17));
function foreignMath(x:f32) {
	console.log(exactDouble(Math.pow(x,2)),exactSingle(Math.pow(x,2)),legacyDouble(Math.pow(x,2)));
}
foreignMath(4097);
function listProbe(){ const a:u64[]=[1,2]; a.push(4); a[0] = 7; console.log(a.length,a[0]); }
listProbe();
function fold() {
	const a:i32[]=[1,2];
	let total:i32=0;
	for(const v of a) total+=v;
	const b:i32[]=a.map<i32>((v,i):i32=>v+i);
	const sum = b.reduce<i32>((s,v):i32=>s+v,0);
	console.log(total,sum);
}
fold();
const b=new Uint8Array([42]);const d=new DataView(new ArrayBuffer(8));
d.setUint32(0,b[0],true);console.log(d.getUint32(0,true));
`;
const app = join(work, 'app.uvm'), host = join(work, 'host.rs'), ir = join(work, 'app.ll');
const options = { fileName: join(work,'main.ts'), numerics: 'machine', sdkDirectory, packageVersion: 39, target: 'desktop' };
// Resolve the same aliases against each target. This only compiles a package.
const boardCall = provider => compileSource(`
	import { exactSize, exactOffset } from '@silicts-libs/${provider}';
	function offset(x:usize, y:isize) { console.log(exactSize(x),exactOffset(y)); }
	offset(303,-7);
`, { ...options, target: 'uvm-esp32s3-reference' });
assert.equal(boardCall('board').subarray(0,4).toString(), 'UVMd');
if (host64) assert.throws(() => boardCall('probe'), /argument requires u64/);
const bytes = compileSource(source, options);
assert.equal(bytes.subarray(0,4).toString(), 'UVMd');
writeFileSync(app, bytes);
function execute(exe, args = []) {
	const proc = spawnSync(exe, args, {cwd:root, windowsHide:true});
	if (proc.error) throw proc.error;
	assert.equal(proc.status,0,proc.stderr.toString().slice(-1000));
	const [frame] = decodeOutput(proc.stdout);
	assert.equal(frame.faulted,false,frame.failure);
	return frame;
}
const expected = execute(runtime,[app,'--native-registry',shared.registry]);
console.log('interpreter', expected.metrics.instructions, expected.logs);
assert.deepEqual(expected.logs,['10 16785409 3 true 0','18446744073709551614 -9223372036854775808 '+(host64 ? '4294967297' : '4294967295'),'16777217 16777216 -1','16777217 -17','16785409 16785408 16785409','3 7','3 4','42']);
// Keep the import ID and arity constant but change the resolved ABI.
const originalRegistry = readFileSync(linked.registryTsv,'utf8');
for (const [signature, message] of [['f32\tf64',/native argument/], ['f64\tf32',/native result/]]) {
	const bad = join(work,'wrong.tsv');
	const changed = originalRegistry.replace('\tf64\tf64\t','\t'+signature+'\t');
	assert.notEqual(changed,originalRegistry);
	writeFileSync(bad,changed);
	assert.throws(() => run(emitter,[app,'--native-registry',bad,'--describe']),message);
}
run(emitter,[app,'--native-registry',linked.registryTsv,'--native-module',linked.registryRust,'--emit-llvm',ir,'--emit-host',host,'--emit-layout',join(work,layoutHeader),'--target-triple',triple]);
assert.throws(() => run(emitter,[app,'--native-registry',linked.registryTsv,'--native-module',linked.registryRust,'--emit-llvm',join(work,'blocked.ll'),'--emit-registration',join(work,'blocked.rs'),'--fixed-firmware']),/host only/);
const llvm = readFileSync(ir,'utf8');
const loop = /define internal i32 @uvm_aot_fn_1_fast\([^\n]+\n([\s\S]*?)\n}/.exec(llvm)?.[1];
assert.match(loop, /%primitive_\d+ = add i32/);
assert.doesNotMatch(loop, /fadd double|call .*@uvm_aot_(?:primitive_op|primitive_scalar|unbox)\(/);
assert.match(llvm,/call float @llvm\.sqrt\.f32/);
assert.match(llvm,/call double @uvm_machine_pow_f64/);
assert.match(llvm,/call float @uvm_machine_sin_f32/);
assert.match(llvm,/call i32 @uvm_aot_abi2_\d+\(/);
const compile = args => run(clang,['--target='+triple, ...args]);
const prelude = await buildPrelude(work,compile);
for (const level of ['-O0', '-O2']) {
	const obj = join(work,'app.o'), exe = join(work,'native'+level+suffix);
	compile(['-Wno-override-module', ...prelude.link, '-x', 'ir', level, '-c', ir, '-o', obj]);
	run(rustc, ['--edition=2021','--crate-name','machine_parity',host,'--extern','uvm_runtime='+join(target,'libuvm_runtime.rlib'),'-L','dependency='+join(target,'deps'),...native,'-C','link-arg='+obj,
		...linked.objects.flatMap(file => ['-C','link-arg='+file]),
		...linked.linkLibraries.flatMap(lib => ['-l',lib]),'-o',exe]);
	const actual = execute(exe);
	assert.deepEqual(actual,expected);
	console.log('native',level,'matches');
}

// SilicTS opt-in N1 parity probe. Project license not selected.
// Run after node tools/numeric-codemod.mjs --sdk. Never replace public host binaries.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { bindLibrary, prepareNativeBuild } from '../tools/libraries.mjs';
import { buildHostNatives } from '../tools/native-host.mjs';
import { compileSource, compileSourceArtifact } from '../compiler/index.mjs';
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
function probe(){
const narrow:u8[]=[44,9,44];
console.log(narrow.includes(300),narrow.indexOf(44),narrow.lastIndexOf(44),narrow.lastIndexOf(44,undefined));
const src:i32[]=[-1,300,257];
const dst = new Uint8Array(src);
console.log(dst[0],dst[1],dst[2],dst.indexOf(300),dst.includes(44),dst.lastIndexOf(44));
const packed = new PackedArray<i16>(src);
const clamp = new Uint8ClampedArray(4);
clamp.set(packed,1);
console.log(clamp[0],clamp[1],clamp[2],clamp[3],packed.indexOf(-1));
const fractions=new Float32Array([2.5,3.5,-1.1,300.7]);
clamp.set(fractions);
console.log(clamp[0],clamp[1],clamp[2],clamp[3]);
const whole = new Uint8Array(fractions);
console.log(whole[0],whole[1],whole[2],whole[3]);
}
probe();
function clamped(){const a=new Uint8ClampedArray([2.5,3.5,300,-3]); console.log(a[0],a[1],a[2],a[3]); const x=a[0]=3.5; a.fill(258);const y=++a[1];a[2]-=700; console.log(x,a[0],y,a[1],a[2]);}clamped();
function exactElements() {
	const words:u64[] = [9007199254740993,18446744073709551615];
	const values = new PackedArray<u64>(words);
	const copy = new Uint8Array(2);
	copy.set(values);
	console.log(words.indexOf(9007199254740992),values.includes(9007199254740993),copy[0],copy[1]);
	const bytes = new Uint8Array([10,20,30,40]);
	bytes.set(bytes.subarray(0,3),1);
	console.log(bytes[0],bytes[1],bytes[2],bytes[3]);
}
exactElements();
function twice(x:i32):i32 { return x*2; }
function run(cb:(x:u8)=>u8):u8 {return cb(230);}
function same(a:(x:u8)=>u8,b:(y:u8)=>u8):boolean {return a===b;}
console.log(run(twice),same(twice,twice));
function mapBytes() {
	const bytes = new Uint8Array([1,128,255]);
	const scaled = bytes.map(twice);
	console.log(scaled[0],scaled[1],scaled[2]);
}
mapBytes();
function bump(x:i32):i32 { return x+300; }
function mappedClamp() {
	const c = new Uint8ClampedArray(3);
	c.set(([2.5, 3.5, 258]));
	const w = new Uint8Array(c).map(bump);
	const wide = c.map(bump);
	const half = c.map(n => n + 1.5);
	const typed = c.map((n:u8):f32 => n - 0.5);
	console.log(c[0],c[1],c[2],w[0],wide[0],half[0],typed[0]);
}
mappedClamp();
function mixedLiteral() {
	const u:u64 = 9007199254740993;
	const bytes = new Uint8Array([u,3.5]);
	const clamp = new Uint8ClampedArray([u,2.5]);
	const floats = new Float64Array([0.1,0.2]);
	const precise:f64 = 0.1;
	console.log(bytes[0],bytes[1],clamp[0],clamp[1],floats[0]===precise);
}
mixedLiteral();
function take(...items:u8[]) { console.log(items.length,items[0],items[1],items[2]); }
function copySpreads() {
	const raw:i32[] = [-1,300,257];
	const packed = new PackedArray<u64>([9007199254740993,18446744073709551615]);
	const view = new Float32Array([3.5,300.2,-1.5]);
	const bytes:u8[] = [...raw, ...packed, ...view];
	console.log(bytes[0],bytes[1],bytes[2],bytes[3],bytes[4],bytes[5],bytes[6],bytes[7]);
	take(...raw);
	take(...[300,257,-1]);
	const f:f32[] = [1.25,3.5];
	const wider:f64[] = [9,...f,6];
	console.log(wider[1],wider[2],raw[1]);
}
copySpreads();
function shift32():i32 {
	let sum:i32=0;
	for(let i:i32=0;i<32;i++){
		const x=u8(i);
		sum+=(x+1)<<i;
	}
	return sum;
}
function shift33():i32 {
	let sum:i32=0;
	for(let i:i32=0;i<33;i++){
		const x=u8(i);
		sum+=(x+1)<<i;
	}
	return sum;
}
console.log(shift32(),shift33());
function bias(x:i32,y:i32=3):i32 {return x+y;}
function table(n:u64=9007199254740993):u64 {return n+2;}
function sumView():i32 {
	const a = new Uint8Array([1,2,3]);
	let s:i32=0;
	for(let i:i32=0;i<a.length;i++) s+=a[i];
	return s;
}
function sumList():i32 {
	const a:i32[]=[1,2,3];
	let s:i32=0;
	for(let i:i32=0;i<a.length;i++) s+=a[i];
	return s;
}
console.log(bias(2),bias(2,6),table(),sumView(),sumList());
function signedView():i32 {
	const a=new Int16Array([-32768,3,4,-1]);
	let sum:i32=0;
	for(let i:i32=0;i<a.length;i++) sum+=a[i];
	return sum;
}
function wordView():u64 {
	const a=new PackedArray<u64>([1,9007199254740993,5]);
	let sum:u64=0;
	for(let i:i32=0;i<a.length;i++) sum+=a[i];
	return sum;
}
function floatList():f32 {
	const a:f32[]=[0.5,3.25,4.5,-1.25];
	let sum:f32=0;
	for(let i:i32=0;i<a.length;i++) sum+=a[i];
	return sum;
}
function changedBacking():i32 {
	const a=new Uint8Array([1,2,3]);
	const alias=a;
	let sum:i32=0;
	for(let i:i32=0;i<a.length;i++) {sum+=a[i];alias[1]=7;}
	return sum;
}
console.log(signedView(),wordView(),floatList(),changedBacking());
function scan() {
	const m=new Map<u8,i32>();
	const s=new Set<u8>();
	for(let i:i32=0;i<10;i++){ m.set(i,i); s.add(i); }
	let sum:i32=0;
	for(const [k,v] of m) sum+=k+v;
	for(const key of s) sum+=key;
	console.log(m.get(257)??0,s.has(258),sum);
}
scan();
function stepCursor() {
	const m=new Map<i32,u64>([[1,9007199254740995],[2,3]]);
	const it=m.entries();
	let sum:u64=0;
	while (true) {
		const item=it.next();
		if (item.done) break;
		const [key,v]=item.value;
		sum+=v+key;
	}
	return sum;
}
console.log(stepCursor());
interface Lanes { x:i32; y:f32; k:u64; d:f64; }
function laneMath() {
	const p:Lanes={x:1,y:1.5,k:0xffffffffffffffff,d:0.5};
	const alias=p;
	alias.x+=3; p.y*=2; p.k-=1; p.d+=2;
	console.log(p.x,p.y,p.k,p.d);
}
laneMath();
class Base {
	constructor(public n:i32){}
	add(x:i32){this.n+=x;}
	read():i32 {return this.n;}
}
class Derived extends Base {
	constructor(n:i32,public k:u64){super(n);}
	override add(x:i32){this.n+=x*2;this.k++;}
	get value():i32 {return this.n;}
	set value(x:i32){this.n=x;}
}
const derived=new Derived(7,123);
const base:Base=derived;
base.add(2); derived.value-=2;
console.log(derived.read(),derived.k,derived instanceof Base);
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
const { binary: bytes, sourceMap } = compileSourceArtifact(source, options);
assert.equal(bytes.subarray(0,4).toString(), 'UVMd');
writeFileSync(app, bytes);
function execute(exe, args = []) {
	const proc = spawnSync(exe, args, {cwd:root, windowsHide:true});
	if (proc.error) throw proc.error;
	const [frame] = decodeOutput(proc.stdout);
	assert.equal(proc.status,0,frame?.failure ? JSON.stringify(frame.failure) : proc.stderr.toString().slice(-1000));
	assert.equal(frame.faulted,false,frame.failure);
	return frame;
}
const expected = execute(runtime,[app,'--native-registry',shared.registry]);
console.log('interpreter', expected.metrics.instructions, expected.logs);
assert.deepEqual(expected.logs,['10 16785409 3 true 0','18446744073709551614 -9223372036854775808 '+(host64 ? '4294967297' : '4294967295'),'16777217 16777216 -1','16777217 -17','16785409 16785408 16785409','3 7','3 4','42',
	'false 0 2 0','255 44 1 -1 true 1','0 0 255 255 0','2 4 0 255','2 3 0 255',
	'2 4 255 0','4 255 255 255 0','-1 true 1 255','10 10 20 30','204 true','2 0 254','2 4 255 46 255 4 2','1 3 255 2 true',
	'255 44 1 1 255 3 255 0','3 255 44 1','3 44 1 255','1.25 3.5 300',
	'1 34','5 8 9007199254740995 6 6','-32762 9007199254740999 7 11','1 true 135','9007199254741001','4 3 18446744073709551614 2.5','9 124 true']);
// Keep the import ID and arity constant but change the resolved ABI.
const originalRegistry = readFileSync(linked.registryTsv,'utf8');
for (const [signature, message] of [['f32\tf64',/native argument/], ['f64\tf32',/native result/]]) {
	const bad = join(work,'wrong.tsv');
	const changed = originalRegistry.replace('\tf64\tf64\t','\t'+signature+'\t');
	assert.notEqual(changed,originalRegistry);
	writeFileSync(bad,changed);
	assert.throws(() => run(emitter,[app,'--native-registry',bad,'--describe']),message);
}
const generate = (...flags) => run(emitter,[app,'--native-registry',linked.registryTsv,'--native-module',linked.registryRust,
	'--emit-llvm',ir,'--emit-host',host,'--emit-layout',join(work,layoutHeader),'--target-triple',triple,...flags]);
generate();
assert.throws(() => run(emitter,[app,'--native-registry',linked.registryTsv,'--native-module',linked.registryRust,'--emit-llvm',join(work,'blocked.ll'),'--emit-registration',join(work,'blocked.rs'),'--fixed-firmware']),/host only/);
const llvm = readFileSync(ir,'utf8');
const idOf = name => sourceMap.functions.find(fn => fn.name === name).id;
const fast = (name, fixed) => {
	const id = idOf(name);
	const prefix = fixed ? 'define i32 @uvm_aot_fn_'+id+'(' : 'define internal i32 @uvm_aot_fn_'+id+'_fast(';
	const body = (fixed ?? llvm).split(prefix)[1]?.split('\n}')[0];
	assert.ok(body, 'Missing generated code for '+name);
	return body;
};
assert.match(fast('shift32'), /trunc i32 .* to i8/);
assert.match(fast('shift32'), / = shl i32 /);
assert.doesNotMatch(fast('shift32'), /primitive_shift_|@uvm_aot_primitive_(?:op|scalar)\(/);
assert.match(fast('shift33'), /primitive_shift_\d+ = and i32 .*?, 31/);
assert.ok(fast('startup').includes('@uvm_aot_scalar_kernel_'+idOf('bias')+'('));
assert.match(fast('sumList'), /@uvm_aot_machine_length_scalar\(/);
assert.match(fast('sumView'), /@uvm_aot_buffer_get_scalar\(/);
assert.match(fast('laneMath'), /@uvm_aot_field_get_scalar\(/);
for (const name of ['bias','sumView','sumList','laneMath']) {
	assert.doesNotMatch(fast(name), /call .*@uvm_aot_primitive_(?:op|scalar)\(/, name);
}
const loop = /define internal i32 @uvm_aot_fn_1_fast\([^\n]+\n([\s\S]*?)\n}/.exec(llvm)?.[1];
assert.match(loop, /%primitive_\d+ = add i32/);
assert.doesNotMatch(loop, /fadd double|call .*@uvm_aot_(?:primitive_op|primitive_scalar|unbox)\(/);
assert.match(llvm,/call float @llvm\.sqrt\.f32/);
assert.match(llvm,/call double @uvm_machine_pow_f64/);
assert.match(llvm,/call float @uvm_machine_sin_f32/);
assert.match(llvm,/call i32 @uvm_aot_abi2_\d+\(/);
const compile = args => run(clang,['--target='+triple, ...args]);
const prelude = await buildPrelude(work,compile);
for (const [level, fixed] of [['-O0',false], ['-O2',false], ['-O2',true]]) {
	if (fixed) {
		generate('--fixed-shape');
		const shape = readFileSync(ir, 'utf8');
		for (const name of ['sumView','signedView','wordView','sumList','floatList']) {
			const body = fast(name, shape);
			assert.ok(body.includes(name.endsWith('List') ? '@uvm_aot_machine_list_window(' : '@uvm_aot_machine_view_window('), name);
			const load = /byte_load_(\d+):([\s\S]*?)byte_checked_\1:/.exec(body)?.[2];
			assert.match(load, / = load i(?:8|16|64), ptr/, name);
			assert.doesNotMatch(load, /\bcall\b/, name);
		}
		assert.doesNotMatch(fast('changedBacking', shape), /@uvm_aot_machine_view_window\(/);
	}
	const obj = join(work,'app.o'), exe = join(work,'native'+level+suffix);
	compile(['-Wno-override-module', ...prelude.link, '-x', 'ir', level, '-c', ir, '-o', obj]);
	run(rustc, ['--edition=2021','--crate-name','machine_parity',host,'--extern','uvm_runtime='+join(target,'libuvm_runtime.rlib'),'-L','dependency='+join(target,'deps'),...native,'-C','link-arg='+obj,
		...linked.objects.flatMap(file => ['-C','link-arg='+file]),
		...linked.linkLibraries.flatMap(lib => ['-l',lib]),'-o',exe]);
	const actual = execute(exe);
	assert.deepEqual(actual,expected);
	console.log(fixed ? 'native fixed shape' : 'native',level,'matches');
}

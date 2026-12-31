// SilicTS typed ESP transport ownership, limits and cross-language ABI checks.
// Project license not yet selected.
import { toolchainPaths } from '../tools/toolchain-paths.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { findClang } from '../tools/aot.mjs';
import { ensureEspTools } from '../tools/setup-esp.mjs';
const root = resolve(import.meta.dirname, '..');
const includes = join(root, 'platforms/esp32s3/main');
const json = join(process.env.UVM_ESP_IDF || resolve(toolchainPaths().packages, 'esp-idf'), 'components/json/cJSON');
let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }
const options = { skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false, timeout: 60000 };
function run(command, args) {
	const result = spawnSync(command, args, { encoding: 'utf8', windowsHide: true, timeout: 45000 });
	assert.equal(result.error, undefined, result.error?.message);
	assert.equal(result.status, 0, result.stdout + result.stderr);
	return result.stdout;
}
function fixture(callback) {
	assert.ok(clang, missing);
	const output = join(root, 'out'); mkdirSync(output, { recursive: true });
	const directory = mkdtempSync(join(output, 'native-transport-'));
	try { callback(directory); } finally { assert.equal(dirname(directory), output); rmSync(directory, { recursive: true, force: true }); }
}

test('typed native transport owns one bounded allocation and preserves binary, scalar and exact handles', options, () => fixture(directory => {
	writeFileSync(join(directory, 'transport.c'), String.raw`
#include <assert.h>
#include <stdio.h>
#include <time.h>
#include "uvm_native_transport.h"
#include "cJSON.h"
static unsigned allocations,fail_allocation;
static size_t allocated_bytes;
static void *allocate(size_t size){allocations++;allocated_bytes+=size;return fail_allocation?NULL:malloc(size);}
static uvm_native_arguments *copy(const uvm_native_argument *values,uint32_t count,uint8_t **buffer,size_t *length){return uvm_native_copy_arguments(values,count,16384,16384,allocate,buffer,length);}
int main(void){
    char text[]="header \"quoted\"\n";uint8_t binary[]={0,255,128,65};
    uvm_native_argument values[]={
        {.tag=UVM_NATIVE_NULL}, {.tag=UVM_NATIVE_NUMBER,.value.number=-0.0},
        {.tag=UVM_NATIVE_BOOLEAN,.value.boolean=1},
        {.tag=UVM_NATIVE_STRING,.length=sizeof(text)-1,.value.bytes=(uint8_t *)text},
        {.tag=UVM_NATIVE_BUFFER,.length=sizeof(binary),.value.bytes=binary},
        {.tag=UVM_NATIVE_HANDLE,.value.handle={.kind=8,.id=UINT64_MAX,.generation=UINT64_MAX-1}}};
    uint8_t *buffer=NULL;size_t length=0;
    uvm_native_arguments *owner=copy(values,6,&buffer,&length);assert(owner&&allocations==1&&owner->count==6);
    assert(length==4&&buffer!=binary&&!memcmp(buffer,binary,4));
    assert(uvm_native_arg(owner,-1)==NULL&&uvm_native_arg(owner,6)==NULL);
    assert(signbit(uvm_native_number(uvm_native_arg(owner,1))));
    assert(isnan(uvm_native_number(uvm_native_arg(owner,0))));
    assert(uvm_native_arg(owner,2)->value.boolean==1);
    assert(!strcmp(uvm_native_text(uvm_native_arg(owner,3)),text));
    assert(uvm_native_handle_arg(uvm_native_arg(owner,5))->id==UINT64_MAX);
    memset(text,'x',sizeof(text));memset(binary,42,sizeof(binary));
    assert(!strcmp(uvm_native_text(uvm_native_arg(owner,3)),"header \"quoted\"\n")&&buffer[0]==0&&buffer[1]==255);
    uint8_t handle[UVM_NATIVE_HANDLE_BYTES];uvm_native_encode_handle(handle,8,UINT64_MAX,UINT64_MAX-1);
    assert(sizeof(handle)==17&&handle[0]==8&&handle[9]==254);for(unsigned n=1;n<9;n++)assert(handle[n]==255);
    free(owner);
    unsigned before=allocations;
    assert(!copy(values,9,&buffer,&length)&&allocations==before);assert(!copy(NULL,1,&buffer,&length));
    values[0].tag=99;assert(!copy(values,1,&buffer,&length));values[0].tag=UVM_NATIVE_NULL;
    values[0].length=1;assert(!copy(values,1,&buffer,&length));values[0].length=0;
    values[0].tag=UVM_NATIVE_BOOLEAN;values[0].value.boolean=2;assert(!copy(values,1,&buffer,&length));
    values[0]=(uvm_native_argument){.tag=UVM_NATIVE_STRING,.length=3,.value.bytes=(uint8_t *)"a\0b"};assert(!copy(values,1,&buffer,&length));
    values[0].length=16385;assert(!copy(values,1,&buffer,&length));
    values[0]=(uvm_native_argument){.tag=UVM_NATIVE_BUFFER,.length=4097,.value.bytes=binary};assert(!copy(values,1,&buffer,&length));
    values[0].length=1;values[0].value.bytes=NULL;assert(!copy(values,1,&buffer,&length));
    values[0].length=0;values[1]=values[0];assert(!copy(values,2,&buffer,&length));
    assert(allocations==before);fail_allocation=1;assert(!copy(NULL,0,&buffer,&length)&&allocations==before+1);fail_allocation=0;
    owner=copy(NULL,0,&buffer,&length);assert(owner&&!owner->count&&!buffer&&!length);free(owner);
    values[0]=(uvm_native_argument){.tag=UVM_NATIVE_STRING,.length=257,.value.bytes=binary};
    assert(!uvm_native_copy_arguments(values,1,256,8192,allocate,&buffer,&length));
    uint8_t full[4096]={0};values[0]=(uvm_native_argument){.tag=UVM_NATIVE_BUFFER,.length=4096,.value.bytes=full};
    owner=copy(values,1,&buffer,&length);assert(owner&&length==4096&&!memcmp(full,buffer,length));free(owner);

    /* Compare the former C envelope parser with the typed path, excluding
     * Rust serde construction/serialization (also removed). Timing is reported,
     * never a flaky host-speed assertion; allocation count is deterministic. */
    cJSON_Hooks hooks={allocate,free};cJSON_InitHooks(&hooks);
    const char *legacy="[{\"kind\":8,\"id\":42,\"generation\":1},null,5000]";
    allocations=0;allocated_bytes=0;cJSON *parsed=cJSON_Parse(legacy);assert(parsed);cJSON_Delete(parsed);
    unsigned legacy_allocations=allocations;size_t legacy_bytes=allocated_bytes;
    uvm_native_argument write_args[]={{.tag=UVM_NATIVE_HANDLE,.value.handle={.kind=8,.id=42,.generation=1}},
        {.tag=UVM_NATIVE_BUFFER},{.tag=UVM_NATIVE_NUMBER,.value.number=5000}};
    allocations=0;allocated_bytes=0;owner=copy(write_args,3,&buffer,&length);assert(owner);free(owner);
    assert(allocations==1&&legacy_allocations>allocations);
    printf("C envelope allocations: JSON=%u typed=%u; allocated bytes: JSON=%zu typed=%zu\n",legacy_allocations,allocations,legacy_bytes,allocated_bytes);
    const unsigned iterations=50000;clock_t start=clock();
    for(unsigned n=0;n<iterations;n++){parsed=cJSON_Parse(legacy);assert(parsed);cJSON_Delete(parsed);}clock_t middle=clock();
    for(unsigned n=0;n<iterations;n++){owner=copy(write_args,3,&buffer,&length);assert(owner);free(owner);}clock_t end=clock();
    printf("C envelope %u iterations: JSON=%.3f ms typed=%.3f ms (host only)\n",iterations,1000.0*(middle-start)/CLOCKS_PER_SEC,1000.0*(end-middle)/CLOCKS_PER_SEC);
    return 0;
}
`);
	assert.ok(existsSync(join(json, 'cJSON.c')), 'Pinned ESP-IDF cJSON is required for allocation comparison');
	const executable = join(directory, 'transport' + (process.platform === 'win32' ? '.exe' : ''));
	run(clang, ['-std=c11', '-O2', '-Wall', '-Wextra', '-Werror', '-I', includes, '-I', json, join(directory, 'transport.c'), join(json, 'cJSON.c'), '-o', executable]);
	console.log(run(executable, []).trim());
}));

test('Rust descriptors and C owned copies agree on layout, tags, lifetime and full-width handles', options, () => fixture(directory => {
	const rustc = process.env.RUSTC ?? 'rustc';
	const triple = /^host:\s*(\S+)/m.exec(run(rustc, ['-vV']))?.[1];assert.ok(triple);
	writeFileSync(join(directory, 'abi.c'), String.raw`
#include <assert.h>
#include "uvm_native_transport.h"
static uvm_native_arguments *saved;
static uint8_t *buffer;static size_t length;
void check_arguments(const uvm_native_argument *values,uint32_t count,uint32_t size,uint32_t alignment){
    assert(size==sizeof(uvm_native_argument)&&alignment==_Alignof(uvm_native_argument)&&count==6);
    saved=uvm_native_copy_arguments(values,count,256,8192,malloc,&buffer,&length);assert(saved);
    assert(saved->values[0].tag==UVM_NATIVE_NULL);
    assert(uvm_native_number(&saved->values[1])==1.5);
    assert(saved->values[2].tag==UVM_NATIVE_BOOLEAN&&saved->values[2].value.boolean==1);
    assert(!strcmp(uvm_native_text(&saved->values[3]),"owned UTF-8 \xc3\xa9"));
    assert(length==4&&buffer[0]==0&&buffer[1]==255&&buffer[2]==128&&buffer[3]==65);
    const uvm_native_handle *h=uvm_native_handle_arg(&saved->values[5]);assert(h&&h->kind==17&&h->id==UINT64_MAX&&h->generation==UINT64_MAX-1);
}
void check_retained(uint8_t *handle){
    assert(!strcmp(uvm_native_text(&saved->values[3]),"owned UTF-8 \xc3\xa9")&&buffer[1]==255);
    const uvm_native_handle *h=uvm_native_handle_arg(&saved->values[5]);uvm_native_encode_handle(handle,h->kind,h->id,h->generation);free(saved);saved=NULL;
}
`);
	const sourcePath = join(root, 'platforms/esp32s3/src/native_transport.rs').replaceAll('\\', '/');
	writeFileSync(join(directory, 'abi.rs'), String.raw`
extern crate self as uvm_runtime;
pub mod native_async {
    // Transport routing fixture; malformed descriptor validation is exercised
    // against the real OwnedData decoder in runtime/native_data.rs.
    #[derive(Debug,PartialEq)] pub struct OwnedData(Vec<u8>);
    impl OwnedData {pub fn decode_native(bytes:&[u8])->Result<Self,String>{Ok(Self(bytes.to_vec()))}}
    #[derive(Debug)] pub enum StartError { Rejected(String) }
    #[derive(Debug,PartialEq)] pub struct NativeHandle {pub kind:u8,pub id:u64,pub generation:u64}
    pub enum OwnedValue {Null,Number(f64),Boolean(bool),String(String),Buffer(Vec<u8>),Handle(NativeHandle),Data(OwnedData)}
}
` + `#[path=${JSON.stringify(sourcePath)}] mod native_transport;\n` + String.raw`
use native_transport::{Argument,Arguments,decode_handle};
use native_async::{OwnedValue,NativeHandle};
extern "C" { fn check_arguments(args:*const Argument,count:u32,size:u32,alignment:u32);fn check_retained(handle:*mut u8); }
fn main(){
    let values=vec![OwnedValue::Null,OwnedValue::Number(1.5),OwnedValue::Boolean(true),OwnedValue::String("owned UTF-8 \u{e9}".into()),
        OwnedValue::Buffer(vec![0,255,128,65]),OwnedValue::Handle(NativeHandle{kind:17,id:u64::MAX,generation:u64::MAX-1})];
    let args=Arguments::new(&values,256,8192).unwrap();
    unsafe{check_arguments(args.as_ptr(),args.len(),std::mem::size_of::<Argument>() as u32,std::mem::align_of::<Argument>() as u32);}
    drop(args);drop(values); // The worker's owned copy must outlive the request.
    let mut bytes=[0;17];unsafe{check_retained(bytes.as_mut_ptr());}
    assert_eq!(decode_handle(&bytes).unwrap(),NativeHandle{kind:17,id:u64::MAX,generation:u64::MAX-1});
    assert!(decode_handle(&bytes[..16]).is_err());assert!(decode_handle(&[0;18]).is_err());
    assert!(Arguments::new(&[OwnedValue::String("a\0b".into())],256,8192).is_err());
    assert!(Arguments::new(&[OwnedValue::String("x".repeat(257))],256,8192).is_err());
    assert!(Arguments::new(&[OwnedValue::String("xx".into()),OwnedValue::String("xx".into())],256,3).is_err());
    assert!(Arguments::new(&[OwnedValue::Buffer(vec![0;4097])],256,8192).is_err());
    assert!(Arguments::new(&[OwnedValue::Buffer(vec![]),OwnedValue::Buffer(vec![])],256,8192).is_err());
    assert!(Arguments::new(&(0..9).map(|_|OwnedValue::Null).collect::<Vec<_>>(),256,8192).is_err());
    assert_eq!(Arguments::new(&[],256,8192).unwrap().len(),0);
}
`);
	const object = join(directory, 'abi.o'), executable = join(directory, 'abi' + (process.platform === 'win32' ? '.exe' : ''));
	run(clang, [`--target=${triple}`, '-std=c11', '-O2', '-I', includes, '-c', join(directory, 'abi.c'), '-o', object]);
	run(rustc, ['--edition=2021', '--crate-name', 'native_transport_fixture', join(directory, 'abi.rs'), '-C', `link-arg=${object}`, '-o', executable]);
	run(executable, []);
	for(const name of ['network', 'filesystem']) {
		const source = readFileSync(join(root, `platforms/esp32s3/src/${name}.rs`), 'utf8');
		assert.doesNotMatch(source, /serde_json/);
		assert.match(source, /Arguments::new\(&request.arguments/);
	}
}));


test('ESP owner bridges retain completions under backpressure and cancel exactly once', options, () => fixture(directory => {
	const paths = Object.fromEntries(['native_transport', 'network', 'filesystem'].map(name => [name, join(root, `platforms/esp32s3/src/${name}.rs`).replaceAll('\\', '/')]));
	writeFileSync(join(directory, 'owner.rs'), String.raw`
extern crate self as uvm_runtime;
pub mod native_async {
    // Transport routing fixture; malformed descriptor validation is exercised
    // against the real OwnedData decoder in runtime/native_data.rs.
    #[derive(Debug,PartialEq)] pub struct OwnedData(Vec<u8>);
    impl OwnedData {pub fn decode_native(bytes:&[u8])->Result<Self,String>{Ok(Self(bytes.to_vec()))}}
    use std::sync::{Arc,Mutex};
    #[derive(Debug)] pub enum StartError {Rejected(String),Trap(String)}
    pub type OperationId=u64;
    #[derive(Debug,PartialEq)] pub struct NativeHandle {pub kind:u8,pub id:u64,pub generation:u64}
    #[derive(Debug,PartialEq)] pub enum OwnedValue {Null,Number(f64),Boolean(bool),String(String),Buffer(Vec<u8>),Handle(NativeHandle),Data(OwnedData)}
    #[derive(Debug,PartialEq)] pub enum Outcome {Resolved(OwnedValue),Rejected(String)}
    pub struct Request {pub version:u16,pub id:OperationId,pub operation:&'static str,pub arguments:Vec<OwnedValue>}
    pub enum SendErrorKind {Full,Closed,Stale,Duplicate,TooLarge}
    pub struct SendError {pub kind:SendErrorKind,pub outcome:Outcome}
    #[derive(Default)] pub struct State {pub mode:u8,pub outcomes:Vec<Outcome>}
    #[derive(Clone,Default)] pub struct CompletionSender(pub Arc<Mutex<State>>);
    impl CompletionSender {
        pub fn complete(&self,outcome:Outcome)->Result<(),SendError> {
            let mut state=self.0.lock().unwrap();
            let kind=match state.mode {1=>Some(SendErrorKind::Full),2=>Some(SendErrorKind::Closed),3=>Some(SendErrorKind::Stale),4=>Some(SendErrorKind::Duplicate),5=>Some(SendErrorKind::TooLarge),_=>None};
            if let Some(kind)=kind {Err(SendError{kind,outcome})} else {state.outcomes.push(outcome);Ok(())}
        }
    }
}
` + Object.entries(paths).map(([name, path]) => `#[path=${JSON.stringify(path)}] mod ${name};`).join('\n') + String.raw`
use native_async::*;
use native_transport::Argument;
use std::sync::{Mutex,LazyLock};
#[derive(Default)] struct Transport {token:u64,delivered:bool,kind:i32,payload:Vec<u8>,acks:usize,cancels:usize,submits:usize,polls:usize}
static BRIDGES:LazyLock<Mutex<[Transport;2]>>=LazyLock::new(||Mutex::new([Transport::default(),Transport::default()]));
fn submit(index:usize,token:u64,operation:u32,arguments:*const Argument,count:u32)->i32 {
    assert!(operation!=0&&count<=8&&!arguments.is_null());let mut bridges=BRIDGES.lock().unwrap();let bridge=&mut bridges[index];
    assert_eq!(bridge.token,0);bridge.token=token;bridge.delivered=false;bridge.submits+=1;0
}
// Lends the payload until acknowledge/cancel, like the C workers.
unsafe fn next(index:usize,token:*mut u64,kind:*mut i32,number:*mut f64,bytes:*mut *const u8,length:*mut u32)->i32 {
    let mut bridges=BRIDGES.lock().unwrap();let bridge=&mut bridges[index];bridge.polls+=1;
    if bridge.token==0||bridge.delivered{return 0;}
    *token=bridge.token;*kind=bridge.kind;*number=2.5;*length=bridge.payload.len() as u32;
    *bytes=bridge.payload.as_ptr();bridge.delivered=true;1
}
fn acknowledge(index:usize,token:u64){let mut bridges=BRIDGES.lock().unwrap();let b=&mut bridges[index];assert_eq!(b.token,token);b.token=0;b.acks+=1;}
fn cancel(index:usize,token:u64){let mut bridges=BRIDGES.lock().unwrap();let b=&mut bridges[index];assert_eq!(b.token,token);b.token=0;b.cancels+=1;}
macro_rules! bridge_ffi {($index:expr,$submit:ident,$next:ident,$ack:ident,$cancel:ident,$shutdown:ident)=>{
    #[no_mangle] extern "C" fn $submit(token:u64,operation:u32,args:*const Argument,count:u32)->i32{submit($index,token,operation,args,count)}
    #[no_mangle] unsafe extern "C" fn $next(token:*mut u64,kind:*mut i32,number:*mut f64,bytes:*mut *const u8,length:*mut u32)->i32{next($index,token,kind,number,bytes,length)}
    #[no_mangle] extern "C" fn $ack(token:u64){acknowledge($index,token)}
    #[no_mangle] extern "C" fn $cancel(token:u64){cancel($index,token)}
    #[no_mangle] extern "C" fn $shutdown()->i32{assert_eq!(BRIDGES.lock().unwrap()[$index].token,0);0}
};}
bridge_ffi!(0,uvm_network_submit,uvm_network_next,uvm_network_acknowledge,uvm_network_cancel,uvm_network_shutdown);
bridge_ffi!(1,uvm_filesystem_submit,uvm_filesystem_next,uvm_filesystem_acknowledge,uvm_filesystem_cancel,uvm_filesystem_shutdown);
#[no_mangle] extern "C" fn uvm_filesystem_ready()->i32{1}
fn request(operation:&'static str,id:u64)->Request {Request{version:1,id,operation,arguments:vec![OwnedValue::Number(1.5)]}}
fn set_handle(index:usize,kind:u8){let mut bridges=BRIDGES.lock().unwrap();let b=&mut bridges[index];b.kind=4;b.payload=vec![kind];b.payload.extend(u64::MAX.to_le_bytes());b.payload.extend((u64::MAX-1).to_le_bytes());}
macro_rules! verify_bridge {($ty:ty,$index:expr,$kind:expr,$operation:expr)=>{{
    let request=|id:u64|request($operation,id);
    let unknown=Request{operation:"silicts.unknown",..request(60)};assert!(<$ty>::default().start(unknown,CompletionSender::default()).is_err());
    let mut bridge=<$ty>::default();let sender=CompletionSender::default();set_handle($index,$kind);
    sender.0.lock().unwrap().mode=1;bridge.start(request(1),sender.clone()).unwrap();bridge.poll().unwrap();bridge.poll().unwrap();
    {let s=sender.0.lock().unwrap();assert!(s.outcomes.is_empty());let b=BRIDGES.lock().unwrap();assert_eq!(b[$index].acks,0);assert_ne!(b[$index].token,0);}
    sender.0.lock().unwrap().mode=0;bridge.poll().unwrap();
    assert_eq!(sender.0.lock().unwrap().outcomes,vec![Outcome::Resolved(OwnedValue::Handle(NativeHandle{kind:$kind,id:u64::MAX,generation:u64::MAX-1}))]);
    assert_eq!(BRIDGES.lock().unwrap()[$index].acks,1);
    sender.0.lock().unwrap().mode=1;bridge.start(request(2),sender.clone()).unwrap();bridge.poll().unwrap();bridge.cancel(2);bridge.poll().unwrap();
    assert_eq!(sender.0.lock().unwrap().outcomes.len(),1);assert_eq!(BRIDGES.lock().unwrap()[$index].cancels,1);
    for mode in 2..=5 {sender.0.lock().unwrap().mode=mode;bridge.start(request(mode as u64+10),sender.clone()).unwrap();assert_eq!(bridge.poll().is_err(),mode==5);}
    assert_eq!(BRIDGES.lock().unwrap()[$index].cancels,5);
    let before=BRIDGES.lock().unwrap()[$index].submits;
    let invalid=Request{arguments:vec![OwnedValue::String("a\0b".into())],..request(40)};assert!(bridge.start(invalid,sender.clone()).is_err());
    assert_eq!(BRIDGES.lock().unwrap()[$index].submits,before);
    sender.0.lock().unwrap().mode=0;
    {let mut b=BRIDGES.lock().unwrap();b[$index].kind=4;b[$index].payload=vec![0;16];}
    bridge.start(request(50),sender.clone()).unwrap();assert!(bridge.poll().is_err());bridge.shutdown();
    assert_eq!(BRIDGES.lock().unwrap()[$index].cancels,6);
}};}
fn main(){verify_bridge!(network::Network,0,8,"silicts.tcp.accept");verify_bridge!(filesystem::Filesystem,1,17,"silicts.fs.open");assert!(filesystem::Filesystem::default().ready());}
`);
	const executable = join(directory, 'owner' + (process.platform === 'win32' ? '.exe' : ''));
	run(process.env.RUSTC ?? 'rustc', ['--edition=2021', '--crate-name', 'native_owner_fixture', join(directory, 'owner.rs'), '-o', executable]);
	run(executable, []);
}));


test('Xtensa32 C and Rust transport layouts agree under the actual ESP toolchains', options, async context => {
	let tools;
	try { tools = await ensureEspTools(); } catch (error) {
		if (process.env.UVM_REQUIRE_ESP === '1') throw error;
		context.skip(error.message); return;
	}
	const target = resolve(root, process.env.UVM_FIRMWARE_CARGO_TARGET_DIR ?? tools.paths.cargoTarget);
	const deps = [target, join(target, 'opt2')].map(dir => join(dir, 'xtensa-esp32s3-espidf/release/deps')).find(existsSync);
	const libraries = name => deps ? readdirSync(deps)
		.filter(file => file.startsWith(`lib${name}-`) && file.endsWith('.rlib'))
		.map(file => join(deps, file)).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs) : [];
	const cores = libraries('core'), builtins = libraries('compiler_builtins');
	if (!cores.length || !builtins.length) {
		const message = 'Build one ESP firmware first to cache target core/compiler_builtins for layout assertions';
		assert.notEqual(process.env.UVM_REQUIRE_ESP, '1', message); context.skip(message); return;
	}
	fixture(directory => {
		writeFileSync(join(directory, 'xtensa.c'), String.raw`
#include "uvm_native_transport.h"
_Static_assert(sizeof(void*)==4,"Xtensa pointer width");
_Static_assert(sizeof(uvm_native_handle)==24&&_Alignof(uvm_native_handle)==8,"handle layout");
_Static_assert(offsetof(uvm_native_handle,id)==0&&offsetof(uvm_native_handle,generation)==8&&offsetof(uvm_native_handle,kind)==16,"handle offsets");
_Static_assert(sizeof(uvm_native_value)==24&&_Alignof(uvm_native_value)==8,"union layout");
_Static_assert(sizeof(uvm_native_argument)==32&&_Alignof(uvm_native_argument)==8,"argument layout");
_Static_assert(offsetof(uvm_native_argument,tag)==0&&offsetof(uvm_native_argument,length)==4&&offsetof(uvm_native_argument,value)==8,"argument offsets");
_Static_assert(sizeof(uvm_native_arguments)==8&&offsetof(uvm_native_arguments,values)==8,"owned array alignment");
`);
		let result = spawnSync(tools.gcc, ['-std=c11', '-fsyntax-only', '-I', includes, join(directory, 'xtensa.c')], { env: tools.env, encoding: 'utf8', windowsHide: true, timeout: 20000 });
		assert.equal(result.error, undefined); assert.equal(result.status, 0, result.stdout + result.stderr);
		// Compile the actual repr(C) definitions, without rebuilding std or the
		// shared firmware crate; cached target libraries supply core intrinsics.
		const source = readFileSync(join(root, 'platforms/esp32s3/src/native_transport.rs'), 'utf8');
		const types = source.slice(source.indexOf('#[repr(C)]'), source.indexOf('const NULL:'));
		assert.ok(types.includes('pub struct Argument') && types.includes('pub union Value'));
		writeFileSync(join(directory, 'xtensa.rs'), '#![no_std]\nuse core::mem::{size_of,align_of,offset_of};\n' + types + String.raw`
const _: () = {
    assert!(size_of::<*const u8>()==4);
    assert!(size_of::<Handle>()==24&&align_of::<Handle>()==8);
    assert!(offset_of!(Handle,id)==0&&offset_of!(Handle,generation)==8&&offset_of!(Handle,kind)==16);
    assert!(size_of::<Value>()==24&&align_of::<Value>()==8);
    assert!(size_of::<Argument>()==32&&align_of::<Argument>()==8);
    assert!(offset_of!(Argument,tag)==0&&offset_of!(Argument,length)==4&&offset_of!(Argument,value)==8);
};
`);
		let success = false;
		outer: for (const core of cores) for (const builtin of builtins) {
			result = spawnSync(tools.rustc, ['--edition=2021', '--crate-type=lib', '--target=xtensa-esp32s3-espidf', '--emit=metadata',
				'--extern', `core=${core}`, '--extern', `compiler_builtins=${builtin}`, '-L', `dependency=${deps}`,
				join(directory, 'xtensa.rs'), '-o', join(directory, 'xtensa.rmeta')], { env: tools.env, encoding: 'utf8', windowsHide: true, timeout: 20000 });
			assert.equal(result.error, undefined);
			if (result.status === 0) { success = true; break outer; }
			// Cached std builds can have several incompatible feature hashes.
			// Retry dependency resolution only; an ABI assertion must fail now.
			assert.match(result.stderr, /error\[E046[03]\]/, result.stdout + result.stderr);
			assert.doesNotMatch(result.stderr, /error\[E0080\]/, result.stdout + result.stderr);
		}
		assert.ok(success, result.stdout + result.stderr);
	});
});

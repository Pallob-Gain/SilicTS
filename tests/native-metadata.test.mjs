// SilicTS native metadata descriptor regression. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { findClang } from '../tools/aot.mjs';

const root = resolve('.');
const includes = join(root, 'platforms/esp32s3/main');
let clang, missing;
try {
	clang = findClang();
} catch (error) {
	missing = error.message;
}

function run(command, args) {
	const p = spawnSync(command, args, {
		cwd: root,
		encoding: 'utf8',
		windowsHide: true,
		timeout: command === (process.env.CARGO ?? 'cargo') ? 300000 : 30000,
	});
	assert.equal(p.error, undefined);
	assert.equal(p.status, 0, p.stdout + p.stderr);
	return p.stdout;
}

function slice(source, start, end) {
	const from = source.indexOf(start), to = source.indexOf(end, from);
	assert.ok(from >= 0 && to > from, `${start} must precede ${end}`);
	return source.slice(from, to);
}

test('HTTP and exact network/storage metadata use bounded typed descriptors without JSON', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false,
}, () => {
	assert.ok(clang, missing);
	mkdirSync(join(root, 'out'), { recursive: true });
	const dir = mkdtempSync(join(root, 'out', 'native-metadata-'));
	try {
		const source = readFileSync(join(includes, 'uvm_network.c'), 'utf8').replaceAll('\r\n', '\n');
		assert.doesNotMatch(source, /cJSON/);
		const helpers = slice(source, 'static void data_result(', 'static void deadline(');
		// Request metadata belongs to the HTTP server group, guarded with its helpers.
		const writer = slice(source, 'static void request_metadata(', 'static void interrupt_request(');
		// The admission bound is still the escaped JSON size of the old reply, so
		// accepted requests are unchanged; the device never builds that text.
		const value = '\b\f\n\r\t\u0001\\"é';
		const escaped = Buffer.byteLength(JSON.stringify({ method: 'GET', path: '/a"b', headers: { 'x-test': value } }));
		writeFileSync(join(dir, 'test.c'), String.raw`
#include <assert.h>
#include <stdio.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include "uvm_native_data.h"
#define UVM_WITH_HTTP_SERVER 1
#define CHUNK 4096
#define RESULT_DATA 6
typedef struct {int result_kind;uint8_t *output;size_t output_len;} job_t;
typedef struct {int method;char *request_headers;unsigned request_headers_count;} resource_t;
static void result_owned(job_t*j,int kind,uint8_t*bytes,size_t n){j->result_kind=kind;j->output=bytes;j->output_len=n;}
static void fail(job_t*j,const char*message){(void)message;j->result_kind=5;}
static const char *http_method_str(int method){assert(method==1);return "GET";}
` + helpers + writer + String.raw`
int main(int argc,char**argv){assert(argc==3);
 static char block[]="/a\"b\0x-test\0\b\f\n\r\t\1\\\"\xc3\xa9";
 assert(request_metadata_size("GET",block,1)==${escaped});
 assert(request_metadata_size("GET",block,0)==strlen("{\"method\":\"GET\",\"path\":\"/a\\\"b\",\"headers\":{}}"));
 resource_t r={.method=1,.request_headers=block,.request_headers_count=1};job_t typed={0};
 request_metadata(&typed,&r);assert(typed.result_kind==RESULT_DATA&&typed.output_len>4&&!memcmp(typed.output,"UMD\1",4));
 FILE *file=fopen(argv[1],"wb");assert(file);assert(fwrite(typed.output,1,typed.output_len,file)==typed.output_len);fclose(file);free(typed.output);
 uvm_data_writer w=uvm_data_begin();uint8_t bytes[16384]={0};uvm_data_raw(&w,bytes,sizeof(bytes));assert(w.failed&&w.length==4&&w.capacity<=16384);
 job_t failed={0};data_result(&failed,&w);assert(failed.result_kind==5&&!failed.output);
 w=uvm_data_begin();uvm_data_number(&w,0.0/0.0);assert(w.failed);free(w.bytes);
 w=uvm_data_begin();uvm_data_object(&w,2);
 uvm_data_field_u16(&w,"port",UINT16_MAX);uvm_data_field_i64(&w,"size",INT64_MAX);assert(!w.failed);
 file=fopen(argv[2],"wb");assert(file);assert(fwrite(w.bytes,1,w.length,file)==w.length);fclose(file);free(w.bytes);
 return 0;}
`);
		const binary = join(dir, 'writer' + (process.platform === 'win32' ? '.exe' : ''));
		run(clang, ['-std=c11', '-O2', '-I', includes, join(dir, 'test.c'), '-o', binary]);
		const data = join(dir, 'metadata.bin');
		const exact = join(dir, 'exact.bin');
		run(binary, [data, exact]);
		writeFileSync(join(dir, 'reader.rs'), String.raw`
use uvm_runtime::native_async::OwnedData;
fn main(){let bytes=std::fs::read(std::env::args().nth(1).unwrap()).unwrap();
 let value=OwnedData::decode_native(&bytes).unwrap();assert_eq!(value,OwnedData::Object(vec![("method".into(),OwnedData::String("GET".into())),("path".into(),OwnedData::String("/a\"b".into())),("headers".into(),OwnedData::Object(vec![("x-test".into(),OwnedData::String("\u{8}\u{c}\n\r\t\u{1}\\\"\u{e9}".into()))]))]));
 for n in 0..bytes.len(){assert!(OwnedData::decode_native(&bytes[..n]).is_err());}
 let exact=std::fs::read(std::env::args().nth(2).unwrap()).unwrap();
 assert_eq!(OwnedData::decode_native(&exact).unwrap(),OwnedData::Object(vec![
  ("port".into(),OwnedData::U16(u16::MAX)),("size".into(),OwnedData::I64(i64::MAX))
 ]));
}
`);
		// The normal workspace build supplies this library, as for other SDK fixtures.
		const target = resolve(process.env.CARGO_TARGET_DIR ?? join(root, 'target'), 'debug');
		const reader = join(dir, 'reader' + (process.platform === 'win32' ? '.exe' : ''));
		const messages = run(process.env.CARGO ?? 'cargo', ['build', '-p', 'uvm-runtime', '--message-format=json']);
		const paths = [...new Set(messages.split(/\r?\n/).filter(Boolean).flatMap(line => {
			const message = JSON.parse(line);
			return message.reason === 'build-script-executed' ? (message.linked_paths ?? []) : [];
		}))];
		run(process.env.RUSTC ?? 'rustc', [
			'--edition=2021', join(dir, 'reader.rs'),
			'--extern', 'uvm_runtime=' + join(target, 'libuvm_runtime.rlib'),
			'-L', 'dependency=' + join(target, 'deps'),
			...paths.flatMap(path => ['-L', path]), '-o', reader,
		]);
		run(reader, [data, exact]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

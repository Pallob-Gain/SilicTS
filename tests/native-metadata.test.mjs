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

test('native metadata writer matches legacy values and its bounded descriptor decodes without JSON', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false,
}, () => {
	assert.ok(clang, missing);
	mkdirSync(join(root, 'out'), { recursive: true });
	const dir = mkdtempSync(join(root, 'out', 'native-metadata-'));
	try {
		const source = readFileSync(join(includes, 'uvm_network.c'), 'utf8').replaceAll('\r\n', '\n');
		const helpers = source.slice(source.indexOf('static void data_value('), source.indexOf('static void deadline('));
		assert.ok(helpers.includes('metadata_result') && helpers.includes('metadata_json_size'));
		writeFileSync(join(dir, 'test.c'), String.raw`
#include <assert.h>
#include <stdio.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include "cJSON.h"
#include "uvm_native_data.h"
#define CHUNK 4096
#define RESULT_STRING 2
#define RESULT_DATA 6
typedef struct {bool typed;int kind;uint8_t *bytes;size_t length;} job_t;
static void result(job_t*j,int kind,const void*bytes,size_t n){free(j->bytes);j->kind=kind;j->bytes=malloc(n+1);assert(j->bytes);memcpy(j->bytes,bytes,n);j->bytes[n]=0;j->length=n;}
static void fail(job_t*j,const char*message){result(j,5,message,strlen(message));}
` + helpers + String.raw`
int main(int argc,char**argv){assert(argc==2);job_t legacy={0},typed={.typed=true};
 cJSON *metadata=cJSON_CreateObject();cJSON_AddStringToObject(metadata,"path","/a\"b");cJSON *headers=cJSON_AddObjectToObject(metadata,"headers");cJSON_AddStringToObject(headers,"x-test","\b\f\n\r\t\1\\\"\xc3\xa9");
 char *json=cJSON_PrintUnformatted(metadata);assert(json&&metadata_json_size(metadata,0)==strlen(json));free(json);
 metadata_result(&legacy,metadata);metadata_result(&typed,metadata);assert(legacy.kind==2&&typed.kind==6&&typed.length>4&&!memcmp(typed.bytes,"UMD\1",4));
 FILE *file=fopen(argv[1],"wb");assert(file);assert(fwrite(typed.bytes,1,typed.length,file)==typed.length);fclose(file);
 json_result(&legacy,cJSON_Duplicate(metadata,true));assert(legacy.kind==2);cJSON_Delete(metadata);free(legacy.bytes);free(typed.bytes);
 uvm_data_writer w=uvm_data_begin();uint8_t bytes[16384]={0};uvm_data_raw(&w,bytes,sizeof(bytes));assert(w.failed&&w.length==4&&w.capacity<=16384);free(w.bytes);
 w=uvm_data_begin();uvm_data_number(&w,0.0/0.0);assert(w.failed);free(w.bytes);
 return 0;}
`);
		const json = join(root, '.cache/esp/esp-idf/components/json/cJSON');
		const binary = join(dir, 'writer' + (process.platform === 'win32' ? '.exe' : ''));
		run(clang, ['-std=c11', '-O2', '-I', includes, '-I', json, join(dir, 'test.c'), join(json, 'cJSON.c'), '-o', binary]);
		const data = join(dir, 'metadata.bin');
		run(binary, [data]);
		writeFileSync(join(dir, 'reader.rs'), String.raw`
use uvm_runtime::native_async::OwnedData;
fn main(){let bytes=std::fs::read(std::env::args().nth(1).unwrap()).unwrap();
 let value=OwnedData::decode_native(&bytes).unwrap();assert_eq!(value,OwnedData::Object(vec![("path".into(),OwnedData::String("/a\"b".into())),("headers".into(),OwnedData::Object(vec![("x-test".into(),OwnedData::String("\u{8}\u{c}\n\r\t\u{1}\\\"\u{e9}".into()))]))]));
 for n in 0..bytes.len(){assert!(OwnedData::decode_native(&bytes[..n]).is_err());}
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
		run(reader, [data]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

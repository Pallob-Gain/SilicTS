// SilicTS ESP TLS retry ownership regression. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { findClang } from '../tools/aot.mjs';
const root = resolve(import.meta.dirname, '..');
let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }
test('ESP TLS writers retain retry buffers and close cancels or excludes pending I/O', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false, timeout: 30000,
}, () => {
	assert.ok(clang, missing);
	const source = readFileSync(join(root, 'platforms/esp32s3/main/uvm_network_transports.h'), 'utf8').replaceAll('\r\n', '\n');
	const tls = source.slice(source.indexOf('static void tls_operation('), source.indexOf('#ifdef UVM_WITH_WEBSOCKET'));
	const io = tls.match(/    bool reading=op==UVM_NET_TLS_READ,writing=op==UVM_NET_TLS_WRITE;([\s\S]*?)\n}\n#endif/)?.[0].replace(/\n}\n#endif$/, '');
	const close = tls.match(/    if\(op==UVM_NET_TLS_CLOSE\)\{([\s\S]*?)\n    }\n    if\(op==UVM_NET_TLS_INFO\)/)?.[1];
	assert.ok(io && close, 'Native TLS I/O and close implementations must be available for injection');
	mkdirSync(join(root, 'out'), { recursive: true }); const directory = mkdtempSync(join(root, 'out', 'tls-native-test-'));
	writeFileSync(join(directory, 'test.c'), String.raw`
#include <assert.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include "uvm_network_ops.h"
#define CHUNK 4096
#define TLS_SOCKET 7
#define RESULT_NUMBER 1
#define RESULT_BUFFER 3
typedef struct { uint64_t token; unsigned char *input; size_t input_len; int phase; int64_t deadline; double number; bool failed,done,timed_out,waiting,wait_write; } job_t;
typedef struct { uint64_t tls_writer; bool tls_closing; int kind; void *tls; } resource_t;
static unsigned writes,reads,closes,releases;
static bool block_write,block_close;
static const unsigned char *retry_buffer;
static size_t retry_length;
static bool tls_pending(int status){return status==-2||status==-3;}
static bool expired(job_t *job){return job->timed_out;}
static int64_t now_ms(void){return 1000;}
static double number_arg(job_t *job,int index){(void)job;(void)index;return 4096;}
static bool integer(double value,unsigned minimum,unsigned maximum){return value>=minimum&&value<=maximum;}
static void *payload_allocate(size_t bytes){return malloc(bytes);}
static void fail(job_t *job,const char *message){assert(message);job->failed=true;}
static void release(resource_t *resource){releases++;memset(resource,0,sizeof(*resource));}
static void result(job_t *job,int kind,const void *bytes,size_t length){(void)kind;(void)bytes;(void)length;job->done=true;}
static void result_owned(job_t *job,int kind,void *bytes,size_t length){result(job,kind,bytes,length);free(bytes);}
static void void_result(job_t *job){job->done=true;}
/* A pending mbedTLS call sleeps on its socket in the direction it reported. */
static void tls_wait(job_t *job,resource_t *resource,int status){assert(resource&&tls_pending(status));job->waiting=true;job->wait_write=status==-3;}
static void *esp_tls_get_ssl_context(void *tls){return tls;}
static int mbedtls_ssl_close_notify(void *tls){assert(tls);closes++;return block_close?-2:0;}
static int esp_tls_conn_read(void *tls,void *bytes,size_t length){assert(tls&&bytes&&length);reads++;return -2;}
static int esp_tls_conn_write(void *tls,const unsigned char *bytes,size_t length){
    assert(tls);writes++;
    if(retry_buffer){assert(bytes==retry_buffer&&length==retry_length);}
    if(block_write){retry_buffer=bytes;retry_length=length;return -2;}
    retry_buffer=NULL;return (int)length;
}
static void io_operation(job_t *j,resource_t *r,int op){
` + io + String.raw`
}
static void close_operation(job_t *j,resource_t *r){
` + close + String.raw`
}
int main(void){
    unsigned char a[]={1,2},b[]={3,4,5};int session;
    resource_t socket={.kind=TLS_SOCKET,.tls=&session};
    job_t first={.token=1,.input=a,.input_len=sizeof(a)},second={.token=2,.input=b,.input_len=sizeof(b)};
    resource_t open={.kind=TLS_SOCKET,.tls=&session};job_t reader={.token=8};
    io_operation(&reader,&open,UVM_NET_TLS_READ);assert(reader.waiting&&!reader.wait_write&&!reader.failed&&!reader.done&&reads==1);
    block_write=true;io_operation(&first,&socket,UVM_NET_TLS_WRITE);assert(writes==1&&socket.tls_writer==1&&!first.done&&first.waiting);
    io_operation(&second,&socket,UVM_NET_TLS_WRITE);assert(writes==1&&!second.done&&!second.failed);
    second.timed_out=true;io_operation(&second,&socket,UVM_NET_TLS_WRITE);assert(second.failed&&writes==1&&socket.tls_writer==1&&!releases);
    second=(job_t){.token=2,.input=b,.input_len=sizeof(b)};
    block_write=false;io_operation(&first,&socket,UVM_NET_TLS_WRITE);assert(first.done&&writes==2&&!socket.tls_writer);
    io_operation(&second,&socket,UVM_NET_TLS_WRITE);assert(second.done&&writes==3&&!socket.tls_writer);
    first=(job_t){.token=3,.input=a,.input_len=sizeof(a)};block_write=true;
    io_operation(&first,&socket,UVM_NET_TLS_WRITE);assert(socket.tls_writer==3);
    job_t closing={.token=4};close_operation(&closing,&socket);assert(closing.done&&releases==1&&!closes);retry_buffer=NULL;
    socket=(resource_t){.kind=TLS_SOCKET,.tls=&session};closing=(job_t){.token=5};block_close=true;
    close_operation(&closing,&socket);assert(socket.tls_closing&&closes==1&&!closing.done&&closing.waiting);
    job_t late={.token=6,.input=a,.input_len=sizeof(a)};unsigned previous=writes;
    io_operation(&late,&socket,UVM_NET_TLS_WRITE);assert(late.failed&&writes==previous);
    late=(job_t){.token=7};io_operation(&late,&socket,UVM_NET_TLS_READ);assert(late.failed&&reads==1);
    block_close=false;close_operation(&closing,&socket);assert(closing.done&&releases==2&&closes==2);
    return 0;
}
`);
	const binary = join(directory, process.platform === 'win32' ? 'test.exe' : 'test');
	const built = spawnSync(clang, ['-std=c11', '-Wall', '-Werror', '-I', join(root, 'platforms/esp32s3/main'), join(directory, 'test.c'), '-o', binary], { encoding: 'utf8', windowsHide: true });
	assert.equal(built.status, 0, built.stderr || built.stdout);
	const ran = spawnSync(binary, [], { encoding: 'utf8', windowsHide: true }); assert.equal(ran.status, 0, ran.stderr || ran.stdout);
});

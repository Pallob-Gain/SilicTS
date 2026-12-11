// SilicTS ESP transport cancellation ownership regression. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { findClang } from '../tools/aot.mjs';
const root = resolve(import.meta.dirname, '..');
let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }
test('ESP cancellation retains a pending WSS write until concurrent I/O releases its owner', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false, timeout: 30000,
}, () => {
	assert.ok(clang, missing);
	const native = readFileSync(join(root, 'platforms/esp32s3/main/uvm_network.c'), 'utf8').replaceAll('\r\n', '\n');
	const transports = readFileSync(join(root, 'platforms/esp32s3/main/uvm_network_transports.h'), 'utf8').replaceAll('\r\n', '\n');
	// The HTTP server group's wakeup helper follows; stop before its guard.
	const cancellation = native.slice(native.indexOf('static bool cancel_resource('), native.indexOf('#ifdef UVM_WITH_HTTP_SERVER\nstatic bool http_wakeup_pending('));
	const workerStart = native.indexOf('            abandon_dns(j->token);', native.indexOf('static void worker('));
	const workerCancellation = native.slice(workerStart, native.indexOf('\n        } else {', workerStart));
	const websocket = transports.slice(transports.indexOf('static void ws_operation('));
	const io = websocket.slice(websocket.indexOf('    if(!reading&&!writing)'), websocket.lastIndexOf('\n}\n#endif'));
	assert.ok(cancellation && workerCancellation && io.includes('uvm_ws_io_pending'));
	mkdirSync(join(root, 'out'), { recursive: true });
	const directory = mkdtempSync(join(root, 'out', 'network-cancellation-test-'));
	writeFileSync(join(directory, 'test.c'), String.raw`
#include <assert.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include "uvm_network_request.h"
#include "uvm_native_transport.h"
#include "uvm_network_ops.h"
#define UVM_WITH_HTTP_SERVER 1 /* Server listeners and WSS requests are under test. */
#define RESOURCES 4
#define HTTP_SERVER 3
#define RESOURCE_HTTP_REQUEST 4
#define TLS_SOCKET 7
#define WS_SOCKET 8
#define CHUNK 4096
#define READY 1
#define WAITING 5
#define RESULT_NUMBER 1
#define RESULT_BUFFER 3
#define SOL_SOCKET 1
#define SO_RCVTIMEO 2
#define SO_SNDTIMEO 3
#define portENTER_CRITICAL(value) ((void)0)
#define portEXIT_CRITICAL(value) ((void)0)
struct timeval { long tv_sec,tv_usec; };
typedef int httpd_req_t;
typedef struct { uint64_t token,created; int op; uvm_native_arguments *args; unsigned char *input,*output; size_t input_len; int phase,state; int64_t deadline,wake_at; double number; bool failed,done,cancel_wait; } job_t;
typedef struct { int kind; uint64_t id,parent,ws_writer; uvm_http_owner owner; } resource_t;
static resource_t resources[RESOURCES];
static unsigned workers_active,workers_blocked,interrupts,releases,writes,freed_buffers;
static uint64_t wifi_owner_token;
static unsigned char *tracked_buffer;
static const unsigned char *retry_buffer;
static size_t retry_length;
static void tracked_free(void *bytes){if(bytes&&bytes==tracked_buffer){freed_buffers++;tracked_buffer=NULL;}free(bytes);}
#define free tracked_free
static const uvm_native_argument *arg(job_t *job,int index){return uvm_native_arg(job->args,index);}
static resource_t *by_id(uint64_t id){for(unsigned i=0;i<RESOURCES;i++)if(resources[i].kind&&resources[i].id==id)return &resources[i];return NULL;}
static void interrupt_request(void *request){assert(request);interrupts++;}
static void complete_request(void *request){assert(request);}
static void release_request(resource_t *resource,bool close){
    if(close)uvm_http_interrupt(&resource->owner,interrupt_request);
    assert(uvm_http_dispose(&resource->owner,complete_request));releases++;memset(resource,0,sizeof(*resource));
}
static void release(resource_t *resource){
    assert(!resource->owner.busy);
    if(resource->kind==HTTP_SERVER)for(unsigned i=0;i<RESOURCES;i++)if(resources[i].kind&&resources[i].parent==resource->id)release_request(&resources[i],true);
    if(resource->owner.request)release_request(resource,true);else{releases++;memset(resource,0,sizeof(*resource));}
}
static void lock(void){}
static void unlock(void){}
static void abandon_dns(uint64_t token){(void)token;}
static void stop_wifi(void){assert(false);}
static void deadline(job_t *job,int index,int fallback){(void)job;(void)index;(void)fallback;}
static bool expired(job_t *job){(void)job;return false;}
static int64_t now_ms(void){return 1000;}
static double number_arg(job_t *job,int index){(void)job;(void)index;return 4096;}
static bool integer(double value,unsigned minimum,unsigned maximum){return value>=minimum&&value<=maximum;}
static void *payload_allocate(size_t count){return malloc(count);}
static void fail(job_t *job,const char *message){assert(message);job->failed=true;}
static void result(job_t *job,int kind,const void *bytes,size_t length){(void)kind;(void)bytes;(void)length;job->done=true;}
static void result_owned(job_t *job,int kind,void *bytes,size_t length){result(job,kind,bytes,length);free(bytes);}
static int httpd_req_to_sockfd(httpd_req_t *request){assert(request);return 1;}
static int setsockopt(int fd,int level,int option,const void *value,size_t length){(void)fd;(void)level;(void)option;(void)value;(void)length;return 0;}
static int uvm_ws_stream_read(httpd_req_t *request,char *bytes,size_t length){assert(request&&bytes&&length);return -2;}
static int httpd_send(httpd_req_t *request,const char *bytes,size_t length){
    assert(request);writes++;
    if(retry_buffer)assert(bytes==(const char *)retry_buffer&&length==retry_length);
    retry_buffer=(const unsigned char *)bytes;retry_length=length;return -2;
}
static bool uvm_ws_io_pending(int status){return status==-2;}
static bool uvm_ws_io_wants_write(int status,bool writing){assert(status==-2);return writing;}
static void return_owner(uvm_http_owner *owner){uvm_http_return(owner);}
static unsigned waits;
static void wait_socket(job_t *job,int fd,bool writing){assert(job&&fd==1&&writing);waits++;}
` + cancellation + String.raw`
static void cancel_poll(job_t *j){workers_active=1;
` + workerCancellation + String.raw`
    assert(!workers_active);
}
static void io_operation(job_t *j,resource_t *r,int op){
    bool reading=op==UVM_NET_WS_READ,writing=op==UVM_NET_WS_WRITE;
` + io + String.raw`
}
static job_t make_job(uint64_t token,int operation,const uvm_native_handle *id){
    uvm_native_argument values[2]={{0},{.tag=UVM_NATIVE_BUFFER,.length=3,.value.bytes=(const uint8_t *)"abc"}};
    if(id){values[0].tag=UVM_NATIVE_HANDLE;values[0].value.handle=*id;}
    job_t job={.token=token,.op=operation};
    job.args=uvm_native_copy_arguments(values,2,16384,16384,malloc,&job.input,&job.input_len);
    assert(job.args);tracked_buffer=(unsigned char *)job.args;
    return job;
}
int main(void){
    int session; uvm_native_handle id={.id=1,.kind=WS_SOCKET,.generation=1};
    resources[0]=(resource_t){.kind=WS_SOCKET,.id=1,.owner={.request=&session}};
    job_t write=make_job(10,UVM_NET_WS_WRITE,&id);
    io_operation(&write,&resources[0],UVM_NET_WS_WRITE);
    assert(writes==1&&waits==1&&resources[0].ws_writer==10&&!write.done&&!write.failed);
    assert(retry_buffer==write.input&&!freed_buffers);
    // A separate read now owns the native request outside the resource mutex.
    assert(uvm_http_acquire(&resources[0].owner)==&session);
    cancel_poll(&write);
    assert(resources[0].owner.busy&&resources[0].owner.closing&&interrupts==1);
    /* The retained job sleeps until a wake or its bounded retry, instead of spinning as READY. */
    assert(write.token==10&&write.state==WAITING&&write.cancel_wait&&write.wake_at==1002&&!freed_buffers&&!memcmp(write.input,"abc",3));
    cancel_poll(&write);assert(interrupts==1&&!freed_buffers&&write.input==retry_buffer);
    // The interrupted I/O returns and takes the real adapter's closing branch.
    uvm_http_return(&resources[0].owner);release_request(&resources[0],true);
    cancel_poll(&write);assert(!write.token&&freed_buffers==1&&!resources[0].kind);
    retry_buffer=NULL;
    // Cancelling a newly created HTTP server also retains its job while a
    // request is busy; the listener is never stopped beneath that request.
    resources[0]=(resource_t){.kind=HTTP_SERVER,.id=2};
    resources[1]=(resource_t){.kind=WS_SOCKET,.id=3,.parent=2,.owner={.request=&session,.busy=true}};
    job_t listen=make_job(11,UVM_NET_TLS_HTTP_LISTEN,NULL);listen.created=2;
    cancel_poll(&listen);assert(listen.token==11&&freed_buffers==1&&resources[1].owner.closing);
    uvm_http_return(&resources[1].owner);cancel_poll(&listen);
    assert(!listen.token&&freed_buffers==2&&!resources[0].kind&&!resources[1].kind);
    // A cancelled TLS close must release the session, not leave tls_closing
    // blocking all later I/O on an otherwise owned live handle.
    resources[0]=(resource_t){.kind=TLS_SOCKET,.id=4};id.id=4;id.kind=TLS_SOCKET;
    job_t closing=make_job(12,UVM_NET_TLS_CLOSE,&id);cancel_poll(&closing);
    assert(!closing.token&&freed_buffers==3&&!resources[0].kind);
    assert(releases==4&&!workers_blocked);
    return 0;
}
`);
	const binary = join(directory, process.platform === 'win32' ? 'test.exe' : 'test');
	const built = spawnSync(clang, ['-std=c11', '-Wall', '-Werror', '-I', join(root, 'platforms/esp32s3/main'),
		join(directory, 'test.c'), join(root, 'platforms/esp32s3/main/uvm_network_request.c'), '-o', binary], { encoding: 'utf8', windowsHide: true });
	assert.equal(built.status, 0, built.stderr || built.stdout);
	const ran = spawnSync(binary, [], { encoding: 'utf8', windowsHide: true });
	assert.equal(ran.status, 0, ran.stderr || ran.stdout);
});

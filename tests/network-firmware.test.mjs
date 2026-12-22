// SilicTS ESP HTTP parser boundary tests. Project license not yet selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { findClang } from '../tools/aot.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }

test('ESP HTTP sockets enable TCP_NODELAY without changing ownership on option failure', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false,
	timeout: 30000,
}, () => {
	assert.ok(!missing, missing);
	const output = join(root, 'out');
	mkdirSync(output, { recursive: true });
	const directory = mkdtempSync(join(output, 'network-socket-test-'));
	try {
		const source = readFileSync(join(root, 'platforms/esp32s3/main/uvm_network.c'), 'utf8');
		const callback = source.match(/static esp_err_t http_socket_open\([\s\S]*?(?=static void listen_http\()/)?.[0];
		assert.ok(callback, 'The accepted-socket callback must be available for fault injection');
		assert.match(source, /cfg\.open_fn\s*=\s*http_socket_open\s*;/);
		writeFileSync(join(directory, 'socket.c'), String.raw`
#include <assert.h>
#include <stdbool.h>
#include <stddef.h>
#include <errno.h>
#include <string.h>
typedef void *httpd_handle_t;
typedef int esp_err_t;
#define ESP_OK 0
#define IPPROTO_TCP 6
#define TCP_NODELAY 1
static unsigned options, warnings, closed, shutdowns;
static bool option_failure;
static int socket_option(int fd,int level,int option,const void *value,size_t size) {
    options++;
    assert(fd==42 && level==IPPROTO_TCP && option==TCP_NODELAY);
    assert(size==sizeof(int) && *(const int *)value==1);
    if(option_failure){errno=EACCES;return -1;}
    return 0;
}
static void warning(const char *tag,const char *format,int error) {
    assert(!strcmp(tag,"silicts-http") && strstr(format,"TCP_NODELAY"));
    assert(error==EACCES);warnings++;
    errno=EIO; /* Logging must not overwrite the original socket failure. */
}
#define setsockopt socket_option
#define ESP_LOGW(tag,format,error) warning(tag,format,error)
#define close(...) (closed++,-1)
#define shutdown(...) (shutdowns++,-1)
static unsigned installs;
static void uvm_http_send_install(httpd_handle_t server,int fd){(void)server;assert(fd==42);installs++;}
` + callback + String.raw`
int main(void) {
    assert(http_socket_open(NULL,42)==ESP_OK);
    assert(options==1 && warnings==0 && closed==0 && shutdowns==0 && installs==1);
    option_failure=true;
    assert(http_socket_open(NULL,42)==ESP_OK);
    assert(options==2 && warnings==1 && errno==EACCES && closed==0 && shutdowns==0);
    assert(installs==2); /* The quiet send is installed even without TCP_NODELAY. */
    assert(http_socket_open(NULL,42)==ESP_OK);
    assert(options==3 && warnings==1 && errno==EACCES); /* At most one warning per boot. */
    option_failure=false;
    assert(http_socket_open(NULL,42)==ESP_OK);
    assert(options==4 && warnings==1 && closed==0 && shutdowns==0 && installs==4);
    return 0;
}
`);
		const executable = join(directory, process.platform === 'win32' ? 'socket.exe' : 'socket');
		const build = spawnSync(clang, ['-std=c11', '-Wall', '-Wextra', '-Werror', join(directory, 'socket.c'), '-o', executable], { windowsHide: true, encoding: 'utf8', timeout: 20000 });
		assert.equal(build.error, undefined);
		assert.equal(build.status, 0, build.stdout + build.stderr);
		const result = spawnSync(executable, [], { windowsHide: true, encoding: 'utf8', timeout: 5000 });
		assert.equal(result.error, undefined);
		assert.equal(result.status, 0, result.stdout + result.stderr);
	} finally {
		assert.equal(dirname(directory), output);
		rmSync(directory, { recursive: true, force: true });
	}
});

test('ESP HTTP sends log peer resets at debug level, keep IDF result codes and leave TLS sends alone', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false,
	timeout: 30000,
}, () => {
	assert.ok(!missing, missing);
	const output = join(root, 'out');
	mkdirSync(output, { recursive: true });
	const directory = mkdtempSync(join(output, 'network-send-test-'));
	try {
		const header = readFileSync(join(root, 'platforms/esp32s3/main/uvm_network_socket.h'), 'utf8').replace(/^#(?:include|pragma)[^\r\n]*/gm, '');
		writeFileSync(join(directory, 'send.c'), String.raw`
#include <assert.h>
#include <stdbool.h>
#include <stddef.h>
#include <errno.h>
#include <string.h>
typedef void *httpd_handle_t;
typedef int esp_err_t;
typedef int (*httpd_send_func_t)(httpd_handle_t,int,const char*,size_t,int);
struct sock_db {httpd_send_func_t send_fn;};
#define HTTPD_SOCK_ERR_FAIL -1
#define HTTPD_SOCK_ERR_INVALID -2
#define HTTPD_SOCK_ERR_TIMEOUT -3
static unsigned sends, warnings, debugs;
static int result, failure, logged;
static int socket_send(int fd,const char *buffer,size_t length,int flags) {
    assert(fd==7 && buffer && length==4 && flags==0);
    sends++;
    if(result<0)errno=failure;
    return result;
}
static void log_line(unsigned *count,const char *tag,const char *format,int error) {
    assert(!strcmp(tag,"silicts-http") && strstr(format,"errno"));
    (*count)++;logged=error;
    errno=EIO; /* Console writes must not change the socket classification. */
}
#define send socket_send
#define ESP_LOGW(tag,format,error) log_line(&warnings,tag,format,error)
#define ESP_LOGD(tag,format,error) log_line(&debugs,tag,format,error)
static int httpd_default_send(httpd_handle_t server,int fd,const char *buffer,size_t length,int flags){(void)server;(void)fd;(void)buffer;(void)length;(void)flags;return 0;}
static int tls_send(httpd_handle_t server,int fd,const char *buffer,size_t length,int flags){(void)server;(void)fd;(void)buffer;(void)length;(void)flags;return 0;}
static struct sock_db session, *current;
static struct sock_db *httpd_sess_get(httpd_handle_t server,int fd){(void)server;assert(fd==7);return current;}
static esp_err_t httpd_sess_set_send_override(httpd_handle_t server,int fd,httpd_send_func_t fn){(void)server;assert(fd==7 && current);current->send_fn=fn;return 0;}
` + header + String.raw`
static void expect(int error,int status,unsigned warned,unsigned debugged) {
    result=-1;failure=error;
    assert(uvm_http_plain_send(NULL,7,"data",4,0)==status);
    assert(errno==error && warnings==warned && debugs==debugged && logged==error);
}
int main(void) {
    result=4;assert(uvm_http_plain_send(NULL,7,"data",4,0)==4);
    assert(sends==1 && warnings==0 && debugs==0);
    assert(uvm_http_plain_send(NULL,7,NULL,4,0)==HTTPD_SOCK_ERR_INVALID);assert(sends==1);
    /* A browser that cancelled a request or left the page: debug only. */
    expect(ECONNRESET,HTTPD_SOCK_ERR_FAIL,0,1);
    expect(EPIPE,HTTPD_SOCK_ERR_FAIL,0,2);
    /* Everything else keeps IDF's warning and result code. */
    expect(EAGAIN,HTTPD_SOCK_ERR_TIMEOUT,1,2);
    expect(EINTR,HTTPD_SOCK_ERR_TIMEOUT,2,2);
    expect(EBADF,HTTPD_SOCK_ERR_INVALID,3,2);
    expect(ENOTCONN,HTTPD_SOCK_ERR_FAIL,4,2);
    expect(ETIMEDOUT,HTTPD_SOCK_ERR_FAIL,5,2);
    /* Only the plaintext default is replaced; HTTPS keeps its encrypting send. */
    current=&session;session.send_fn=httpd_default_send;uvm_http_send_install(NULL,7);assert(session.send_fn==uvm_http_plain_send);
    session.send_fn=tls_send;uvm_http_send_install(NULL,7);assert(session.send_fn==tls_send);
    current=NULL;uvm_http_send_install(NULL,7);
    return 0;
}
`);
		const executable = join(directory, process.platform === 'win32' ? 'send.exe' : 'send');
		const build = spawnSync(clang, ['-std=c11', '-Wall', '-Wextra', '-Werror', join(directory, 'send.c'), '-o', executable], { windowsHide: true, encoding: 'utf8', timeout: 20000 });
		assert.equal(build.error, undefined);
		assert.equal(build.status, 0, build.stdout + build.stderr);
		const result = spawnSync(executable, [], { windowsHide: true, encoding: 'utf8', timeout: 5000 });
		assert.equal(result.error, undefined);
		assert.equal(result.status, 0, result.stdout + result.stderr);
	} finally {
		assert.equal(dirname(directory), output);
		rmSync(directory, { recursive: true, force: true });
	}
});

test('ESP network workers grow on blocked I/O and allocation failures leave recoverable state', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false,
	timeout: 30000,
}, () => {
	assert.ok(!missing, missing);
	const output = join(root, 'out');
	mkdirSync(output, { recursive: true });
	const directory = mkdtempSync(join(output, 'network-memory-test-'));
	try {
		// Exercise the real result setters with an injected allocator, without
		// depending on ESP-IDF task/socket implementations in the host process.
		const source = readFileSync(join(root, 'platforms/esp32s3/main/uvm_network.c'), 'utf8');
		const setters = source.match(/static void result\(job_t[\s\S]*?(?=static void fail\()/)?.[0];
		assert.ok(setters, 'Native completion setters must be available for the allocation-failure harness');
		const handleSetter = source.match(/static void handle_result\(job_t[\s\S]*?(?=#ifdef UVM_WITH_HTTP_SERVER|static void interrupt_request\()/)?.[0];
		assert.ok(handleSetter, 'Native handle transfer must be available for the allocation-failure harness');
		writeFileSync(join(directory, 'memory.c'), String.raw`
#include <assert.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "uvm_network_memory.h"
#include "uvm_native_transport.h"
static unsigned calls, stops;
static size_t allocated, budget;
static bool active[UVM_NETWORK_MAX_WORKERS];
static bool spawn(unsigned index, size_t bytes, void *context) {
    (void)context; calls++;
    assert(index<UVM_NETWORK_MAX_WORKERS && !active[index]);
    assert(bytes==6144);
    if(bytes>budget-allocated)return false;
    active[index]=true;allocated+=bytes;return true;
}
static void stop(unsigned index, void *context) {
    (void)context;assert(index && active[index]);
    active[index]=false;allocated-=6144;stops++;
}
static bool allocation_fails;
static void *allocate_result(size_t size) { return allocation_fails?NULL:malloc(size); }
enum { RESULT_VOID, RESULT_NUMBER, RESULT_STRING, RESULT_BUFFER, RESULT_HANDLE, RESULT_ERROR };
typedef struct { int result_kind, phase; uint8_t *output; size_t output_len; uint64_t created; } job_t;
typedef struct { uint32_t kind; uint64_t id, generation; } resource_t;
static unsigned released;
static void release(resource_t *resource) { assert(resource->id);released++;resource->id=0; }
#define malloc allocate_result
` + setters + handleSetter + String.raw`
#undef malloc
int main(void) {
    uvm_network_pool pool={0};
    assert(!uvm_network_pool_start(&pool,spawn,NULL)); /* No partial pool on OOM. */
    assert(atomic_load(&pool.count)==0 && allocated==0);
    budget=4*6144;
    assert(uvm_network_pool_start(&pool,spawn,NULL));
    assert(allocated==6144 && calls==2); /* No eager secondary stacks. */
    assert(uvm_network_pool_start(&pool,spawn,NULL) && calls==2);
    assert(uvm_network_pool_grow(&pool,0,true,spawn,NULL)==0); /* Existing worker can run. */
    assert(uvm_network_pool_grow(&pool,1,false,spawn,NULL)==0); /* No queued work. */
    assert(uvm_network_pool_grow(&pool,1,true,spawn,NULL)==1);
    assert(allocated==2*6144 && atomic_load(&pool.count)==2);
    assert(uvm_network_pool_grow(&pool,1,true,spawn,NULL)==0); /* A worker remains available. */
    budget=allocated;
    assert(uvm_network_pool_grow(&pool,2,true,spawn,NULL)==-1);
    assert(allocated==2*6144 && atomic_load(&pool.count)==2 && active[0] && active[1]);
    unsigned failed_calls=calls;
    budget=4*6144;
    assert(uvm_network_pool_grow(&pool,2,true,spawn,NULL)==0 && calls==failed_calls);
    uvm_network_pool_shrink(&pool,stop,NULL); /* Reset clears failure and frees extras. */
    assert(stops==1 && allocated==6144 && atomic_load(&pool.count)==1 && !pool.growth_failed);
    for(unsigned n=1;n<4;n++)assert(uvm_network_pool_grow(&pool,n,true,spawn,NULL)==1);
    assert(allocated==4*6144 && atomic_load(&pool.count)==4);
    assert(uvm_network_pool_grow(&pool,4,true,spawn,NULL)==0);
    uvm_network_pool_shrink(&pool,stop,NULL);
    assert(allocated==6144 && stops==4 && atomic_load(&pool.count)==1);
    uvm_network_pool_shrink(&pool,stop,NULL);assert(stops==4);

    job_t failed={0};allocation_fails=true;
    result(&failed,RESULT_STRING,"ready",5);
    assert(failed.phase==-1 && failed.result_kind==RESULT_ERROR);
    assert(!failed.output && failed.output_len==0); /* Terminal rejection, no infinite retry. */
    for(unsigned kind=1;kind<=4;kind++) {
        resource_t resource={.kind=kind,.id=42,.generation=1};job_t transfer={0};
        handle_result(&transfer,&resource);
        assert(transfer.phase==-1 && transfer.result_kind==RESULT_ERROR);
        assert(!transfer.created && !resource.id && released==kind); /* No leaked listener/socket/server/request on rejected transfer. */
    }
    allocation_fails=false;job_t subsequent={0};
    result(&subsequent,RESULT_STRING,"ready",5);
    assert(subsequent.phase==-1 && subsequent.result_kind==RESULT_STRING);
    assert(subsequent.output_len==5 && !memcmp(subsequent.output,"ready",5));free(subsequent.output);
    resource_t resource={.kind=1,.id=43,.generation=1};job_t transfer={0};
    handle_result(&transfer,&resource);
    assert(transfer.phase==-1 && transfer.result_kind==RESULT_HANDLE && transfer.created==43 && resource.id==43 && released==4);
    free(transfer.output);
    uint8_t *bytes=malloc(4096);assert(bytes);memcpy(bytes,"data",4);
    job_t owned={0};allocation_fails=true;
    result_owned(&owned,RESULT_BUFFER,bytes,4); /* Reading transfers the owned chunk without another allocation. */
    assert(owned.phase==-1 && owned.output==bytes && owned.output_len==4 && !memcmp(owned.output,"data",4));free(owned.output);
    job_t eof={0};result_owned(&eof,RESULT_BUFFER,malloc(8),0);
    assert(eof.phase==-1 && eof.result_kind==RESULT_BUFFER && !eof.output && !eof.output_len);
    return 0;
}
`);
		const executable = join(directory, process.platform === 'win32' ? 'memory.exe' : 'memory');
		const build = spawnSync(clang, ['-std=c11', '-Wall', '-Wextra', '-Werror', '-I', join(root, 'platforms/esp32s3/main'), join(directory, 'memory.c'), '-o', executable], { windowsHide: true, encoding: 'utf8', timeout: 20000 });
		assert.equal(build.error, undefined);
		assert.equal(build.status, 0, build.stdout + build.stderr);
		const result = spawnSync(executable, [], { windowsHide: true, encoding: 'utf8', timeout: 5000 });
		assert.equal(result.error, undefined);
		assert.equal(result.status, 0, result.stdout + result.stderr);
	} finally {
		assert.equal(dirname(directory), output);
		rmSync(directory, { recursive: true, force: true });
	}
});

test('ESP HTTP wakeup retries preserve ownership, Wi-Fi policy validates, and framing stays bounded', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false,
	timeout: 30000,
}, () => {
	assert.ok(!missing, missing);
	const output = join(root, 'out');
	mkdirSync(output, { recursive: true });
	const directory = mkdtempSync(join(output, 'network-firmware-test-'));
	try {
		const source = readFileSync(join(root, 'platforms/esp32s3/main/uvm_network.c'), 'utf8');
		const wakeup = source.match(/static void http_wakeup\([\s\S]*?(?=static void release_request\()/)?.[0];
		const powerSave = source.match(/static int station_power_save\([\s\S]*?(?=static void start_wifi\()/)?.[0];
		assert.ok(wakeup && powerSave, 'Native wakeup and station policy implementations must be available for injection');
		writeFileSync(join(directory, 'harness.c'), String.raw`
#include <assert.h>
#include <stdlib.h>
#include <string.h>
#include "uvm_network_http.h"
#include "uvm_network_request.h"
typedef void *httpd_handle_t;
typedef struct { httpd_handle_t handle; } httpd_req_t;
#define ESP_OK 0
#define WIFI_PS_NONE 0
#define WIFI_PS_MIN_MODEM 1
#define HTTP_SERVERS 2
static httpd_handle_t pending_http_wakeup[HTTP_SERVERS];
static unsigned wake_calls,wake_warnings,async_completions;
static int server_token,second_server_token;
static bool queue_failure;
static void (*queued_work)(void *);
static int httpd_queue_work(httpd_handle_t handle,void (*work)(void *),void *context) {
    assert((handle==&server_token || handle==&second_server_token) && work && !context);wake_calls++;
    if(queue_failure)return -1;
    queued_work=work;return ESP_OK;
}
static int httpd_req_async_handler_complete(void *value) {
    httpd_req_t *request=value;assert(request->handle==&server_token || request->handle==&second_server_token);
    request->handle=NULL;async_completions++;return ESP_OK;
}
#define ESP_LOGW(...) (++wake_warnings)
` + wakeup + powerSave + String.raw`
static void wakeup_policy(void) {
    httpd_req_t request={.handle=&server_token};
    complete_request(&request);
    assert(!request.handle && async_completions==1 && wake_calls==1 && !pending_http_wakeup[0]);
    assert(queued_work);queued_work(NULL); /* Wake work retains no freed request. */
    queued_work=NULL;queue_failure=true;request.handle=&server_token;
    complete_request(&request);
    assert(!request.handle && async_completions==2 && pending_http_wakeup[0]==&server_token);
    assert(wake_calls==2 && wake_warnings==1 && !queued_work);
    retry_http_wakeup();assert(wake_calls==3 && wake_warnings==1 && pending_http_wakeup[0]);
    queue_failure=false;retry_http_wakeup();
    assert(wake_calls==4 && !pending_http_wakeup[0] && queued_work);queued_work(NULL);
    retry_http_wakeup();assert(wake_calls==4); /* No work queued without a pending completion. */
    queue_failure=true;request.handle=&server_token;complete_request(&request);
    assert(pending_http_wakeup[0]==&server_token && async_completions==3);
    cancel_http_wakeup(NULL);assert(pending_http_wakeup[0]==&server_token);
    cancel_http_wakeup(&server_token);assert(!pending_http_wakeup[0]);
    retry_http_wakeup();assert(wake_calls==5); /* Closed servers cannot be retried. */
    request.handle=&server_token;complete_request(&request);
    request.handle=&second_server_token;complete_request(&request);
    assert(pending_http_wakeup[0]==&server_token && pending_http_wakeup[1]==&second_server_token);
    cancel_http_wakeup(&server_token);
    request.handle=&second_server_token;complete_request(&request);
    assert(!pending_http_wakeup[0] && pending_http_wakeup[1]==&second_server_token); /* No duplicate loses the other listener's slot. */
    queue_failure=false;retry_http_wakeup();assert(!pending_http_wakeup[0] && !pending_http_wakeup[1]);
}
static void station_policy(const char *value,int expected) {
    assert(station_power_save(value)==expected);
}
static unsigned interrupted, completed;
static int request;
static void interrupt_request(void *value) { assert(value==&request); interrupted++; }
static void complete_owned_request(void *value) { assert(value==&request); completed++; }
static void ownership(void) {
    uvm_http_owner owner={.request=&request};
    assert(uvm_http_acquire(&owner)==&request);
    assert(!uvm_http_acquire(&owner)); /* One native I/O owner per request. */
    assert(!uvm_http_dispose(&owner,complete_owned_request)); assert(completed==0);
    uvm_http_interrupt(&owner,interrupt_request); /* Close/reset interrupts I/O. */
    uvm_http_interrupt(&owner,interrupt_request); assert(interrupted==1);
    assert(!uvm_http_dispose(&owner,complete_owned_request)); assert(completed==0);
    uvm_http_return(&owner);
    assert(!uvm_http_acquire(&owner)); /* No new work after a pending close. */
    assert(uvm_http_dispose(&owner,complete_owned_request)); assert(completed==1);
    assert(uvm_http_dispose(&owner,complete_owned_request)); assert(completed==1);
    uvm_http_interrupt(&owner,interrupt_request); assert(interrupted==1);
    owner=(uvm_http_owner){.request=&request};
    assert(uvm_http_acquire(&owner)==&request); uvm_http_return(&owner);
    assert(uvm_http_acquire(&owner)==&request); uvm_http_return(&owner);
    assert(uvm_http_dispose(&owner,complete_owned_request)); assert(completed==2);
    owner=(uvm_http_owner){.request=&request};
    uvm_http_interrupt(&owner,interrupt_request); /* Queued/unstarted disposal. */
    assert(uvm_http_dispose(&owner,complete_owned_request)); assert(completed==3);
}
/* Header blocks: the path, then "name\0value\0" pairs. */
#define framing(block,count,length,expected) assert(uvm_http_validate_request(block,count,length)==(expected))
int main(void) {
    wakeup_policy();
    station_policy("",WIFI_PS_MIN_MODEM); /* Empty selects the default. */
    station_policy("minimum",WIFI_PS_MIN_MODEM);
    station_policy("none",WIFI_PS_NONE);
    station_policy("maximum",-1);
    station_policy(NULL,-1);
    ownership();
    const char input[]="Host: 192.168.4.1\0\0Content-Length: 4\0\0X-Example: \tvalue \t\0";
    unsigned pairs=0;
    char *headers=uvm_http_copy_headers("/form",input,sizeof(input),3,&pairs); assert(headers&&pairs==3);
    assert(!strcmp(headers,"/form")&&!strcmp(uvm_http_header(headers,pairs,"x-example"),"value"));
    assert(!uvm_http_header(headers,pairs,"X-Example")); /* Names are stored lowercase. */
    assert(uvm_http_validate_request(headers,pairs,4)==0); free(headers);
    const char duplicate[]="Host: one\0hOsT: two\0";
    assert(!uvm_http_copy_headers("/",duplicate,sizeof(duplicate),2,&pairs)&&!pairs);
    const char malformed[]="Host: one\0Bad Name: value\0";
    assert(!uvm_http_copy_headers("/",malformed,sizeof(malformed),2,&pairs));
    const char injection[]="Host: one\0X-Test: two\r\nInjected: bad\0";
    assert(!uvm_http_copy_headers("/",injection,sizeof(injection),2,&pairs));
    const char truncated[]={'H','o','s','t',':','x'};
    assert(!uvm_http_copy_headers("/",truncated,sizeof(truncated),1,&pairs));
    assert(!uvm_http_copy_headers("/",input,4098,3,&pairs));
    assert(!uvm_http_copy_headers("/",input,sizeof(input),65,&pairs));
    assert(!uvm_http_copy_headers("/",input,sizeof(input),4,&pairs));
    framing("/\0host\0device",1,0,0);
    framing("/",0,0,400);
    framing("/\0host\0",1,0,400);
    framing("/\0host\0device",1,1,400);
    framing("/\0host\0device\0content-length\0" "16384",2,16384,0);
    framing("/\0host\0device\0content-length\0" "16385",2,16385,413);
    framing("/\0host\0device\0content-length\0" "1, 1",2,1,400);
    framing("/\0host\0device\0content-length\0+1",2,1,400);
    framing("/\0host\0device\0content-length\0" "4",2,3,400);
    framing("/\0host\0device\0content-length\0" "999999999999999999999",2,0,413);
    framing("/\0host\0device\0transfer-encoding\0chunked",2,0,501);
    framing("/\0host\0device\0transfer-encoding\0chunked\0content-length\0" "0",3,0,400);
    char output[256];
    char response[]="200 OK\0content-type: text/html\r\n";
    assert(uvm_http_split_response_headers(response+7)==1);
    assert(uvm_http_empty_response(response,1,output,sizeof(output))>0);
    assert(!strcmp(output,"HTTP/1.1 200 OK\r\ncontent-type: text/html\r\n\r\n"));
    assert(!strstr(output,"Content-Length") && !strstr(output,"Transfer-Encoding"));
    assert(uvm_http_empty_response(response,1,output,8)==-1);
    char reserved[]="Content-Length: 4\r\n",split[]="x: a\rb\r\n",bare[]="x:a\r\n",unterminated[]="x: a";
    assert(uvm_http_split_response_headers(reserved)==-1&&uvm_http_split_response_headers(split)==-1);
    assert(uvm_http_split_response_headers(bare)==-1&&uvm_http_split_response_headers(unterminated)==-1);
    char many[33*8+1];for(int n=0;n<33;n++)memcpy(many+n*8,"x-a: b\r\n",8);many[33*8]=0;
    assert(uvm_http_split_response_headers(many)==-1);
    return 0;
}
`);
		const executable = join(directory, process.platform === 'win32' ? 'headers.exe' : 'headers');
		const build = spawnSync(clang, ['-std=c11', '-Wall', '-Wextra', '-Werror',
			'-I', join(root, 'platforms/esp32s3/main'), join(root, 'platforms/esp32s3/main/uvm_network_http.c'),
			join(root, 'platforms/esp32s3/main/uvm_network_request.c'),
			join(directory, 'harness.c'), '-o', executable], { windowsHide: true, encoding: 'utf8', timeout: 20000 });
		assert.equal(build.error, undefined);
		assert.equal(build.status, 0, build.stdout + build.stderr);
		const result = spawnSync(executable, [], { windowsHide: true, encoding: 'utf8', timeout: 5000 });
		assert.equal(result.error, undefined);
		assert.equal(result.status, 0, result.stdout + result.stderr);
	} finally {
		assert.equal(dirname(directory), output);
		rmSync(directory, { recursive: true, force: true });
	}
});


// Source lines outside every `#ifdef UVM_WITH_TCP` branch, and the names of the
// functions those branches define.
function splitDirectTcp(source) {
	const kept = [], adapter = [], stack = [];
	for (const line of source.split('\n')) {
		const directive = /^\s*#\s*(ifdef|ifndef|if|elif|else|endif)\b(.*)$/.exec(line);
		if (directive) {
			const [, kind, rest] = directive;
			if (kind.startsWith('if')) stack.push(kind === 'ifdef' && /^\s*UVM_WITH_TCP\b/.test(rest));
			else if (kind === 'endif') stack.pop();
			else if (stack.length) stack[stack.length - 1] = false;
			continue;
		}
		(stack.includes(true) ? adapter : kept).push(line);
	}
	const names = adapter.flatMap(line => /^static\s+[\w\s*]*?\b(\w+)\s*\(/.exec(line)?.slice(1) ?? []);
	return { kept: kept.join('\n'), names };
}

test('TLS and the other transports call nothing from the direct TCP adapter', () => {
	// TLS-only firmware omits UVM_WITH_TCP, so a call into the adapter would not compile.
	const directory = join(root, 'platforms/esp32s3/main');
	const files = readdirSync(directory).filter(name => /^uvm_network.*\.[ch]$/.test(name));
	const sources = files.map(name => ({ name, ...splitDirectTcp(readFileSync(join(directory, name), 'utf8').replace(/\r\n/g, '\n')) }));
	const names = sources.flatMap(source => source.names);
	assert.ok(['direct_tcp_listen', 'direct_tcp_connect', 'direct_tcp_operation'].every(name => names.includes(name)), names.join(', '));
	for (const { name: file, kept } of sources) {
		for (const name of names) assert.doesNotMatch(kept, new RegExp(`\\b${name}\\s*\\(`), `${file} calls ${name} outside UVM_WITH_TCP`);
	}
	assert.match(readFileSync(join(directory, 'uvm_network_transports.h'), 'utf8'), /stream_listen\(j,"TLS listen requires/);
});

test('ESP TCP adapter and dispatch disappear together when direct TCP is not linked', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false,
	timeout: 30000,
}, () => {
	assert.ok(!missing, missing);
	const source = readFileSync(join(root, 'platforms/esp32s3/main/uvm_network.c'), 'utf8');
	const start = source.indexOf('#ifdef UVM_WITH_TCP');
	const marker = '#endif /* UVM_WITH_TCP */', end = source.indexOf(marker, start) + marker.length;
	const adapter = source.slice(start, end);
	const dispatch = source.slice(source.indexOf('static void step(job_t *j)'), source.indexOf('static void clear_job('));
	assert.ok(start > 0 && end > start && adapter.includes('direct_tcp_operation') && dispatch.includes('direct_tcp_operation'));
	for (const enabled of [false, true]) for (const server of [false, true]) {
		// Exercise the real preprocessor branches without ESP-only header types.
		const defines = [...(enabled ? ['-DUVM_WITH_TCP=1'] : []), ...(server ? ['-DUVM_WITH_HTTP_SERVER=1'] : [])];
		const result = spawnSync(clang, ['-E', '-P', '-x', 'c', ...defines, '-'], {
			input: adapter + dispatch, windowsHide: true, encoding: 'utf8', timeout: 10000,
		});
		assert.equal(result.status, 0, result.stderr);
		for (const name of ['direct_tcp_listen', 'direct_tcp_connect', 'direct_tcp_operation']) assert.equal(result.stdout.includes(name), enabled);
		assert.equal(result.stdout.includes('TCP read size must be 1..4096'), enabled);
		// Direct TCP and the HTTP server are independent groups.
		assert.equal(result.stdout.includes('http_operation'), server);
		assert.ok(result.stdout.includes('start_wifi'));
	}
});

// The ESP network adapter with its transport header inlined and every include
// removed, so clang preprocesses each group selection without ESP-IDF headers.
function networkAdapterSource() {
	const directory = join(root, 'platforms/esp32s3/main');
	const read = name => readFileSync(join(directory, name), 'utf8').replace(/\r\n/g, '\n');
	const transports = read('uvm_network_transports.h').replace('#include "uvm_network_ws_io.h"', () => read('uvm_network_ws_io.h'));
	return read('uvm_network.c').replace('#include "uvm_network_transports.h"', () => transports).replace(/^#\s*(?:include|pragma)[^\n]*/gm, '');
}
function preprocessNetwork(groups) {
	const defines = groups.map(group => `-DUVM_WITH_${group}=1`);
	return spawnSync(clang, ['-E', '-P', '-x', 'c', '-DESP_IDF_VERSION=0', '-DESP_IDF_VERSION_VAL(major,minor,patch)=0', ...defines, '-'], {
		input: networkAdapterSource(), windowsHide: true, encoding: 'utf8', timeout: 10000,
	});
}

test('the access point branch exists only with its import, so station firmware can omit SoftAP', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false,
	timeout: 30000,
}, () => {
	assert.ok(!missing, missing);
	for (const enabled of [false, true]) {
		const { status, stdout, stderr } = preprocessNetwork(enabled ? ['ACCESS_POINT'] : []);
		assert.equal(status, 0, stderr);
		// ESP-IDF declares no access point interface without SoftAP support.
		assert.equal(/\besp_netif_create_default_wifi_ap\(\)/.test(stdout), enabled);
		assert.equal(/op==UVM_NET_WIFI_START_ACCESS_POINT\)start_wifi\(j,true\)/.test(stdout), enabled);
		assert.match(stdout, /op==UVM_NET_WIFI_START\)start_wifi\(j,false\)/);
		assert.match(stdout, /wifi_interface=esp_netif_create_default_wifi_sta\(\);/);
	}
});

test('ESP HTTP server code, state and dispatch are compiled only for the HTTP server group', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false,
	timeout: 30000,
}, () => {
	assert.ok(!missing, missing);
	// Client-only selections, such as the voice assistant's TLS/UDP group, keep
	// none of the server: no IDF server call, request state or HTTPS listener.
	for (const groups of [[], ['TCP'], ['UDP'], ['TLS'], ['TCP', 'TLS', 'UDP']]) {
		const result = preprocessNetwork(groups), label = groups.join('+') || 'base';
		assert.equal(result.status, 0, result.stderr);
		const kept = result.stdout;
		assert.doesNotMatch(kept, /\bhttpd_\w+/, label);
		for (const name of ['http_operation', 'listen_http', 'http_handler', 'tls_http_start', 'uvm_http_acquire', 'uvm_http_copy_headers',
			'http_method_str', 'pending_http_wakeup', 'owner_returned', 'request_headers', 'UVM_NET_TLS_HTTP_LISTEN', 'ws_operation'])
			assert.doesNotMatch(kept, new RegExp(`\\b${name}\\b`), `${label} keeps ${name}`);
		assert.match(kept, /\bstart_wifi\b/);
		// An operation of an unselected group fails without being dispatched.
		assert.match(kept, /fail\(j,"Unknown ESP network operation"\)/);
		assert.equal(/\btls_operation\b/.test(kept), groups.includes('TLS'));
	}
	for (const groups of [['HTTP_SERVER'], ['HTTP_SERVER', 'WEBSOCKET'], ['HTTP_SERVER', 'TLS'], ['HTTP_SERVER', 'TLS', 'TLS_SERVER', 'HTTPS_SERVER'],
		['HTTP_SERVER', 'TCP', 'TLS', 'TLS_SERVER', 'HTTPS_SERVER', 'UDP', 'WEBSOCKET']]) {
		const result = preprocessNetwork(groups), label = groups.join('+');
		assert.equal(result.status, 0, result.stderr);
		const kept = result.stdout;
		for (const name of ['httpd_start', 'httpd_stop', 'http_operation', 'listen_http', 'http_handler', 'request_metadata', 'retry_http_wakeup'])
			assert.match(kept, new RegExp(`\\b${name}\\b`), `${label} lacks ${name}`);
		// An HTTPS listener is the HTTP server over TLS server sessions; TLS
		// clients beside an HTTP server link no esp_https_server.
		const https = groups.includes('HTTPS_SERVER');
		assert.equal(/\bhttpd_ssl_start\b/.test(kept), https, label);
		assert.equal(/op==UVM_NET_TLS_HTTP_LISTEN\)listen_http\(j\)/.test(kept), https, label);
		assert.equal(/\bws_operation\b/.test(kept), groups.includes('WEBSOCKET'), label);
	}
	// WebSocket upgrades take HTTP server requests; the builder always pairs them.
	const orphan = preprocessNetwork(['WEBSOCKET']);
	assert.notEqual(orphan.status, 0);
	assert.match(orphan.stderr, /WebSocket upgrades take HTTP server requests/);
	for (const [groups, message] of [[['TLS_SERVER'], /TLS listeners are TLS streams/], [['TLS', 'HTTP_SERVER', 'HTTPS_SERVER'], /HTTPS listener is the HTTP server over TLS server sessions/]]) {
		const invalid = preprocessNetwork(groups);
		assert.notEqual(invalid.status, 0, groups.join('+'));
		assert.match(invalid.stderr, message);
	}
});

test('ESP TLS server sessions and configuration are compiled only for a linked TLS listener', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false,
	timeout: 30000,
}, () => {
	assert.ok(!missing, missing);
	for (const groups of [['TLS'], ['TLS', 'UDP'], ['TLS', 'TCP'], ['TLS', 'TLS_SERVER'], ['HTTP_SERVER', 'TLS', 'TLS_SERVER', 'HTTPS_SERVER']]) {
		const result = preprocessNetwork(groups), label = groups.join('+');
		assert.equal(result.status, 0, result.stderr);
		const kept = result.stdout, server = groups.includes('TLS_SERVER');
		for (const name of ['esp_tls_server_session_init', 'esp_tls_server_session_continue_async', 'esp_tls_server_session_delete', 'esp_tls_cfg_server_t', 'tls_server_config', 'tls_config_copy'])
			assert.equal(new RegExp(`\\b${name}\\b`).test(kept), server, `${label} ${name}`);
		// Raw TLS listeners share the IPv4 stream listener with direct TCP.
		assert.equal(/\bstream_listen\b/.test(kept), server || groups.includes('TCP'), label);
		assert.equal(kept.includes('TLS server support is not linked'), !server, label);
		// Clients keep connect, read, write, info and close.
		for (const name of ['esp_tls_conn_new_async', 'esp_tls_conn_destroy', 'tls_operation']) assert.match(kept, new RegExp(`\\b${name}\\b`), `${label} ${name}`);
	}
});

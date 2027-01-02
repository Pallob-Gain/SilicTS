// SilicTS native WebSocket handshake and IDF transport observation. Project license not selected.
import { toolchainPaths } from '../tools/toolchain-paths.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {join,resolve,dirname} from 'node:path';
import {spawnSync} from 'node:child_process';
import {findClang} from '../tools/aot.mjs';
const root=resolve(import.meta.dirname,'..'), output=join(root,'out');
const mbed=join(process.env.UVM_ESP_IDF || resolve(toolchainPaths().packages, 'esp-idf'), 'components/mbedtls/mbedtls');
let clang,missing;try{clang=findClang();}catch(error){missing=error.message;}
const options={timeout:30000,skip:missing&&process.env.UVM_REQUIRE_LLVM!=='1'?missing:false};
// The observer header with includes removed, after the socket header's peer-reset check it uses.
function observerSource() {
	const socket=readFileSync(join(root,'platforms/esp-idf/main/uvm_network_socket.h'),'utf8');
	const peerGone=socket.match(/static inline bool uvm_socket_peer_gone\([\s\S]*?\r?\n\}/)?.[0];
	assert.ok(peerGone,'uvm_socket_peer_gone must stay a standalone check');
	return peerGone+'\n'+readFileSync(join(root,'platforms/esp-idf/main/uvm_network_ws_observer.h'),'utf8').replace(/^#(?:include|pragma)[^\r\n]*/gm,'');
}
function run(source,extra=[],setup=()=>{}) {
	assert.ok(clang,missing);mkdirSync(output,{recursive:true});const directory=mkdtempSync(join(output,'websocket-native-'));
	try{setup(directory);const input=join(directory,'test.c'),exe=join(directory,process.platform==='win32'?'test.exe':'test');writeFileSync(input,source);
		const built=spawnSync(clang,['-std=c11',input,...extra,'-I',directory,'-o',exe],{encoding:'utf8',windowsHide:true,timeout:20000});assert.equal(built.status,0,built.stdout+built.stderr);
		const result=spawnSync(exe,[],{encoding:'utf8',windowsHide:true,timeout:5000});assert.equal(result.status,0,result.stdout+result.stderr);
	}finally{assert.equal(dirname(resolve(directory)),output);rmSync(directory,{recursive:true,force:true});}
}

test('ESP WebSocket preserves pending frame bytes and retries only recoverable HTTP/TLS statuses',options,()=>{
	const header=join(root,'platforms/esp-idf/main/uvm_network_ws_io.h').replaceAll('\\','/');
	for(const tls of [false,true])run(`#include <assert.h>\n#include <stdbool.h>\n#include <stddef.h>\n#include <string.h>\n${tls?'#define UVM_WITH_TLS\n':''}`+String.raw`
#define HTTPD_SOCK_ERR_TIMEOUT -3
#define ESP_TLS_ERR_SSL_WANT_READ -0x6900
#define ESP_TLS_ERR_SSL_WANT_WRITE -0x6880
typedef struct {int pending;int reads;} httpd_req_t;
typedef enum {HTTPD_RECV_OPT_NONE,HTTPD_RECV_OPT_HALT_AFTER_PENDING} httpd_recv_opt_t;
static int httpd_recv_with_opt(httpd_req_t *request,char *bytes,size_t length,httpd_recv_opt_t option) {
    assert(length>=4);
    if(request->pending) {
        request->pending=0;memcpy(bytes,"data",4);
        if(option==HTTPD_RECV_OPT_HALT_AFTER_PENDING)return 4;
        /* Like pinned IDF: a raw TLS WANT after draining pending bytes loses
         * their positive count unless the caller requests the HALT option. */
    }
    request->reads++;return ESP_TLS_ERR_SSL_WANT_READ;
}
`+`#include "${header}"\n`+String.raw`
int main(void) {
    httpd_req_t request={1,0};char bytes[64];
    assert(uvm_ws_stream_read(&request,bytes,sizeof(bytes))==4);
    assert(!memcmp(bytes,"data",4));assert(request.reads==0);
    assert(uvm_ws_stream_read(&request,bytes,sizeof(bytes))==ESP_TLS_ERR_SSL_WANT_READ);
    assert(request.reads==1);assert(uvm_ws_io_pending(HTTPD_SOCK_ERR_TIMEOUT));
#ifdef UVM_WITH_TLS
    assert(uvm_ws_io_pending(ESP_TLS_ERR_SSL_WANT_READ));assert(uvm_ws_io_pending(ESP_TLS_ERR_SSL_WANT_WRITE));
#else
    assert(!uvm_ws_io_pending(ESP_TLS_ERR_SSL_WANT_READ));assert(!uvm_ws_io_pending(ESP_TLS_ERR_SSL_WANT_WRITE));
#endif
    assert(!uvm_ws_io_pending(0));assert(!uvm_ws_io_pending(4));
    assert(!uvm_ws_io_pending(-0x004c));assert(!uvm_ws_io_pending(-1));return 0;
}
`);
});
test('ESP WebSocket observer preserves TLS delegation and handles fragmented/pipelined request versions',options,()=>{
	const header=observerSource();
	run(String.raw`
#include <assert.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>
typedef void *httpd_handle_t;
typedef int esp_err_t;
typedef int (*httpd_recv_func_t)(httpd_handle_t,int,char*,size_t,int);
typedef struct sock_db {void *ctx;httpd_recv_func_t recv_fn;char pending_data[128];size_t pending_len;} sock_db;
struct httpd_req_aux {sock_db *sd;};
typedef struct {void *aux;} httpd_req_t;
#include <errno.h>
#include <stdatomic.h>
#define HTTPD_SOCK_ERR_FAIL -1
#define HTTPD_SOCK_ERR_INVALID -2
#define HTTPD_SOCK_ERR_TIMEOUT -3
#define MSG_PEEK 2
#define ESP_LOGW(...) assert(!"custom transport unexpectedly used plain socket logging")
#define ESP_LOGD(...) assert(!"custom transport unexpectedly used plain socket logging")
static int recv(int fd,char *buffer,size_t capacity,int flags){(void)fd;(void)buffer;(void)capacity;(void)flags;assert(!"custom transport bypassed");return -1;}
static int httpd_default_recv(httpd_handle_t server,int fd,char *buffer,size_t capacity,int flags){(void)server;return recv(fd,buffer,capacity,flags);}
#define ESP_OK 0
#define ESP_FAIL -1
#define ESP_ERR_NO_MEM -2
static sock_db session;
static const char *incoming;static unsigned calls;
static int receive(httpd_handle_t server,int fd,char *buffer,size_t size,int flags){assert(server==&session&&fd==7);calls++;size_t n=strlen(incoming);if(n>size)n=size;memcpy(buffer,incoming,n);if(!(flags&MSG_PEEK))incoming+=n;return (int)n;}
static sock_db *httpd_sess_get(httpd_handle_t server,int fd){assert(server==&session&&fd==7);return &session;}
static void *httpd_sess_get_ctx(httpd_handle_t server,int fd){return httpd_sess_get(server,fd)->ctx;}
static void httpd_sess_set_ctx(httpd_handle_t server,int fd,void *ctx,void (*cleanup)(void*)){(void)cleanup;sock_db *s=httpd_sess_get(server,fd);if(s->ctx)free(s->ctx);s->ctx=ctx;}
static esp_err_t httpd_sess_set_recv_override(httpd_handle_t server,int fd,httpd_recv_func_t fn){httpd_sess_get(server,fd)->recv_fn=fn;return ESP_OK;}
`+header+String.raw`
int main(void){session.recv_fn=receive;struct httpd_req_aux aux={&session};httpd_req_t request={&aux};char buffer[256];
assert(uvm_ws_observer_install(&session,7)==ESP_OK);assert(session.recv_fn!=receive);
incoming="GET / HTTP/1.";session.recv_fn(&session,7,buffer,sizeof(buffer),0);assert(!uvm_ws_request_http11(&request));
incoming="1\r\nHost: test\r\n\r\nbody says HTTP/1.0\r\n";session.recv_fn(&session,7,buffer,sizeof(buffer),0);assert(uvm_ws_request_http11(&request));
incoming="GET /fake HTTP/1.0\r\n";session.recv_fn(&session,7,buffer,sizeof(buffer),0);assert(uvm_ws_request_http11(&request));
const char *next="GET /next HTTP/1.";session.pending_len=strlen(next);memcpy(session.pending_data+sizeof(session.pending_data)-session.pending_len,next,session.pending_len);
uvm_ws_observer_arm(&request);assert(!uvm_ws_request_http11(&request));incoming="0\r\n";session.recv_fn(&session,7,buffer,sizeof(buffer),0);assert(!uvm_ws_request_http11(&request));
next="GET /next HTTP/1.1\r\nHeaders: unused\r\n\r\n";session.pending_len=strlen(next);memcpy(session.pending_data+sizeof(session.pending_data)-session.pending_len,next,session.pending_len);
uvm_ws_observer_arm(&request);assert(uvm_ws_request_http11(&request));
session.pending_len=0;uvm_ws_observer_arm(&request);incoming="GET / HTTP/1.1\r\n";session.recv_fn(&session,7,buffer,sizeof(buffer),MSG_PEEK);assert(!uvm_ws_request_http11(&request));session.recv_fn(&session,7,buffer,sizeof(buffer),0);assert(uvm_ws_request_http11(&request));
uvm_ws_observer_arm(&request);memset(buffer,'A',sizeof(buffer));for(int i=0;i<9;i++)uvm_ws_line_feed(session.ctx,buffer,sizeof(buffer));uvm_ws_line_feed(session.ctx," HTTP/1.1\r\n",11);assert(!uvm_ws_request_http11(&request));
assert(calls==6);httpd_sess_set_ctx(&session,7,NULL,NULL);return 0;}
`);
});
test('ESP WebSocket idle receives stay quiet while genuine faults and TLS callbacks remain intact',options,()=>{
	const header=observerSource();
	run(String.raw`
#include <assert.h>
#include <errno.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>
typedef void *httpd_handle_t;
typedef int esp_err_t;
typedef int (*httpd_recv_func_t)(httpd_handle_t,int,char*,size_t,int);
typedef struct sock_db {void *ctx;httpd_recv_func_t recv_fn;char pending_data[128];size_t pending_len;} sock_db;
struct httpd_req_aux {sock_db *sd;};
typedef struct {void *aux;} httpd_req_t;
#define HTTPD_SOCK_ERR_FAIL -1
#define HTTPD_SOCK_ERR_INVALID -2
#define HTTPD_SOCK_ERR_TIMEOUT -3
#define MSG_PEEK 2
#define ESP_OK 0
#define ESP_FAIL -1
#define ESP_ERR_NO_MEM -2
static sock_db session;
static unsigned reads,warnings,debugs,custom_reads;
static int received,receive_error,last_flags,logged_error,custom_result;
static char *expected_buffer;static size_t expected_capacity;
static int recv(int fd,char *buffer,size_t capacity,int flags) {
    assert(fd==7 && buffer==expected_buffer && capacity==expected_capacity);
    reads++;last_flags=flags;
    if(received<0)errno=receive_error;
    else if(received>0){assert(capacity>=(size_t)received);memcpy(buffer,"data",(size_t)received);}
    return received;
}
static void log_warning(const char *tag,const char *format,int error) {
    assert(!strcmp(tag,"silicts-ws"));assert(strstr(format,"errno"));warnings++;logged_error=error;
    errno=EIO; /* Disconnected console writes must not change socket classification. */
}
#define ESP_LOGW(tag,format,error) log_warning(tag,format,error)
static void log_debug(const char *tag,const char *format,int error) {
    assert(!strcmp(tag,"silicts-ws"));assert(strstr(format,"errno"));debugs++;logged_error=error;
    errno=EIO;
}
#define ESP_LOGD(tag,format,error) log_debug(tag,format,error)
static int httpd_default_recv(httpd_handle_t server,int fd,char *buffer,size_t capacity,int flags){(void)server;(void)fd;(void)buffer;(void)capacity;(void)flags;assert(!"default callback must not retry recv or log expected waits");return -1;}
static int tls_receive(httpd_handle_t server,int fd,char *buffer,size_t capacity,int flags){assert(server==&session&&fd==7&&buffer==expected_buffer&&capacity==expected_capacity&&flags==MSG_PEEK);custom_reads++;return custom_result;}
static sock_db *httpd_sess_get(httpd_handle_t server,int fd){assert(server==&session&&fd==7);return &session;}
static void *httpd_sess_get_ctx(httpd_handle_t server,int fd){return httpd_sess_get(server,fd)->ctx;}
static void httpd_sess_set_ctx(httpd_handle_t server,int fd,void *ctx,void (*cleanup)(void*)){(void)cleanup;sock_db *s=httpd_sess_get(server,fd);if(s->ctx)free(s->ctx);s->ctx=ctx;}
static esp_err_t httpd_sess_set_recv_override(httpd_handle_t server,int fd,httpd_recv_func_t fn){httpd_sess_get(server,fd)->recv_fn=fn;return ESP_OK;}
`+header+String.raw`
int main(void) {
    char buffer[32];expected_buffer=buffer;expected_capacity=sizeof(buffer);
    session.recv_fn=httpd_default_recv;assert(uvm_ws_observer_install(&session,7)==ESP_OK);
    received=-1;
    const int retry_errors[]={EAGAIN,EWOULDBLOCK,EINTR};
    for(unsigned i=0;i<300;i++) {
        receive_error=retry_errors[i%3];
        assert(session.recv_fn(&session,7,buffer,sizeof(buffer),0)==HTTPD_SOCK_ERR_TIMEOUT);
        assert(reads==i+1 && warnings==0 && errno==receive_error);
    }
    const int invalid_errors[]={EINVAL,EBADF,EFAULT,ENOTSOCK};
    for(unsigned i=0;i<4;i++) {
        receive_error=invalid_errors[i];
        assert(session.recv_fn(&session,7,buffer,sizeof(buffer),0)==HTTPD_SOCK_ERR_INVALID);
        assert(reads==301+i && warnings==1+i && logged_error==receive_error && errno==receive_error);
    }
    // A peer reset (a cancelled request or a closed tab) is an ordinary
    // disconnect: same failure status, logged at debug level only.
    receive_error=ECONNRESET;
    assert(session.recv_fn(&session,7,buffer,sizeof(buffer),0)==HTTPD_SOCK_ERR_FAIL);
    assert(reads==305 && warnings==4 && debugs==1 && logged_error==ECONNRESET && errno==ECONNRESET);
    received=0;assert(session.recv_fn(&session,7,buffer,sizeof(buffer),0)==0);assert(reads==306 && warnings==4 && debugs==1);
    received=4;assert(session.recv_fn(&session,7,buffer,sizeof(buffer),MSG_PEEK)==4);
    assert(last_flags==MSG_PEEK && !memcmp(buffer,"data",4));
    assert(((uvm_ws_request_line *)session.ctx)->length==0); /* A peek must not consume request observation. */
    assert(session.recv_fn(&session,7,buffer,sizeof(buffer),0)==4);
    assert(last_flags==0 && reads==308 && warnings==4 && ((uvm_ws_request_line *)session.ctx)->length==4);
    assert(session.recv_fn(&session,7,NULL,sizeof(buffer),0)==HTTPD_SOCK_ERR_INVALID);assert(reads==308 && warnings==4);
    // An unrequested disconnection still warns. Only our explicit shutdown
    // explains ENOTCONN; the marker must survive HTTP async completion/rearm.
    received=-1;receive_error=ENOTCONN;
    assert(session.recv_fn(&session,7,buffer,sizeof(buffer),0)==HTTPD_SOCK_ERR_FAIL);
    assert(reads==309&&warnings==5&&logged_error==ENOTCONN&&errno==ENOTCONN);
    struct httpd_req_aux aux={&session};httpd_req_t request={&aux};
    uvm_ws_observer_shutdown(&request);uvm_ws_observer_arm(&request);
    assert(atomic_load(&((uvm_ws_request_line *)session.ctx)->local_shutdown));
    assert(session.recv_fn(&session,7,buffer,sizeof(buffer),0)==HTTPD_SOCK_ERR_FAIL);
    assert(reads==310&&warnings==5&&errno==ENOTCONN);
    receive_error=ECONNRESET;
    assert(session.recv_fn(&session,7,buffer,sizeof(buffer),0)==HTTPD_SOCK_ERR_FAIL);
    assert(reads==311&&warnings==5&&debugs==2&&logged_error==ECONNRESET&&errno==ECONNRESET);
    receive_error=EPIPE;
    assert(session.recv_fn(&session,7,buffer,sizeof(buffer),0)==HTTPD_SOCK_ERR_FAIL);
    assert(reads==312&&warnings==5&&debugs==3&&logged_error==EPIPE&&errno==EPIPE);
    httpd_sess_set_ctx(&session,7,NULL,NULL);
    session.recv_fn=tls_receive;assert(uvm_ws_observer_install(&session,7)==ESP_OK);
    assert(!atomic_load(&((uvm_ws_request_line *)session.ctx)->local_shutdown));
    uvm_ws_observer_shutdown(&request);uvm_ws_observer_arm(&request);
    const int tls_results[]={-0x6900,-0x6880,-0x004c,0,4};
    for(unsigned i=0;i<sizeof(tls_results)/sizeof(tls_results[0]);i++) {
        custom_result=tls_results[i];assert(session.recv_fn(&session,7,buffer,sizeof(buffer),MSG_PEEK)==custom_result);
        assert(custom_reads==i+1 && reads==312 && warnings==5 && debugs==3);
    }
    httpd_sess_set_ctx(&session,7,NULL,NULL);return 0;
}
`);
});

test('ESP WebSocket pending writers cannot be starved by idle readers and busy deadlines retain ownership',options,()=>{
	const transports=readFileSync(join(root,'platforms/esp-idf/main/uvm_network_transports.h'),'utf8');
	const extract=text=>{
		const normalized=text.replaceAll('\r\n','\n');
		const websocket=normalized.match(/^static void ws_operation\([^\n]*\) \{\n([\s\S]*?)^\}/m);
		assert.ok(websocket,'Select only the complete ws_operation body, excluding its feature guard');
		const start=websocket[1].indexOf('    if(!reading&&!writing)');
		assert.ok(start>=0,'Select the WebSocket read/write dispatch after upgrade handling');
		return websocket[1].slice(start);
	};
	const io=extract(transports);
	assert.equal(extract(transports.replace(/\r?\n/g,'\r\n')),io,'CRLF and LF sources select the same operation body');
	assert.ok(io.includes('uvm_ws_io_pending'));
	run(String.raw`
#include <assert.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include "uvm_network_request.h"
#include "uvm_network_ops.h"
#define CHUNK 4096
#define RESULT_NUMBER 1
#define RESULT_BUFFER 3
#define SOL_SOCKET 1
#define SO_RCVTIMEO 2
#define SO_SNDTIMEO 3
#define portENTER_CRITICAL(value) ((void)0)
#define portEXIT_CRITICAL(value) ((void)0)
struct timeval {long tv_sec,tv_usec;};
typedef int httpd_req_t;
typedef struct {uint64_t token;int phase;int64_t deadline;unsigned timeout;const unsigned char *input;size_t input_len;double number;bool failed,done;} job_t;
typedef struct {uint64_t ws_writer;uvm_http_owner owner;} resource_t;
static int64_t clock_ms=1000;
static unsigned workers_blocked,reads,writes,allocations,interrupts,completions;
static int send_result=-3;
static const void *retry_buffer;static size_t retry_length;
static void lock(void){}
static void unlock(void){}
static void deadline(job_t *j,int index,int fallback){assert(index==2&&fallback==0);j->deadline=j->timeout?clock_ms+j->timeout:0;}
static bool expired(job_t *j){return j->deadline&&clock_ms>=j->deadline;}
static int64_t now_ms(void){return clock_ms;}
static double number_arg(job_t *j,int index){(void)j;assert(index==1);return 4096;}
static bool integer(double value,unsigned minimum,unsigned maximum){return value>=minimum&&value<=maximum;}
static void *payload_allocate(size_t size){allocations++;return malloc(size);}
static void fail(job_t *j,const char *text){assert(text);j->failed=true;}
static void result(job_t *j,int kind,const void *bytes,size_t length){(void)kind;(void)bytes;(void)length;j->done=true;}
static void result_owned(job_t *j,int kind,void *bytes,size_t length){result(j,kind,bytes,length);free(bytes);}
static void interrupt_request(void *request){assert(request);interrupts++;}
static void complete_request(void *request){assert(request);completions++;}
static void release_request(resource_t *r,bool close){if(close)uvm_http_interrupt(&r->owner,interrupt_request);if(!uvm_http_dispose(&r->owner,complete_request))return;memset(r,0,sizeof(*r));}
static int httpd_req_to_sockfd(httpd_req_t *request){assert(request);return 7;}
static int setsockopt(int fd,int level,int option,const void *value,size_t length){assert(fd==7&&level==SOL_SOCKET&&(option==SO_RCVTIMEO||option==SO_SNDTIMEO)&&length==sizeof(struct timeval));const struct timeval *timeout=value;assert(timeout->tv_sec==0&&timeout->tv_usec<=50000);return 0;}
static int uvm_ws_stream_read(httpd_req_t *request,char *bytes,size_t length){assert(request&&bytes&&length);reads++;return -3;}
static int httpd_send(httpd_req_t *request,const char *bytes,size_t length){
    assert(request);writes++;
    if(retry_buffer)assert(retry_buffer==bytes&&retry_length==length);
    if(send_result<0){retry_buffer=bytes;retry_length=length;}else retry_buffer=NULL;
    return send_result;
}
static bool uvm_ws_io_pending(int status){return status==-3;}
static bool uvm_ws_io_wants_write(int status,bool writing){assert(status==-3);return writing;}
static void return_owner(uvm_http_owner *owner){uvm_http_return(owner);}
/* A pending attempt releases the transport and sleeps on its socket. */
static unsigned waits;static int wait_fd;static bool wait_write;
static void wait_socket(job_t *j,int fd,bool writing){assert(j);waits++;wait_fd=fd;wait_write=writing;}
static void io_operation(job_t *j,resource_t *r,int op){bool reading=op==UVM_NET_WS_READ,writing=op==UVM_NET_WS_WRITE;
`+io+String.raw`
}
int main(void) {
    int request;unsigned char first[]="first",second[]="second";
    resource_t resource={.owner={.request=&request,.busy=true}};
    job_t reader={.token=1},writer={.token=2,.timeout=100,.input=first,.input_len=5},queued={.token=3,.timeout=100,.input=second,.input_len=6};
    // A writer arriving while a read blocks reserves the next turn immediately.
    io_operation(&writer,&resource,UVM_NET_WS_WRITE);assert(resource.ws_writer==2&&writer.phase==1&&writer.deadline==1100&&!writes);
    io_operation(&queued,&resource,UVM_NET_WS_WRITE);assert(resource.ws_writer==2&&queued.deadline==1100&&!writes);
    uvm_http_return(&resource.owner);
    // Even adversarial reader-first scheduling cannot steal that reservation.
    for(unsigned i=0;i<10;i++)io_operation(&reader,&resource,UVM_NET_WS_READ);
    assert(!reads&&!allocations&&!reader.failed&&!reader.done);
    io_operation(&writer,&resource,UVM_NET_WS_WRITE);assert(writes==1&&resource.ws_writer==2&&!writer.failed&&!writer.done&&!resource.owner.busy);
    assert(waits==1&&wait_fd==7&&wait_write);
    // TLS WANT retries preserve the same writer and owned buffer across polls.
    io_operation(&reader,&resource,UVM_NET_WS_READ);io_operation(&queued,&resource,UVM_NET_WS_WRITE);assert(!reads&&writes==1);
    io_operation(&writer,&resource,UVM_NET_WS_WRITE);assert(writes==2&&retry_buffer==first);
    send_result=5;io_operation(&writer,&resource,UVM_NET_WS_WRITE);assert(writes==3&&writer.done&&!resource.ws_writer&&writer.number==5);
    io_operation(&reader,&resource,UVM_NET_WS_READ);assert(reads==1&&allocations==1&&!reader.failed&&!reader.done&&!wait_write&&!resource.owner.busy);
    send_result=6;io_operation(&queued,&resource,UVM_NET_WS_WRITE);assert(writes==4&&queued.done&&!resource.ws_writer);
    // Read deadlines are enforced while a different call owns the transport,
    // without interrupting or disposing that call's request.
    assert(uvm_http_acquire(&resource.owner)==&request);
    job_t finite_read={.token=4,.timeout=20};io_operation(&finite_read,&resource,UVM_NET_WS_READ);
    assert(finite_read.deadline==1020&&!finite_read.failed);
    clock_ms=1020;io_operation(&finite_read,&resource,UVM_NET_WS_READ);
    assert(finite_read.failed&&resource.owner.busy&&resource.owner.request==&request&&!resource.owner.closing&&!interrupts&&!completions);
    // A write deadline interrupts blocked I/O but never frees its live owner.
    job_t expiring={.token=5,.timeout=20,.input=first,.input_len=5};io_operation(&expiring,&resource,UVM_NET_WS_WRITE);
    assert(resource.ws_writer==5&&expiring.deadline==1040&&!expiring.failed);
    clock_ms=1040;io_operation(&expiring,&resource,UVM_NET_WS_WRITE);
    assert(expiring.failed&&interrupts==1&&!completions&&resource.owner.busy&&resource.owner.closing&&resource.owner.request==&request);
    uvm_http_return(&resource.owner);release_request(&resource,true);
    assert(interrupts==1&&completions==1&&!resource.owner.request&&!workers_blocked);
    return 0;
}
`,['-I',join(root,'platforms/esp-idf/main'),join(root,'platforms/esp-idf/main/uvm_network_request.c')]);
});

test('ESP WebSocket handshake uses mbedTLS and rejects invalid keys, versions, tokens and protocol injection',{
	...options,skip:options.skip||(!existsSync(join(mbed,'library/sha1.c'))?'Pinned ESP-IDF mbedTLS source is not cached':false),
},()=>{
	const header=join(root,'platforms/esp-idf/main/uvm_network_websocket.h').replaceAll('\\','/');
	run(`#include <assert.h>\n#include "${header}"\n`+String.raw`
/* Request header blocks: the path, then lowercase "name\0value\0" pairs. */
static const char *names[]={"host","upgrade","connection","sec-websocket-version","sec-websocket-key","sec-websocket-protocol"};
static const char *good[]={"localhost","WebSocket","keep-alive, Upgrade","13","dGhlIHNhbXBsZSBub25jZQ==","chat, superchat"};
static char block[1024];
static unsigned put(unsigned at,const char *text){size_t n=strlen(text)+1;assert(at+n<=sizeof(block));memcpy(block+at,text,n);return at+(unsigned)n;}
static const char *headers(int replace,const char *value){unsigned at=put(0,"/chat");for(int i=0;i<6;i++){at=put(at,names[i]);at=put(at,i==replace?value:good[i]);}return block;}
int main(void){char output[512];
int n=uvm_ws_handshake("GET",true,headers(-1,""),6,0,"chat",output,sizeof(output));assert(n>0);assert(strstr(output,"Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n"));assert(strstr(output,"Sec-WebSocket-Protocol: chat\r\n"));
headers(-1,"");assert(uvm_ws_handshake("GET",false,block,6,0,"",output,sizeof(output))<0);assert(uvm_ws_handshake("POST",true,block,6,0,"",output,sizeof(output))<0);assert(uvm_ws_handshake("GET",true,block,6,1,"",output,sizeof(output))<0);
assert(uvm_ws_handshake("GET",true,block,6,0,"other",output,sizeof(output))<0);assert(uvm_ws_handshake("GET",true,block,6,0,"chat\r\nX:bad",output,sizeof(output))<0);assert(uvm_ws_handshake("GET",true,block,6,0,"chat",output,10)<0);
assert(uvm_ws_handshake("GET",true,block,0,0,"",output,sizeof(output))<0); /* No headers at all. */
const int replaced[]={0,1,2,3,4,4,5};
const char *values[]={"","h2c","upgrade, close","8","AA==","dGhlIHNhbXBsZSBub25jZR==","chat, bad name"};
for(unsigned i=0;i<7;i++)assert(uvm_ws_handshake("GET",true,headers(replaced[i],values[i]),6,0,"",output,sizeof(output))<0);
/* A framed body cannot precede the upgrade: append a seventh pair after the path and six pairs. */
{unsigned end=0;headers(-1,"");for(int string=0;string<13;string++)end+=(unsigned)strlen(block+end)+1;
 end=put(end,"transfer-encoding");end=put(end,"chunked");assert(uvm_ws_handshake("GET",true,block,7,0,"",output,sizeof(output))<0);
 assert(uvm_ws_handshake("GET",true,block,6,0,"",output,sizeof(output))>0);}
return 0;}
`,['-I',join(mbed,'include'),'-I',join(mbed,'library'),'-DMBEDTLS_CONFIG_FILE="test-config.h"',join(root,'platforms/esp-idf/main/uvm_network_http.c'),join(mbed,'library/sha1.c'),join(mbed,'library/base64.c'),join(mbed,'library/platform_util.c'),join(mbed,'library/constant_time.c')],directory=>{
		writeFileSync(join(directory,'test-config.h'),'#define MBEDTLS_SHA1_C\n#define MBEDTLS_BASE64_C\n');
	});
});

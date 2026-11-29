// SilicTS native WebSocket handshake and IDF transport observation. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {join,resolve,dirname} from 'node:path';
import {spawnSync} from 'node:child_process';
import {findClang} from '../tools/aot.mjs';
const root=resolve(import.meta.dirname,'..'), output=join(root,'out');
const json=join(root,'.cache/esp/esp-idf/components/json/cJSON');
const mbed=join(root,'.cache/esp/esp-idf/components/mbedtls/mbedtls');
let clang,missing;try{clang=findClang();}catch(error){missing=error.message;}
const options={timeout:30000,skip:missing&&process.env.UVM_REQUIRE_LLVM!=='1'?missing:false};
function run(source,extra=[],setup=()=>{}) {
	assert.ok(clang,missing);mkdirSync(output,{recursive:true});const directory=mkdtempSync(join(output,'websocket-native-'));
	try{setup(directory);const input=join(directory,'test.c'),exe=join(directory,process.platform==='win32'?'test.exe':'test');writeFileSync(input,source);
		const built=spawnSync(clang,['-std=c11',input,...extra,'-I',directory,'-o',exe],{encoding:'utf8',windowsHide:true,timeout:20000});assert.equal(built.status,0,built.stdout+built.stderr);
		const result=spawnSync(exe,[],{encoding:'utf8',windowsHide:true,timeout:5000});assert.equal(result.status,0,result.stdout+result.stderr);
	}finally{assert.equal(dirname(resolve(directory)),output);rmSync(directory,{recursive:true,force:true});}
}

test('ESP WebSocket preserves pending frame bytes and retries only recoverable HTTP/TLS statuses',options,()=>{
	const header=join(root,'platforms/esp32s3/main/uvm_network_ws_io.h').replaceAll('\\','/');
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
	const header=readFileSync(join(root,'platforms/esp32s3/main/uvm_network_ws_observer.h'),'utf8').replace(/^#(?:include|pragma)[^\r\n]*/gm,'');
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
#define HTTPD_SOCK_ERR_FAIL -1
#define MSG_PEEK 2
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
test('ESP WebSocket handshake uses mbedTLS and rejects invalid keys, versions, tokens and protocol injection',{
	...options,skip:options.skip||(!existsSync(join(mbed,'library/sha1.c'))?'Pinned ESP-IDF mbedTLS source is not cached':false),
},()=>{
	const header=join(root,'platforms/esp32s3/main/uvm_network_websocket.h').replaceAll('\\','/');
	run(`#include <assert.h>\n#include "${header}"\n`+String.raw`
static cJSON *headers(void){return cJSON_Parse("{\"host\":\"localhost\",\"upgrade\":\"WebSocket\",\"connection\":\"keep-alive, Upgrade\",\"sec-websocket-version\":\"13\",\"sec-websocket-key\":\"dGhlIHNhbXBsZSBub25jZQ==\",\"sec-websocket-protocol\":\"chat, superchat\"}");}
int main(void){char output[512];cJSON *h=headers();assert(h);
int n=uvm_ws_handshake("GET",true,h,0,"chat",output,sizeof(output));assert(n>0);assert(strstr(output,"Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n"));assert(strstr(output,"Sec-WebSocket-Protocol: chat\r\n"));
assert(uvm_ws_handshake("GET",false,h,0,"",output,sizeof(output))<0);assert(uvm_ws_handshake("POST",true,h,0,"",output,sizeof(output))<0);assert(uvm_ws_handshake("GET",true,h,1,"",output,sizeof(output))<0);
assert(uvm_ws_handshake("GET",true,h,0,"other",output,sizeof(output))<0);assert(uvm_ws_handshake("GET",true,h,0,"chat\r\nX:bad",output,sizeof(output))<0);assert(uvm_ws_handshake("GET",true,h,0,"chat",output,10)<0);
const char *names[]={"host","upgrade","connection","sec-websocket-version","sec-websocket-key","sec-websocket-key","sec-websocket-protocol"};
const char *values[]={"","h2c","upgrade, close","8","AA==","dGhlIHNhbXBsZSBub25jZR==","chat, bad name"};
for(unsigned i=0;i<7;i++){cJSON_Delete(h);h=headers();cJSON_ReplaceItemInObjectCaseSensitive(h,names[i],cJSON_CreateString(values[i]));assert(uvm_ws_handshake("GET",true,h,0,"",output,sizeof(output))<0);}
cJSON_Delete(h);return 0;}
`,['-I',json,'-I',join(mbed,'include'),'-I',join(mbed,'library'),'-DMBEDTLS_CONFIG_FILE="test-config.h"',join(json,'cJSON.c'),join(mbed,'library/sha1.c'),join(mbed,'library/base64.c'),join(mbed,'library/platform_util.c'),join(mbed,'library/constant_time.c')],directory=>{
		writeFileSync(join(directory,'test-config.h'),'#define MBEDTLS_SHA1_C\n#define MBEDTLS_BASE64_C\n');
	});
});

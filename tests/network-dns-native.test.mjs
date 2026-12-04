// SilicTS ESP DNS lifecycle and TLS identity regression. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { findClang } from '../tools/aot.mjs';

const root = resolve(import.meta.dirname, '..');
let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }

test('ESP DNS retains cancelled callbacks, bounds lookup slots, and preserves TLS identity', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false, timeout: 30000,
}, () => {
	assert.ok(clang, missing);
	const source = readFileSync(join(root, 'platforms/esp32s3/main/uvm_network_transports.h'), 'utf8');
	const tls = source.slice(source.indexOf('static void tls_operation('));
	const connect = tls.slice(tls.indexOf('    if(!strcmp(op,"connect")) {'), tls.indexOf('\n    resource_t *r;'));
	assert.ok(connect.includes('lookup_ipv4') && connect.includes('esp_tls_conn_new_async'), 'Exercise the actual TLS connect implementation');
	const network = readFileSync(join(root, 'platforms/esp32s3/main/uvm_network.c'), 'utf8');
	const tcp = network.slice(network.indexOf('static void tcp_connect(job_t *j) {'));
	const tcpStart = tcp.slice(tcp.indexOf('    if(j->phase==0) {'), tcp.indexOf('\n    if(j->phase==2) {'));
	assert.ok(tcpStart.includes('deadline(j,2,5000)'), 'Exercise the actual TCP connect deadline setup');
	mkdirSync(join(root, 'out'), { recursive: true });
	const directory = mkdtempSync(join(root, 'out', 'dns-native-test-'));
	writeFileSync(join(directory, 'test.c'), String.raw`
#define _CRT_SECURE_NO_WARNINGS
#define UVM_WITH_TCP 1 /* This fixture intentionally exercises the direct TCP SDK. */
#include <assert.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <math.h>
#ifdef _WIN32
#define strcasecmp _stricmp
#else
#include <strings.h>
#endif
#define AF_INET 2
#define RESULT_STRING 2
#define CLIENTS 4
#define TLS_SOCKET 7
#define portENTER_CRITICAL(lock) ((void)0)
#define portEXIT_CRITICAL(lock) ((void)0)
typedef int err_t;
#define ERR_OK 0
#define ERR_INPROGRESS -1
#define LWIP_DNS_ADDRTYPE_IPV4 0
typedef struct { uint32_t address; bool ipv4; } ip_addr_t;
#define IP_IS_V4(address) ((address)->ipv4)
#define ip_2_ip4(address) (address)
#define ip4_addr_get_u32(ip) ((ip)->address)
struct in_addr { uint32_t s_addr; };
static const char *inet_ntop(int family,const void *raw,char *out,size_t length) {
    assert(family==AF_INET);const struct in_addr *ip=raw;
    int written=snprintf(out,length,"%u.%u.%u.%u",(unsigned)(ip->s_addr>>24),(unsigned)((ip->s_addr>>16)&255),(unsigned)((ip->s_addr>>8)&255),(unsigned)(ip->s_addr&255));
    return written>0&&(size_t)written<length?out:NULL;
}
typedef struct {
    uint64_t token,created; int phase; int64_t deadline; bool dns_pending,failed,done;
    char resolved_host[16],output[128]; const char *host,*server_name; double timeout,port;
} job_t;
static int64_t clock_ms=1000;
static int64_t now_ms(void){return clock_ms;}
static bool expired(job_t *j){return j->deadline&&now_ms()>=j->deadline;}
static const char *text_arg(job_t *j,int index){assert(index==0);return j->host;}
static double number_arg(job_t *j,int index){return index==1&&j->port?j->port:j->timeout;}
static bool integer(double value,unsigned low,unsigned high){return isfinite(value)&&value>=low&&value<=high&&floor(value)==value;}
static void fail(job_t *j,const char *message){j->failed=true;j->phase=-1;snprintf(j->output,sizeof(j->output),"%s",message);}
static void result(job_t *j,int kind,const void *bytes,size_t length){assert(kind==RESULT_STRING&&length<sizeof(j->output));memcpy(j->output,bytes,length);j->output[length]=0;j->done=true;}
static void deadline(job_t *j,int argument,int fallback){(void)argument;if(!integer(j->timeout,0,3600000)){fail(j,"Invalid timeout");return;}j->deadline=now_ms()+(int64_t)(j->timeout?j->timeout:fallback);}
typedef void (*start_callback)(void *);
typedef void (*done_callback)(const char *,const ip_addr_t *,void *);
static struct { start_callback fn; void *context; } starts[64];
static struct { done_callback fn; void *context; char hostname[254]; } completions[64];
static unsigned start_count,completion_count;
static int queue_status=ERR_OK,dns_status=ERR_INPROGRESS;
static err_t tcpip_callback(start_callback callback,void *context){if(queue_status)return queue_status;assert(start_count<64);starts[start_count].fn=callback;starts[start_count++].context=context;return ERR_OK;}
static err_t dns_gethostbyname_addrtype(const char *host,ip_addr_t *address,done_callback callback,void *context,int family){
    assert(family==LWIP_DNS_ADDRTYPE_IPV4);
    if(dns_status==ERR_OK){*address=(ip_addr_t){0xC0000201,true};return ERR_OK;}
    if(dns_status!=ERR_INPROGRESS)return dns_status;
    assert(completion_count<64);completions[completion_count].fn=callback;completions[completion_count].context=context;
    strcpy(completions[completion_count++].hostname,host);return ERR_INPROGRESS;
}
static void start(unsigned index){assert(index<start_count);starts[index].fn(starts[index].context);}
static void complete(unsigned index,bool success){assert(index<completion_count);ip_addr_t address={0xC0000201,true};completions[index].fn(completions[index].hostname,success?&address:NULL,completions[index].context);}
#include "uvm_network_dns.h"

/* Minimal owned cJSON/TLS seams: the production connect block is injected below. */
typedef struct cJSON { char *valuestring; struct cJSON *ca,*name; } cJSON;
static char *copy(const char *value){size_t size=strlen(value)+1;char *result=malloc(size);assert(result);memcpy(result,value,size);return result;}
static cJSON *json_string(const char *value){cJSON *node=calloc(1,sizeof(*node));assert(node);node->valuestring=copy(value);return node;}
static cJSON *cJSON_GetObjectItemCaseSensitive(const cJSON *object,const char *name){return !strcmp(name,"ca")?object->ca:object->name;}
static cJSON *cJSON_AddStringToObject(cJSON *object,const char *name,const char *value){assert(!strcmp(name,"serverName")&&!object->name);return object->name=json_string(value);}
static void cJSON_Delete(cJSON *node){if(!node)return;cJSON_Delete(node->ca);cJSON_Delete(node->name);free(node->valuestring);free(node);}
static cJSON *tls_configuration(job_t *j,bool server){assert(!server);cJSON *result=calloc(1,sizeof(*result));assert(result);result->ca=json_string("TRUSTED CA");if(j->server_name)result->name=json_string(j->server_name);return result;}
typedef struct { const unsigned char *cacert_buf; size_t cacert_bytes; const char *common_name; bool skip_common_name,non_block; unsigned timeout_ms; } esp_tls_cfg_t;
typedef struct { uint64_t id; int fd; bool secure; void *tls; cJSON *tls_config; esp_tls_cfg_t tls_client; } resource_t;
static resource_t session;
static unsigned connects,releases;static int handshake_status=1;static int64_t handshake_cost;
static char seen_address[16],seen_identity[254];
static unsigned transport_connections(void){return session.id?1:0;}
static resource_t *allocate(int kind){assert(kind==TLS_SOCKET&&!session.id);session.id=99;return &session;}
static void release(resource_t *resource){assert(resource==&session);cJSON_Delete(resource->tls_config);memset(resource,0,sizeof(*resource));releases++;}
static resource_t *by_id(uint64_t id){return id&&id==session.id?&session:NULL;}
static void *esp_tls_init(void){return &session;}
static int esp_tls_conn_new_async(const char *host,size_t size,int port,const esp_tls_cfg_t *config,void *tls){
    assert(tls==&session&&size==strlen(host)&&port==443);assert(config->non_block&&!config->skip_common_name&&config->cacert_bytes==11);
    strcpy(seen_address,host);strcpy(seen_identity,config->common_name);connects++;clock_ms+=handshake_cost;return handshake_status;
}
static void esp_tls_get_conn_sockfd(void *tls,int *fd){assert(tls==&session);*fd=42;}
static void handle_result(job_t *j,resource_t *resource){assert(resource==&session);j->done=true;}
static void tls_connect(job_t *j){const char *op="connect";
` + connect + String.raw`
}
static void tcp_start(job_t *j){
` + tcpStart + String.raw`
}
static job_t lookup(uint64_t token,const char *host,double timeout){return (job_t){.token=token,.host=host,.timeout=timeout};}
static job_t connection(uint64_t token,const char *host,double timeout){job_t j=lookup(token,host,timeout);j.port=443;return j;}
int main(void){
    char literal[16];
    const char *valid[]={"example.com","EXAMPLE.COM.","3com.example","test-name.internal","a","0x7f.example","127.0.0.1","0.0.0.0","255.255.255.255"};
    const char *invalid[]={"",".","foo..bar","-foo.test","foo-.test","foo_foo.test","http://example.com","foo/bar","foo:80","::1","127.1","127.0.0.01","0177.0.0.1","256.0.0.1","127.0.0.1.","1234","0x7f000001","0x7f.0.0.1","0X7F.0.0.1.","example.com..","foo bar","\xff.example"};
    for(unsigned i=0;i<sizeof(valid)/sizeof(*valid);i++)assert(network_hostname(valid[i],literal));
    for(unsigned i=0;i<sizeof(invalid)/sizeof(*invalid);i++)assert(!network_hostname(invalid[i],literal));
    assert(!network_hostname(NULL,literal));
    assert(network_hostname("LOCALhost.",literal)&&!strcmp(literal,"127.0.0.1"));
    char edge[255];memset(edge,'a',sizeof(edge));edge[63]='.';edge[127]='.';edge[191]='.';edge[253]=0;
    assert(network_hostname(edge,literal));edge[253]='a';edge[254]=0;assert(!network_hostname(edge,literal));
    memset(edge,'a',65);edge[64]=0;assert(!network_hostname(edge,literal));

    job_t direct=lookup(1,"LocalHOST",1);net_lookup(&direct);assert(direct.done&&!strcmp(direct.output,"127.0.0.1")&&!start_count);
    job_t tcp_zero=connection(100,"localhost",0);tcp_start(&tcp_zero);assert(tcp_zero.phase==2&&tcp_zero.deadline==clock_ms+5000);
    job_t tcp_large=connection(101,"example.com",60000);tcp_start(&tcp_large);assert(tcp_large.phase==2&&tcp_large.deadline==clock_ms+5000);
    job_t tcp_small=connection(102,"example.com",250);tcp_start(&tcp_small);assert(tcp_small.phase==2&&tcp_small.deadline==clock_ms+250);
    const double invalid_timeouts[]={0,-1,60001,1.5,NAN};
    for(unsigned i=0;i<sizeof(invalid_timeouts)/sizeof(*invalid_timeouts);i++){job_t j=lookup(2,"localhost",invalid_timeouts[i]);net_lookup(&j);assert(j.failed);}

    char owned_host[]="first.example";job_t first=lookup(3,owned_host,5000);net_lookup(&first);assert(!first.done&&start_count==1);
    strcpy(owned_host,"other.example");start(0);assert(!strcmp(completions[0].hostname,"first.example"));
    complete(0,true);net_lookup(&first);assert(first.done&&!strcmp(first.output,"192.0.2.1"));

    /* Cancel/reset a job before lwIP starts it; only persistent slot memory remains. */
    job_t old=lookup(4,"cancel.example",5000);net_lookup(&old);void *old_slot=starts[1].context;abandon_dns(old.token);memset(&old,0,sizeof(old));
    job_t active[3];
    for(unsigned i=0;i<3;i++){active[i]=lookup(5+i,"active.example",5000);net_lookup(&active[i]);assert(!active[i].failed);}
    job_t full=lookup(8,"full.example",5000);net_lookup(&full);assert(full.failed&&strstr(full.output,"capacity"));
    job_t literal_when_full=lookup(9,"127.0.0.1",5000);net_lookup(&literal_when_full);assert(literal_when_full.done);
    start(1);complete(1,true);assert(((dns_query_t *)old_slot)->abandoned&&((dns_query_t *)old_slot)->done);
    job_t after_reset=lookup(10,"new.example",5000);net_lookup(&after_reset);assert(!after_reset.done&&!after_reset.failed&&starts[5].context==old_slot);
    /* No old completion can settle the new job. Only its own callback does. */
    net_lookup(&after_reset);assert(!after_reset.done);start(5);complete(2,true);net_lookup(&after_reset);assert(after_reset.done);
    for(unsigned i=0;i<3;i++){start(2+i);complete(3+i,true);net_lookup(&active[i]);assert(active[i].done);}

    job_t slow=lookup(11,"slow.example",1);net_lookup(&slow);start(6);clock_ms+=2;net_lookup(&slow);assert(slow.failed&&strstr(slow.output,"timed out"));
    complete(6,true);assert(dns_queries[0].abandoned||dns_queries[1].abandoned||dns_queries[2].abandoned||dns_queries[3].abandoned);
    job_t failure=lookup(12,"failure.example",5000);net_lookup(&failure);start(7);complete(7,false);net_lookup(&failure);assert(failure.failed&&strstr(failure.output,"lookup failed"));
    queue_status=-2;job_t queue=lookup(13,"queue.example",5000);net_lookup(&queue);assert(queue.failed);queue_status=0;
    dns_status=ERR_OK;job_t cached=lookup(14,"cached.example",60000);net_lookup(&cached);start(8);net_lookup(&cached);assert(cached.done&&!strcmp(cached.output,"192.0.2.1"));
    dns_status=-3;job_t rejected=lookup(15,"invalid.example",5000);net_lookup(&rejected);start(9);net_lookup(&rejected);assert(rejected.failed);dns_status=ERR_INPROGRESS;

    /* Resolve the socket destination but retain original name, including after job disposal. */
    char tls_host[]="secure.example";job_t secure=connection(16,tls_host,20000);int64_t began=clock_ms;
    tls_connect(&secure);assert(!secure.done&&!connects&&secure.deadline==began+5000);start(10);clock_ms+=1200;complete(8,true);tls_connect(&secure);
    assert(secure.done&&connects==1&&!strcmp(seen_address,"192.0.2.1")&&!strcmp(seen_identity,"secure.example"));
    tls_host[0]='X';memset(&secure,0,sizeof(secure));assert(!strcmp(session.tls_client.common_name,"secure.example"));release(&session);
    job_t override=connection(17,"127.0.0.1",0);override.server_name="service.example";tls_connect(&override);
    assert(override.done&&override.deadline==clock_ms+5000&&!strcmp(seen_identity,"service.example")&&!strcmp(seen_address,"127.0.0.1"));release(&session);
    job_t bad_identity=connection(18,"127.0.0.1",5000);bad_identity.server_name="0x7f000001";tls_connect(&bad_identity);assert(bad_identity.failed&&!session.id);
    unsigned before=connects;job_t late=connection(19,"late.example",1);tls_connect(&late);start(11);clock_ms+=2;complete(9,true);tls_connect(&late);assert(late.failed&&connects==before&&!session.id);
    job_t handshake=connection(20,"127.0.0.1",1);handshake_cost=2;tls_connect(&handshake);assert(handshake.failed&&!handshake.done&&!session.id);handshake_cost=0;
    assert(releases==3);
    return 0;
}
`);
	const binary = join(directory, process.platform === 'win32' ? 'test.exe' : 'test');
	const built = spawnSync(clang, ['-std=c11', '-Wall', '-Werror', '-I', join(root, 'platforms/esp32s3/main'), join(directory, 'test.c'), '-o', binary], { encoding: 'utf8', windowsHide: true });
	assert.equal(built.status, 0, built.stderr || built.stdout);
	const ran = spawnSync(binary, [], { encoding: 'utf8', windowsHide: true });
	assert.equal(ran.status, 0, ran.stderr || ran.stdout);
});

const json = join(root, '.cache/esp/esp-idf/components/json/cJSON');
test('ESP TLS configuration rejects decoded NUL keys and identities before cJSON truncation', {
	skip: !existsSync(join(json, 'cJSON.c')) ? 'Pinned ESP-IDF cJSON source is not cached' : missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false,
	timeout: 30000,
}, () => {
	assert.ok(clang, missing);
	const source = readFileSync(join(root, 'platforms/esp32s3/main/uvm_network_transports.h'), 'utf8');
	const configuration = source.slice(source.indexOf('static bool tls_json_has_nul('), source.indexOf('static void tls_server_config('));
	assert.ok(configuration.includes('cJSON_Parse(raw)'), 'Exercise the actual TLS parser and escape guard');
	mkdirSync(join(root, 'out'), { recursive: true });
	const directory = mkdtempSync(join(root, 'out', 'tls-json-test-'));
	writeFileSync(join(directory, 'test.c'), String.raw`
#include <assert.h>
#include <stdbool.h>
#include <string.h>
#include "cJSON.h"
typedef struct { const char *raw; bool failed; } job_t;
static const char *text_arg(job_t *j,int index){assert(index==2);return j->raw;}
static void fail(job_t *j,const char *message){assert(message);j->failed=true;}
` + configuration + String.raw`
int main(void){
    const char *invalid[]={
        "{\"ca\":\"CA\",\"serverName\":\"localhost\\u0000.example\"}",
        "{\"ca\":\"CA\\u0000untrusted\",\"serverName\":\"localhost\"}",
        "{\"ca\\u0000ignored\":\"CA\"}",
        "{\"ca\":\"CA\",\"serverName\":\"name\\\\\\u0000.example\"}"
    };
    for(unsigned i=0;i<sizeof(invalid)/sizeof(*invalid);i++){job_t j={invalid[i],false};assert(!tls_configuration(&j,false)&&j.failed);}
    job_t good={"{\"ca\":\"CA\",\"serverName\":\"loc\\u0061lhost\"}",false};
    cJSON *config=tls_configuration(&good,false);assert(config&&!good.failed);
    assert(!strcmp(cJSON_GetObjectItemCaseSensitive(config,"serverName")->valuestring,"localhost"));cJSON_Delete(config);
    job_t escaped={"{\"ca\":\"literal \\\\u0000 text\"}",false};
    config=tls_configuration(&escaped,false);assert(config&&!escaped.failed);
    assert(!strcmp(cJSON_GetObjectItemCaseSensitive(config,"ca")->valuestring,"literal \\u0000 text"));cJSON_Delete(config);
    assert(!tls_json_has_nul("\\")&&!tls_json_has_nul("\\u000")&&tls_json_has_nul("\\u0000"));
    return 0;
}
`);
	const binary = join(directory, process.platform === 'win32' ? 'test.exe' : 'test');
	const built = spawnSync(clang, ['-std=c11', '-Wall', '-Werror', '-D_CRT_SECURE_NO_WARNINGS', '-I', json, join(directory, 'test.c'), join(json, 'cJSON.c'), '-o', binary], { encoding: 'utf8', windowsHide: true });
	assert.equal(built.status, 0, built.stderr || built.stdout);
	const ran = spawnSync(binary, [], { encoding: 'utf8', windowsHide: true });
	assert.equal(ran.status, 0, ran.stderr || ran.stdout);
});

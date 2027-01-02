// SilicTS ESP DNS lifecycle and TLS identity regression. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { findClang } from '../tools/aot.mjs';

const root = resolve(import.meta.dirname, '..');
// The TLS configuration slice ends inside the TLS server group, whose
// tls_config_copy serves accepted sessions; compile it with that group.
function serverGroup(configuration) {
	assert.equal(configuration.match(/^#ifdef UVM_WITH_TLS_SERVER$/gm)?.length, 1, 'TLS server group must open once in the configuration block');
	return `#define UVM_WITH_TLS_SERVER 1\n${configuration}\n#endif\n`;
}
let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }

test('ESP DNS retains cancelled callbacks, bounds lookup slots, and preserves TLS identity', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false, timeout: 30000,
}, () => {
	assert.ok(clang, missing);
	const source = readFileSync(join(root, 'platforms/esp-idf/main/uvm_network_transports.h'), 'utf8');
	const tls = source.slice(source.indexOf('static void tls_operation('));
	const connect = tls.slice(tls.indexOf('    bool bundled='), tls.indexOf('\n    resource_t *r;'));
	const configuration = source.slice(source.indexOf('static char *tls_configuration('), source.indexOf('static void tls_server_config('));
	assert.ok(configuration.includes('tls_config_copy'), 'Exercise the actual TLS configuration block');
	assert.ok(connect.includes('lookup_ipv4') && connect.includes('esp_tls_conn_new_async'), 'Exercise the actual TLS connect implementation');
	const network = readFileSync(join(root, 'platforms/esp-idf/main/uvm_network.c'), 'utf8');
	const tcp = network.slice(network.indexOf('static void direct_tcp_connect(job_t *j) {'));
	const tcpStart = tcp.slice(tcp.indexOf('    if(j->phase==0) {'), tcp.indexOf('\n    if(j->phase==2) {'));
	assert.ok(tcpStart.includes('deadline(j,2,5000)'), 'Exercise the actual TCP connect deadline setup');
	mkdirSync(join(root, 'out'), { recursive: true });
	const directory = mkdtempSync(join(root, 'out', 'dns-native-test-'));
	writeFileSync(join(directory, 'test.c'), String.raw`
#define _CRT_SECURE_NO_WARNINGS
#define UVM_WITH_TCP 1 /* This fixture intentionally exercises the direct TCP SDK. */
#include "uvm_network_ops.h"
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
    uint64_t token,created; int op,phase,wait_fd; int64_t deadline,wake_at; bool dns_pending,failed,done;
    char resolved_host[16],output[128]; const char *host,*server_name; double timeout,port;
} job_t;
static int64_t clock_ms=1000;
static int64_t now_ms(void){return clock_ms;}
static bool expired(job_t *j){return j->deadline&&now_ms()>=j->deadline;}
/* Only the bundle operation omits the CA and moves the name and timeout. */
static const char *text_arg(job_t *j,int index){
    if(index==0)return j->host;
    if(j->op==UVM_NET_TLS_CONNECT_DEFAULT){assert(index==2);}
    else if(index==2)return "TRUSTED CA";
    else assert(index==3);
    return j->server_name?j->server_name:"";
}
static double number_arg(job_t *j,int index){return index==1&&j->port?j->port:j->timeout;}
static bool integer(double value,unsigned low,unsigned high){return isfinite(value)&&value>=low&&value<=high&&floor(value)==value;}
static void fail(job_t *j,const char *message){j->failed=true;j->phase=-1;snprintf(j->output,sizeof(j->output),"%s",message);}
static void result(job_t *j,int kind,const void *bytes,size_t length){assert(kind==RESULT_STRING&&length<sizeof(j->output));memcpy(j->output,bytes,length);j->output[length]=0;j->done=true;}
static void deadline(job_t *j,int argument,int fallback){
    if(j->op==UVM_NET_TLS_CONNECT_DEFAULT)assert(argument==3);
    if(j->op==UVM_NET_TLS_CONNECT)assert(argument==4);
    if(!integer(j->timeout,0,3600000)){fail(j,"Invalid timeout");return;}j->deadline=now_ms()+(int64_t)(j->timeout?j->timeout:fallback);}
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
static unsigned wakes; /* lwIP completions wake sleeping workers instead of being polled. */
static void wake_workers(void){wakes++;}
#include "uvm_network_dns.h"

/* Minimal TLS seams: the production configuration and connect blocks are injected below. */
#ifdef UVM_WITH_TLS_BUNDLE
static int esp_crt_bundle_attach(void *conf){return 0;}
#endif
typedef struct {
    const unsigned char *cacert_buf; size_t cacert_bytes; const char *common_name;
    bool skip_common_name,non_block; int timeout_ms;
#ifdef UVM_WITH_TLS_BUNDLE
    int (*crt_bundle_attach)(void *);
#endif
} esp_tls_cfg_t;
typedef enum { ESP_TLS_INIT, ESP_TLS_CONNECTING, ESP_TLS_HANDSHAKE, ESP_TLS_FAIL, ESP_TLS_DONE } esp_tls_conn_state_t;
typedef struct { uint64_t id; int fd; bool secure; void *tls; char *tls_config; esp_tls_cfg_t tls_client; } resource_t;
static resource_t session;
static esp_tls_conn_state_t session_state;
static unsigned connects,releases,workers_blocked,locked=1,blocked_calls;static int handshake_status=1;static int64_t handshake_cost;
static void lock(void){assert(!locked);locked=1;}
static void unlock(void){assert(locked);locked=0;}
static char seen_address[16],seen_identity[254];
static unsigned transport_connections(void){return session.id?1:0;}
static resource_t *allocate(int kind){assert(kind==TLS_SOCKET&&!session.id);session.id=99;return &session;}
static void release(resource_t *resource){assert(resource==&session);free(resource->tls_config);memset(resource,0,sizeof(*resource));releases++;}
static resource_t *by_id(uint64_t id){return id&&id==session.id?&session:NULL;}
static void *esp_tls_init(void){session_state=ESP_TLS_INIT;return &session;}
static void esp_tls_get_conn_state(void *tls,esp_tls_conn_state_t *state){assert(tls==&session);*state=session_state;}
static int esp_tls_conn_new_async(const char *host,size_t size,int port,const esp_tls_cfg_t *config,void *tls){
    assert(tls==&session&&size==strlen(host)&&port==443);assert(config->non_block&&!config->skip_common_name);
#ifdef UVM_WITH_TLS_BUNDLE
    if(config->crt_bundle_attach){
        assert(config->crt_bundle_attach==esp_crt_bundle_attach&&!config->cacert_buf&&!config->cacert_bytes);
    }else
#endif
    {assert(config->cacert_bytes==11&&!memcmp(config->cacert_buf,"TRUSTED CA",11));}
    /* The first call blocks in ESP-TLS's own select(): unlocked, counted as blocked, bounded by the deadline. */
    if(session_state==ESP_TLS_INIT){assert(!locked&&workers_blocked==1&&config->timeout_ms>=1);blocked_calls++;}
    strcpy(seen_address,host);strcpy(seen_identity,config->common_name);connects++;clock_ms+=handshake_cost;
    session_state=handshake_status==1?ESP_TLS_DONE:handshake_status<0?ESP_TLS_FAIL:ESP_TLS_HANDSHAKE;return handshake_status;
}
static void esp_tls_get_conn_sockfd(void *tls,int *fd){assert(tls==&session);*fd=42;}
static void wait_socket(job_t *j,int fd,bool writing){assert(!writing);j->wait_fd=fd;}
static void handle_result(job_t *j,resource_t *resource){assert(resource==&session);j->done=true;}
` + serverGroup(configuration) + String.raw`
static void tls_connect(job_t *j){
    if(!j->op)j->op=UVM_NET_TLS_CONNECT;
    int op=j->op;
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
    unsigned woken=wakes;complete(0,true);assert(wakes==woken+1);net_lookup(&first);assert(first.done&&!strcmp(first.output,"192.0.2.1"));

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
    (void)tls_config_copy; /* Used by accept, not by this fixture. */
    /* A pending handshake waits on its socket with a short cap, not a poll loop. */
    handshake_status=0;job_t pending=connection(21,"127.0.0.1",5000);tls_connect(&pending);
    assert(!pending.done&&!pending.failed&&pending.wait_fd==42&&pending.wake_at==clock_ms+10&&locked&&!workers_blocked);
    handshake_status=1;tls_connect(&pending);assert(pending.done&&blocked_calls==connects-1);release(&session);
    assert(releases==4);
#ifdef UVM_WITH_TLS_BUNDLE
    /* Bundle trust preserves SNI, independent of the destination and job lifetime. */
    char name[]="service.example";
    job_t bundled=connection(22,"127.0.0.1",250);bundled.op=UVM_NET_TLS_CONNECT_DEFAULT;bundled.server_name=name;
    tls_connect(&bundled);
    assert(bundled.done&&bundled.deadline==clock_ms+250&&session.tls_client.crt_bundle_attach==esp_crt_bundle_attach);
    assert(!strcmp(seen_identity,"service.example")&&!strcmp(seen_address,"127.0.0.1"));
    name[0]='X';assert(!strcmp(session.tls_client.common_name,"service.example"));release(&session);
    job_t unnamed=connection(23,"localhost",5000);unnamed.op=UVM_NET_TLS_CONNECT_DEFAULT;
    tls_connect(&unnamed);assert(unnamed.done&&!strcmp(seen_identity,"localhost"));release(&session);
    job_t bad_name=connection(24,"127.0.0.1",5000);bad_name.op=UVM_NET_TLS_CONNECT_DEFAULT;bad_name.server_name="bad.name:443";
    tls_connect(&bad_name);assert(bad_name.failed&&!session.id);
    handshake_status=-1;
    job_t untrusted=connection(25,"localhost",5000);untrusted.op=UVM_NET_TLS_CONNECT_DEFAULT;
    tls_connect(&untrusted);assert(untrusted.failed&&!session.id&&strstr(untrusted.output,"certificate"));
#endif
    return 0;
}
`);
	const binary = join(directory, process.platform === 'win32' ? 'test.exe' : 'test');
	for (const flags of [[], ['-DUVM_WITH_TLS_BUNDLE=1']]) {
		const built = spawnSync(clang, ['-std=c11', '-Wall', '-Werror', ...flags, '-I', join(root, 'platforms/esp-idf/main'), join(directory, 'test.c'), '-o', binary], { encoding: 'utf8', windowsHide: true });
		assert.equal(built.status, 0, built.stderr || built.stdout);
		const ran = spawnSync(binary, [], { encoding: 'utf8', windowsHide: true });
		assert.equal(ran.status, 0, ran.stderr || ran.stdout);
	}
});

test('ESP TLS configuration copies typed trust and identity strings within their bounds', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false,
	timeout: 30000,
}, () => {
	assert.ok(clang, missing);
	const source = readFileSync(join(root, 'platforms/esp-idf/main/uvm_network_transports.h'), 'utf8').replaceAll('\r\n', '\n');
	assert.doesNotMatch(source, /cJSON/);
	const configuration = source.slice(source.indexOf('static char *tls_configuration('), source.indexOf('static void tls_server_config('));
	assert.ok(configuration.includes('tls_config_copy'), 'Exercise the actual TLS configuration block');
	mkdirSync(join(root, 'out'), { recursive: true });
	const directory = mkdtempSync(join(root, 'out', 'tls-config-test-'));
	writeFileSync(join(directory, 'test.c'), String.raw`
#include <assert.h>
#include <stdbool.h>
#include <stdlib.h>
#include <string.h>
typedef struct { const char *first,*second; bool failed; } job_t;
static const char *text_arg(job_t *j,int index){assert(index==2||index==3);return index==2?j->first:j->second;}
static void fail(job_t *j,const char *message){assert(message);j->failed=true;}
` + serverGroup(configuration) + String.raw`
static char large[8194],other[8194];
int main(void){
    job_t client={"CA","",false};char *config=tls_configuration(&client,false);
    assert(config&&!client.failed&&!strcmp(config,"CA")&&!strcmp(tls_second(config),""));
    char *copy=tls_config_copy(config);assert(copy&&copy!=config&&!strcmp(copy,"CA")&&!*tls_second(copy));free(copy);free(config);
    job_t server={"CERT","KEY",false};config=tls_configuration(&server,true);
    assert(config&&!strcmp(config,"CERT")&&!strcmp(tls_second(config),"KEY"));
    copy=tls_config_copy(config);assert(copy&&!strcmp(tls_second(copy),"KEY"));free(copy);free(config);
    job_t untrusted={"","name",false};assert(!tls_configuration(&untrusted,false)&&untrusted.failed);
    job_t keyless={"CERT","",false};assert(!tls_configuration(&keyless,true)&&keyless.failed);
    job_t absent={NULL,"",false};assert(!tls_configuration(&absent,false)&&absent.failed);
    memset(large,'a',8193);job_t oversized={large,"",false};assert(!tls_configuration(&oversized,false)&&oversized.failed);
    large[8192]=0;job_t limit={large,"",false};config=tls_configuration(&limit,false);assert(config&&strlen(config)==8192);free(config);
    memset(other,'b',4097);job_t total={large,other,false};assert(!tls_configuration(&total,true)&&total.failed);
    other[4096]=0;job_t exact={large,other,false};config=tls_configuration(&exact,true);assert(config&&strlen(tls_second(config))==4096);free(config);
    return 0;
}
`);
	const binary = join(directory, process.platform === 'win32' ? 'test.exe' : 'test');
	const built = spawnSync(clang, ['-std=c11', '-Wall', '-Werror', '-D_CRT_SECURE_NO_WARNINGS', join(directory, 'test.c'), '-o', binary], { encoding: 'utf8', windowsHide: true });
	assert.equal(built.status, 0, built.stderr || built.stdout);
	const ran = spawnSync(binary, [], { encoding: 'utf8', windowsHide: true });
	assert.equal(ran.status, 0, ran.stderr || ran.stdout);
});

/* SilicTS ESP-IDF networking. Project license not yet selected.
 * One startup worker grows to at most four only for concurrently blocked I/O.
 * Workers carry owned bytes, never VM values or callbacks.
 * Idle workers sleep in select() on the sockets pending jobs wait for plus one
 * eventfd. Submit, cancel, request arrival, Wi-Fi/DNS events and finished work
 * signal it; only deadlines and Wi-Fi reconnect delays are timed. A slow HTTP
 * sender occupies one worker for its socket timeout. VM Promise settlement
 * happens in Rust polling.
 * The builder defines UVM_WITH_HTTP_SERVER only when linked imports use the
 * HTTP server (plain HTTP, HTTPS listeners or WebSocket upgrades); otherwise
 * no esp_http_server code, request state or HTTP worker step is compiled.
 */
#include "uvm_owner.h"
#include "uvm_native_data.h"
#include "uvm_network.h"
#ifdef UVM_WITH_HTTP_SERVER
#include "uvm_network_http.h"
#include "uvm_network_request.h"
#include "uvm_network_socket.h"
#endif
#include "uvm_network_memory.h"
#include "uvm_network_ops.h"
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <ctype.h>
#include <math.h>
#include <unistd.h>
#include <time.h>
#include <sys/time.h>
#include "esp_event.h"
#include "esp_vfs_eventfd.h"
#if defined(UVM_WITH_WEBSOCKET) && !defined(UVM_WITH_HTTP_SERVER)
#error "WebSocket upgrades take HTTP server requests; select UVM_WITH_HTTP_SERVER too"
#endif
#if defined(UVM_WITH_TLS_SERVER) && !defined(UVM_WITH_TLS)
#error "TLS listeners are TLS streams; select UVM_WITH_TLS too"
#endif
#if defined(UVM_WITH_HTTPS_SERVER) && !(defined(UVM_WITH_HTTP_SERVER) && defined(UVM_WITH_TLS_SERVER))
#error "An HTTPS listener is the HTTP server over TLS server sessions; select UVM_WITH_HTTP_SERVER and UVM_WITH_TLS_SERVER too"
#endif
#ifdef UVM_WITH_HTTP_SERVER
#include "esp_http_server.h"
#endif
#ifdef UVM_WITH_TLS
#include "esp_tls.h"
#ifdef UVM_WITH_TLS_BUNDLE
#ifndef CONFIG_MBEDTLS_CERTIFICATE_BUNDLE
#error "Default TLS trust requires the ESP-IDF certificate bundle"
#endif
#include "esp_crt_bundle.h"
#endif
#ifdef UVM_WITH_HTTPS_SERVER
#include "esp_https_server.h"
#endif
#include "mbedtls/ssl.h"
#endif
#ifdef UVM_WITH_WEBSOCKET
#include "uvm_network_websocket.h"
#endif
#include "esp_heap_caps.h"
#include "esp_idf_version.h"
#include "esp_log.h"
#include "esp_netif.h"
#include "esp_timer.h"
#include "esp_wifi.h"
#include "nvs_flash.h"
#include "lwip/sockets.h"
#include "lwip/netdb.h"
#include "lwip/dns.h"
#include "lwip/tcpip.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#ifdef UVM_WITH_HTTP_SERVER
/* IDF has no public request-header iterator. This isolated, version-checked
 * copy reads its parser's NUL-delimited header list before async ownership.
 * No private pointer escapes this file or survives the request callback. */
#include "esp_httpd_priv.h"
#ifdef UVM_WITH_WEBSOCKET
#include "uvm_network_ws_observer.h"
#endif
#if ESP_IDF_VERSION != ESP_IDF_VERSION_VAL(5, 5, 1)
#error "Review SilicTS HTTP header-copy adapter before changing ESP-IDF"
#endif
#if CONFIG_HTTPD_QUEUE_WORK_BLOCKING
#error "SilicTS HTTP async completion requires nonblocking HTTPD control work"
#endif
#endif /* UVM_WITH_HTTP_SERVER */

#define JOBS 32
#define RESOURCES 32
#define CLIENTS 8
#define HTTP_SERVERS 2
#define CHUNK 4096
#define BODY_LIMIT 16384
/* WAITING jobs sleep until their socket, deadline, wake time or a wake event. */
enum { FREE, READY, RUNNING, DONE, TAKEN, WAITING };
enum { WAIT_ANY, WAIT_READ, WAIT_WRITE };
enum { RESULT_VOID, RESULT_NUMBER, RESULT_STRING, RESULT_BUFFER, RESULT_HANDLE, RESULT_ERROR, RESULT_DATA };
enum { TCP_LISTENER=1, TCP_SOCKET=2, HTTP_SERVER=3, RESOURCE_HTTP_REQUEST=4, UDP_SOCKET=5, TLS_LISTENER=6, TLS_SOCKET=7, WS_SOCKET=8 };
typedef struct {
    uint32_t kind;
    uint64_t id, generation;
    int fd;
    uint64_t parent;
    bool secure, tls_server_side;
#ifdef UVM_WITH_HTTP_SERVER
    httpd_handle_t server;
    httpd_req_t *request;
    uvm_http_owner owner;
    bool delivered, response_started, response_sent, head, no_body, close_connection, http11;
    size_t body_left;
    /* Request: "path\0" then lowercase "name\0value\0" pairs, one allocation. */
    char *request_headers; uint16_t request_headers_count; int method;
    /* Response: status text, then "name\0value\0" pairs, one allocation. */
    char *status; uint16_t response_headers_count;
#endif
#ifdef UVM_WITH_WEBSOCKET
    uint64_t ws_writer;
#endif
#ifdef UVM_WITH_TLS
    esp_tls_t *tls;
    uint64_t tls_writer;
    bool tls_closing;
    /* Owned PEM/name copies: "certificate\0key\0" or "ca\0serverName\0". */
    char *tls_config;
    esp_tls_cfg_t tls_client;
#ifdef UVM_WITH_TLS_SERVER
    /* Client-only firmware (no tls.listen, accept or httpListen) links mbedTLS
       without its server role and keeps no server configuration. */
    esp_tls_cfg_server_t tls_server;
#endif
#endif
} resource_t;
typedef struct {
    int state, result_kind, phase;
    bool cancelled,dns_pending;
    /* Cancelled, but another call still owns its resource: retry on a wake
     * (that call returning its owner) or after a short bounded delay. */
    bool cancel_wait;
    uint8_t wait;
    uint16_t op;
    int wait_fd;
    uint64_t token, created;
    int64_t deadline, wake_at;
    char resolved_host[16];
    uvm_native_arguments *args;
    /* input aliases args; its address stays stable until ack/cancel cleanup. */
    uint8_t *input, *output;
    size_t input_len, output_len;
    double number;
} job_t;
static portMUX_TYPE job_mux = portMUX_INITIALIZER_UNLOCKED;
static SemaphoreHandle_t resources_lock;
static job_t jobs[JOBS];
static resource_t resources[RESOURCES];
static uint64_t next_resource = 1, generation = 1;
static volatile bool resetting;
static volatile int workers_active;
static unsigned workers_blocked;
static uvm_network_pool worker_pool;
static TaskHandle_t worker_tasks[UVM_NETWORK_MAX_WORKERS];
static volatile bool worker_exit[UVM_NETWORK_MAX_WORKERS];
/* Wakes workers sleeping in select(); written from any task, never an ISR. */
static int wake_fd=-1;
static unsigned workers_selecting;
#ifdef UVM_WITH_HTTP_SERVER
/* Set under the resources lock when a step returns an HTTP owner, so jobs
 * waiting for that owner re-check without a timer. */
static bool owner_returned;
static httpd_handle_t pending_http_wakeup[HTTP_SERVERS];
#endif
static bool started, net_initialized, wifi_initialized, wifi_running, event_loop_owned;
static esp_netif_t *wifi_interface;
static esp_event_handler_instance_t wifi_handler, ip_handler;
/* Event-task observations and startup retry state are protected by job_mux.
 * Only the existing network worker calls ESP Wi-Fi APIs. */
static bool wifi_connected, wifi_starting, wifi_retry_pending;
static unsigned wifi_attempts;
static uint8_t wifi_last_reason;
static int64_t wifi_retry_at;
static bool wifi_ap;
static char wifi_ssid[33];
static uint64_t wifi_owner_token;
/* Queued Wi-Fi states are one-byte indices into wifi_states; the reader maps
   them back to the same strings, so applications observe identical values. */
static const char *const wifi_states[]={"connected","disconnected","stopped"};
static uint8_t wifi_events[16];
static unsigned event_head, event_count;

static void memory_diagnostics(const char *stage) {
    const uint32_t internal=MALLOC_CAP_INTERNAL|MALLOC_CAP_8BIT;
    unsigned count=atomic_load(&worker_pool.count);
    printf("console.info: Network memory (%s): internal free=%zu largest=%zu minimum=%zu, DMA free=%zu, PSRAM total=%zu free=%zu, workers=%u stack bytes=%u\n",
        stage,heap_caps_get_free_size(internal),heap_caps_get_largest_free_block(internal),heap_caps_get_minimum_free_size(internal),
        heap_caps_get_free_size(MALLOC_CAP_INTERNAL|MALLOC_CAP_DMA),heap_caps_get_total_size(MALLOC_CAP_SPIRAM),heap_caps_get_free_size(MALLOC_CAP_SPIRAM),count,count*UVM_NETWORK_WORKER_STACK_BYTES);
    for(unsigned i=0;i<count;i++)if(worker_tasks[i]) {
        printf("console.info: Network worker %u minimum free stack=%u bytes of %u\n",i,
            (unsigned)(uxTaskGetStackHighWaterMark(worker_tasks[i])*sizeof(StackType_t)),UVM_NETWORK_WORKER_STACK_BYTES);
    }
}

static void *payload_allocate(size_t size) {
#if !CONFIG_SPIRAM_USE_MALLOC
    return malloc(size);
#else /* Keep the INTERNAL-only reserve for Wi-Fi/DMA and stacks. */
    return heap_caps_malloc_prefer(size,2,MALLOC_CAP_SPIRAM|MALLOC_CAP_8BIT,MALLOC_CAP_DEFAULT|MALLOC_CAP_8BIT);
#endif
/* Preserve the PSRAM build's source positions in the reproducible ELF. */
#line 212
}
static int64_t now_ms(void) { return esp_timer_get_time()/1000; }
static void lock(void) { xSemaphoreTake(resources_lock, portMAX_DELAY); }
static void unlock(void) { xSemaphoreGive(resources_lock); }
static bool cancelled(job_t *j) {
    portENTER_CRITICAL(&job_mux); bool value=j->cancelled || resetting; portEXIT_CRITICAL(&job_mux); return value;
}
static const uvm_native_argument *arg(job_t *j, int n) { return uvm_native_arg(j->args,n); }
static const char *text_arg(job_t *j,int n) { return uvm_native_text(arg(j,n)); }
static double number_arg(job_t *j,int n) { return uvm_native_number(arg(j,n)); }
static bool integer(double value,int min,int max) { return isfinite(value) && value>=min && value<=max && floor(value)==value; }
static void result(job_t *j,int kind,const void *bytes,size_t length) {
    j->result_kind=kind;
    j->phase=-1;
    if(length) {
        j->output=malloc(length);
        if(!j->output) { j->result_kind=RESULT_ERROR; return; }
        memcpy(j->output,bytes,length);
    }
    j->output_len=length;
}
static void result_owned(job_t *j,int kind,uint8_t *bytes,size_t length) {
    j->result_kind=kind;j->phase=-1;j->output_len=length;
    if(length)j->output=bytes;else free(bytes);
}
static void fail(job_t *j,const char *message) { result(j,RESULT_ERROR,message,strlen(message)); }
/* Helpers marked unused serve the socket groups (TCP, UDP, TLS, HTTP server); a
 * Wi-Fi-only selection calls none of them and the compiler drops them silently. */
__attribute__((unused)) static void fail_errno(job_t *j,const char *operation) { char message[128]; snprintf(message,sizeof(message),"%s failed (errno %d)",operation,errno); fail(j,message); }
static void fail_esp(job_t *j,const char *operation,esp_err_t err) { char message[128]; snprintf(message,sizeof(message),"%s: %s",operation,esp_err_to_name(err)); fail(j,message); }
static void void_result(job_t *j) { result(j,RESULT_VOID,NULL,0); }
static void wake_workers(void) {
    if(wake_fd>=0){uint64_t one=1;(void)write(wake_fd,&one,sizeof(one));}
}
/* A pending job sleeps until this socket is ready; without one, any wake
 * event re-checks it. Deadlines and wake_at always end the sleep. */
__attribute__((unused)) static void wait_socket(job_t *j,int fd,bool writing) {
    if(fd>=0){j->wait=writing?WAIT_WRITE:WAIT_READ;j->wait_fd=fd;}
}
#ifdef UVM_WITH_HTTP_SERVER
static void return_owner(uvm_http_owner *owner) { uvm_http_return(owner);owner_returned=true; }
#endif
/* Typed metadata transfers the writer's allocation without another copy. */
static void data_result(job_t *j,uvm_data_writer *w) {
    if(w->failed){free(w->bytes);fail(j,"Network metadata allocation failed");return;}
    result_owned(j,RESULT_DATA,w->bytes,w->length);
}
#ifdef UVM_WITH_HTTP_SERVER
/* Keep the existing HTTP JSON-size admission bound without creating a string.
 * Incoming request metadata consists solely of bounded objects/string leaves. */
static size_t metadata_text_size(const char *s) {
    size_t n = 2;
    for (; *s; s++) {
        unsigned char c = (unsigned char)*s;
        n += c < 32 ? (strchr("\b\f\n\r\t", c) ? 2 : 6) : (c == '"' || c == '\\' ? 2 : 1);
        if (n > CHUNK) {
            return CHUNK + 1;
        }
    }
    return n;
}
/* The escaped size of {"method":..,"path":..,"headers":{..}}, as before. */
static size_t request_metadata_size(const char *method,const char *block,unsigned count) {
    size_t size=strlen("{\"method\":,\"path\":,\"headers\":{}}")+metadata_text_size(method)+metadata_text_size(block);
    const char *cursor=block+strlen(block)+1;
    for(unsigned i=0;i<count && size<=CHUNK;i++) {
        size_t name=strlen(cursor),value=strlen(cursor+name+1);
        size+=metadata_text_size(cursor)+1+metadata_text_size(cursor+name+1)+(i!=0);
        cursor+=name+value+2;
    }
    return size>CHUNK?CHUNK+1:size;
}
#endif /* UVM_WITH_HTTP_SERVER */
static void deadline(job_t *j,int index,int fallback) {
    double ms=number_arg(j,index);
    if(!integer(ms,0,3600000)) { fail(j,"Network timeout must be 0..3600000 milliseconds"); return; }
    if(ms==0)ms=fallback;
    j->deadline=ms?now_ms()+(int64_t)ms:0;
}
static bool expired(job_t *j) { return j->deadline && now_ms()>=j->deadline; }
#include "uvm_network_dns.h"
static resource_t *by_id(uint64_t id) { for(int i=0;i<RESOURCES;i++)if(resources[i].kind && resources[i].id==id)return &resources[i];return NULL; }
__attribute__((unused)) static resource_t *handle(job_t *j,int kind) {
    const uvm_native_handle *value=uvm_native_handle_arg(arg(j,0));
    if(!value) { fail(j,"Invalid native network handle");return NULL; }
    resource_t *r=by_id(value->id);
    if(!r || value->generation!=r->generation || value->kind!=(uint32_t)r->kind || (kind && r->kind!=kind)) { fail(j,"Closed or stale native network handle");return NULL; }
    return r;
}
__attribute__((unused)) static resource_t *allocate(int kind) {
    for(int i=0;i<RESOURCES;i++)if(!resources[i].kind) {
        resource_t *r=&resources[i]; memset(r,0,sizeof(*r));r->kind=kind;r->id=next_resource++;r->generation=generation;r->fd=-1;return r;
    }return NULL;
}
static unsigned count_kind(int kind) { unsigned n=0;for(int i=0;i<RESOURCES;i++)n+=resources[i].kind==kind;return n; }
static unsigned transport_connections(void);
static void release(resource_t *r);
__attribute__((unused)) static void handle_result(job_t *j,resource_t *r) {
    uint8_t bytes[UVM_NATIVE_HANDLE_BYTES];uvm_native_encode_handle(bytes,(uint8_t)r->kind,r->id,r->generation);
    j->created=r->id;result(j,RESULT_HANDLE,bytes,sizeof(bytes));
    /* No application handle exists if copying the descriptor failed. Reclaim
     * the resource before exposing the rejection or its capacity would leak. */
    if(j->result_kind==RESULT_ERROR){release(r);j->created=0;}
}
#ifdef UVM_WITH_HTTP_SERVER
/* Typed request metadata straight from the copied header block. */
static void request_metadata(job_t *j,const resource_t *r) {
    uvm_data_writer w=uvm_data_begin();
    uvm_data_object(&w,3);
    uvm_data_field_string(&w,"method",http_method_str(r->method));
    uvm_data_field_string(&w,"path",r->request_headers);
    uvm_data_text(&w,"headers");uvm_data_object(&w,r->request_headers_count);
    const char *cursor=r->request_headers+strlen(r->request_headers)+1;
    for(unsigned i=0;i<r->request_headers_count;i++) {
        const char *value=cursor+strlen(cursor)+1;
        uvm_data_field_string(&w,cursor,value);
        cursor=value+strlen(value)+1;
    }
    data_result(j,&w);
}
static void interrupt_request(void *request) {
#ifdef UVM_WITH_WEBSOCKET
    uvm_ws_observer_shutdown(request);
#endif
    shutdown(httpd_req_to_sockfd(request),SHUT_RDWR);
}
static void http_wakeup(void *context) { (void)context; }
static void retry_http_wakeup(void) {
    for(unsigned index=0;index<HTTP_SERVERS;index++) {
        if(!pending_http_wakeup[index])continue;
        if(httpd_queue_work(pending_http_wakeup[index],http_wakeup,NULL)==ESP_OK)pending_http_wakeup[index]=NULL;
        else {
            static bool warned;
            if(!warned){warned=true;ESP_LOGW("silicts-http","HTTP completion wakeup could not be queued; retrying from worker poll");}
        }
    }
}
static void cancel_http_wakeup(httpd_handle_t server) {
    for(unsigned index=0;index<HTTP_SERVERS;index++)if(pending_http_wakeup[index]==server)pending_http_wakeup[index]=NULL;
}
static void complete_request(void *request) {
    httpd_handle_t server=((httpd_req_t *)request)->handle;
#ifdef UVM_WITH_WEBSOCKET
    uvm_ws_observer_arm(request);
#endif
    if(httpd_req_async_handler_complete(request)==ESP_OK) {
        /* IDF removed the busy socket from select(). Completing ownership alone
         * does not wake that wait; re-arm it for keep-alive traffic via its
         * control socket. No request pointer escapes into queued work. */
        bool queued=false;
        for(unsigned index=0;index<HTTP_SERVERS;index++)queued|=pending_http_wakeup[index]==server;
        if(!queued)for(unsigned index=0;index<HTTP_SERVERS;index++) {
            if(!pending_http_wakeup[index]){pending_http_wakeup[index]=server;break;}
        }
        retry_http_wakeup();
    }
}
static void release_request(resource_t *r,bool close_connection) {
    if(close_connection)uvm_http_interrupt(&r->owner,interrupt_request);
    if(!uvm_http_dispose(&r->owner,complete_request))return;
        /* The HTTP owner observes EOF after shutdown. Do not also enqueue an
         * FD-based close: the descriptor could already belong to a new client. */
    free(r->request_headers);free(r->status);memset(r,0,sizeof(*r));
}
#endif /* UVM_WITH_HTTP_SERVER */
static void release(resource_t *r) {
    if(r->kind==TLS_LISTENER)for(int i=0;i<RESOURCES;i++)if(resources[i].kind==TLS_SOCKET&&resources[i].parent==r->id)release(&resources[i]);
#ifdef UVM_WITH_HTTP_SERVER
    if(r->kind==RESOURCE_HTTP_REQUEST || r->kind==WS_SOCKET) { release_request(r,true);return; }
    if(r->kind==HTTP_SERVER) {
        /* Caller verifies every child is idle before closing its server. */
        for(int i=0;i<RESOURCES;i++)if((resources[i].kind==RESOURCE_HTTP_REQUEST || resources[i].kind==WS_SOCKET) && resources[i].parent==r->id)release_request(&resources[i],true);
        httpd_handle_t server=r->server;bool secure=r->secure;
#ifdef UVM_WITH_TLS
        char *configuration=r->tls_config;
#endif
        memset(r,0,sizeof(*r));
        cancel_http_wakeup(server);
        /* A handler may be waiting for this mutex; stop must not hold it. */
        unlock();
#ifdef UVM_WITH_HTTPS_SERVER
        if(secure)httpd_ssl_stop(server);else
#else
        (void)secure;
#endif
        httpd_stop(server);
#ifdef UVM_WITH_TLS
        free(configuration);
#endif
        lock();return;
    }
#endif /* UVM_WITH_HTTP_SERVER */
#ifdef UVM_WITH_TLS
    if(r->tls){
#ifdef UVM_WITH_TLS_SERVER
        if(r->tls_server_side)esp_tls_server_session_delete(r->tls);
        else
#endif
        {esp_tls_conn_destroy(r->tls);r->fd=-1;}
    }
    free(r->tls_config);
#endif
    if(r->fd>=0){shutdown(r->fd,SHUT_RDWR);close(r->fd);}memset(r,0,sizeof(*r));
}
/* Interface state as typed metadata; an event overrides state/connected. */
static void network_info(job_t *j,const char *event) {
    portENTER_CRITICAL(&job_mux);bool connected=wifi_connected;portEXIT_CRITICAL(&job_mux);
    if(event)connected=!strcmp(event,"connected");
    char address[32]="0.0.0.0";
    esp_netif_ip_info_t ip;
    if(wifi_interface && esp_netif_get_ip_info(wifi_interface,&ip)==ESP_OK)snprintf(address,sizeof(address),IPSTR,IP2STR(&ip.ip));
    uvm_data_writer w=uvm_data_begin();uvm_data_object(&w,6);
    uvm_data_field_string(&w,"state",event?event:wifi_running?(connected?"connected":"disconnected"):"stopped");
    uvm_data_field_string(&w,"mode",wifi_ap?"ap":"station");uvm_data_field_string(&w,"address",address);
    uvm_data_field_bool(&w,"connected",connected);uvm_data_field_string(&w,"ssid",wifi_ssid);uvm_data_field_bool(&w,"simulated",false);
    data_result(j,&w);
}
static void push_wifi_event(const char *state) {
    uint8_t code=0;while(code<2&&strcmp(state,wifi_states[code]))code++;
    portENTER_CRITICAL(&job_mux);
    if(event_count==16){event_head=(event_head+1)%16;event_count--;}
    wifi_events[(event_head+event_count)%16]=code;event_count++;
    portEXIT_CRITICAL(&job_mux);
    wake_workers();
}
static void wifi_event(void *ctx,esp_event_base_t base,int32_t event,void *data) {
    (void)ctx;
    const char *state=NULL;
    int64_t now=now_ms();
    portENTER_CRITICAL(&job_mux);
    if(base==IP_EVENT && event==IP_EVENT_STA_GOT_IP){
        wifi_connected=true;wifi_retry_pending=false;state="connected";
    }
    if(base==WIFI_EVENT && event==WIFI_EVENT_STA_DISCONNECTED){
        wifi_connected=false;state="disconnected";
        wifi_last_reason=data?((const wifi_event_sta_disconnected_t *)data)->reason:0;
        if(wifi_starting && !wifi_retry_pending) {
            unsigned shift=wifi_attempts>3?3:(wifi_attempts?wifi_attempts-1:0);
            wifi_retry_at=now+(250u<<shift);wifi_retry_pending=true;
        }
    }
    if(base==WIFI_EVENT && event==WIFI_EVENT_AP_START){wifi_connected=true;state="connected";}
    if(base==WIFI_EVENT && (event==WIFI_EVENT_AP_STOP || event==WIFI_EVENT_STA_STOP)){
        wifi_connected=false;wifi_starting=false;wifi_retry_pending=false;state="stopped";
    }
    portEXIT_CRITICAL(&job_mux);
    if(state)push_wifi_event(state);else wake_workers();
}
static void stop_wifi(void) {
    /* Disable queued retries before waiting for an in-flight event callback. */
    portENTER_CRITICAL(&job_mux);wifi_starting=false;wifi_retry_pending=false;portEXIT_CRITICAL(&job_mux);
    if(wifi_initialized) {
        if(wifi_handler)esp_event_handler_instance_unregister(WIFI_EVENT,ESP_EVENT_ANY_ID,wifi_handler);
        if(ip_handler)esp_event_handler_instance_unregister(IP_EVENT,IP_EVENT_STA_GOT_IP,ip_handler);
        wifi_handler=NULL;ip_handler=NULL;
        if(wifi_running)esp_wifi_stop();
        esp_wifi_deinit();
    }
    if(wifi_interface)esp_netif_destroy_default_wifi(wifi_interface);
    wifi_interface=NULL;wifi_running=false;wifi_initialized=false;wifi_owner_token=0;
    portENTER_CRITICAL(&job_mux);
    wifi_connected=false;wifi_attempts=0;wifi_last_reason=0;wifi_retry_at=0;
    portEXIT_CRITICAL(&job_mux);
}
static void poll_wifi_start(job_t *j) {
    if(wifi_owner_token!=j->token){fail(j,"WiFi startup was stopped or superseded");return;}
    int64_t now=now_ms();bool retry=false,connected,stopped;unsigned attempts,reason;
    portENTER_CRITICAL(&job_mux);
    stopped=j->cancelled || resetting;connected=wifi_connected;
    if(!stopped && connected)wifi_starting=false;
    if(!stopped && !connected && now<j->deadline && wifi_starting && wifi_retry_pending && now>=wifi_retry_at) {
        wifi_retry_pending=false;wifi_attempts++;retry=true;
    }
    attempts=wifi_attempts;reason=wifi_last_reason;
    portEXIT_CRITICAL(&job_mux);
    if(stopped)return; /* The worker's cancellation path owns stop/deinit. */
    if(connected){network_info(j,NULL);return;}
    if(now>=j->deadline) {
        char message[128];
        snprintf(message,sizeof(message),"WiFi connection timed out after %u attempt(s); last disconnect reason %u",attempts,reason);
        stop_wifi();fail(j,message);return;
    }
    if(retry && !cancelled(j)) {
        /* An address event may have arrived after the retry was reserved. */
        portENTER_CRITICAL(&job_mux);
        bool allowed=wifi_starting && !wifi_connected && !j->cancelled && !resetting;
        portEXIT_CRITICAL(&job_mux);
        if(!allowed)return;
        /* The disconnect event ends IDF's attempt, including its comeback
         * handling. Never race it with a timer-driven connect while active. */
        esp_err_t err=esp_wifi_connect();
        if(err!=ESP_OK){stop_wifi();fail_esp(j,"WiFi reconnect",err);return;}
        printf("console.info: WiFi startup retry %u (disconnect reason %u)\n",attempts,reason);
    }
    /* Sleep until the next Wi-Fi event or the reserved reconnect time. */
    portENTER_CRITICAL(&job_mux);
    if(wifi_starting && wifi_retry_pending)j->wake_at=wifi_retry_at;
    portEXIT_CRITICAL(&job_mux);
}
/* An empty powerSave selects the default. */
static int station_power_save(const char *value) {
    if(!value)return -1;
    if(!*value || !strcmp(value,"minimum"))return WIFI_PS_MIN_MODEM;
    if(!strcmp(value,"none"))return WIFI_PS_NONE;
    return -1;
}
/* Station startup waits for an address, an access point only for its start event. */
#define WIFI_AP_TIMEOUT_MS 15000
/* Typed arguments: ssid, password, then timeoutMs and powerSave for a station,
 * or channel and maxClients for an access point. */
static void start_wifi(job_t *j,bool ap) {
    if(cancelled(j))return;
    if(j->phase==1) {poll_wifi_start(j);return;}
    if(wifi_initialized){fail(j,"WiFi already started; stop it before changing configuration");return;}
    const char *ssid=text_arg(j,0),*pass=text_arg(j,1);
    if(!ssid||strlen(ssid)<1||strlen(ssid)>32||!pass) { fail(j,"Invalid WiFi SSID or password");return; }
    size_t pass_len=strlen(pass);
    if(pass_len && (pass_len<8 || pass_len>63)){fail(j,"WiFi password must be empty or 8..63 bytes");return;}
    double timeout_ms=WIFI_AP_TIMEOUT_MS;
    int power_save=0;
    if(ap) {
        if(!integer(number_arg(j,2),1,11)||!integer(number_arg(j,3),1,8)){fail(j,"WiFi AP channel must be 1..11 and maxClients 1..8");return;}
    } else {
        timeout_ms=number_arg(j,2);power_save=station_power_save(text_arg(j,3));
        if(!integer(timeout_ms,1,60000)){fail(j,"WiFi timeoutMs must be 1..60000");return;}
        if(power_save<0){fail(j,"WiFi powerSave must be none or minimum");return;}
    }
    wifi_ap=ap;
    esp_err_t err=nvs_flash_init();
    /* Never erase application NVS in response to a library initialization error. */
    if(err!=ESP_OK){fail_esp(j,"NVS initialization",err);return;}
    err=esp_netif_init();if(err!=ESP_OK && err!=ESP_ERR_INVALID_STATE){fail_esp(j,"Network interface initialization",err);return;}
    err=esp_event_loop_create_default();if(err==ESP_OK)event_loop_owned=true;else if(err!=ESP_ERR_INVALID_STATE){fail_esp(j,"WiFi event loop",err);return;}
#ifdef UVM_WITH_ACCESS_POINT
    if(ap)wifi_interface=esp_netif_create_default_wifi_ap();else
#endif
    wifi_interface=esp_netif_create_default_wifi_sta();
    if(!wifi_interface){fail(j,"WiFi interface allocation failed");return;}
    wifi_init_config_t init=WIFI_INIT_CONFIG_DEFAULT();
    memory_diagnostics("before WiFi initialization");
    printf("console.info: WiFi buffers: static RX=%d dynamic RX=%d TX type=%d static TX=%d dynamic TX=%d RX BA=%d\n",init.static_rx_buf_num,init.dynamic_rx_buf_num,init.tx_buf_type,init.static_tx_buf_num,init.dynamic_tx_buf_num,init.rx_ba_win);
    err=esp_wifi_init(&init);
    if(err!=ESP_OK){
        printf("console.error: WiFi initialization failed: %s (0x%x); check internal free/largest blocks and detected PSRAM below\n",esp_err_to_name(err),(unsigned)err);
        memory_diagnostics("WiFi initialization failure");
        esp_netif_destroy_default_wifi(wifi_interface);wifi_interface=NULL;fail_esp(j,"WiFi initialization",err);return;
    }
    memory_diagnostics("after WiFi initialization");
    wifi_initialized=true;wifi_owner_token=j->token;
    portENTER_CRITICAL(&job_mux);
    wifi_connected=false;wifi_starting=!wifi_ap;wifi_retry_pending=false;
    wifi_attempts=wifi_ap?0:1;wifi_last_reason=0;wifi_retry_at=0;
    portEXIT_CRITICAL(&job_mux);
    err=esp_event_handler_instance_register(WIFI_EVENT,ESP_EVENT_ANY_ID,wifi_event,NULL,&wifi_handler);
    if(err==ESP_OK)err=esp_event_handler_instance_register(IP_EVENT,IP_EVENT_STA_GOT_IP,wifi_event,NULL,&ip_handler);
    if(err==ESP_OK)err=esp_wifi_set_storage(WIFI_STORAGE_RAM);
    if(err==ESP_OK)err=esp_wifi_set_mode(wifi_ap?WIFI_MODE_AP:WIFI_MODE_STA);
    wifi_config_t config={0};
    snprintf(wifi_ssid,sizeof(wifi_ssid),"%s",ssid);
    if(wifi_ap){memcpy(config.ap.ssid,ssid,strlen(ssid));config.ap.ssid_len=strlen(ssid);memcpy(config.ap.password,pass,pass_len);config.ap.channel=(int)number_arg(j,2);config.ap.max_connection=(int)number_arg(j,3);config.ap.authmode=pass_len?WIFI_AUTH_WPA2_PSK:WIFI_AUTH_OPEN;}
    else {memcpy(config.sta.ssid,ssid,strlen(ssid));memcpy(config.sta.password,pass,pass_len);}
    if(err==ESP_OK)err=esp_wifi_set_config(wifi_ap?WIFI_IF_AP:WIFI_IF_STA,&config);
    if(err==ESP_OK)err=esp_wifi_start();
    if(err==ESP_OK){wifi_running=true;if(!wifi_ap){err=esp_wifi_set_ps((wifi_ps_type_t)power_save);if(err==ESP_OK)err=esp_wifi_connect();}}
    if(err!=ESP_OK){stop_wifi();fail_esp(j,"WiFi start",err);return;}
    j->phase=1;j->deadline=now_ms()+(int64_t)timeout_ms;
}

#ifdef UVM_WITH_HTTP_SERVER
static esp_err_t http_handler(httpd_req_t *req) {
    if(resetting)return ESP_FAIL;
    struct httpd_req_aux *aux=req->aux;unsigned count=0;
    char *headers=uvm_http_copy_headers(req->uri,aux->scratch,aux->scratch_cur_size,aux->req_hdrs_count,&count);
    if(!headers){httpd_resp_send_err(req,HTTPD_400_BAD_REQUEST,"Invalid or duplicate headers");return ESP_FAIL;}
    int validation=uvm_http_validate_request(headers,count,req->content_len);
    if(validation){free(headers);httpd_resp_send_err(req,validation==501?HTTPD_501_METHOD_NOT_IMPLEMENTED:validation==413?HTTPD_413_CONTENT_TOO_LARGE:HTTPD_400_BAD_REQUEST,"Unsupported or invalid request framing");return ESP_FAIL;}
    if(uvm_http_header(headers,count,"expect")){free(headers);httpd_resp_set_status(req,"417 Expectation Failed");httpd_resp_sendstr(req,"Expect is unsupported");return ESP_FAIL;}
    const char *connection=uvm_http_header(headers,count,"connection");
    bool close_connection=connection && strcasestr(connection,"close");
    if(request_metadata_size(http_method_str(req->method),headers,count)>CHUNK){free(headers);httpd_resp_send_err(req,HTTPD_431_REQ_HDR_FIELDS_TOO_LARGE,"Request metadata exceeds 4 KiB");return ESP_FAIL;}
    lock();resource_t *parent=NULL;
    for(int i=0;i<RESOURCES;i++)if(resources[i].kind==HTTP_SERVER && resources[i].server==req->handle)parent=&resources[i];
    resource_t *r=parent && !resetting && transport_connections()<CLIENTS?allocate(RESOURCE_HTTP_REQUEST):NULL;
    if(!r){unlock();free(headers);httpd_resp_set_status(req,"503 Service Unavailable");httpd_resp_sendstr(req,"Request capacity reached");return ESP_FAIL;}
    esp_err_t err=httpd_req_async_handler_begin(req,&r->request);
    if(err!=ESP_OK){memset(r,0,sizeof(*r));unlock();free(headers);return err;}
    r->owner.request=r->request;
#ifdef UVM_WITH_WEBSOCKET
    r->http11=uvm_ws_request_http11(req);
#endif
    r->server=req->handle;r->parent=parent->id;r->body_left=req->content_len;r->request_headers=headers;r->request_headers_count=(uint16_t)count;r->method=req->method;r->head=req->method==HTTP_HEAD;r->close_connection=close_connection;
    unlock();wake_workers();return ESP_OK;
}
static esp_err_t http_socket_open(httpd_handle_t server,int fd) {
    /* IDF sends headers and chunk framing in several small writes. Let those
     * bytes leave immediately instead of waiting for Nagle/delayed ACKs. */
    int enabled=1;
    if(setsockopt(fd,IPPROTO_TCP,TCP_NODELAY,&enabled,sizeof(enabled))<0) {
        int saved=errno;
        static bool warned;
        if(!warned) {
            warned=true;
            ESP_LOGW("silicts-http","TCP_NODELAY unavailable (errno %d); keeping HTTP connections",saved);
        }
        errno=saved;
    }
    /* TCP_NODELAY failure alone must not reject a working connection. */
    uvm_http_send_install(server,fd);
#ifdef UVM_WITH_WEBSOCKET
    return uvm_ws_observer_install(server,fd);
#else
    return ESP_OK;
#endif
}
static void listen_http(job_t *j) {
    const char *host=text_arg(j,0);double port=number_arg(j,1);
    if(!host || (strcmp(host,"0.0.0.0") && strcmp(host,"")) || !integer(port,0,65535)){fail(j,"ESP HTTP listen requires host 0.0.0.0 and port 0..65535");return;}
    if(count_kind(HTTP_SERVER)>=HTTP_SERVERS){fail(j,"ESP supports at most two HTTP/HTTPS servers per application");return;}
    if(count_kind(TCP_LISTENER)+count_kind(TLS_LISTENER)+count_kind(HTTP_SERVER)>=4){fail(j,"Network listener capacity reached");return;}
    resource_t *r=allocate(HTTP_SERVER);if(!r){fail(j,"Network resource capacity reached");return;}
    httpd_config_t cfg=HTTPD_DEFAULT_CONFIG();cfg.server_port=(uint16_t)port;cfg.max_open_sockets=CLIENTS;cfg.lru_purge_enable=true;cfg.uri_match_fn=httpd_uri_match_wildcard;cfg.recv_wait_timeout=1;cfg.send_wait_timeout=1;cfg.max_resp_headers=32;cfg.stack_size=8192;cfg.open_fn=http_socket_open;
    /* Each live resource occupies a unique slot. Keep IDF control sockets
     * distinct even when a listener is closed and reopened out of order. */
    cfg.ctrl_port+=(uint16_t)(r-resources);
    esp_err_t err;
#ifdef UVM_WITH_HTTPS_SERVER
    esp_err_t tls_http_start(job_t *,resource_t *,httpd_config_t *);
    if(j->op==UVM_NET_TLS_HTTP_LISTEN)err=tls_http_start(j,r,&cfg);
    else
#endif
    err=httpd_start(&r->server,&cfg);
    if(err==ESP_OK){httpd_uri_t handler={.uri="/*",.method=HTTP_ANY,.handler=http_handler};err=httpd_register_uri_handler(r->server,&handler);}
    if(err!=ESP_OK){if(r->server)release(r);else {
#ifdef UVM_WITH_TLS
        free(r->tls_config);
#endif
        memset(r,0,sizeof(*r));}if(j->phase!=-1)fail_esp(j,"HTTP listen",err);return;}
    struct sockaddr_in address;socklen_t address_size=sizeof(address);
    r->fd=getsockname(((struct httpd_data *)r->server)->listen_fd,(struct sockaddr *)&address,&address_size)==0?ntohs(address.sin_port):(int)port;
    handle_result(j,r);
}
#endif /* UVM_WITH_HTTP_SERVER */
__attribute__((unused)) static void socket_info(job_t *j,resource_t *r,bool peer) {
    struct sockaddr_in local,remote;socklen_t local_size=sizeof(local),remote_size=sizeof(remote);
    bool has_local=getsockname(r->fd,(struct sockaddr *)&local,&local_size)==0;
    bool has_remote=peer && getpeername(r->fd,(struct sockaddr *)&remote,&remote_size)==0;
    char ip[INET_ADDRSTRLEN];uvm_data_writer w=uvm_data_begin();
    uvm_data_object(&w,(uint16_t)((has_local?2:0)+(has_remote?2:0)));
    if(has_local){inet_ntop(AF_INET,&local.sin_addr,ip,sizeof(ip));uvm_data_field_string(&w,"address",ip);uvm_data_field_u16(&w,"port",ntohs(local.sin_port));}
    if(has_remote){inet_ntop(AF_INET,&remote.sin_addr,ip,sizeof(ip));uvm_data_field_string(&w,"remoteAddress",ip);uvm_data_field_u16(&w,"remotePort",ntohs(remote.sin_port));}
    data_result(j,&w);
}
#if defined(UVM_WITH_TCP) || defined(UVM_WITH_TLS_SERVER)
/* A nonblocking IPv4 stream listener shared by the direct TCP and TLS servers,
   so TLS-only firmware links no direct TCP adapter. */
static void stream_listen(job_t *j,const char *invalid) {
    const char *host=text_arg(j,0);double port=number_arg(j,1);struct sockaddr_in address={.sin_family=AF_INET};
    if(!host || !integer(port,0,65535) || inet_pton(AF_INET,host,&address.sin_addr)!=1){fail(j,invalid);return;}
    if(count_kind(TCP_LISTENER)+count_kind(TLS_LISTENER)+count_kind(HTTP_SERVER)>=4){fail(j,"Network listener capacity reached");return;}
    int fd=socket(AF_INET,SOCK_STREAM,IPPROTO_TCP),yes=1;address.sin_port=htons((uint16_t)port);
    if(fd<0){fail_errno(j,"TCP socket");return;}
    setsockopt(fd,SOL_SOCKET,SO_REUSEADDR,&yes,sizeof(yes));
    if(fcntl(fd,F_SETFL,O_NONBLOCK)<0 || bind(fd,(struct sockaddr *)&address,sizeof(address))<0 || listen(fd,CLIENTS)<0){fail_errno(j,"TCP listen");close(fd);return;}
    resource_t *r=allocate(TCP_LISTENER);if(!r){close(fd);fail(j,"Network resource capacity reached");return;}r->fd=fd;handle_result(j,r);
}
#endif
#ifdef UVM_WITH_TCP
/* Direct TCP SDK operations are independent of HTTP/WS using lwIP sockets. */
static void direct_tcp_listen(job_t *j) { stream_listen(j,"TCP listen requires an IPv4 address and port 0..65535"); }
static void direct_tcp_connect(job_t *j) {
    if(j->phase==0) {
        const char *host=text_arg(j,0);double port=number_arg(j,1);char literal[16];
        if(!network_hostname(host,literal)||!integer(port,1,65535)){fail(j,"TCP connect requires an IPv4 address or ASCII hostname and port 1..65535");return;}
        deadline(j,2,5000);if(j->phase==-1)return;
        if(!j->deadline||j->deadline>now_ms()+5000)j->deadline=now_ms()+5000;
        if(transport_connections()>=CLIENTS){fail(j,"Network connection capacity reached");return;}
        j->phase=2;
    }
    if(j->phase==2) {
        if(lookup_ipv4(j,text_arg(j,0))!=1)return;
        if(transport_connections()>=CLIENTS){fail(j,"Network connection capacity reached");return;}
        struct sockaddr_in address={.sin_family=AF_INET,.sin_port=htons((uint16_t)number_arg(j,1))};
        if(inet_pton(AF_INET,j->resolved_host,&address.sin_addr)!=1){fail(j,"Invalid resolved IPv4 address");return;}
        int fd=socket(AF_INET,SOCK_STREAM,IPPROTO_TCP);
        if(fd<0){fail_errno(j,"TCP socket");return;}
        fcntl(fd,F_SETFL,O_NONBLOCK);int connected=connect(fd,(struct sockaddr *)&address,sizeof(address)),saved=errno;
        if(connected<0 && saved!=EINPROGRESS){close(fd);errno=saved;fail_errno(j,"TCP connect");return;}
        resource_t *r=allocate(TCP_SOCKET);if(!r){close(fd);fail(j,"Network resource capacity reached");return;}r->fd=fd;j->created=r->id;j->phase=1;
        if(connected==0){handle_result(j,r);return;}
        wait_socket(j,fd,true);return;
    }
    resource_t *r=by_id(j->created);if(!r){fail(j,"TCP connection was closed");return;}
    if(expired(j)){release(r);j->created=0;fail(j,"TCP connect timed out");return;}
    fd_set write_set;FD_ZERO(&write_set);FD_SET(r->fd,&write_set);struct timeval tv={0};int status=select(r->fd+1,NULL,&write_set,NULL,&tv);
    if(status>0){int err=0;socklen_t length=sizeof(err);getsockopt(r->fd,SOL_SOCKET,SO_ERROR,&err,&length);if(err){release(r);j->created=0;errno=err;fail_errno(j,"TCP connect");}else handle_result(j,r);}
    else if(status<0 || expired(j)){release(r);j->created=0;fail(j,"TCP connect timed out or failed");}
    else wait_socket(j,r->fd,true);
}
static void direct_tcp_operation(job_t *j,int op) {
    if(op==UVM_NET_TCP_LISTEN){direct_tcp_listen(j);return;}if(op==UVM_NET_TCP_CONNECT){direct_tcp_connect(j);return;}
    resource_t *r=handle(j,op==UVM_NET_TCP_ACCEPT?TCP_LISTENER:op==UVM_NET_TCP_INFO||op==UVM_NET_TCP_CLOSE?0:TCP_SOCKET);if(!r)return;
    if(r->kind!=TCP_LISTENER && r->kind!=TCP_SOCKET){fail(j,"Expected TCP handle");return;}
    if(op==UVM_NET_TCP_CLOSE){release(r);void_result(j);return;}
    if(op==UVM_NET_TCP_INFO){socket_info(j,r,r->kind==TCP_SOCKET);return;}
    if(j->phase==0){deadline(j,op==UVM_NET_TCP_ACCEPT?1:2,0);if(j->phase==-1)return;j->phase=1;}
    if(op==UVM_NET_TCP_ACCEPT) {
        if(transport_connections()>=CLIENTS){fail(j,"Network connection capacity reached");return;}
        int fd=accept(r->fd,NULL,NULL);
        if(fd>=0){fcntl(fd,F_SETFL,O_NONBLOCK);resource_t *socket=allocate(TCP_SOCKET);if(!socket){close(fd);fail(j,"Network resource capacity reached");return;}socket->fd=fd;handle_result(j,socket);return;}
    } else if(op==UVM_NET_TCP_READ) {
        double limit=number_arg(j,1);if(!integer(limit,1,CHUNK)){fail(j,"TCP read size must be 1..4096");return;}
        uint8_t *bytes=payload_allocate((size_t)limit);
        if(!bytes){fail(j,"TCP read buffer allocation failed");return;}
        int n=recv(r->fd,bytes,(int)limit,MSG_DONTWAIT),saved=errno;
        if(n>=0){result_owned(j,RESULT_BUFFER,bytes,n);return;}
        free(bytes);errno=saved;
    } else if(op==UVM_NET_TCP_WRITE) {
        if(!j->input_len){j->number=0;result(j,RESULT_NUMBER,NULL,0);return;}
        int n=send(r->fd,j->input,j->input_len,MSG_DONTWAIT);
        if(n>=0){j->number=n;result(j,RESULT_NUMBER,NULL,0);return;}
    } else {fail(j,"Unknown TCP operation");return;}
    if(errno!=EAGAIN && errno!=EWOULDBLOCK && errno!=EINTR){fail_errno(j,"TCP I/O");return;}
    if(expired(j))fail(j,"TCP operation timed out");
    else wait_socket(j,r->fd,op==UVM_NET_TCP_WRITE);
}
#endif /* UVM_WITH_TCP */
#ifdef UVM_WITH_HTTP_SERVER
static bool children_busy(resource_t *r) { for(int i=0;i<RESOURCES;i++)if((resources[i].kind==RESOURCE_HTTP_REQUEST || resources[i].kind==WS_SOCKET) && resources[i].parent==r->id && resources[i].owner.busy)return true;return false; }
static const char *status_text(int status) {
    switch(status){case 200:return "OK";case 201:return "Created";case 204:return "No Content";case 301:return "Moved Permanently";case 302:return "Found";case 304:return "Not Modified";case 400:return "Bad Request";case 401:return "Unauthorized";case 403:return "Forbidden";case 404:return "Not Found";case 405:return "Method Not Allowed";case 413:return "Content Too Large";case 500:return "Internal Server Error";case 503:return "Service Unavailable";default:return "Response";}
}
static esp_err_t send_empty_response(resource_t *r) {
    char *headers=payload_allocate(CHUNK);if(!headers)return ESP_ERR_NO_MEM;
    int size=uvm_http_empty_response(r->status,r->response_headers_count,headers,CHUNK);
    if(size<0){free(headers);return ESP_ERR_HTTPD_RESP_HDR;}
    esp_err_t status=ESP_OK;
    int offset=0;int64_t until=now_ms()+1000;
    while(offset<size) {
        if(now_ms()>=until){status=ESP_ERR_HTTPD_RESP_SEND;break;}
        int written=httpd_send(r->request,headers+offset,(size_t)(size-offset));
        if(written<=0){status=ESP_ERR_HTTPD_RESP_SEND;break;}
        offset+=written;
    }
    free(headers);return status;
}
static void http_operation(job_t *j,int op) {
    if(op==UVM_NET_HTTP_LISTEN){listen_http(j);return;}
    if(op==UVM_NET_HTTP_CLOSE && j->phase==1) {
        const uvm_native_handle *value=uvm_native_handle_arg(arg(j,0));
        if(value && !by_id(value->id)){void_result(j);return;}
    }
    resource_t *r=handle(j,op==UVM_NET_HTTP_NEXT?HTTP_SERVER:op==UVM_NET_HTTP_CLOSE||op==UVM_NET_HTTP_INFO?0:RESOURCE_HTTP_REQUEST);if(!r)return;
    if(r->kind!=HTTP_SERVER && r->kind!=RESOURCE_HTTP_REQUEST){fail(j,"Expected HTTP handle");return;}
    if(op==UVM_NET_HTTP_CLOSE){
        if(r->owner.busy){j->phase=1;uvm_http_interrupt(&r->owner,interrupt_request);return;}
        if(children_busy(r)){j->phase=1;for(int i=0;i<RESOURCES;i++)if((resources[i].kind==RESOURCE_HTTP_REQUEST || resources[i].kind==WS_SOCKET) && resources[i].parent==r->id && resources[i].owner.busy)uvm_http_interrupt(&resources[i].owner,interrupt_request);return;}
        release(r);void_result(j);return;
    }
    if(op==UVM_NET_HTTP_NEXT) {
        if(j->phase==0){deadline(j,1,0);if(j->phase==-1)return;j->phase=1;}
        for(int i=0;i<RESOURCES;i++)if(resources[i].kind==RESOURCE_HTTP_REQUEST && resources[i].parent==r->id && !resources[i].delivered){resources[i].delivered=true;handle_result(j,&resources[i]);return;}
        if(expired(j))fail(j,"HTTP request wait timed out");
        return;
    }
    if(r->owner.busy)return;
    if(op==UVM_NET_HTTP_INFO){
        if(r->kind==HTTP_SERVER){uvm_data_writer w=uvm_data_begin();uvm_data_object(&w,2);uvm_data_field_string(&w,"address","0.0.0.0");uvm_data_field_u16(&w,"port",r->fd);data_result(j,&w);}else request_metadata(j,r);return;
    }
    if(op==UVM_NET_HTTP_RESPOND_START) {
        if(r->response_started){fail(j,"HTTP response already started");return;}
        /* "name: value\r\n" lines; validated and split in place, then held
         * until the response is sent because IDF keeps the pointers. */
        double status=number_arg(j,1);const char *block=text_arg(j,2);
        if(!integer(status,200,599)||!block||strlen(block)>CHUNK){fail(j,"Invalid HTTP status or headers");return;}
        char text[64];int prefix=snprintf(text,sizeof(text),"%u %s",(unsigned)status,status_text((int)status));
        size_t size=strlen(block);char *stored=malloc((size_t)prefix+1+size+1);
        if(!stored){fail(j,"HTTP status allocation failed");return;}
        memcpy(stored,text,(size_t)prefix+1);memcpy(stored+prefix+1,block,size+1);
        int count=uvm_http_split_response_headers(stored+prefix+1);
        if(count<0){free(stored);fail(j,"Invalid, reserved, or excessive HTTP response headers");return;}
        free(r->status);r->status=stored;r->response_headers_count=(uint16_t)count;
        esp_err_t err=httpd_resp_set_status(r->request,r->status);
        const char *entry=r->status+prefix+1;
        for(int i=0;i<count && err==ESP_OK;i++) {
            const char *value=entry+strlen(entry)+1;
            err=!strcasecmp(entry,"content-type")?httpd_resp_set_type(r->request,value):httpd_resp_set_hdr(r->request,entry,value);
            entry=value+strlen(value)+1;
        }
        if(err!=ESP_OK){fail_esp(j,"HTTP response headers",err);return;}r->response_started=true;r->no_body=r->head||status==204||status==304;void_result(j);return;
    }
    bool body=op==UVM_NET_HTTP_BODY,write=op==UVM_NET_HTTP_WRITE,finish=op==UVM_NET_HTTP_FINISH;
    if(!body && !write && !finish){fail(j,"Unknown HTTP operation");return;}
    if(!body && !r->response_started){fail(j,"HTTP response headers have not been started");return;}
    if(j->phase==0 && !finish){deadline(j,2,0);if(j->phase==-1)return;j->phase=1;}
    if(!finish && expired(j)){fail(j,"HTTP I/O timed out");return;}
    if(body && !r->body_left){result(j,RESULT_BUFFER,NULL,0);return;}
    double limit=body?number_arg(j,1):0;
    if(body && !integer(limit,1,CHUNK)){fail(j,"HTTP body chunk must be 1..4096 bytes");return;}
    if(write && !j->input_len){j->number=0;result(j,RESULT_NUMBER,NULL,0);return;}
    if(write && r->no_body){j->number=j->input_len;result(j,RESULT_NUMBER,NULL,0);return;}
    size_t amount=body?(size_t)limit:j->input_len;
    if(body && amount>r->body_left)amount=r->body_left;
    uint8_t *bytes=body?payload_allocate(amount):NULL;
    if(body && !bytes){fail(j,"HTTP read buffer allocation failed");return;}
    httpd_req_t *request=uvm_http_acquire(&r->owner);
    if(!request){free(bytes);fail(j,"HTTP request is closing");return;}
    bool no_body=r->no_body;
    int64_t remaining=j->deadline?j->deadline-now_ms():1000;if(remaining>1000)remaining=1000;if(remaining<1)remaining=1;
    struct timeval timeout={.tv_sec=remaining/1000,.tv_usec=(remaining%1000)*1000};
    setsockopt(httpd_req_to_sockfd(request),SOL_SOCKET,body?SO_RCVTIMEO:SO_SNDTIMEO,&timeout,sizeof(timeout));
    portENTER_CRITICAL(&job_mux);workers_blocked++;portEXIT_CRITICAL(&job_mux);
    unlock();int code=body?httpd_req_recv(request,(char *)bytes,amount):finish&&no_body?send_empty_response(r):httpd_resp_send_chunk(request,finish?NULL:(const char *)j->input,finish?0:amount);
    portENTER_CRITICAL(&job_mux);workers_blocked--;portEXIT_CRITICAL(&job_mux);
    lock();return_owner(&r->owner);
    if(r->owner.closing){free(bytes);release_request(r,true);fail(j,"HTTP request was closed");return;}
    if(body) {
        if(code>0){r->body_left-=code;result_owned(j,RESULT_BUFFER,bytes,code);return;}
        free(bytes);
        if(code==HTTPD_SOCK_ERR_TIMEOUT && !expired(j)){wait_socket(j,httpd_req_to_sockfd(request),false);return;}
        release_request(r,true);fail(j,"HTTP body read failed or timed out");return;
    }
    if(code!=ESP_OK){release_request(r,true);fail_esp(j,"HTTP response send",code);return;}
    r->response_sent=true;
    if(finish){release_request(r,r->body_left!=0||r->close_connection);void_result(j);}else{j->number=amount;result(j,RESULT_NUMBER,NULL,0);}
}
#endif /* UVM_WITH_HTTP_SERVER */
#include "uvm_network_transports.h"
/* An operation whose group the builder did not select (never linked by the
 * verified package) fails as an unknown operation; nothing is dispatched. */
static void step(job_t *j) {
    int op=j->op;
    lock();
#ifdef UVM_WITH_HTTP_SERVER
    retry_http_wakeup();
#endif
    if(!net_initialized) {
        esp_err_t err=esp_netif_init();
        if(err!=ESP_OK && err!=ESP_ERR_INVALID_STATE){fail_esp(j,"Network stack initialization",err);unlock();return;}
        net_initialized=true;
    }
    if(op==UVM_NET_WIFI_START)start_wifi(j,false);
#ifdef UVM_WITH_ACCESS_POINT
    else if(op==UVM_NET_WIFI_START_ACCESS_POINT)start_wifi(j,true);
#endif
    else if(op==UVM_NET_WIFI_STOP){stop_wifi();push_wifi_event("stopped");void_result(j);}
    else if(op==UVM_NET_INFO)network_info(j,NULL);
    else if(op==UVM_NET_LOOKUP)net_lookup(j);
    else if(op==UVM_NET_WIFI_WAIT) {
        if(j->phase==0){deadline(j,0,0);if(j->phase!=-1)j->phase=1;}
        if(j->phase!=-1){const char *event=NULL;portENTER_CRITICAL(&job_mux);if(event_count){event=wifi_states[wifi_events[event_head]];event_head=(event_head+1)%16;event_count--;}portEXIT_CRITICAL(&job_mux);if(event)network_info(j,event);else if(expired(j)){const uint8_t empty[]={85,77,68,1,0};result(j,RESULT_DATA,empty,sizeof(empty));}}
    }
#ifdef UVM_WITH_TCP
    else if(op>=UVM_NET_TCP_LISTEN && op<=UVM_NET_TCP_INFO)direct_tcp_operation(j,op);
#endif
#ifdef UVM_WITH_HTTP_SERVER
    else if(UVM_NET_IS_HTTP(op))http_operation(j,op);
#endif
#ifdef UVM_WITH_UDP
    else if(op>=UVM_NET_UDP_BIND && op<=UVM_NET_UDP_CLOSE)udp_operation(j,op);
#endif
#ifdef UVM_WITH_TLS
    else if(op>=UVM_NET_TLS_SET_TIME && op<=UVM_NET_TLS_CLOSE)tls_operation(j,op);
#ifdef UVM_WITH_TLS_BUNDLE
    else if(op==UVM_NET_TLS_CONNECT_DEFAULT)tls_operation(j,op);
#endif
#ifdef UVM_WITH_HTTPS_SERVER
    /* An HTTPS listener is an HTTP server with a TLS session per connection. */
    else if(op==UVM_NET_TLS_HTTP_LISTEN)listen_http(j);
#endif
#endif
#ifdef UVM_WITH_WEBSOCKET
    else if(UVM_NET_IS_WS(op))ws_operation(j,op);
#endif
    else fail(j,"Unknown ESP network operation");
    unlock();
}
static void clear_job(job_t *j) { free(j->args);free(j->output);memset(j,0,sizeof(*j)); }
/* Cancellation must keep retry buffers alive until every unlocked I/O owner
 * has returned. Interrupt first, then let a later worker poll release/free. */
static bool cancel_resource(uint64_t id) {
    resource_t *r=by_id(id);if(!r)return true;
#ifdef UVM_WITH_HTTP_SERVER
    if(r->kind==HTTP_SERVER) {
        bool busy=false;
        for(int i=0;i<RESOURCES;i++)if((resources[i].kind==RESOURCE_HTTP_REQUEST || resources[i].kind==WS_SOCKET) && resources[i].parent==r->id) {
            uvm_http_interrupt(&resources[i].owner,interrupt_request);
            busy|=resources[i].owner.busy;
        }
        if(busy)return false;
    }
    if(r->owner.busy){uvm_http_interrupt(&r->owner,interrupt_request);return false;}
#endif
    release(r);return true;
}
static bool cancel_job_resources(job_t *j) {
    bool ready=cancel_resource(j->created);
    if((j->op==UVM_NET_WIFI_START||j->op==UVM_NET_WIFI_START_ACCESS_POINT) && wifi_owner_token==j->token)stop_wifi();
    if((UVM_NET_IS_HTTP(j->op)||UVM_NET_IS_WS(j->op)||j->op==UVM_NET_TLS_WRITE||j->op==UVM_NET_TLS_CLOSE) && !j->created) {
        const uvm_native_handle *value=uvm_native_handle_arg(arg(j,0));
        if(value)ready=cancel_resource(value->id)&&ready;
    }
    return ready;
}
#ifdef UVM_WITH_HTTP_SERVER
static bool http_wakeup_pending(void) {
    for(unsigned index=0;index<HTTP_SERVERS;index++)if(pending_http_wakeup[index])return true;
    return false;
}
#endif
/* Sleep until a waited socket is ready, the wake eventfd is signalled, or the
 * nearest deadline/wake time passes; then mark the jobs that can progress. */
static void wait_for_work(void) {
    fd_set read_set,write_set;FD_ZERO(&read_set);FD_ZERO(&write_set);
    int max_fd=wake_fd;int64_t until=INT64_MAX;
    FD_SET(wake_fd,&read_set);
    portENTER_CRITICAL(&job_mux);
    for(int i=0;i<JOBS;i++) {
        job_t *j=&jobs[i];if(j->state!=WAITING)continue;
        if(j->wait!=WAIT_ANY && j->wait_fd>=0 && j->wait_fd<FD_SETSIZE) {
            FD_SET(j->wait_fd,j->wait==WAIT_READ?&read_set:&write_set);if(j->wait_fd>max_fd)max_fd=j->wait_fd;
        }
        if(j->deadline && j->deadline<until)until=j->deadline;
        if(j->wake_at && j->wake_at<until)until=j->wake_at;
    }
    workers_selecting++;
    portEXIT_CRITICAL(&job_mux);
#ifdef UVM_WITH_HTTP_SERVER
    /* A queued HTTP wakeup that failed is the one bounded recovery retry. */
    if(http_wakeup_pending()){int64_t retry=now_ms()+5;if(retry<until)until=retry;}
#endif
    struct timeval timeout,*limit=NULL;
    if(until!=INT64_MAX) {
        int64_t ms=until-now_ms();if(ms<0)ms=0;
        timeout.tv_sec=ms/1000;timeout.tv_usec=(ms%1000)*1000;limit=&timeout;
    }
    int count=select(max_fd+1,&read_set,&write_set,NULL,limit);
    bool woke=count>0 && FD_ISSET(wake_fd,&read_set);
    if(woke){uint64_t value;(void)read(wake_fd,&value,sizeof(value));}
    int64_t now=now_ms();unsigned ready=0;
    portENTER_CRITICAL(&job_mux);
    workers_selecting--;
    for(int i=0;i<JOBS;i++) {
        job_t *j=&jobs[i];if(j->state!=WAITING)continue;
        bool socket=j->wait!=WAIT_ANY && j->wait_fd>=0 && j->wait_fd<FD_SETSIZE;
        bool go=(j->cancelled && !j->cancel_wait) || (j->deadline && now>=j->deadline) || (j->wake_at && now>=j->wake_at)
            || (socket?(count<0 || (count>0 && FD_ISSET(j->wait_fd,j->wait==WAIT_READ?&read_set:&write_set))):woke);
        if(go){j->state=READY;ready++;}
    }
    portEXIT_CRITICAL(&job_mux);
    if(ready>1)wake_workers(); /* Let another idle worker share the work. */
#ifdef UVM_WITH_HTTP_SERVER
    if(http_wakeup_pending()){lock();retry_http_wakeup();unlock();}
#endif
}
static void worker(void *argument) {
    unsigned self=(unsigned)(uintptr_t)argument,cursor=0;
    for(;;) {
        if(worker_exit[self]){portENTER_CRITICAL(&job_mux);worker_tasks[self]=NULL;portEXIT_CRITICAL(&job_mux);vTaskDelete(NULL);}
        job_t *j=NULL;
        portENTER_CRITICAL(&job_mux);
        if(!resetting)for(int n=0;n<JOBS;n++){unsigned index=(cursor+n)%JOBS;if(jobs[index].state==READY || ((jobs[index].state==DONE || jobs[index].state==TAKEN || jobs[index].state==WAITING) && jobs[index].cancelled && !jobs[index].cancel_wait)){j=&jobs[index];j->state=RUNNING;workers_active++;cursor=(index+1)%JOBS;break;}}
        portEXIT_CRITICAL(&job_mux);
        if(!j){wait_for_work();continue;}
        j->wait=WAIT_ANY;j->wait_fd=-1;j->wake_at=0;j->cancel_wait=false;
        if(!cancelled(j))step(j);
        if(cancelled(j)) {
            abandon_dns(j->token);
            lock();bool ready=cancel_job_resources(j);unlock();
            if(ready) {
                free(j->args);free(j->output);
                portENTER_CRITICAL(&job_mux);memset(j,0,sizeof(*j));workers_active--;portEXIT_CRITICAL(&job_mux);
            } else {
                /* The owning call is interrupted and returns within its 1 ms
                 * socket timeout, then wakes the workers; 2 ms bounds a missed wake. */
                int64_t retry=now_ms()+2;
                portENTER_CRITICAL(&job_mux);j->state=WAITING;j->cancel_wait=true;j->wake_at=retry;workers_active--;portEXIT_CRITICAL(&job_mux);
            }
        } else {
#ifdef UVM_WITH_HTTP_SERVER
            lock();bool returned=owner_returned;owner_returned=false;unlock();
#else
            const bool returned=false; /* Only HTTP and WebSocket steps return owners. */
#endif
            portENTER_CRITICAL(&job_mux);j->state=j->phase==-1?DONE:WAITING;bool completed=j->state==DONE,others=workers_selecting>0;workers_active--;portEXIT_CRITICAL(&job_mux);
            if(completed)uvm_owner_notify();
            /* Finished work or a returned HTTP owner may unblock waiting jobs;
             * a new socket wait must join a select() already in progress. */
            if(completed || returned || (others && j->wait!=WAIT_ANY))wake_workers();
        }
    }
}
static bool spawn_worker(unsigned index,size_t stack_bytes,void *context) {
    (void)context;worker_exit[index]=false;
    return xTaskCreate(worker,"silicts-net",stack_bytes,(void *)(uintptr_t)index,4,&worker_tasks[index])==pdPASS;
}
/* A worker may be inside select(); let it leave lwIP before it is deleted. */
static void stop_worker(unsigned index,void *context) {
    (void)context;worker_exit[index]=true;
    int64_t until=now_ms()+1000;
    for(;;) {
        portENTER_CRITICAL(&job_mux);bool running=worker_tasks[index]!=NULL;portEXIT_CRITICAL(&job_mux);
        if(!running || now_ms()>=until)break;
        wake_workers();vTaskDelay(1);
    }
    portENTER_CRITICAL(&job_mux);TaskHandle_t stuck=worker_tasks[index];worker_tasks[index]=NULL;portEXIT_CRITICAL(&job_mux);
    if(stuck)vTaskDelete(stuck);
    worker_exit[index]=false;
}
static void grow_workers(void) {
    if(!started)return;
    unsigned blocked;bool ready=false;
    portENTER_CRITICAL(&job_mux);
    blocked=workers_blocked;
    if(!resetting)for(int i=0;i<JOBS;i++)if(jobs[i].state==READY || ((jobs[i].state==DONE || jobs[i].state==TAKEN) && jobs[i].cancelled)){ready=true;break;}
    portEXIT_CRITICAL(&job_mux);
    if(uvm_network_pool_grow(&worker_pool,blocked,ready,spawn_worker,NULL)<0) {
        printf("console.warn: Network worker expansion could not allocate an internal stack; existing workers remain active\n");
        memory_diagnostics("worker expansion failure");
    }
}
static int initialize(void) {
    if(started)return resetting?-1:0;
    resources_lock=xSemaphoreCreateMutex();if(!resources_lock)return -1;
    if(wake_fd<0) {
        esp_vfs_eventfd_config_t config=ESP_VFS_EVENTD_CONFIG_DEFAULT();
        esp_err_t err=esp_vfs_eventfd_register(&config);
        if(err!=ESP_OK && err!=ESP_ERR_INVALID_STATE){vSemaphoreDelete(resources_lock);resources_lock=NULL;return -1;}
        wake_fd=eventfd(0,0);
        if(wake_fd<0){vSemaphoreDelete(resources_lock);resources_lock=NULL;return -1;}
    }
    if(!uvm_network_pool_start(&worker_pool,spawn_worker,NULL)) {
        memory_diagnostics("initial worker allocation failure");
        vSemaphoreDelete(resources_lock);resources_lock=NULL;return -1;
    }
    started=true;return 0;
}
int uvm_network_submit(uint64_t token,uint32_t operation,const uvm_native_argument *arguments,uint32_t count) {
    if(!operation || operation>=UVM_NET_OPERATION_END || initialize())return -1;
    uint8_t *input=NULL;size_t length=0;
    uvm_native_arguments *args=uvm_native_copy_arguments(arguments,count,CHUNK*4,CHUNK*4,payload_allocate,&input,&length);
    if(!args)return -1;
    job_t *j=NULL;portENTER_CRITICAL(&job_mux);
    if(!resetting)for(int i=0;i<JOBS;i++)if(jobs[i].state==FREE){j=&jobs[i];memset(j,0,sizeof(*j));j->token=token;j->op=(uint16_t)operation;j->wait_fd=-1;j->args=args;j->input=input;j->input_len=length;j->state=READY;break;}
    portEXIT_CRITICAL(&job_mux);
    if(!j){free(args);return -1;}grow_workers();wake_workers();return 0;
}
void uvm_network_cancel(uint64_t token) { portENTER_CRITICAL(&job_mux);for(int i=0;i<JOBS;i++)if(jobs[i].state && jobs[i].token==token)jobs[i].cancelled=true;portEXIT_CRITICAL(&job_mux);wake_workers(); }
void uvm_network_acknowledge(uint64_t token) {
    job_t *j=NULL;portENTER_CRITICAL(&job_mux);for(int i=0;i<JOBS;i++)if(jobs[i].state==TAKEN && jobs[i].token==token){j=&jobs[i];j->state=RUNNING;break;}portEXIT_CRITICAL(&job_mux);
    if(!j)return;
    free(j->args);free(j->output);
    portENTER_CRITICAL(&job_mux);memset(j,0,sizeof(*j));portEXIT_CRITICAL(&job_mux);
}
/* Lend the oldest completion's bytes to the owner, which copies them once.
 * They stay valid until the owner acknowledges or cancels this token. */
int uvm_network_next(uint64_t *token,int32_t *kind,double *number,const uint8_t **bytes,uint32_t *length) {
    grow_workers();
    job_t *j=NULL;portENTER_CRITICAL(&job_mux);for(int i=0;i<JOBS;i++)if(jobs[i].state==DONE && !jobs[i].cancelled){j=&jobs[i];j->state=TAKEN;break;}portEXIT_CRITICAL(&job_mux);
    if(!j)return 0;
    *token=j->token;*kind=j->result_kind;*number=j->number;*length=j->output_len;*bytes=j->output;
    /* Retain ownership until the Rust bridge accepts this completion. Queue
     * backpressure may defer acceptance; cancellation still owns cleanup. */
    return 1;
}
int uvm_network_shutdown(void) {
    if(!started)return 0;
    portENTER_CRITICAL(&job_mux);resetting=true;portEXIT_CRITICAL(&job_mux);
    /* Interrupt outstanding socket calls while preserving their owned request
     * objects. Only after workers leave do we complete/free those objects. */
    lock();
    for(int i=0;i<RESOURCES;i++) {
#ifdef UVM_WITH_HTTP_SERVER
        if(resources[i].kind==RESOURCE_HTTP_REQUEST || resources[i].kind==WS_SOCKET)uvm_http_interrupt(&resources[i].owner,interrupt_request);
        else
#endif
        if(resources[i].fd>=0 && resources[i].kind!=HTTP_SERVER)shutdown(resources[i].fd,SHUT_RDWR);
    }
    unlock();
    int64_t until=now_ms()+6000;
    while(workers_active && now_ms()<until)vTaskDelay(pdMS_TO_TICKS(5));
    if(workers_active)return -1; /* Keep live worker references valid; refuse restart. */
    lock();
#ifdef UVM_WITH_HTTP_SERVER
    /* Complete requests before stopping the servers that own them. */
    for(int i=0;i<RESOURCES;i++)if(resources[i].kind==RESOURCE_HTTP_REQUEST || resources[i].kind==WS_SOCKET)release(&resources[i]);
#endif
    for(int i=0;i<RESOURCES;i++)if(resources[i].kind)release(&resources[i]);
    stop_wifi();
    if(event_loop_owned){esp_event_loop_delete_default();event_loop_owned=false;}generation++;unlock();
    for(int i=0;i<JOBS;i++){abandon_dns(jobs[i].token);clear_job(&jobs[i]);}
    uvm_network_pool_shrink(&worker_pool,stop_worker,NULL);
    portENTER_CRITICAL(&job_mux);event_count=0;event_head=0;resetting=false;portEXIT_CRITICAL(&job_mux);return 0;
}

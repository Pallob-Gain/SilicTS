/* SilicTS ESP-IDF networking. Project license not yet selected.
 * One startup worker grows to at most four only for concurrently blocked I/O.
 * Workers carry owned bytes, never VM values or callbacks.
 * Accept/read/next/wait retry nonblocking; a slow HTTP sender occupies only one
 * worker for the socket timeout. VM Promise settlement happens in Rust polling.
 */
#include "uvm_owner.h"
#include "uvm_native_data.h"
#include "uvm_network.h"
#include "uvm_network_http.h"
#include "uvm_network_request.h"
#include "uvm_network_memory.h"
#include "uvm_network_socket.h"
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
#include "cJSON.h"
#include "esp_event.h"
#include "esp_http_server.h"
#ifdef UVM_WITH_TLS
#include "esp_tls.h"
#include "esp_https_server.h"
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

#define JOBS 32
#define RESOURCES 32
#define CLIENTS 8
#define HTTP_SERVERS 2
#define CHUNK 4096
#define BODY_LIMIT 16384
enum { FREE, READY, RUNNING, DONE, TAKEN };
enum { RESULT_VOID, RESULT_NUMBER, RESULT_STRING, RESULT_BUFFER, RESULT_HANDLE, RESULT_ERROR, RESULT_DATA };
enum { TCP_LISTENER=1, TCP_SOCKET=2, HTTP_SERVER=3, RESOURCE_HTTP_REQUEST=4, UDP_SOCKET=5, TLS_LISTENER=6, TLS_SOCKET=7, WS_SOCKET=8 };
typedef struct {
    uint32_t kind;
    uint64_t id, generation;
    int fd;
    httpd_handle_t server;
    httpd_req_t *request;
    uvm_http_owner owner;
    uint64_t parent;
    bool delivered, response_started, response_sent, head, no_body, close_connection;
    size_t body_left;
    cJSON *metadata; char *status;
    cJSON *headers;
    bool secure, tls_server_side, http11;
#ifdef UVM_WITH_WEBSOCKET
    uint64_t ws_writer;
#endif
#ifdef UVM_WITH_TLS
    esp_tls_t *tls;
    uint64_t tls_writer;
    bool tls_closing;
    cJSON *tls_config;
    esp_tls_cfg_t tls_client;
    esp_tls_cfg_server_t tls_server;
#endif
} resource_t;
typedef struct {
    int state, result_kind, phase;
    bool cancelled,dns_pending,typed;
    uint64_t token, created;
    int64_t deadline;
    char operation[40];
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
static httpd_handle_t pending_http_wakeup[HTTP_SERVERS];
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
static char wifi_events[16][256];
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
    /* Byte copies may use external RAM when it actually exists. The fallback
     * remains ordinary 8-bit memory, without consuming the INTERNAL-only
     * reserve intended for Wi-Fi/DMA and FreeRTOS stacks. */
    return heap_caps_malloc_prefer(size,2,MALLOC_CAP_SPIRAM|MALLOC_CAP_8BIT,MALLOC_CAP_DEFAULT|MALLOC_CAP_8BIT);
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
static void fail_errno(job_t *j,const char *operation) { char message[128]; snprintf(message,sizeof(message),"%s failed (errno %d)",operation,errno); fail(j,message); }
static void fail_esp(job_t *j,const char *operation,esp_err_t err) { char message[128]; snprintf(message,sizeof(message),"%s: %s",operation,esp_err_to_name(err)); fail(j,message); }
static void void_result(job_t *j) { result(j,RESULT_VOID,NULL,0); }
static void data_value(uvm_data_writer *w, const cJSON *value, unsigned depth) {
    if (!value || depth > 32) {
        w->failed = true;
        return;
    }
    if (cJSON_IsString(value)) {
        uvm_data_string(w, value->valuestring);
        return;
    }
    if (cJSON_IsBool(value)) {
        uvm_data_bool(w, cJSON_IsTrue(value));
        return;
    }
    if (cJSON_IsNumber(value)) {
        uvm_data_number(w, value->valuedouble);
        return;
    }
    if (cJSON_IsNull(value)) {
        uvm_data_null(w);
        return;
    }
    bool object = cJSON_IsObject(value);
    if (!object && !cJSON_IsArray(value)) {
        w->failed = true;
        return;
    }
    unsigned count = 0;
    const cJSON *item;
    for (item = value->child; item; item = item->next) {
        if (++count > (object ? 64 : 4096)) {
            w->failed = true;
            return;
        }
    }
    if (object) {
        uvm_data_object(w, count);
    } else {
        uvm_data_array(w, count);
    }
    for (item = value->child; item && !w->failed; item = item->next) {
        if (object) {
            uvm_data_text(w, item->string);
        }
        data_value(w, item, depth + 1);
    }
}
static void metadata_result(job_t *j, const cJSON *value) {
    if (j->typed) {
        uvm_data_writer w = uvm_data_begin();
        data_value(&w, value, 0);
        if (w.failed) {
            fail(j, "Network metadata allocation failed");
        } else {
            result(j, RESULT_DATA, w.bytes, w.length);
        }
        free(w.bytes);
    } else {
        char *text = cJSON_PrintUnformatted(value);
        if (text) {
            result(j, RESULT_STRING, text, strlen(text));
        } else {
            fail(j, "Network metadata allocation failed");
        }
        free(text);
    }
}
static void json_result(job_t *j, cJSON *value) {
    metadata_result(j, value);
    cJSON_Delete(value);
}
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
static size_t metadata_json_size(const cJSON *v, unsigned depth) {
    if (!v || depth > 3) {
        return CHUNK + 1;
    }
    if (cJSON_IsString(v)) {
        return metadata_text_size(v->valuestring);
    }
    if (!cJSON_IsObject(v)) {
        return CHUNK + 1;
    }
    size_t size = 2;
    for (const cJSON *p = v->child; p; p = p->next) {
        size += metadata_text_size(p->string) + 1 + metadata_json_size(p, depth + 1) + (p != v->child);
        if (size > CHUNK) {
            return CHUNK + 1;
        }
    }
    return size;
}
static void deadline(job_t *j,int index,int fallback) {
    double ms=number_arg(j,index);
    if(!integer(ms,0,3600000)) { fail(j,"Network timeout must be 0..3600000 milliseconds"); return; }
    if(ms==0)ms=fallback;
    j->deadline=ms?now_ms()+(int64_t)ms:0;
}
static bool expired(job_t *j) { return j->deadline && now_ms()>=j->deadline; }
#include "uvm_network_dns.h"
static resource_t *by_id(uint64_t id) { for(int i=0;i<RESOURCES;i++)if(resources[i].kind && resources[i].id==id)return &resources[i];return NULL; }
static resource_t *handle(job_t *j,int kind) {
    const uvm_native_handle *value=uvm_native_handle_arg(arg(j,0));
    if(!value) { fail(j,"Invalid native network handle");return NULL; }
    resource_t *r=by_id(value->id);
    if(!r || value->generation!=r->generation || value->kind!=(uint32_t)r->kind || (kind && r->kind!=kind)) { fail(j,"Closed or stale native network handle");return NULL; }
    return r;
}
static resource_t *allocate(int kind) {
    for(int i=0;i<RESOURCES;i++)if(!resources[i].kind) {
        resource_t *r=&resources[i]; memset(r,0,sizeof(*r));r->kind=kind;r->id=next_resource++;r->generation=generation;r->fd=-1;return r;
    }return NULL;
}
static unsigned count_kind(int kind) { unsigned n=0;for(int i=0;i<RESOURCES;i++)n+=resources[i].kind==kind;return n; }
static unsigned transport_connections(void);
static void release(resource_t *r);
static void handle_result(job_t *j,resource_t *r) {
    uint8_t bytes[UVM_NATIVE_HANDLE_BYTES];uvm_native_encode_handle(bytes,(uint8_t)r->kind,r->id,r->generation);
    j->created=r->id;result(j,RESULT_HANDLE,bytes,sizeof(bytes));
    /* No application handle exists if copying the descriptor failed. Reclaim
     * the resource before exposing the rejection or its capacity would leak. */
    if(j->result_kind==RESULT_ERROR){release(r);j->created=0;}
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
    cJSON_Delete(r->metadata);free(r->status);cJSON_Delete(r->headers);memset(r,0,sizeof(*r));
}
static void release(resource_t *r) {
    if(r->kind==TLS_LISTENER)for(int i=0;i<RESOURCES;i++)if(resources[i].kind==TLS_SOCKET&&resources[i].parent==r->id)release(&resources[i]);
    if(r->kind==RESOURCE_HTTP_REQUEST || r->kind==WS_SOCKET) { release_request(r,true);return; }
    if(r->kind==HTTP_SERVER) {
        /* Caller verifies every child is idle before closing its server. */
        for(int i=0;i<RESOURCES;i++)if((resources[i].kind==RESOURCE_HTTP_REQUEST || resources[i].kind==WS_SOCKET) && resources[i].parent==r->id)release_request(&resources[i],true);
        httpd_handle_t server=r->server;bool secure=r->secure;
#ifdef UVM_WITH_TLS
        cJSON *configuration=r->tls_config;
#endif
        memset(r,0,sizeof(*r));
        cancel_http_wakeup(server);
        /* A handler may be waiting for this mutex; stop must not hold it. */
        unlock();
#ifdef UVM_WITH_TLS
        if(secure)httpd_ssl_stop(server);else httpd_stop(server);
        cJSON_Delete(configuration);
#else
        (void)secure;httpd_stop(server);
#endif
        lock();return;
    }
#ifdef UVM_WITH_TLS
    if(r->tls){
        if(r->tls_server_side)esp_tls_server_session_delete(r->tls);
        else {esp_tls_conn_destroy(r->tls);r->fd=-1;}
    }
    cJSON_Delete(r->tls_config);
#endif
    if(r->fd>=0){shutdown(r->fd,SHUT_RDWR);close(r->fd);}memset(r,0,sizeof(*r));
}
static bool children_busy(resource_t *r) { for(int i=0;i<RESOURCES;i++)if((resources[i].kind==RESOURCE_HTTP_REQUEST || resources[i].kind==WS_SOCKET) && resources[i].parent==r->id && resources[i].owner.busy)return true;return false; }
static cJSON *network_info(void) {
    portENTER_CRITICAL(&job_mux);bool connected=wifi_connected;portEXIT_CRITICAL(&job_mux);
    cJSON *v=cJSON_CreateObject(); char address[32]="0.0.0.0";
    esp_netif_ip_info_t ip;
    if(wifi_interface && esp_netif_get_ip_info(wifi_interface,&ip)==ESP_OK)snprintf(address,sizeof(address),IPSTR,IP2STR(&ip.ip));
    cJSON_AddStringToObject(v,"state",wifi_running?(connected?"connected":"disconnected"):"stopped");
    cJSON_AddStringToObject(v,"mode",wifi_ap?"ap":"station");cJSON_AddStringToObject(v,"address",address);cJSON_AddBoolToObject(v,"connected",connected);cJSON_AddStringToObject(v,"ssid",wifi_ssid);cJSON_AddBoolToObject(v,"simulated",false);return v;
}
static void push_wifi_event(const char *state) {
    portENTER_CRITICAL(&job_mux);
    if(event_count==16){event_head=(event_head+1)%16;event_count--;}
    snprintf(wifi_events[(event_head+event_count)%16],256,"%s",state);event_count++;
    portEXIT_CRITICAL(&job_mux);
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
    if(state)push_wifi_event(state);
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
    if(connected){json_result(j,network_info());return;}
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
}
static int station_power_save(const cJSON *config,bool ap) {
    const cJSON *value=cJSON_GetObjectItemCaseSensitive(config,"powerSave");
    if(!value)return WIFI_PS_MIN_MODEM;
    if(ap || !cJSON_IsString(value))return -1;
    if(!strcmp(value->valuestring,"minimum"))return WIFI_PS_MIN_MODEM;
    if(!strcmp(value->valuestring,"none"))return WIFI_PS_NONE;
    return -1;
}
static void start_wifi(job_t *j) {
    if(cancelled(j))return;
    if(j->phase==1) {poll_wifi_start(j);return;}
    if(wifi_initialized){fail(j,"WiFi already started; stop it before changing configuration");return;}
    const char *raw=text_arg(j,0);cJSON *cfg=raw?cJSON_Parse(raw):NULL;
    const cJSON *mode=cJSON_GetObjectItemCaseSensitive(cfg,"mode"),*ssid=cJSON_GetObjectItemCaseSensitive(cfg,"ssid"),*password=cJSON_GetObjectItemCaseSensitive(cfg,"password");
    if(!cJSON_IsString(mode)||(!strcmp(mode->valuestring,"ap")?false:strcmp(mode->valuestring,"station")!=0)||!cJSON_IsString(ssid)||strlen(ssid->valuestring)<1||strlen(ssid->valuestring)>32||(password&&!cJSON_IsString(password))) { cJSON_Delete(cfg);fail(j,"Invalid WiFi mode, SSID, or password");return; }
    const char *pass=password?password->valuestring:"";size_t pass_len=strlen(pass);
    if(pass_len && (pass_len<8 || pass_len>63)){cJSON_Delete(cfg);fail(j,"WiFi password must be empty or 8..63 bytes");return;}
    wifi_ap=!strcmp(mode->valuestring,"ap");
    int power_save=station_power_save(cfg,wifi_ap);
    if(power_save<0){cJSON_Delete(cfg);fail(j,"WiFi powerSave is station-only and must be none or minimum");return;}
    const cJSON *channel=cJSON_GetObjectItemCaseSensitive(cfg,"channel"),*clients=cJSON_GetObjectItemCaseSensitive(cfg,"maxClients"),*timeout=cJSON_GetObjectItemCaseSensitive(cfg,"timeoutMs");
    int ch=channel?channel->valueint:1,limit=clients?clients->valueint:4;
    if(ch<1||ch>11||limit<1||limit>8){cJSON_Delete(cfg);fail(j,"WiFi AP channel must be 1..11 and maxClients 1..8");return;}
    double timeout_ms=timeout?timeout->valuedouble:15000;
    if(!integer(timeout_ms,1,60000)){cJSON_Delete(cfg);fail(j,"WiFi timeoutMs must be 1..60000");return;}
    esp_err_t err=nvs_flash_init();
    /* Never erase application NVS in response to a library initialization error. */
    if(err!=ESP_OK){cJSON_Delete(cfg);fail_esp(j,"NVS initialization",err);return;}
    err=esp_netif_init();if(err!=ESP_OK && err!=ESP_ERR_INVALID_STATE){cJSON_Delete(cfg);fail_esp(j,"Network interface initialization",err);return;}
    err=esp_event_loop_create_default();if(err==ESP_OK)event_loop_owned=true;else if(err!=ESP_ERR_INVALID_STATE){cJSON_Delete(cfg);fail_esp(j,"WiFi event loop",err);return;}
    wifi_interface=wifi_ap?esp_netif_create_default_wifi_ap():esp_netif_create_default_wifi_sta();
    if(!wifi_interface){cJSON_Delete(cfg);fail(j,"WiFi interface allocation failed");return;}
    wifi_init_config_t init=WIFI_INIT_CONFIG_DEFAULT();
    memory_diagnostics("before WiFi initialization");
    printf("console.info: WiFi buffers: static RX=%d dynamic RX=%d TX type=%d static TX=%d dynamic TX=%d RX BA=%d\n",init.static_rx_buf_num,init.dynamic_rx_buf_num,init.tx_buf_type,init.static_tx_buf_num,init.dynamic_tx_buf_num,init.rx_ba_win);
    err=esp_wifi_init(&init);
    if(err!=ESP_OK){
        printf("console.error: WiFi initialization failed: %s (0x%x); check internal free/largest blocks and detected PSRAM below\n",esp_err_to_name(err),(unsigned)err);
        memory_diagnostics("WiFi initialization failure");
        esp_netif_destroy_default_wifi(wifi_interface);wifi_interface=NULL;cJSON_Delete(cfg);fail_esp(j,"WiFi initialization",err);return;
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
    snprintf(wifi_ssid,sizeof(wifi_ssid),"%s",ssid->valuestring);
    if(wifi_ap){memcpy(config.ap.ssid,ssid->valuestring,strlen(ssid->valuestring));config.ap.ssid_len=strlen(ssid->valuestring);memcpy(config.ap.password,pass,pass_len);config.ap.channel=ch;config.ap.max_connection=limit;config.ap.authmode=pass_len?WIFI_AUTH_WPA2_PSK:WIFI_AUTH_OPEN;}
    else {memcpy(config.sta.ssid,ssid->valuestring,strlen(ssid->valuestring));memcpy(config.sta.password,pass,pass_len);}
    cJSON_Delete(cfg);
    if(err==ESP_OK)err=esp_wifi_set_config(wifi_ap?WIFI_IF_AP:WIFI_IF_STA,&config);
    if(err==ESP_OK)err=esp_wifi_start();
    if(err==ESP_OK){wifi_running=true;if(!wifi_ap){err=esp_wifi_set_ps((wifi_ps_type_t)power_save);if(err==ESP_OK)err=esp_wifi_connect();}}
    if(err!=ESP_OK){stop_wifi();fail_esp(j,"WiFi start",err);return;}
    j->phase=1;j->deadline=now_ms()+(int64_t)timeout_ms;
}

static bool valid_header_name(const char *name) {
    if(!*name)return false;
    for(;*name;name++)if(!isalnum((unsigned char)*name)&&!strchr("!#$%&'*+-.^_`|~",*name))return false;
    return true;
}
static cJSON *copy_headers(httpd_req_t *req) {
    struct httpd_req_aux *aux=req->aux;
    return uvm_http_copy_headers(aux->scratch,aux->scratch_cur_size,aux->req_hdrs_count);
}
static esp_err_t http_handler(httpd_req_t *req) {
    if(resetting)return ESP_FAIL;
    cJSON *headers=copy_headers(req);
    if(!headers){httpd_resp_send_err(req,HTTPD_400_BAD_REQUEST,"Invalid or duplicate headers");return ESP_FAIL;}
    int validation=uvm_http_validate_request(headers,req->content_len);
    if(validation){cJSON_Delete(headers);httpd_resp_send_err(req,validation==501?HTTPD_501_METHOD_NOT_IMPLEMENTED:validation==413?HTTPD_413_CONTENT_TOO_LARGE:HTTPD_400_BAD_REQUEST,"Unsupported or invalid request framing");return ESP_FAIL;}
    if(cJSON_GetObjectItemCaseSensitive(headers,"expect")){cJSON_Delete(headers);httpd_resp_set_status(req,"417 Expectation Failed");httpd_resp_sendstr(req,"Expect is unsupported");return ESP_FAIL;}
    const cJSON *connection=cJSON_GetObjectItemCaseSensitive(headers,"connection");
    bool close_connection=connection && strcasestr(connection->valuestring,"close");
    cJSON *metadata=cJSON_CreateObject();
    if(!metadata||!cJSON_AddStringToObject(metadata,"method",http_method_str(req->method))||!cJSON_AddStringToObject(metadata,"path",req->uri)||!cJSON_AddItemToObject(metadata,"headers",headers)){
        cJSON_Delete(headers);cJSON_Delete(metadata);httpd_resp_set_status(req,"503 Service Unavailable");httpd_resp_sendstr(req,"Metadata allocation failed");return ESP_FAIL;
    }
    if(metadata_json_size(metadata,0)>CHUNK){cJSON_Delete(metadata);httpd_resp_send_err(req,HTTPD_431_REQ_HDR_FIELDS_TOO_LARGE,"Request metadata exceeds 4 KiB");return ESP_FAIL;}
    lock();resource_t *parent=NULL;
    for(int i=0;i<RESOURCES;i++)if(resources[i].kind==HTTP_SERVER && resources[i].server==req->handle)parent=&resources[i];
    resource_t *r=parent && !resetting && transport_connections()<CLIENTS?allocate(RESOURCE_HTTP_REQUEST):NULL;
    if(!r){unlock();cJSON_Delete(metadata);httpd_resp_set_status(req,"503 Service Unavailable");httpd_resp_sendstr(req,"Request capacity reached");return ESP_FAIL;}
    esp_err_t err=httpd_req_async_handler_begin(req,&r->request);
    if(err!=ESP_OK){memset(r,0,sizeof(*r));unlock();cJSON_Delete(metadata);return err;}
    r->owner.request=r->request;
#ifdef UVM_WITH_WEBSOCKET
    r->http11=uvm_ws_request_http11(req);
#endif
    r->server=req->handle;r->parent=parent->id;r->body_left=req->content_len;r->metadata=metadata;r->head=req->method==HTTP_HEAD;r->close_connection=close_connection;
    unlock();return ESP_OK;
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
#ifdef UVM_WITH_TLS
    esp_err_t tls_http_start(job_t *,resource_t *,httpd_config_t *);
    if(!strcmp(j->operation,"silicts.tls.httpListen"))err=tls_http_start(j,r,&cfg);
    else
#endif
    err=httpd_start(&r->server,&cfg);
    if(err==ESP_OK){httpd_uri_t handler={.uri="/*",.method=HTTP_ANY,.handler=http_handler};err=httpd_register_uri_handler(r->server,&handler);}
    if(err!=ESP_OK){if(r->server)release(r);else {
#ifdef UVM_WITH_TLS
        cJSON_Delete(r->tls_config);
#endif
        memset(r,0,sizeof(*r));}if(j->phase!=-1)fail_esp(j,"HTTP listen",err);return;}
    struct sockaddr_in address;socklen_t address_size=sizeof(address);
    r->fd=getsockname(((struct httpd_data *)r->server)->listen_fd,(struct sockaddr *)&address,&address_size)==0?ntohs(address.sin_port):(int)port;
    handle_result(j,r);
}
#ifdef UVM_WITH_TCP
/* Direct TCP SDK operations are independent of HTTP/WS using lwIP sockets. */
static void tcp_listen(job_t *j) {
    const char *host=text_arg(j,0);double port=number_arg(j,1);struct sockaddr_in address={.sin_family=AF_INET};
    if(!host || !integer(port,0,65535) || inet_pton(AF_INET,host,&address.sin_addr)!=1){fail(j,"TCP listen requires an IPv4 address and port 0..65535");return;}
    if(count_kind(TCP_LISTENER)+count_kind(TLS_LISTENER)+count_kind(HTTP_SERVER)>=4){fail(j,"Network listener capacity reached");return;}
    int fd=socket(AF_INET,SOCK_STREAM,IPPROTO_TCP),yes=1;address.sin_port=htons((uint16_t)port);
    if(fd<0){fail_errno(j,"TCP socket");return;}
    setsockopt(fd,SOL_SOCKET,SO_REUSEADDR,&yes,sizeof(yes));
    if(fcntl(fd,F_SETFL,O_NONBLOCK)<0 || bind(fd,(struct sockaddr *)&address,sizeof(address))<0 || listen(fd,CLIENTS)<0){fail_errno(j,"TCP listen");close(fd);return;}
    resource_t *r=allocate(TCP_LISTENER);if(!r){close(fd);fail(j,"Network resource capacity reached");return;}r->fd=fd;handle_result(j,r);
}
static void tcp_connect(job_t *j) {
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
    }
    resource_t *r=by_id(j->created);if(!r){fail(j,"TCP connection was closed");return;}
    if(expired(j)){release(r);j->created=0;fail(j,"TCP connect timed out");return;}
    fd_set write_set;FD_ZERO(&write_set);FD_SET(r->fd,&write_set);struct timeval tv={0};int status=select(r->fd+1,NULL,&write_set,NULL,&tv);
    if(status>0){int err=0;socklen_t length=sizeof(err);getsockopt(r->fd,SOL_SOCKET,SO_ERROR,&err,&length);if(err){release(r);j->created=0;errno=err;fail_errno(j,"TCP connect");}else handle_result(j,r);}
    else if(status<0 || expired(j)){release(r);j->created=0;fail(j,"TCP connect timed out or failed");}
}
static void tcp_operation(job_t *j,const char *op) {
    if(!strcmp(op,"listen")){tcp_listen(j);return;}if(!strcmp(op,"connect")){tcp_connect(j);return;}
    resource_t *r=handle(j,!strcmp(op,"accept")?TCP_LISTENER:!strcmp(op,"info")||!strcmp(op,"close")?0:TCP_SOCKET);if(!r)return;
    if(r->kind!=TCP_LISTENER && r->kind!=TCP_SOCKET){fail(j,"Expected TCP handle");return;}
    if(!strcmp(op,"close")){release(r);void_result(j);return;}
    if(!strcmp(op,"info")) {
        struct sockaddr_in address;socklen_t len=sizeof(address);char ip[INET_ADDRSTRLEN];cJSON *info=cJSON_CreateObject();
        if(getsockname(r->fd,(struct sockaddr *)&address,&len)==0){inet_ntop(AF_INET,&address.sin_addr,ip,sizeof(ip));cJSON_AddStringToObject(info,"address",ip);cJSON_AddNumberToObject(info,"port",ntohs(address.sin_port));}
        len=sizeof(address);if(r->kind==TCP_SOCKET && getpeername(r->fd,(struct sockaddr *)&address,&len)==0){inet_ntop(AF_INET,&address.sin_addr,ip,sizeof(ip));cJSON_AddStringToObject(info,"remoteAddress",ip);cJSON_AddNumberToObject(info,"remotePort",ntohs(address.sin_port));}json_result(j,info);return;
    }
    if(j->phase==0){deadline(j,!strcmp(op,"accept")?1:2,0);if(j->phase==-1)return;j->phase=1;}
    if(!strcmp(op,"accept")) {
        if(transport_connections()>=CLIENTS){fail(j,"Network connection capacity reached");return;}
        int fd=accept(r->fd,NULL,NULL);
        if(fd>=0){fcntl(fd,F_SETFL,O_NONBLOCK);resource_t *socket=allocate(TCP_SOCKET);if(!socket){close(fd);fail(j,"Network resource capacity reached");return;}socket->fd=fd;handle_result(j,socket);return;}
    } else if(!strcmp(op,"read")) {
        double limit=number_arg(j,1);if(!integer(limit,1,CHUNK)){fail(j,"TCP read size must be 1..4096");return;}
        uint8_t *bytes=payload_allocate((size_t)limit);
        if(!bytes){fail(j,"TCP read buffer allocation failed");return;}
        int n=recv(r->fd,bytes,(int)limit,MSG_DONTWAIT),saved=errno;
        if(n>=0){result_owned(j,RESULT_BUFFER,bytes,n);return;}
        free(bytes);errno=saved;
    } else if(!strcmp(op,"write")) {
        if(!j->input_len){j->number=0;result(j,RESULT_NUMBER,NULL,0);return;}
        int n=send(r->fd,j->input,j->input_len,MSG_DONTWAIT);
        if(n>=0){j->number=n;result(j,RESULT_NUMBER,NULL,0);return;}
    } else {fail(j,"Unknown TCP operation");return;}
    if(errno!=EAGAIN && errno!=EWOULDBLOCK && errno!=EINTR){fail_errno(j,"TCP I/O");return;}
    if(expired(j))fail(j,"TCP operation timed out");
}
#endif /* UVM_WITH_TCP */
static const char *status_text(int status) {
    switch(status){case 200:return "OK";case 201:return "Created";case 204:return "No Content";case 301:return "Moved Permanently";case 302:return "Found";case 304:return "Not Modified";case 400:return "Bad Request";case 401:return "Unauthorized";case 403:return "Forbidden";case 404:return "Not Found";case 405:return "Method Not Allowed";case 413:return "Content Too Large";case 500:return "Internal Server Error";case 503:return "Service Unavailable";default:return "Response";}
}
static esp_err_t send_empty_response(resource_t *r) {
    char *headers=payload_allocate(CHUNK);if(!headers)return ESP_ERR_NO_MEM;
    int size=uvm_http_empty_response(r->status,r->headers,headers,CHUNK);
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
static void http_operation(job_t *j,const char *op) {
    if(!strcmp(op,"listen")){listen_http(j);return;}
    if(!strcmp(op,"close") && j->phase==1) {
        const uvm_native_handle *value=uvm_native_handle_arg(arg(j,0));
        if(value && !by_id(value->id)){void_result(j);return;}
    }
    resource_t *r=handle(j,!strcmp(op,"next")?HTTP_SERVER:!strcmp(op,"close")||!strcmp(op,"info")?0:RESOURCE_HTTP_REQUEST);if(!r)return;
    if(r->kind!=HTTP_SERVER && r->kind!=RESOURCE_HTTP_REQUEST){fail(j,"Expected HTTP handle");return;}
    if(!strcmp(op,"close")){
        if(r->owner.busy){j->phase=1;uvm_http_interrupt(&r->owner,interrupt_request);return;}
        if(children_busy(r)){j->phase=1;for(int i=0;i<RESOURCES;i++)if((resources[i].kind==RESOURCE_HTTP_REQUEST || resources[i].kind==WS_SOCKET) && resources[i].parent==r->id && resources[i].owner.busy)uvm_http_interrupt(&resources[i].owner,interrupt_request);return;}
        release(r);void_result(j);return;
    }
    if(!strcmp(op,"next")) {
        if(j->phase==0){deadline(j,1,0);if(j->phase==-1)return;j->phase=1;}
        for(int i=0;i<RESOURCES;i++)if(resources[i].kind==RESOURCE_HTTP_REQUEST && resources[i].parent==r->id && !resources[i].delivered){resources[i].delivered=true;handle_result(j,&resources[i]);return;}
        if(expired(j))fail(j,"HTTP request wait timed out");
        return;
    }
    if(r->owner.busy)return;
    if(!strcmp(op,"info")){
        if(r->kind==HTTP_SERVER){cJSON *info=cJSON_CreateObject();cJSON_AddStringToObject(info,"address","0.0.0.0");cJSON_AddNumberToObject(info,"port",r->fd);json_result(j,info);}else metadata_result(j,r->metadata);return;
    }
    if(!strcmp(op,"respondStart")) {
        if(r->response_started){fail(j,"HTTP response already started");return;}
        double status=number_arg(j,1);const char *raw=text_arg(j,2);cJSON *headers=raw?cJSON_Parse(raw):NULL;
        if(!integer(status,200,599)||!cJSON_IsObject(headers)||strlen(raw)>CHUNK){cJSON_Delete(headers);fail(j,"Invalid HTTP status or headers");return;}
        int count=0;const cJSON *entry;
        cJSON_ArrayForEach(entry,headers){
            if(++count>32 || !valid_header_name(entry->string) || !cJSON_IsString(entry) || strpbrk(entry->valuestring,"\r\n") || !strcasecmp(entry->string,"content-length") || !strcasecmp(entry->string,"transfer-encoding") || !strcasecmp(entry->string,"connection")){cJSON_Delete(headers);fail(j,"Invalid, reserved, or excessive HTTP response headers");return;}
        }
        char text[64];snprintf(text,sizeof(text),"%u %s",(unsigned)status,status_text((int)status));r->status=strdup(text);r->headers=headers;
        if(!r->status){cJSON_Delete(r->headers);r->headers=NULL;fail(j,"HTTP status allocation failed");return;}
        esp_err_t err=httpd_resp_set_status(r->request,r->status);
        cJSON_ArrayForEach(entry,headers){if(err!=ESP_OK)break;err=!strcasecmp(entry->string,"content-type")?httpd_resp_set_type(r->request,entry->valuestring):httpd_resp_set_hdr(r->request,entry->string,entry->valuestring);}
        if(err!=ESP_OK){fail_esp(j,"HTTP response headers",err);return;}r->response_started=true;r->no_body=r->head||status==204||status==304;void_result(j);return;
    }
    bool body=!strcmp(op,"body"),write=!strcmp(op,"write"),finish=!strcmp(op,"finish");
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
    lock();uvm_http_return(&r->owner);
    if(r->owner.closing){free(bytes);release_request(r,true);fail(j,"HTTP request was closed");return;}
    if(body) {
        if(code>0){r->body_left-=code;result_owned(j,RESULT_BUFFER,bytes,code);return;}
        free(bytes);
        if(code==HTTPD_SOCK_ERR_TIMEOUT && !expired(j))return;
        release_request(r,true);fail(j,"HTTP body read failed or timed out");return;
    }
    if(code!=ESP_OK){release_request(r,true);fail_esp(j,"HTTP response send",code);return;}
    r->response_sent=true;
    if(finish){release_request(r,r->body_left!=0||r->close_connection);void_result(j);}else{j->number=amount;result(j,RESULT_NUMBER,NULL,0);}
}
#include "uvm_network_transports.h"
static void step(job_t *j) {
    const char *op=j->operation;
    lock();
    retry_http_wakeup();
    if(!net_initialized) {
        esp_err_t err=esp_netif_init();
        if(err!=ESP_OK && err!=ESP_ERR_INVALID_STATE){fail_esp(j,"Network stack initialization",err);unlock();return;}
        net_initialized=true;
    }
    if(!strcmp(op,"silicts.wifi.start"))start_wifi(j);
    else if(!strcmp(op,"silicts.wifi.stop")){stop_wifi();push_wifi_event("stopped");void_result(j);}
    else if(!strcmp(op,"silicts.net.info"))json_result(j,network_info());
    else if(!strcmp(op,"silicts.net.lookup"))net_lookup(j);
    else if(!strcmp(op,"silicts.wifi.wait")) {
        if(j->phase==0){deadline(j,0,0);if(j->phase!=-1)j->phase=1;}
        if(j->phase!=-1){char event[256]={0};portENTER_CRITICAL(&job_mux);if(event_count){strcpy(event,wifi_events[event_head]);event_head=(event_head+1)%16;event_count--;}portEXIT_CRITICAL(&job_mux);if(*event){cJSON *info=network_info();cJSON_ReplaceItemInObjectCaseSensitive(info,"state",cJSON_CreateString(event));cJSON_ReplaceItemInObjectCaseSensitive(info,"connected",cJSON_CreateBool(!strcmp(event,"connected")));json_result(j,info);}else if(expired(j)){if(j->typed){const uint8_t empty[]={85,77,68,1,0};result(j,RESULT_DATA,empty,sizeof(empty));}else result(j,RESULT_STRING,NULL,0);}}
    }
#ifdef UVM_WITH_TCP
    else if(!strncmp(op,"silicts.tcp.",12))tcp_operation(j,op+12);
#endif
    else if(!strncmp(op,"silicts.http.",13))http_operation(j,op+13);
#ifdef UVM_WITH_UDP
    else if(!strncmp(op,"silicts.udp.",12))udp_operation(j,op+12);
#endif
#ifdef UVM_WITH_TLS
    else if(!strncmp(op,"silicts.tls.",12))tls_operation(j,op+12);
#endif
#ifdef UVM_WITH_WEBSOCKET
    else if(!strncmp(op,"silicts.ws.",11))ws_operation(j,op+11);
#endif
    else fail(j,"Unknown ESP network operation");
    unlock();
}
static void clear_job(job_t *j) { free(j->args);free(j->output);memset(j,0,sizeof(*j)); }
/* Cancellation must keep retry buffers alive until every unlocked I/O owner
 * has returned. Interrupt first, then let a later worker poll release/free. */
static bool cancel_resource(uint64_t id) {
    resource_t *r=by_id(id);if(!r)return true;
    if(r->kind==HTTP_SERVER) {
        bool busy=false;
        for(int i=0;i<RESOURCES;i++)if((resources[i].kind==RESOURCE_HTTP_REQUEST || resources[i].kind==WS_SOCKET) && resources[i].parent==r->id) {
            uvm_http_interrupt(&resources[i].owner,interrupt_request);
            busy|=resources[i].owner.busy;
        }
        if(busy)return false;
    }
    if(r->owner.busy){uvm_http_interrupt(&r->owner,interrupt_request);return false;}
    release(r);return true;
}
static bool cancel_job_resources(job_t *j) {
    bool ready=cancel_resource(j->created);
    if(!strcmp(j->operation,"silicts.wifi.start") && wifi_owner_token==j->token)stop_wifi();
    if((!strncmp(j->operation,"silicts.http.",13)||!strncmp(j->operation,"silicts.ws.",11)||!strcmp(j->operation,"silicts.tls.write")||!strcmp(j->operation,"silicts.tls.close")) && !j->created) {
        const uvm_native_handle *value=uvm_native_handle_arg(arg(j,0));
        if(value)ready=cancel_resource(value->id)&&ready;
    }
    return ready;
}
static void worker(void *argument) {
    (void)argument;unsigned cursor=0;
    for(;;) {
        job_t *j=NULL;
        portENTER_CRITICAL(&job_mux);
        if(!resetting)for(int n=0;n<JOBS;n++){unsigned index=(cursor+n)%JOBS;if(jobs[index].state==READY || ((jobs[index].state==DONE || jobs[index].state==TAKEN) && jobs[index].cancelled)){j=&jobs[index];j->state=RUNNING;workers_active++;cursor=(index+1)%JOBS;break;}}
        portEXIT_CRITICAL(&job_mux);
        if(!j){lock();retry_http_wakeup();unlock();vTaskDelay(pdMS_TO_TICKS(5));continue;}
        if(!cancelled(j))step(j);
        if(cancelled(j)) {
            abandon_dns(j->token);
            lock();bool ready=cancel_job_resources(j);unlock();
            if(ready) {
                free(j->args);free(j->output);
                portENTER_CRITICAL(&job_mux);memset(j,0,sizeof(*j));workers_active--;portEXIT_CRITICAL(&job_mux);
            } else {
                portENTER_CRITICAL(&job_mux);j->state=READY;workers_active--;portEXIT_CRITICAL(&job_mux);
            }
        } else {
            portENTER_CRITICAL(&job_mux);j->state=j->phase==-1?DONE:READY;bool completed=j->state==DONE;workers_active--;portEXIT_CRITICAL(&job_mux);if(completed)uvm_owner_notify();
        }
        vTaskDelay(pdMS_TO_TICKS(2));
    }
}
static bool spawn_worker(unsigned index,size_t stack_bytes,void *context) {
    (void)context;
    return xTaskCreate(worker,"silicts-net",stack_bytes,NULL,4,&worker_tasks[index])==pdPASS;
}
static void stop_worker(unsigned index,void *context) {
    (void)context;vTaskDelete(worker_tasks[index]);worker_tasks[index]=NULL;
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
    if(!uvm_network_pool_start(&worker_pool,spawn_worker,NULL)) {
        memory_diagnostics("initial worker allocation failure");
        vSemaphoreDelete(resources_lock);resources_lock=NULL;return -1;
    }
    started=true;return 0;
}
int uvm_network_submit(uint64_t token,const char *operation,const uvm_native_argument *arguments,uint32_t count) {
    if(!operation || strlen(operation)>=40 || initialize())return -1;
    uint8_t *input=NULL;size_t length=0;
    uvm_native_arguments *args=uvm_native_copy_arguments(arguments,count,CHUNK*4,CHUNK*4,payload_allocate,&input,&length);
    if(!args)return -1;
    job_t *j=NULL;portENTER_CRITICAL(&job_mux);
    if(!resetting)for(int i=0;i<JOBS;i++)if(jobs[i].state==FREE){j=&jobs[i];memset(j,0,sizeof(*j));j->token=token;strcpy(j->operation,operation);size_t op_length=strlen(j->operation);if(op_length>6&&!strcmp(j->operation+op_length-6,".typed")){j->typed=true;j->operation[op_length-6]=0;}j->args=args;j->input=input;j->input_len=length;j->state=READY;break;}
    portEXIT_CRITICAL(&job_mux);
    if(!j){free(args);return -1;}grow_workers();return 0;
}
void uvm_network_cancel(uint64_t token) { portENTER_CRITICAL(&job_mux);for(int i=0;i<JOBS;i++)if(jobs[i].state && jobs[i].token==token)jobs[i].cancelled=true;portEXIT_CRITICAL(&job_mux); }
void uvm_network_acknowledge(uint64_t token) {
    job_t *j=NULL;portENTER_CRITICAL(&job_mux);for(int i=0;i<JOBS;i++)if(jobs[i].state==TAKEN && jobs[i].token==token){j=&jobs[i];j->state=RUNNING;break;}portEXIT_CRITICAL(&job_mux);
    if(!j)return;
    free(j->args);free(j->output);
    portENTER_CRITICAL(&job_mux);memset(j,0,sizeof(*j));portEXIT_CRITICAL(&job_mux);
}
int uvm_network_next(uint64_t *token,int32_t *kind,double *number,uint8_t *bytes,uint32_t capacity,uint32_t *length) {
    grow_workers();
    job_t *j=NULL;portENTER_CRITICAL(&job_mux);for(int i=0;i<JOBS;i++)if(jobs[i].state==DONE && !jobs[i].cancelled){j=&jobs[i];j->state=TAKEN;break;}portEXIT_CRITICAL(&job_mux);
    if(!j)return 0;
    *token=j->token;*kind=j->result_kind;*number=j->number;*length=j->output_len;
    int status=j->output_len<=capacity?1:-1;if(status==1 && j->output_len)memcpy(bytes,j->output,j->output_len);
    /* Retain ownership until the Rust bridge accepts this completion. Queue
     * backpressure may defer acceptance; cancellation still owns cleanup. */
    return status;
}
int uvm_network_shutdown(void) {
    if(!started)return 0;
    portENTER_CRITICAL(&job_mux);resetting=true;portEXIT_CRITICAL(&job_mux);
    /* Interrupt outstanding socket calls while preserving their owned request
     * objects. Only after workers leave do we complete/free those objects. */
    lock();
    for(int i=0;i<RESOURCES;i++) {
        if(resources[i].kind==RESOURCE_HTTP_REQUEST || resources[i].kind==WS_SOCKET)uvm_http_interrupt(&resources[i].owner,interrupt_request);
        else if(resources[i].fd>=0 && resources[i].kind!=HTTP_SERVER)shutdown(resources[i].fd,SHUT_RDWR);
    }
    unlock();
    int64_t until=now_ms()+6000;
    while(workers_active && now_ms()<until)vTaskDelay(pdMS_TO_TICKS(5));
    if(workers_active)return -1; /* Keep live worker references valid; refuse restart. */
    lock();for(int i=0;i<RESOURCES;i++)if(resources[i].kind==RESOURCE_HTTP_REQUEST || resources[i].kind==WS_SOCKET)release(&resources[i]);
    for(int i=0;i<RESOURCES;i++)if(resources[i].kind)release(&resources[i]);
    stop_wifi();
    if(event_loop_owned){esp_event_loop_delete_default();event_loop_owned=false;}generation++;unlock();
    for(int i=0;i<JOBS;i++){abandon_dns(jobs[i].token);clear_job(&jobs[i]);}
    uvm_network_pool_shrink(&worker_pool,stop_worker,NULL);
    portENTER_CRITICAL(&job_mux);event_count=0;event_head=0;resetting=false;portEXIT_CRITICAL(&job_mux);return 0;
}

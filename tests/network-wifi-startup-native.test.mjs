// SilicTS ESP station startup retry regression. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { findClang } from '../tools/aot.mjs';
const root = resolve(import.meta.dirname, '..');
let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }

test('ESP station retries only ended attempts within the original startup deadline', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false, timeout: 30000,
}, () => {
	assert.ok(clang, missing);
	const native = readFileSync(join(root, 'platforms/esp32s3/main/uvm_network.c'), 'utf8');
	const implementation = native.slice(native.indexOf('static void wifi_event('), native.indexOf('static int station_power_save('));
	assert.ok(implementation.includes('static void poll_wifi_start('));
	mkdirSync(join(root, 'out'), { recursive: true });
	const directory = mkdtempSync(join(root, 'out', 'wifi-startup-test-'));
	writeFileSync(join(directory, 'test.c'), String.raw`
#include <assert.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
typedef int esp_err_t;
typedef int esp_event_base_t;
typedef struct { uint8_t reason; } wifi_event_sta_disconnected_t;
typedef struct { uint64_t token; int64_t deadline,wake_at; bool cancelled,failed,done; char error[128]; } job_t;
#define ESP_OK 0
#define WIFI_EVENT 1
#define IP_EVENT 2
#define ESP_EVENT_ANY_ID -1
#define IP_EVENT_STA_GOT_IP 3
#define WIFI_EVENT_STA_DISCONNECTED 4
#define WIFI_EVENT_AP_START 5
#define WIFI_EVENT_AP_STOP 6
#define WIFI_EVENT_STA_STOP 7
static bool wifi_initialized,wifi_running,wifi_connected,wifi_starting,wifi_retry_pending,resetting;
static unsigned wifi_attempts;
static uint8_t wifi_last_reason;
static int64_t wifi_retry_at;
static uint64_t wifi_owner_token;
static void *wifi_interface,*wifi_handler,*ip_handler;
static unsigned connects,stops,deinits,destroyed,unregistered,events,critical;
static int64_t clock_ms;
static int connect_error;
static job_t *cancel_on_exit;
static bool address_on_exit;
static void enter(void){assert(!critical);critical++;}
static void leave(void){assert(critical==1);critical--;if(cancel_on_exit){cancel_on_exit->cancelled=true;cancel_on_exit=NULL;}if(address_on_exit){wifi_connected=true;wifi_retry_pending=false;address_on_exit=false;}}
#define portENTER_CRITICAL(value) enter()
#define portEXIT_CRITICAL(value) leave()
static int64_t now_ms(void){assert(!critical);return clock_ms;}
static bool cancelled(job_t *j){assert(!critical);return j->cancelled||resetting;}
static void push_wifi_event(const char *state){assert(!critical&&state);events++;}
static void fail(job_t *j,const char *message){assert(!critical);j->failed=true;snprintf(j->error,sizeof(j->error),"%s",message);}
static void fail_esp(job_t *j,const char *operation,esp_err_t err){assert(err);fail(j,operation);}
static void network_info(job_t *j,const char *event){assert(!critical&&wifi_connected&&!event&&wifi_interface);j->done=true;}
static unsigned wakes; /* Events without a state change still wake sleeping workers. */
static void wake_workers(void){assert(!critical);wakes++;}
static void esp_event_handler_instance_unregister(esp_event_base_t base,int32_t event,void *instance){assert(!critical&&instance);assert(base==WIFI_EVENT||base==IP_EVENT);assert(event==ESP_EVENT_ANY_ID||event==IP_EVENT_STA_GOT_IP);assert(!wifi_starting&&!wifi_retry_pending);unregistered++;}
static void esp_wifi_stop(void){assert(!critical&&!wifi_starting&&!wifi_retry_pending);stops++;}
static void esp_wifi_deinit(void){assert(!critical);deinits++;}
static void esp_netif_destroy_default_wifi(void *interface){assert(!critical&&interface);destroyed++;}
static esp_err_t esp_wifi_connect(void){assert(!critical);connects++;return connect_error;}
` + implementation + String.raw`
static job_t begin(bool station){
    assert(!critical);connects=stops=deinits=destroyed=unregistered=events=0;clock_ms=0;connect_error=0;resetting=false;
    wifi_initialized=wifi_running=true;wifi_connected=false;wifi_starting=station;wifi_retry_pending=false;
    wifi_attempts=station?1:0;wifi_last_reason=0;wifi_retry_at=0;wifi_owner_token=42;
    wifi_interface=wifi_handler=ip_handler=&connects;
    return (job_t){.token=42,.deadline=15000};
}
static void disconnected(uint8_t reason){wifi_event_sta_disconnected_t data={.reason=reason};wifi_event(NULL,WIFI_EVENT,WIFI_EVENT_STA_DISCONNECTED,&data);}
static void quiet(job_t *j){unsigned before=connects;poll_wifi_start(j);assert(connects==before);}
static void stopped_cleanly(void){assert(stops==1&&deinits==1&&destroyed==1&&unregistered==2);assert(!wifi_interface&&!wifi_handler&&!ip_handler&&!wifi_owner_token&&!wifi_starting&&!wifi_retry_pending&&!wifi_connected);}
int main(void){
    job_t j=begin(true);
    // No retry timer may race IDF while it is still associating or waiting for
    // the router's comeback. Only the terminal disconnect schedules a retry.
    clock_ms=3000;quiet(&j);assert(!wifi_retry_pending&&!j.done&&!j.failed);
    disconnected(203);assert(wifi_retry_pending&&wifi_retry_at==3250&&wifi_last_reason==203);
    clock_ms=3100;disconnected(203);assert(wifi_retry_at==3250); // Duplicate event cannot extend backoff.
    clock_ms=3249;quiet(&j);assert(j.wake_at==3250); /* The worker sleeps until the reserved retry. */
    clock_ms=3250;poll_wifi_start(&j);
    assert(connects==1&&wifi_attempts==2&&!wifi_retry_pending&&j.deadline==15000);
    clock_ms=4000;quiet(&j); // A retry in progress must not be restarted each worker poll.
    disconnected(203);assert(wifi_retry_at==4500);clock_ms=4499;quiet(&j);assert(j.wake_at==4500);clock_ms=4500;poll_wifi_start(&j);
    assert(connects==2&&wifi_attempts==3);
    disconnected(203);assert(wifi_retry_at==5500);clock_ms=5500;poll_wifi_start(&j);
    disconnected(203);assert(wifi_retry_at==7500);clock_ms=7500;poll_wifi_start(&j);
    disconnected(203);assert(wifi_retry_at==9500); // Capped at 2000ms.
    wifi_event(NULL,IP_EVENT,IP_EVENT_STA_GOT_IP,NULL);quiet(&j);
    assert(j.done&&!j.failed&&!wifi_starting&&!wifi_retry_pending);
    disconnected(8);assert(!wifi_retry_pending); // Established sessions have no hidden reconnect policy.
    stop_wifi();stopped_cleanly();

    j=begin(true);wifi_event(NULL,IP_EVENT,IP_EVENT_STA_GOT_IP,NULL);
    disconnected(8);assert(wifi_starting&&wifi_retry_pending); // Lost IP before startup completion must still retry.
    clock_ms=250;poll_wifi_start(&j);assert(connects==1&&!j.done&&!j.failed);
    stop_wifi();stopped_cleanly();

    j=begin(true);clock_ms=14990;disconnected(201);quiet(&j);
    clock_ms=15000;quiet(&j);assert(j.failed&&!j.done&&j.deadline==15000);
    assert(strstr(j.error,"1 attempt(s)")&&strstr(j.error,"reason 201"));stopped_cleanly();
    clock_ms=16000;disconnected(203);assert(!wifi_retry_pending); // Late events cannot resurrect a stopped start.

    j=begin(true);clock_ms=100;disconnected(203);clock_ms=350;j.cancelled=true;quiet(&j);
    assert(!j.failed&&!j.done);stop_wifi();stopped_cleanly();
    j=begin(true);disconnected(203);clock_ms=250;resetting=true;quiet(&j);stop_wifi();stopped_cleanly();
    j=begin(true);disconnected(203);clock_ms=250;cancel_on_exit=&j;quiet(&j); // Cancel between reservation and ESP call.
    assert(j.cancelled&&!j.failed);stop_wifi();stopped_cleanly();

    j=begin(true);disconnected(203);clock_ms=250;address_on_exit=true;quiet(&j); // GOT_IP between reservation and ESP call.
    quiet(&j);assert(j.done&&!j.failed&&!wifi_starting);stop_wifi();stopped_cleanly();

    j=begin(true);disconnected(203);clock_ms=250;connect_error=-1;poll_wifi_start(&j);
    assert(connects==1&&j.failed&&!strcmp(j.error,"WiFi reconnect"));stopped_cleanly();
    j=begin(true);disconnected(203);clock_ms=250;j.token=99;quiet(&j);
    assert(j.failed&&!stops&&wifi_owner_token==42); // A superseded job cannot stop the newer owner.
    stop_wifi();stopped_cleanly();

    j=begin(false);disconnected(203);clock_ms=3000;quiet(&j);assert(!wifi_retry_pending);
    wifi_event(NULL,WIFI_EVENT,WIFI_EVENT_AP_START,NULL);quiet(&j);assert(j.done&&!j.failed);
    wifi_event(NULL,WIFI_EVENT,WIFI_EVENT_AP_STOP,NULL);assert(!wifi_connected&&!wifi_starting);
    stop_wifi();stopped_cleanly();
    j=begin(true);disconnected(203);wifi_event(NULL,WIFI_EVENT,WIFI_EVENT_STA_STOP,NULL);
    clock_ms=1000;quiet(&j);assert(!wifi_retry_pending&&!wifi_starting);stop_wifi();stopped_cleanly();
    assert(!critical);return 0;
}
`);
	const binary = join(directory, process.platform === 'win32' ? 'test.exe' : 'test');
	const built = spawnSync(clang, ['-std=c11', '-Wall', '-Wextra', '-Werror', join(directory, 'test.c'), '-o', binary], { encoding: 'utf8', windowsHide: true, timeout: 20000 });
	assert.equal(built.error, undefined);
	assert.equal(built.status, 0, built.stderr || built.stdout);
	const ran = spawnSync(binary, [], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
	assert.equal(ran.error, undefined);
	assert.equal(ran.status, 0, ran.stderr || ran.stdout);
});

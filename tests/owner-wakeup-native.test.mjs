// SilicTS native owner wakeup ordering and idle fairness. No license selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { findClang } from '../tools/aot.mjs';
let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }
test('owner sleep ends at deadlines, keeps early signals and bounded idle service; the driver wait is unchanged', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false,
}, () => {
	assert.ok(clang, missing);
	const root = resolve('.'); mkdirSync(join(root, 'out'), { recursive: true });
	const dir = mkdtempSync(join(root, 'out', 'owner-wakeup-'));
	try {
		mkdirSync(join(dir, 'freertos'));
		writeFileSync(join(dir, 'freertos/FreeRTOS.h'), `#pragma once
#include <stdint.h>
#include <assert.h>
typedef uint32_t TickType_t;
typedef int BaseType_t;
typedef struct { unsigned pending; } StaticSemaphore_t;
typedef StaticSemaphore_t *SemaphoreHandle_t;
#define configTICK_RATE_HZ 1000
#define portMAX_DELAY ((TickType_t)0xffffffffu)
#define pdMS_TO_TICKS(ms) ((TickType_t)(ms))
#define configASSERT(value) assert(value)
`);
		writeFileSync(join(dir, 'freertos/task.h'), '#pragma once\nTickType_t xTaskGetTickCount(void);\nvoid vTaskDelay(TickType_t ticks);\n');
		writeFileSync(join(dir, 'freertos/semphr.h'), '#pragma once\nSemaphoreHandle_t xSemaphoreCreateBinaryStatic(StaticSemaphore_t *);\nint xSemaphoreGive(SemaphoreHandle_t);\nint xSemaphoreGiveFromISR(SemaphoreHandle_t, BaseType_t *);\nint xSemaphoreTake(SemaphoreHandle_t, TickType_t);\n');
		writeFileSync(join(dir, 'esp_freertos_hooks.h'), `#pragma once
#define xPortGetCoreID() 0
esp_err_t esp_register_freertos_idle_hook_for_cpu(bool (*callback)(void), uint32_t cpu);
`);
		writeFileSync(join(dir, 'esp_attr.h'), '#pragma once\n#define IRAM_ATTR\n');
		writeFileSync(join(dir, 'esp_timer.h'), `#pragma once
#include <stdint.h>
typedef int esp_err_t;
#define ESP_OK 0
typedef struct esp_timer *esp_timer_handle_t;
typedef struct { void (*callback)(void *); void *arg; const char *name; } esp_timer_create_args_t;
esp_err_t esp_timer_create(const esp_timer_create_args_t *args, esp_timer_handle_t *handle);
esp_err_t esp_timer_start_once(esp_timer_handle_t handle, uint64_t microseconds);
esp_err_t esp_timer_stop(esp_timer_handle_t handle);
`);
		writeFileSync(join(dir, 'test.c'), String.raw`
#include <string.h>
#include "uvm_owner.c"
static TickType_t ticks, delayed, last_timeout;
static unsigned sub_tick_us, starts, stops;
static int notify_during_delay, notify_during_take;
#ifdef CONFIG_ESP_MAIN_TASK_AFFINITY_CPU0
static bool (*idle)(void);
static int hook_calls, idle_behavior;
esp_err_t esp_register_freertos_idle_hook_for_cpu(bool (*callback)(void), uint32_t cpu) {
    assert(!idle && cpu == 0);
    if (++hook_calls == 1) return -1;
    idle = callback;
    return ESP_OK;
}
#endif
/* One-shot timer: armed microseconds, fired from inside a blocked take. */
static void (*deadline)(void *);
static uint64_t armed_us;
static void advance(uint64_t us) { sub_tick_us += (unsigned)(us % 1000); ticks += (TickType_t)(us / 1000 + sub_tick_us / 1000); sub_tick_us %= 1000; }
TickType_t xTaskGetTickCount(void) { return ticks; }
void vTaskDelay(TickType_t n) {
    delayed += n; ticks += n; sub_tick_us = 0;
    if (notify_during_delay) { notify_during_delay = 0; uvm_owner_notify(); }
}
SemaphoreHandle_t xSemaphoreCreateBinaryStatic(StaticSemaphore_t *s) { s->pending = 0; return s; }
int xSemaphoreGive(SemaphoreHandle_t s) { s->pending = 1; return 1; }
int xSemaphoreGiveFromISR(SemaphoreHandle_t s, BaseType_t *woken) { s->pending = 1; *woken = 1; return 1; }
int xSemaphoreTake(SemaphoreHandle_t s, TickType_t timeout) {
    last_timeout = timeout;
#ifdef CONFIG_ESP_MAIN_TASK_AFFINITY_CPU0
    if (s == idle_signal && timeout) {
        assert(timeout == 1 && !s->pending);
        if (idle_behavior == 1) { assert(!idle()); assert(idle()); }
        if (idle_behavior == 2) xSemaphoreGive(s); /* late signal without a fresh pass */
    }
#endif
    if (notify_during_take) { notify_during_take = 0; advance(300); uvm_owner_notify(); }
    if (!s->pending && armed_us) { advance(armed_us); armed_us = 0; deadline(NULL); }
    if (s->pending) { s->pending = 0; return 1; }
    ticks += timeout; return 0;
}
esp_err_t esp_timer_create(const esp_timer_create_args_t *args, esp_timer_handle_t *handle) {
    assert(args->callback && !strcmp(args->name, "silicts-owner"));
    deadline = args->callback; *handle = (esp_timer_handle_t)1; return ESP_OK;
}
esp_err_t esp_timer_start_once(esp_timer_handle_t handle, uint64_t us) { assert(handle && !armed_us && us); starts++; armed_us = us; return ESP_OK; }
esp_err_t esp_timer_stop(esp_timer_handle_t handle) { assert(handle); stops++; armed_us = 0; return ESP_OK; }
int main(void) {
    /* Before startup, sleeping falls back to whole ticks. */
    uvm_owner_sleep(0); assert(ticks == 1 && delayed == 1);
    uvm_owner_sleep(2500); assert(ticks == 4 && delayed == 4);
    uvm_owner_notify(); /* Safe before owner startup. */
    BaseType_t woken = 0; uvm_owner_notify_from_isr(&woken); assert(!woken);
    ticks = delayed = 0;
    uvm_owner_initialize();

    /* The driver interval wait keeps its behavior: a tick for IDLE, then the rest. */
    uvm_owner_wait(5); assert(ticks == 5 && delayed == 1 && last_timeout == 4);
    uvm_owner_notify(); uvm_owner_wait(5); assert(ticks == 6);
    notify_during_delay = 1; uvm_owner_wait(5); assert(ticks == 7);
    notify_during_take = 1; uvm_owner_wait(5); assert(ticks == 8);
    for (unsigned n = 0; n < 100; n++) { uvm_owner_notify(); uvm_owner_notify(); uvm_owner_wait(5); }
    assert(ticks == 108 && delayed == 104); /* Every turn gives idle a tick. */
    uvm_owner_wait(5); assert(ticks == 113); /* Coalesced signals do not backlog. */
    TickType_t saved = ticks; ticks = UINT32_MAX; uvm_owner_wait(5); assert(ticks == 4 && last_timeout == 4);
    uvm_owner_wait(0); assert(ticks == 5 && last_timeout == 0);
    ticks = saved; sub_tick_us = 0;

    /* Ready work: zero consumes the wakeup it is already serving, without blocking. */
    rested = ticks; delayed = 0;
    uvm_owner_notify(); uvm_owner_sleep(0);
    assert(last_timeout == 0 && !owner_signal_storage.pending && ticks == saved && !delayed && !starts);
    uvm_owner_sleep(0); assert(ticks == saved && !delayed);

    /* A deadline under a tick ends on time, through the one-shot timer. */
    uvm_owner_sleep(400);
    assert(starts == 1 && stops == 1 && last_timeout == 2 && ticks == saved && sub_tick_us == 400);
    /* Across ticks: the tick timeout is only a backstop; sleeping across a tick is rest. */
    uvm_owner_sleep(2500);
    assert(starts == 2 && stops == 2 && last_timeout == 4 && ticks == saved + 2 && sub_tick_us == 900 && rested == ticks);
    /* A notification ends the sleep early and the timer is stopped. */
    notify_during_take = 1; uvm_owner_sleep(1000000);
    assert(starts == 3 && stops == 3 && last_timeout == 1001 && !owner_signal_storage.pending && !delayed);
    /* A signal given before the sleep is kept. */
    uvm_owner_notify_from_isr(&woken); assert(woken);
    TickType_t before = ticks; uvm_owner_sleep(5000); assert(ticks == before && stops == 4);

    /* A stream of ready work or wakeups still gives IDLE one tick per 20 ticks. */
    rested = ticks; delayed = 0;
    for (unsigned n = 0; n < 200; n++) { ticks++; uvm_owner_notify(); uvm_owner_sleep(n % 2 ? 0 : 100); }
    assert(delayed == 10 && owner_signal_storage.pending); /* A rest keeps the wakeup for the next turn. */
    uvm_owner_sleep(0); assert(!owner_signal_storage.pending);
    rested = ticks; delayed = 0;
    for (unsigned n = 0; n < 19; n++) { ticks++; uvm_owner_sleep(0); }
    assert(!delayed); ticks++; uvm_owner_sleep(0); assert(delayed == 1 && rested == ticks);

    /* Async turns share actual rest with the sleeping owner. Handles wrap. */
    ticks = UINT32_MAX - 4; uvm_owner_record_rest();
    ticks += 9; assert(!uvm_owner_checkpoint_due());
    ticks++; assert(uvm_owner_checkpoint_due());
    uvm_owner_notify(); uvm_owner_sleep(0); assert(uvm_owner_checkpoint_due());
    uvm_owner_sleep(2000); assert(!uvm_owner_checkpoint_due());
    ticks += 10; assert(uvm_owner_checkpoint_due());
    uvm_owner_record_rest(); assert(!uvm_owner_checkpoint_due());

#ifdef UVM_ASYNC_IDLE_ACK
    saved = ticks;
    uvm_owner_notify();
    assert(!uvm_owner_idle_ack()); /* registration unavailable or unpinned */
    assert(ticks == saved && owner_signal_storage.pending);
#ifdef CONFIG_ESP_MAIN_TASK_AFFINITY_CPU0
    idle_behavior = 1;
    assert(uvm_owner_idle_ack() && ticks == saved && idle());
    assert(owner_signal_storage.pending && !idle_storage.pending);
    idle_behavior = 0;
    xSemaphoreGive(idle_signal); /* a stale wake must not bypass the timeout */
    assert(uvm_owner_idle_ack() && ticks == saved + 1 && idle());
    idle_behavior = 2;
    assert(!uvm_owner_idle_ack()); /* stale token alone requires fallback */
    assert(owner_signal_storage.pending && idle() && hook_calls == 2);
#endif
    uvm_owner_sleep(0);
    assert(!owner_signal_storage.pending);
#endif

    /* Without the timer, deadlines round up to whole ticks. */
    owner_timer = NULL; starts = 0;
    uvm_owner_sleep(2500); assert(!starts && last_timeout == 3);
    uvm_owner_sleep(UINT32_MAX); assert(last_timeout == 4294968);
    return 0;
}
`);
		const exe = join(dir, process.platform === 'win32' ? 'test.exe' : 'test');
		for (const flags of [[], ['-DUVM_ASYNC_IDLE_ACK'], ['-DUVM_ASYNC_IDLE_ACK', '-DCONFIG_ESP_MAIN_TASK_AFFINITY_CPU0']]) {
			const build = spawnSync(clang, [...flags, '-std=c11', '-Wall', '-Wextra', '-Werror', '-I', dir, '-I', join(root, 'platforms/esp32s3/main'), join(dir, 'test.c'), '-o', exe], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
			assert.equal(build.status, 0, build.stdout + build.stderr);
			const run = spawnSync(exe, [], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
			assert.equal(run.status, 0, run.stdout + run.stderr);
		}
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

// SilicTS native owner wakeup ordering and idle fairness. No license selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { findClang } from '../tools/aot.mjs';
let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }
test('owner wake retains early signals and bounded idle service under a notification flood', {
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
typedef struct { unsigned pending; } StaticSemaphore_t;
typedef StaticSemaphore_t *SemaphoreHandle_t;
#define pdMS_TO_TICKS(ms) ((TickType_t)(ms))
#define configASSERT(value) assert(value)
`);
		writeFileSync(join(dir, 'freertos/task.h'), '#pragma once\nTickType_t xTaskGetTickCount(void);\nvoid vTaskDelay(TickType_t ticks);\n');
		writeFileSync(join(dir, 'freertos/semphr.h'), '#pragma once\nSemaphoreHandle_t xSemaphoreCreateBinaryStatic(StaticSemaphore_t *);\nint xSemaphoreGive(SemaphoreHandle_t);\nint xSemaphoreTake(SemaphoreHandle_t, TickType_t);\n');
		writeFileSync(join(dir, 'test.c'), String.raw`
#include "uvm_owner.c"
static TickType_t ticks, delayed, last_timeout;
static int notify_during_delay, notify_during_take;
TickType_t xTaskGetTickCount(void) { return ticks; }
void vTaskDelay(TickType_t n) {
    delayed += n; ticks += n;
    if (notify_during_delay) { notify_during_delay = 0; uvm_owner_notify(); }
}
SemaphoreHandle_t xSemaphoreCreateBinaryStatic(StaticSemaphore_t *s) { s->pending = 0; return s; }
int xSemaphoreGive(SemaphoreHandle_t s) { s->pending = 1; return 1; }
int xSemaphoreTake(SemaphoreHandle_t s, TickType_t timeout) {
    last_timeout = timeout;
    if (notify_during_take) { notify_during_take = 0; ticks++; uvm_owner_notify(); }
    if (s->pending) { s->pending = 0; return 1; }
    ticks += timeout; return 0;
}
int main(void) {
    uvm_owner_notify(); /* Safe before owner startup. */
    uvm_owner_initialize();
    uvm_owner_wait(5); assert(ticks == 5 && delayed == 1 && last_timeout == 4);
    uvm_owner_notify(); uvm_owner_wait(5); assert(ticks == 6);
    notify_during_delay = 1; uvm_owner_wait(5); assert(ticks == 7);
    notify_during_take = 1; uvm_owner_wait(5); assert(ticks == 9);
    for (unsigned n = 0; n < 100; n++) { uvm_owner_notify(); uvm_owner_notify(); uvm_owner_wait(5); }
    assert(ticks == 109 && delayed == 104); /* Every turn gives idle a tick. */
    uvm_owner_wait(5); assert(ticks == 114); /* Coalesced signals do not backlog. */
    ticks = UINT32_MAX; uvm_owner_wait(5); assert(ticks == 4 && last_timeout == 4);
    uvm_owner_wait(0); assert(ticks == 5 && last_timeout == 0);
    return 0;
}
`);
		const exe = join(dir, process.platform === 'win32' ? 'test.exe' : 'test');
		const build = spawnSync(clang, ['-std=c11', '-Wall', '-Wextra', '-Werror', '-I', dir, '-I', join(root, 'platforms/esp32s3/main'), join(dir, 'test.c'), '-o', exe], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
		assert.equal(build.status, 0, build.stdout + build.stderr);
		const run = spawnSync(exe, [], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
		assert.equal(run.status, 0, run.stdout + run.stderr);
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

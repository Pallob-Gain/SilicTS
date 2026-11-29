// SilicTS pthread-to-FreeRTOS adapter validation. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findClang } from '../tools/aot.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }

test('ESP thread creation applies calculated stacks and affinity, restores caller configuration, and yields without feeding', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false, timeout: 30000,
}, () => {
	assert.ok(clang, missing);
	const output = join(root, 'out'); mkdirSync(output, { recursive: true });
	const directory = mkdtempSync(join(output, 'thread-firmware-test-'));
	try {
		mkdirSync(join(directory, 'freertos'));
		writeFileSync(join(directory, 'esp_err.h'), '#pragma once\ntypedef int esp_err_t;\n#define ESP_OK 0\n#define ESP_ERR_INVALID_ARG 1\n#define ESP_ERR_INVALID_STATE 2\n#define ESP_ERR_NOT_FOUND 3\n#define TEST_FAILURE 4\n');
		writeFileSync(join(directory, 'esp_heap_caps.h'), '#pragma once\n#include <stddef.h>\n#include <stdint.h>\n#define MALLOC_CAP_INTERNAL 1U\n#define MALLOC_CAP_8BIT 2U\n#define MALLOC_CAP_SPIRAM 4U\nsize_t heap_caps_get_free_size(uint32_t caps);\nsize_t heap_caps_get_largest_free_block(uint32_t caps);\n');
		writeFileSync(join(directory, 'esp_log.h'), '#pragma once\nvoid test_log(const char *tag, const char *format, ...);\n#define ESP_LOGD(tag, ...) test_log(tag, __VA_ARGS__)\n#define ESP_LOGE(tag, ...) test_log(tag, __VA_ARGS__)\n');
		writeFileSync(join(directory, 'esp_pthread.h'), `#pragma once
#include <stddef.h>
#include <stdint.h>
#include <stdbool.h>
#include "esp_err.h"
typedef struct { size_t stack_size, prio; bool inherit_cfg; const char *thread_name; int pin_to_core; uint32_t stack_alloc_caps; } esp_pthread_cfg_t;
esp_pthread_cfg_t esp_pthread_get_default_config(void);
esp_err_t esp_pthread_get_cfg(esp_pthread_cfg_t *config);
esp_err_t esp_pthread_set_cfg(const esp_pthread_cfg_t *config);
`);
		writeFileSync(join(directory, 'freertos/FreeRTOS.h'), '#pragma once\n#define CONFIG_FREERTOS_NUMBER_OF_CORES 2\n');
		writeFileSync(join(directory, 'freertos/task.h'), '#pragma once\n#include <stdint.h>\nvoid test_yield(void);\n#define taskYIELD() test_yield()\nuint32_t uxTaskGetStackHighWaterMark(void *task);\n');
		writeFileSync(join(directory, 'uvm_thread_config.h'), '#pragma once\n#define UVM_THREAD_FUNCTION_COUNT 2U\nstatic const uint32_t uvm_thread_stack_bytes[] = {32768U, 40960U};\n');
		writeFileSync(join(directory, 'harness.c'), `#include <assert.h>
#include <string.h>
#include "esp_pthread.h"
int32_t uvm_thread_prepare(uint32_t, int32_t, uint32_t);
int32_t uvm_thread_restore(void);
uint32_t uvm_thread_stack_size(uint32_t);
uint32_t uvm_thread_stack_free(void);
void uvm_thread_report(uint32_t);
void uvm_thread_create_failed(uint32_t);
void uvm_thread_yield(void);
static bool configured;
static unsigned fail_get, fail_set, yields;
static esp_pthread_cfg_t current;
esp_pthread_cfg_t esp_pthread_get_default_config(void) { return (esp_pthread_cfg_t){.stack_size=4096,.prio=5,.inherit_cfg=true,.thread_name="foreign",.pin_to_core=-1,.stack_alloc_caps=3}; }
esp_err_t esp_pthread_get_cfg(esp_pthread_cfg_t *config) {
    if (fail_get) { fail_get--; return TEST_FAILURE; }
    if (!configured) return ESP_ERR_NOT_FOUND;
    *config=current; return ESP_OK;
}
esp_err_t esp_pthread_set_cfg(const esp_pthread_cfg_t *config) {
    if (fail_set) { fail_set--; return TEST_FAILURE; }
    current=*config; configured=true; return ESP_OK;
}
void test_yield(void) { yields++; }
uint32_t uxTaskGetStackHighWaterMark(void *task) { assert(!task); return 1234; }
size_t heap_caps_get_free_size(uint32_t caps) { assert(caps==3 || caps==6); return 200000; }
size_t heap_caps_get_largest_free_block(uint32_t caps) { assert(caps==3); return 100000; }
void test_log(const char *tag, const char *format, ...) { assert(!strcmp(tag,"silicts_thread") && *format); }
int main(void) {
    assert(uvm_thread_stack_size(0)==32768 && uvm_thread_stack_size(1)==40960 && uvm_thread_stack_size(2)==0);
    assert(uvm_thread_prepare(2,0,0)==ESP_ERR_INVALID_ARG);
    assert(uvm_thread_prepare(0,-2,0)==ESP_ERR_INVALID_ARG);
    assert(uvm_thread_prepare(0,2,0)==ESP_ERR_INVALID_ARG);
    assert(uvm_thread_prepare(0,0,3)==ESP_ERR_INVALID_ARG);
    assert(uvm_thread_restore()==ESP_ERR_INVALID_STATE);
    assert(uvm_thread_prepare(1,1,2)==ESP_OK);
    assert(current.stack_size==40960 && current.pin_to_core==1 && current.prio==3 && !current.inherit_cfg && current.stack_alloc_caps==3);
    assert(!strcmp(current.thread_name,"silicts-thread"));
    assert(uvm_thread_prepare(0,0,0)==ESP_ERR_INVALID_STATE);
    assert(uvm_thread_restore()==ESP_OK);
    assert(current.stack_size==4096 && current.prio==5 && current.inherit_cfg && !strcmp(current.thread_name,"foreign"));
    current.stack_size=8192; current.pin_to_core=0; current.prio=7;
    assert(uvm_thread_prepare(0,-1,0)==ESP_OK);
    assert(current.pin_to_core==-1 && current.prio==1 && current.stack_size==32768);
    fail_set=1; assert(uvm_thread_restore()==TEST_FAILURE);
    assert(uvm_thread_restore()==ESP_OK);
    assert(current.stack_size==8192 && current.pin_to_core==0 && current.prio==7);
    fail_get=1; assert(uvm_thread_prepare(0,0,1)==TEST_FAILURE);
    fail_set=1; assert(uvm_thread_prepare(0,0,1)==TEST_FAILURE);
    assert(uvm_thread_prepare(0,0,1)==ESP_OK && current.prio==2);
    assert(uvm_thread_restore()==ESP_OK);
    uvm_thread_yield(); assert(yields==1);
    assert(uvm_thread_stack_free()==1234);
    uvm_thread_report(0); uvm_thread_create_failed(1);
    return 0;
}
`);
		const executable = join(directory, process.platform === 'win32' ? 'thread-test.exe' : 'thread-test');
		const built = spawnSync(clang, ['-std=c11', '-Wall', '-Wextra', '-Werror', '-I', directory,
			join(root, 'platforms/esp32s3/main/uvm_thread.c'), join(directory, 'harness.c'), '-o', executable], { windowsHide: true, encoding: 'utf8', timeout: 20000 });
		assert.equal(built.error, undefined); assert.equal(built.status, 0, built.stderr);
		const ran = spawnSync(executable, [], { windowsHide: true, encoding: 'utf8', timeout: 5000 });
		assert.equal(ran.error, undefined); assert.equal(ran.status, 0, ran.stderr);
	} finally {
		assert.ok(resolve(directory).startsWith(resolve(output) + sep));
		rmSync(directory, { recursive: true, force: true });
	}
});

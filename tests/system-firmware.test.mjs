// uVM ESP-IDF watchdog transition tests. Project license not yet selected.
// Compile the real platform implementation against a deterministic IDF boundary.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findClang } from '../tools/aot.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }

test('ESP32 watchdog takeover preserves foreign users and restores automatic policy on stop and failed start', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false,
	timeout: 30000,
}, () => {
	assert.ok(clang, missing);
	const output = join(root, 'out');
	mkdirSync(output, { recursive: true });
	const directory = mkdtempSync(join(output, 'system-firmware-test-'));
	try {
		writeFileSync(join(directory, 'sdkconfig.h'), `// uVM test configuration; no project license selected.
#define CONFIG_ESP_TASK_WDT_TIMEOUT_S 10
#define CONFIG_ESP_TASK_WDT_CHECK_IDLE_TASK_CPU0 1
#define CONFIG_ESP_TASK_WDT_CHECK_IDLE_TASK_CPU1 1
`);
		writeFileSync(join(directory, 'esp_task_wdt.h'), `// uVM test IDF boundary; no project license selected.
#pragma once
#include <stdbool.h>
#include <stdint.h>
typedef int esp_err_t;
#define ESP_OK 0
#define ESP_ERR_INVALID_ARG 1
#define ESP_ERR_INVALID_STATE 2
#define TEST_FAILURE 3
typedef struct test_user *esp_task_wdt_user_handle_t;
typedef struct { uint32_t timeout_ms, idle_core_mask; bool trigger_panic; } esp_task_wdt_config_t;
esp_err_t esp_task_wdt_reconfigure(const esp_task_wdt_config_t *config);
esp_err_t esp_task_wdt_add_user(const char *name, esp_task_wdt_user_handle_t *handle);
esp_err_t esp_task_wdt_reset_user(esp_task_wdt_user_handle_t handle);
esp_err_t esp_task_wdt_delete_user(esp_task_wdt_user_handle_t handle);
`);
		writeFileSync(join(directory, 'harness.c'), `// uVM watchdog test harness; no project license selected.
#include <assert.h>
#include <string.h>
#include "esp_task_wdt.h"
#include "uvm_platform.h"
struct test_user { bool active; } app;
static esp_task_wdt_config_t current = {10000, 3, false};
static unsigned foreign_users = 1, feeds, added, deleted;
static unsigned fail_add, fail_feed, fail_config, fail_delete;
esp_err_t esp_task_wdt_reconfigure(const esp_task_wdt_config_t *config) {
    assert(app.active); /* Handoff always keeps a monitored entry. */
    if(fail_config) { fail_config--; return TEST_FAILURE; }
    current = *config; return ESP_OK;
}
esp_err_t esp_task_wdt_add_user(const char *name, esp_task_wdt_user_handle_t *handle) {
    assert(!strcmp(name,"uVM application")); assert(!app.active);
    assert(current.idle_core_mask == 3); /* Automatic monitoring survives until start. */
    if(fail_add) { fail_add--; return TEST_FAILURE; }
    app.active = true; *handle = &app; added++; return ESP_OK;
}
esp_err_t esp_task_wdt_reset_user(esp_task_wdt_user_handle_t handle) {
    assert(handle == &app && app.active);
    if(fail_feed) { fail_feed--; return TEST_FAILURE; }
    feeds++; return ESP_OK;
}
esp_err_t esp_task_wdt_delete_user(esp_task_wdt_user_handle_t handle) {
    assert(handle == &app && app.active); /* Never delete a foreign subscriber. */
    assert(current.idle_core_mask == 3 && current.timeout_ms == 10000 && !current.trigger_panic);
    if(fail_delete) { fail_delete--; return TEST_FAILURE; }
    app.active = false; deleted++; return ESP_OK;
}
static void automatic(void) {
    assert(!app.active && foreign_users == 1);
    assert(current.timeout_ms == 10000 && current.idle_core_mask == 3 && !current.trigger_panic);
}
int main(void) {
    automatic();
    assert(uvm_watchdog_feed() == ESP_ERR_INVALID_STATE);
    assert(uvm_watchdog_stop() == ESP_OK); automatic();
    assert(uvm_watchdog_start(0) == ESP_ERR_INVALID_ARG); automatic();
    assert(uvm_watchdog_start(1073741824U) == ESP_ERR_INVALID_ARG); automatic();
    assert(uvm_watchdog_start(UINT32_MAX) == ESP_ERR_INVALID_ARG); automatic();
    assert(uvm_watchdog_start(1073741823U) == ESP_OK);
    assert(current.timeout_ms == 1073741823U);
    assert(uvm_watchdog_stop() == ESP_OK); automatic();
    feeds = 0;
    assert(uvm_watchdog_start(2000) == ESP_OK);
    assert(app.active && foreign_users == 1 && feeds == 1);
    assert(current.timeout_ms == 2000 && current.idle_core_mask == 0 && current.trigger_panic);
    assert(uvm_watchdog_start(4000) == ESP_ERR_INVALID_STATE);
    assert(current.timeout_ms == 2000);
    assert(uvm_watchdog_feed() == ESP_OK && feeds == 2);
    assert(uvm_watchdog_stop() == ESP_OK); automatic();
    assert(uvm_watchdog_feed() == ESP_ERR_INVALID_STATE);
    fail_add = 1; assert(uvm_watchdog_start(500) == TEST_FAILURE); automatic();
    fail_config = 1; assert(uvm_watchdog_start(500) == TEST_FAILURE); automatic();
    fail_feed = 1; assert(uvm_watchdog_start(500) == TEST_FAILURE); automatic();
    assert(uvm_watchdog_start(500) == ESP_OK);
    fail_config = 1; assert(uvm_watchdog_stop() == TEST_FAILURE); assert(app.active);
    assert(uvm_watchdog_stop() == ESP_OK); automatic();
    assert(uvm_watchdog_start(500) == ESP_OK);
    fail_delete = 1; assert(uvm_watchdog_stop() == TEST_FAILURE); assert(app.active);
    assert(uvm_watchdog_stop() == ESP_OK); automatic();
    fail_feed = fail_delete = 1;
    assert(uvm_watchdog_start(500) == TEST_FAILURE); assert(app.active);
    assert(uvm_watchdog_start(500) == ESP_ERR_INVALID_STATE);
    assert(uvm_watchdog_stop() == ESP_OK); automatic();
    assert(added == deleted);
    return 0;
}
`);
		const executable = join(directory, process.platform === 'win32' ? 'watchdog-test.exe' : 'watchdog-test');
		const build = spawnSync(clang, ['-std=c11', '-Wall', '-Wextra', '-Werror', '-I', directory,
			'-I', join(root, 'platforms/esp32s3/main'), join(root, 'platforms/esp32s3/main/uvm_watchdog.c'),
			join(directory, 'harness.c'), '-o', executable], { windowsHide: true, encoding: 'utf8', timeout: 20000 });
		assert.equal(build.error, undefined);
		assert.equal(build.status, 0, build.stderr);
		const run = spawnSync(executable, [], { windowsHide: true, encoding: 'utf8', timeout: 5000 });
		assert.equal(run.error, undefined);
		assert.equal(run.status, 0, run.stderr);
	} finally {
		assert.equal(dirname(resolve(directory)), output);
		rmSync(directory, { recursive: true, force: true });
	}
});

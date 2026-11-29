// SilicTS GPIO mode adapter checks. Project license not yet selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { findClang } from '../tools/aot.mjs';

const root = resolve(import.meta.dirname, '..');
let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }

test('ESP32 GPIO mode adapter validates ownership, sequences output safely and cleans up transition failures', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false, timeout: 30000,
}, () => {
	assert.ok(clang, missing);
	const platform = readFileSync(join(root, 'platforms/esp32s3/main/uvm_platform.c'), 'utf8');
	const start = platform.indexOf('enum { UVM_GPIO_INPUT');
	const end = platform.indexOf('int32_t uvm_uart_open', start);
	assert.ok(start >= 0 && end > start);
	const implementation = platform.slice(start, end);
	const harness = String.raw`
#include <assert.h>
#include <stdbool.h>
#include <stdint.h>
#include <stddef.h>
#include <string.h>
typedef int esp_err_t;
typedef int gpio_num_t;
#define ESP_OK 0
#define ESP_FAIL -1
#define ESP_ERR_INVALID_ARG 1
#define ESP_ERR_INVALID_STATE 2
#define GPIO_MODE_INPUT 1
#define GPIO_MODE_INPUT_OUTPUT 3
#define GPIO_MODE_INPUT_OUTPUT_OD 7
#define GPIO_PULLUP_ENABLE 1
#define GPIO_PULLUP_DISABLE 0
#define GPIO_PULLDOWN_ENABLE 1
#define GPIO_PULLDOWN_DISABLE 0
#define GPIO_INTR_DISABLE 0
#define GPIO_IS_VALID_GPIO(pin) ((pin) <= 48)
/* Synthetic input-only pin to exercise the platform capability check.
 * ESP32-S3 GPIO46 is deliberately accepted as an output. */
#define GPIO_IS_VALID_OUTPUT_GPIO(pin) ((pin) <= 48 && (pin) != 5)
typedef struct { uint64_t pin_bit_mask; int mode, pull_up_en, pull_down_en, intr_type; } gpio_config_t;
static bool valid_pin(uint32_t pin) { return pin >= 4 && pin <= 7 || pin == 46; }
enum { DIRECTION, LATCH, CONFIG, DETACH, RESET };
struct call { unsigned operation, pin; };
static struct call calls[64];
static unsigned call_count, steps, fail_at;
static int physical_mode[64], latch[64], sensed[64], pull_up[64], pull_down[64];
static uint64_t interrupts;
static int record(unsigned operation, unsigned pin) {
    assert(call_count < 64); calls[call_count++] = (struct call){operation, pin};
    return ++steps == fail_at ? ESP_FAIL : ESP_OK;
}
static void clear_calls(void) { call_count = steps = fail_at = 0; }
static esp_err_t gpio_set_direction(gpio_num_t pin, int mode) {
    assert(mode == GPIO_MODE_INPUT);
    int error = record(DIRECTION, pin); if(!error) physical_mode[pin] = mode; return error;
}
static esp_err_t gpio_set_level(gpio_num_t pin, uint32_t value) {
    assert(value <= 1); int error = record(LATCH, pin); if(!error) latch[pin] = (int)value; return error;
}
static esp_err_t gpio_config(const gpio_config_t *config) {
    unsigned pin = 0; while(pin < 64 && config->pin_bit_mask != (1ULL << pin)) pin++;
    assert(pin < 64 && config->intr_type == GPIO_INTR_DISABLE);
    assert(physical_mode[pin] == GPIO_MODE_INPUT);
    int error = record(CONFIG, pin);
    if(!error) { physical_mode[pin]=config->mode; pull_up[pin]=config->pull_up_en; pull_down[pin]=config->pull_down_en; }
    return error;
}
static esp_err_t gpio_reset_pin(gpio_num_t pin) {
    record(RESET, pin); physical_mode[pin]=GPIO_MODE_INPUT; pull_up[pin]=pull_down[pin]=0; return ESP_OK;
}
static esp_err_t uvm_gpio_interrupt_remove(uint32_t pin) {
    int error = record(DETACH, pin); if(!error) interrupts &= ~(1ULL << pin); return error;
}
static int gpio_get_level(gpio_num_t pin) { return sensed[pin]; }
` + implementation + String.raw`
static void expect_calls(unsigned pin, const unsigned *operations, unsigned count) {
    assert(call_count == count);
    for(unsigned i=0;i<count;i++) { assert(calls[i].pin == pin); assert(calls[i].operation == operations[i]); }
}
static void expect_output_transition(unsigned pin) {
    const unsigned sequence[] = {DETACH, DIRECTION, LATCH, CONFIG}; expect_calls(pin, sequence, 4);
}
int main(void) {
    clear_calls();
    assert(uvm_gpio_set_mode(6,UVM_GPIO_OUTPUT,1)==ESP_ERR_INVALID_STATE);
    assert(uvm_gpio_write(6,1)==ESP_ERR_INVALID_STATE); assert(uvm_gpio_read(6)==-1);
    assert(uvm_gpio_open(6,2,0,0)==ESP_ERR_INVALID_ARG);
    assert(uvm_gpio_open(6,1,0,1)==ESP_ERR_INVALID_ARG);
    assert(uvm_gpio_open(6,0,0,3)==ESP_ERR_INVALID_ARG);
    assert(uvm_gpio_open(6,0,2,0)==ESP_ERR_INVALID_ARG);
    assert(uvm_gpio_open(64,0,0,0)==ESP_ERR_INVALID_ARG);
    assert(uvm_gpio_open(3,0,0,0)==ESP_ERR_INVALID_ARG);
    assert(uvm_gpio_open(5,1,0,0)==ESP_ERR_INVALID_ARG);
    uvm_gpio_close(6); assert(call_count==0);

    assert(uvm_gpio_open(6,0,1,1)==ESP_OK);
    assert(physical_mode[6]==GPIO_MODE_INPUT && pull_up[6] && !pull_down[6]);
    assert(uvm_gpio_open(7,1,1,0)==ESP_OK);
    assert(uvm_gpio_open(5,0,0,0)==ESP_OK);
    interrupts=(1ULL<<6)|(1ULL<<7)|(1ULL<<5);
    clear_calls();
    assert(uvm_gpio_open(6,1,1,0)==ESP_ERR_INVALID_STATE);
    assert(uvm_gpio_set_mode(6,5,0)==ESP_ERR_INVALID_ARG);
    assert(uvm_gpio_set_mode(6,UVM_GPIO_OUTPUT,2)==ESP_ERR_INVALID_ARG);
    assert(uvm_gpio_set_mode(5,UVM_GPIO_OUTPUT,1)==ESP_ERR_INVALID_ARG);
    assert(uvm_gpio_write(6,1)==ESP_ERR_INVALID_STATE);
    assert(uvm_gpio_write(7,2)==ESP_ERR_INVALID_ARG);
    assert(uvm_gpio_set_mode(6,UVM_GPIO_INPUT_PULLUP,0)==ESP_OK);
    assert(call_count==0 && interrupts==((1ULL<<6)|(1ULL<<7)|(1ULL<<5)));

    assert(uvm_gpio_set_mode(6,UVM_GPIO_OUTPUT,0)==ESP_OK); expect_output_transition(6);
    assert(physical_mode[6]==GPIO_MODE_INPUT_OUTPUT && latch[6]==0);
    assert(!pull_up[6] && !pull_down[6] && interrupts==((1ULL<<7)|(1ULL<<5)));
    assert(physical_mode[7]==GPIO_MODE_INPUT_OUTPUT && latch[7]==1);
    assert(uvm_gpio_write(6,1)==ESP_OK && latch[6]==1);
    sensed[6]=0; assert(uvm_gpio_read(6)==0); /* sensing does not overwrite the output latch */

    clear_calls(); assert(uvm_gpio_set_mode(6,UVM_GPIO_OUTPUT_OPEN_DRAIN,1)==ESP_OK);
    expect_output_transition(6);
    assert(physical_mode[6]==GPIO_MODE_INPUT_OUTPUT_OD && latch[6]==1);
    clear_calls(); assert(uvm_gpio_set_mode(6,UVM_GPIO_OUTPUT_OPEN_DRAIN,0)==ESP_OK);
    assert(call_count==0 && latch[6]==1); /* same mode does not rewrite its latch */
    assert(uvm_gpio_write(6,0)==ESP_OK && latch[6]==0);
    clear_calls(); assert(uvm_gpio_set_mode(6,UVM_GPIO_INPUT_PULLDOWN,0)==ESP_OK);
    const unsigned input_sequence[]={DETACH,DIRECTION,CONFIG}; expect_calls(6,input_sequence,3);
    assert(physical_mode[6]==GPIO_MODE_INPUT && !pull_up[6] && pull_down[6]);
    assert(uvm_gpio_write(6,1)==ESP_ERR_INVALID_STATE);
    clear_calls(); assert(uvm_gpio_set_mode(6,UVM_GPIO_INPUT,0)==ESP_OK);
    expect_calls(6,input_sequence,3); assert(!pull_up[6] && !pull_down[6]);

    /* S3 GPIO46 must remain output-capable, including open-drain. */
    assert(uvm_gpio_open(46,1,1,0)==ESP_OK);
    assert(uvm_gpio_set_mode(46,UVM_GPIO_OUTPUT_OPEN_DRAIN,1)==ESP_OK);
    uvm_gpio_close(46); assert(uvm_gpio_read(46)==-1);

    uvm_gpio_close(6);
    for(unsigned failure=1;failure<=4;failure++) {
        clear_calls(); assert(uvm_gpio_open(6,0,0,0)==ESP_OK);
        clear_calls(); fail_at=failure;
        assert(uvm_gpio_set_mode(6,UVM_GPIO_OUTPUT_OPEN_DRAIN,1)==ESP_FAIL);
        assert(calls[call_count-1].operation==RESET && calls[call_count-1].pin==6);
        assert(physical_mode[6]==GPIO_MODE_INPUT);
        assert(uvm_gpio_read(6)==-1 && uvm_gpio_write(6,1)==ESP_ERR_INVALID_STATE);
        assert(uvm_gpio_set_mode(6,UVM_GPIO_OUTPUT,0)==ESP_ERR_INVALID_STATE);
        unsigned previous=call_count; uvm_gpio_close(6); assert(call_count==previous);
        assert(physical_mode[7]==GPIO_MODE_INPUT_OUTPUT && latch[7]==1);
        assert(interrupts & (1ULL<<7));
    }
    for(unsigned failure=1;failure<=3;failure++) {
        clear_calls(); fail_at=failure;
        assert(uvm_gpio_open(6,1,1,0)==ESP_FAIL);
        assert(calls[call_count-1].operation==RESET);
        assert(uvm_gpio_read(6)==-1 && uvm_gpio_write(6,1)==ESP_ERR_INVALID_STATE);
    }
    clear_calls(); uvm_gpio_close(5); uvm_gpio_close(7);
    assert(interrupts==0 && gpio_owned==0);
    unsigned closed=call_count; uvm_gpio_close(5); uvm_gpio_close(7); assert(call_count==closed);
    return 0;
}
`;
	mkdirSync(join(root, 'out'), { recursive: true });
	const temporary = mkdtempSync(join(root, 'out', 'gpio-mode-driver-'));
	try {
		const input = join(temporary, 'test.c');
		const executable = join(temporary, process.platform === 'win32' ? 'test.exe' : 'test');
		writeFileSync(input, harness);
		const built = spawnSync(clang, ['-std=c11', input, '-o', executable], { encoding: 'utf8', timeout: 20000, windowsHide: true });
		assert.equal(built.status, 0, built.stdout + built.stderr);
		const run = spawnSync(executable, [], { encoding: 'utf8', timeout: 3000, windowsHide: true });
		assert.equal(run.status, 0, run.stdout + run.stderr);
	} finally {
		assert.equal(dirname(resolve(temporary)), join(root, 'out'));
		rmSync(temporary, { recursive: true, force: true });
	}
});

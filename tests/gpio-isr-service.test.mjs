// SilicTS shared GPIO ISR lifecycle checks. Project license not yet selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { findClang } from '../tools/aot.mjs';

const root = resolve(import.meta.dirname, '..');
let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }
const options = { skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false, timeout: 30000 };
function section(source, start, end) {
	const first = source.indexOf(start), last = source.indexOf(end, first);
	assert.ok(first >= 0 && last > first, `Missing C source section ${start}`);
	return source.slice(first, last);
}
const platform = readFileSync(join(root, 'platforms/esp32s3/main/uvm_platform.c'), 'utf8');
const service = section(platform, 'static uint32_t gpio_isr_service_leases;', 'enum { UVM_GPIO_INPUT');
const peripheral = readFileSync(join(root, 'platforms/esp32s3/main/uvm_peripherals.c'), 'utf8');
const declarations = section(peripheral, '#define NP SOC_GPIO_PIN_COUNT', '#if UVM_PERIPHERAL_GPIO_INTERRUPT') + section(peripheral, 'typedef struct { uint32_t pin, level; uint64_t timestamp_us; } gpio_event;', '#endif');
const interrupts = section(peripheral, 'static void gpio_edge(', '#else');
function compileAndRun(source, flags = [], execute = true) {
	assert.ok(clang, missing);
	mkdirSync(join(root, 'out'), { recursive: true });
	const temporary = mkdtempSync(join(root, 'out', 'gpio-isr-service-'));
	try {
		const input = join(temporary, 'test.c');
		const executable = join(temporary, process.platform === 'win32' ? 'test.exe' : 'test');
		writeFileSync(input, source);
		const built = spawnSync(clang, ['-std=c11', ...flags, input, '-o', executable], { encoding: 'utf8', timeout: 20000, windowsHide: true });
		assert.equal(built.status, 0, built.stdout + built.stderr);
		if (execute) {
			const run = spawnSync(executable, [], { encoding: 'utf8', timeout: 3000, windowsHide: true });
			assert.equal(run.status, 0, run.stdout + run.stderr);
		}
	} finally {
		assert.equal(dirname(resolve(temporary)), join(root, 'out'));
		rmSync(temporary, { recursive: true, force: true });
	}
}
const common = String.raw`
#include <assert.h>
#include <stdbool.h>
#include <stdint.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>
typedef int esp_err_t;
typedef int gpio_num_t;
#define ESP_OK 0
#define ESP_FAIL -1
#define ESP_ERR_INVALID_ARG 1
#define ESP_ERR_INVALID_STATE 2
#define ESP_ERR_NO_MEM 3
`;

test('GPIO and touch service leases survive either teardown order, external ownership and failed setup', options, () => {
	compileAndRun(common + String.raw`
typedef int BaseType_t;
typedef unsigned UBaseType_t;
typedef struct queue { unsigned count, capacity, size; unsigned char bytes[2048]; } *QueueHandle_t;
#define GPIO_QUEUE_LENGTH 64
#define SOC_GPIO_PIN_COUNT 55 /* ESP32-P4 */
#define GPIO_INTR_ANYEDGE 3
#define pdFALSE 0
#define pdTRUE 1
#define portENTER_CRITICAL(lock) ((void)0)
#define portEXIT_CRITICAL(lock) ((void)0)
#define portENTER_CRITICAL_ISR(lock) ((void)0)
#define portEXIT_CRITICAL_ISR(lock) ((void)0)
#define portYIELD_FROM_ISR() ((void)0)
static bool service_live, fail_queue;
static unsigned installs, uninstalls, queue_creates, queue_deletes;
static int install_error, setup_error, handler_error;
static uint64_t handlers;
static void (*callbacks[SOC_GPIO_PIN_COUNT])(void *);
static void *arguments[SOC_GPIO_PIN_COUNT];
static bool valid_pin(uint32_t pin) { return (pin >= 4 && pin <= 10) || pin == 54; }
static esp_err_t gpio_install_isr_service(int flags) {
    assert(flags == 0); ++installs;
    if (install_error) return install_error;
    if (service_live) return ESP_ERR_INVALID_STATE;
    service_live = true; return ESP_OK;
}
static void gpio_uninstall_isr_service(void) {
    assert(service_live && handlers == 0); service_live = false; ++uninstalls;
}
static esp_err_t gpio_set_intr_type(gpio_num_t pin, int edge) {
    assert(edge == GPIO_INTR_ANYEDGE); return setup_error;
}
static esp_err_t gpio_isr_handler_add(gpio_num_t pin, void (*callback)(void *), void *arg) {
    assert(service_live && !(handlers & (1ULL << pin)));
    if (handler_error) return handler_error;
    handlers |= 1ULL << pin; callbacks[pin] = callback; arguments[pin] = arg; return ESP_OK;
}
static esp_err_t gpio_intr_disable(gpio_num_t pin) { return ESP_OK; }
static esp_err_t gpio_isr_handler_remove(gpio_num_t pin) {
    assert(handlers & (1ULL << pin)); handlers &= ~(1ULL << pin);
    callbacks[pin] = NULL; arguments[pin] = NULL; return ESP_OK;
}
static int gpio_get_level(gpio_num_t pin) { return pin & 1; }
static int64_t esp_timer_get_time(void) { return 1234; }
static QueueHandle_t xQueueCreate(unsigned capacity, unsigned size) {
    if (fail_queue) return NULL;
    assert(capacity * size <= 2048); ++queue_creates;
    QueueHandle_t queue = calloc(1, sizeof(*queue)); assert(queue);
    queue->capacity = capacity; queue->size = size; return queue;
}
static void vQueueDelete(QueueHandle_t queue) { assert(queue); ++queue_deletes; free(queue); }
static BaseType_t xQueueSend(QueueHandle_t queue, const void *value, unsigned wait) {
    if (queue->count == queue->capacity) return pdFALSE;
    memcpy(queue->bytes + queue->count++ * queue->size, value, queue->size); return pdTRUE;
}
static BaseType_t xQueueSendFromISR(QueueHandle_t queue, const void *value, BaseType_t *awakened) {
    return xQueueSend(queue, value, 0);
}
static unsigned owner_wakes;
static void uvm_owner_notify_from_isr(BaseType_t *awakened) { ++owner_wakes; *awakened = pdTRUE; }
static UBaseType_t uxQueueMessagesWaiting(QueueHandle_t queue) { return queue->count; }
static BaseType_t xQueueReceive(QueueHandle_t queue, void *value, unsigned wait) {
    if (!queue->count) return pdFALSE;
    memcpy(value, queue->bytes, queue->size); --queue->count;
    memmove(queue->bytes, queue->bytes + queue->size, queue->count * queue->size); return pdTRUE;
}
` + service + declarations + interrupts + String.raw`
static void touch_edge(void *argument) {}
static void touch_open(void) {
    assert(uvm_gpio_isr_service_acquire() == ESP_OK);
    assert(gpio_isr_handler_add(10, touch_edge, NULL) == ESP_OK);
}
static void touch_close(void) {
    assert(gpio_isr_handler_remove(10) == ESP_OK);
    uvm_gpio_isr_service_release();
}
static void emit(unsigned pin) { assert(callbacks[pin]); callbacks[pin](arguments[pin]); }
static void clean(void) {
    assert(handlers == 0 && !service_live);
    assert(queue_creates == queue_deletes);
    unsigned previous = uninstalls;
    uvm_gpio_interrupt_close_all(); uvm_gpio_isr_service_release();
    assert(uninstalls == previous);
}
int main(void) {
    clean();
    /* Allocation/install failure acquires no lease; a later open can retry. */
    fail_queue = true;
    assert(uvm_gpio_interrupt_open(6, 1) == ESP_ERR_NO_MEM);
    assert(installs == 0); fail_queue = false;
    install_error = ESP_FAIL;
    assert(uvm_gpio_interrupt_open(6, 1) == ESP_FAIL);
    assert(queue_creates == queue_deletes); clean(); install_error = 0;

    /* Touch owns the first lease; GPIO shutdown must leave its handler live. */
    touch_open(); unsigned installed = installs, removed = uninstalls;
    assert(uvm_gpio_interrupt_open(6, 1) == ESP_OK);
    assert(uvm_gpio_interrupt_open(7, 2) == ESP_OK);
    assert(installs == installed);
    emit(6); emit(7); emit(6);
    assert(owner_wakes == 3); /* Each edge wakes the owner to dispatch it. */
    /* An edge racing with detachment neither queues nor wakes. */
    interrupt_pins[6] = false; emit(6); assert(owner_wakes == 3); interrupt_pins[6] = true;
    assert(uvm_gpio_interrupt_remove(6) == ESP_OK);
    uint32_t pin, level; uint64_t timestamp;
    assert(uvm_gpio_interrupt_next(&pin, &level, &timestamp) == 1);
    assert(pin == 7 && level == 1 && timestamp == 1234);
    assert(uvm_gpio_interrupt_next(&pin, &level, &timestamp) == 0);
    uvm_gpio_interrupt_close_all();
    assert(service_live && handlers == (1ULL << 10) && uninstalls == removed);
    touch_close(); assert(uninstalls == removed + 1); clean();

    /* GPIO owns the first lease; touch shutdown leaves GPIO acquisition live. */
    assert(uvm_gpio_interrupt_open(6, 3) == ESP_OK);
    installed = installs; removed = uninstalls; touch_open();
    assert(installs == installed); touch_close();
    assert(service_live && handlers == (1ULL << 6) && uninstalls == removed);
    emit(6); assert(uvm_gpio_interrupt_next(&pin, &level, &timestamp) == 1 && pin == 6);
    assert(uvm_gpio_interrupt_remove(6) == ESP_OK);
    assert(service_live && uninstalls == removed);
    uvm_gpio_interrupt_close_all(); assert(uninstalls == removed + 1); clean();

    /* Reused third-party service/handler is never uninstalled by either user. */
    service_live = true;
    assert(gpio_isr_handler_add(9, touch_edge, NULL) == ESP_OK);
    removed = uninstalls;
    assert(uvm_gpio_interrupt_open(6, 1) == ESP_OK); touch_open();
    uvm_gpio_interrupt_close_all(); touch_close();
    assert(service_live && handlers == (1ULL << 9) && uninstalls == removed);
    touch_open(); touch_close(); assert(service_live && uninstalls == removed);
    assert(gpio_isr_handler_remove(9) == ESP_OK); service_live = false; clean();

    /* Partial peripheral setup keeps a bounded lifecycle lease until cleanup,
     * and never releases the other component's lease. */
    for (unsigned failure = 0; failure < 2; ++failure) {
        touch_open(); removed = uninstalls;
        if (failure == 0) setup_error = ESP_FAIL; else handler_error = ESP_FAIL;
        assert(uvm_gpio_interrupt_open(6, 1) == ESP_FAIL);
        setup_error = handler_error = 0;
        uvm_gpio_interrupt_close_all();
        assert(service_live && handlers == (1ULL << 10) && uninstalls == removed);
        touch_close(); clean();
    }
    assert(uvm_gpio_interrupt_open(6, 1) == ESP_OK);
    owner_wakes = 0;
    for (unsigned i = 0; i <= GPIO_QUEUE_LENGTH; ++i) emit(6);
    assert(owner_wakes == GPIO_QUEUE_LENGTH + 1); /* An overflow wakes it to report. */
    assert(uvm_gpio_interrupt_next(&pin, &level, &timestamp) == -1);
    uvm_gpio_interrupt_close_all(); clean();
    assert(uvm_gpio_interrupt_open(6, 1) == ESP_OK); emit(6);
    assert(uvm_gpio_interrupt_next(&pin, &level, &timestamp) == 1);
    uvm_gpio_interrupt_close_all(); clean();

    /* GPIO54 is valid on P4. Neither the ISR table nor teardown can stop at GPIO48. */
    assert(uvm_gpio_interrupt_open(54, 3) == ESP_OK);
    emit(54);
    assert(uvm_gpio_interrupt_next(&pin, &level, &timestamp) == 1 && pin == 54);
    uvm_gpio_interrupt_close_all(); clean();
    return 0;
}
`);
});

test('unused shared GPIO ISR service drops its IDF dependencies with ELF section garbage collection', options, () => {
	// ESP-IDF uses function/data sections and ELF section GC. A freestanding ELF
	// probe needs no host C library and works on the Windows LLVM toolchain too.
	// The intentionally undefined IDF operations must vanish with unused leases.
	const flags = ['--target=x86_64-unknown-linux-gnu', '-fuse-ld=lld', '-ffreestanding', '-nostdlib', '-fno-stack-protector', '-ffunction-sections', '-fdata-sections', '-Wl,--gc-sections,-e,main'];
	const declarations = String.raw`
typedef unsigned int uint32_t;
typedef int int32_t;
typedef int esp_err_t;
typedef _Bool bool;
#define false 0
#define UINT32_MAX 0xffffffffU
#define ESP_OK 0
#define ESP_ERR_INVALID_STATE 2
extern esp_err_t gpio_install_isr_service(int flags);
extern void gpio_uninstall_isr_service(void);
`;
	compileAndRun(declarations + service + '\nint main(void) { return 0; }\n', flags, false);
});

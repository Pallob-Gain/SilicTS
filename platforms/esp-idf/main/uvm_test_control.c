// SilicTS test-mode control writer. Project license not yet selected.
// Linked only in --test-mode firmware. No worker, timer or traffic buffer
// is allocated until the owner explicitly requests a control trial.
#include <stdbool.h>
#include <stdint.h>
#include <string.h>
#include "sdkconfig.h"
#include "esp_cpu.h"
#include "esp_heap_caps.h"
#include "esp_memory_utils.h"
#include "esp_rom_sys.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"

enum { CANCEL, EXPIRE, RACE, TIMER_RACE };
enum { COPY_BYTES = 65536 };

typedef struct {
    int64_t cancel_us, expire_us, observed_us;
    uint32_t observed_word, delay_us, gap_cycles, copies;
    int32_t timer_error;
} control_report_t;

extern void uvm_test_control_set(const void *token, bool expire);

static TaskHandle_t writer;
static SemaphoreHandle_t done, timer_done;
static esp_timer_handle_t timer;
static portMUX_TYPE lock = portMUX_INITIALIZER_UNLOCKED;
static struct {
    TaskHandle_t owner;
    uintptr_t address;
    const void *token;
    uint32_t seed, mode;
    uint8_t *traffic;
    control_report_t report;
} trial;

void uvm_test_control_placement(bool force) {
#if CONFIG_SPIRAM_USE_MALLOC
    heap_caps_malloc_extmem_enable(force ? 1 : CONFIG_SPIRAM_MALLOC_ALWAYSINTERNAL);
#endif
}

bool uvm_test_control_external(uintptr_t address) {
    return esp_ptr_external_ram((const void *)address);
}

// Called only on a nonzero control word. A worker may read the same flags,
// so record the first observation by this execution owner only.
void uvm_test_control_observe(uintptr_t address, uint32_t word) {
    int64_t now = esp_timer_get_time();
    TaskHandle_t current = xTaskGetCurrentTaskHandle();
    portENTER_CRITICAL(&lock);
    if (trial.owner == current && trial.address == address && !trial.report.observed_word) {
        trial.report.observed_us = now;
        trial.report.observed_word = word;
    }
    portEXIT_CRITICAL(&lock);
}

static uint32_t random_word(uint32_t *state) {
    uint32_t s = *state;
    s ^= s << 13;
    s ^= s >> 17;
    s ^= s << 5;
    return *state = s;
}

// Timestamp immediately before the atomic writer so an instantaneous
// observation on the other core can never appear to precede the write.
static void fire(bool expire) {
    if (expire) trial.report.expire_us = esp_timer_get_time();
    else trial.report.cancel_us = esp_timer_get_time();
    uvm_test_control_set(trial.token, expire);
}

static void timer_expire(void *unused) {
    fire(true);
    xSemaphoreGive(timer_done);
}

static void copy_block(void) {
    uint8_t *a = trial.traffic, *b = a + COPY_BYTES;
    if (trial.report.copies++ & 1) memcpy(a, b, COPY_BYTES);
    else memcpy(b, a, COPY_BYTES);
    __asm__ volatile("" ::: "memory");
}

static void control_task(void *unused) {
    for (;;) {
        // Two notifications per trial: begin, then the owner has returned.
        // Decrement instead of clearing so even an early return joins.
        while (!ulTaskNotifyTake(pdFALSE, portMAX_DELAY)) {}
        uint32_t seed = trial.seed;
        uint32_t delay = random_word(&seed) % 20001;
        trial.report.delay_us = delay;
        if (trial.mode == TIMER_RACE) {
            trial.report.timer_error = esp_timer_start_once(timer, delay ? delay : 1);
        }
        if (trial.traffic) {
            int64_t deadline = esp_timer_get_time() + delay;
            while (esp_timer_get_time() < deadline) copy_block();
        } else if (delay) {
            esp_rom_delay_us(delay);
        }
        if (trial.mode == RACE) {
            bool first = (random_word(&seed) & 1) != 0;
            uint32_t gap = random_word(&seed) % 101;
            trial.report.gap_cycles = gap;
            fire(first);
            uint32_t start = esp_cpu_get_cycle_count();
            while ((uint32_t)(esp_cpu_get_cycle_count() - start) < gap) {}
            fire(!first);
        } else {
            fire(trial.mode == EXPIRE);
        }
        // Bound the stress traffic if the application does not return.
        int64_t end = esp_timer_get_time() + 20000;
        while (!ulTaskNotifyTake(pdFALSE, trial.traffic && esp_timer_get_time() < end ? 0 : portMAX_DELAY)) {
            if (trial.traffic) copy_block();
        }
        if (trial.mode == TIMER_RACE && !trial.report.timer_error) {
            while (xSemaphoreTake(timer_done, portMAX_DELAY) != pdTRUE) {}
        }
        xSemaphoreGive(done);
    }
}

// One trial at a time. All fallible setup precedes borrowing the token.
// The owner waits for both writers before releasing any borrowed data.
int32_t uvm_test_control_begin(const void *token, uintptr_t address, uint32_t mode,
                               uint32_t seed, bool traffic) {
    if (!done) done = xSemaphoreCreateBinary();
    if (!done) return ESP_ERR_NO_MEM;
    if (!writer && xTaskCreatePinnedToCore(control_task, "uvm_control", 4096, NULL,
                                           3, &writer, 1) != pdPASS) return ESP_ERR_NO_MEM;
    if (mode == TIMER_RACE && !timer) {
        if (!timer_done) timer_done = xSemaphoreCreateBinary();
        if (!timer_done) return ESP_ERR_NO_MEM;
        esp_timer_create_args_t args = { .callback = timer_expire, .name = "uvm_expiry" };
        esp_err_t result = esp_timer_create(&args, &timer);
        if (result != ESP_OK) return result;
    }
    uint8_t *scratch = NULL;
    if (traffic) {
        scratch = heap_caps_malloc(2 * COPY_BYTES, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
        if (!scratch) return ESP_ERR_NO_MEM;
        memset(scratch, 0xa5, COPY_BYTES);
    }
    portENTER_CRITICAL(&lock);
    trial.owner = xTaskGetCurrentTaskHandle();
    trial.address = address;
    trial.token = token;
    trial.mode = mode;
    trial.seed = seed;
    trial.traffic = scratch;
    trial.report = (control_report_t){0};
    portEXIT_CRITICAL(&lock);
    xTaskNotifyGive(writer);
    return ESP_OK;
}

void uvm_test_control_end(control_report_t *out) {
    xTaskNotifyGive(writer);
    while (xSemaphoreTake(done, portMAX_DELAY) != pdTRUE) {}
    portENTER_CRITICAL(&lock);
    trial.owner = NULL;
    trial.token = NULL;
    *out = trial.report;
    portEXIT_CRITICAL(&lock);
    if (trial.traffic) heap_caps_free(trial.traffic);
    trial.traffic = NULL;
}

/* SilicTS real application threads. Project license not yet selected. */
#include <stdint.h>
#include <stdbool.h>
#include "esp_err.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_pthread.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "uvm_thread_config.h"

/* esp_pthread configuration belongs to the creating task. Do not change the
 * global defaults or allow application settings to leak to driver workers. */
static _Thread_local esp_pthread_cfg_t saved_config;
static _Thread_local bool prepared;
static const char *TAG = "silicts_thread";

uint32_t uvm_thread_stack_size(uint32_t function_id) {
    if (function_id >= UVM_THREAD_FUNCTION_COUNT) return 0;
    return uvm_thread_stack_bytes[function_id];
}

int32_t uvm_thread_prepare(uint32_t function_id, int32_t core, uint32_t priority) {
    if (prepared) return ESP_ERR_INVALID_STATE;
    uint32_t bytes = uvm_thread_stack_size(function_id);
    if (!bytes || core < -1 || core >= CONFIG_FREERTOS_NUMBER_OF_CORES || priority > 2) return ESP_ERR_INVALID_ARG;
    esp_err_t result = esp_pthread_get_cfg(&saved_config);
    if (result == ESP_ERR_NOT_FOUND) saved_config = esp_pthread_get_default_config();
    else if (result != ESP_OK) return result;

    esp_pthread_cfg_t config = esp_pthread_get_default_config();
    config.stack_size = bytes;
    /* Application low/normal/high stay below Wi-Fi and driver task priorities. */
    config.prio = priority + 1;
    config.pin_to_core = core;
    config.thread_name = "silicts-thread";
    config.inherit_cfg = false;
    /* Flash/cache-disabled operations can make external RAM inaccessible. */
    config.stack_alloc_caps = MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT;
    ESP_LOGD(TAG, "Creating fn=%lu stack=%lu internal free=%u largest=%u PSRAM free=%u",
        (unsigned long)function_id, (unsigned long)bytes,
        (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT),
        (unsigned)heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT),
        (unsigned)heap_caps_get_free_size(MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
    result = esp_pthread_set_cfg(&config);
    if (result == ESP_OK) prepared = true;
    return result;
}

int32_t uvm_thread_restore(void) {
    if (!prepared) return ESP_ERR_INVALID_STATE;
    esp_err_t result = esp_pthread_set_cfg(&saved_config);
    if (result == ESP_OK) prepared = false;
    return result;
}

/* Deliberately different from scheduler.yield's one-tick platform pause.
 * This gives eligible tasks an opportunity to run; it never feeds a WDT. */
void uvm_thread_yield(void) { taskYIELD(); }

/* ESP-IDF reports the minimum unused stack in bytes. Diagnostic only: a
 * measured high-water mark is not a proof of every possible execution path. */
uint32_t uvm_thread_stack_free(void) { return uxTaskGetStackHighWaterMark(NULL); }

void uvm_thread_report(uint32_t function_id) {
    ESP_LOGD(TAG, "Finished fn=%lu stack=%lu minimum free=%lu",
        (unsigned long)function_id, (unsigned long)uvm_thread_stack_size(function_id),
        (unsigned long)uvm_thread_stack_free());
}

void uvm_thread_create_failed(uint32_t function_id) {
    ESP_LOGE(TAG, "Task allocation failed: fn=%lu requested stack=%lu internal free=%u largest=%u PSRAM free=%u",
        (unsigned long)function_id, (unsigned long)uvm_thread_stack_size(function_id),
        (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT),
        (unsigned)heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT),
        (unsigned)heap_caps_get_free_size(MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
}

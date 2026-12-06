/* SilicTS bounded event-driven owner wait. Project license not selected. */
#include "uvm_owner.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "freertos/semphr.h"

static StaticSemaphore_t owner_signal_storage;
static SemaphoreHandle_t owner_signal;

void uvm_owner_initialize(void) {
    /* Called once on app_main, before workers become visible. No task's
     * notification slot is borrowed from an IDF driver or native library. */
    owner_signal = xSemaphoreCreateBinaryStatic(&owner_signal_storage);
    configASSERT(owner_signal);
}

void uvm_owner_notify(void) {
    /* Coalesce wakeups, not events: the owning subsystem retains every result
     * until acknowledgement. A notification before the wait remains pending. */
    if (owner_signal) xSemaphoreGive(owner_signal);
}

void uvm_owner_wait(uint32_t milliseconds) {
    TickType_t started = xTaskGetTickCount();
    TickType_t interval = pdMS_TO_TICKS(milliseconds);
    if (interval == 0) interval = 1;
    /* Repeated notifications must not starve IDLE0 or implicitly feed a WDT. */
    vTaskDelay(1);
    TickType_t elapsed = xTaskGetTickCount() - started;
    TickType_t remaining = elapsed < interval ? interval - elapsed : 0;
    if (owner_signal) xSemaphoreTake(owner_signal, remaining);
    else if (remaining) vTaskDelay(remaining);
}

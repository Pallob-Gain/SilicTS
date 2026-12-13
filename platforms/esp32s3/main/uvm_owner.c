/* SilicTS event-driven execution-owner wait. Project license not selected. */
#include "uvm_owner_events.h"
#include <stdbool.h>
#include "esp_attr.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "freertos/semphr.h"

/* The owner runs above IDLE. Ready work or a notification flood that keeps it
 * from sleeping still yields one tick this often, so IDLE runs, frees deleted
 * tasks and resets the task watchdog. A sleep across a tick counts as rest. */
#ifndef UVM_OWNER_REST_TICKS
#define UVM_OWNER_REST_TICKS (pdMS_TO_TICKS(20) ? pdMS_TO_TICKS(20) : 1)
#endif

static StaticSemaphore_t owner_signal_storage;
static SemaphoreHandle_t owner_signal;
/* Deadlines finer than a tick: a one-shot timer gives the signal on time. */
static esp_timer_handle_t owner_timer;
static TickType_t rested;

#ifdef UVM_ASYNC_IDLE_ACK
#include "esp_freertos_hooks.h"
#include <stdatomic.h>

#if defined(CONFIG_ESP_MAIN_TASK_AFFINITY_CPU0) || defined(CONFIG_ESP_MAIN_TASK_AFFINITY_CPU1)
/* A dedicated static semaphore preserves device wakeups and task
 * notification slots. Only IDLE on the pinned owner's core can signal. */
static StaticSemaphore_t idle_storage;
static SemaphoreHandle_t idle_signal;
static atomic_bool idle_waiting;

/* Avoid displacing application instructions while the core is idle. */
static bool IRAM_ATTR acknowledge_idle(void) {
    if (!atomic_load_explicit(&idle_waiting, memory_order_acquire)) return true;
    atomic_store_explicit(&idle_waiting, false, memory_order_release);
    xSemaphoreGive(idle_signal);
    /* Giving can immediately preempt IDLE. Complete another idle pass
     * on resumption instead of sleeping with a new waiter armed. */
    return false;
}
#endif

int32_t uvm_owner_idle_ack(void) {
#if defined(CONFIG_ESP_MAIN_TASK_AFFINITY_CPU0) || defined(CONFIG_ESP_MAIN_TASK_AFFINITY_CPU1)
    if (!idle_signal) {
        idle_signal = xSemaphoreCreateBinaryStatic(&idle_storage);
        if (!idle_signal) return 0;
        if (esp_register_freertos_idle_hook_for_cpu(acknowledge_idle, xPortGetCoreID()) != ESP_OK) {
            idle_signal = NULL;
            return 0;
        }
    }
    /* A timeout can race IDLE just before the give. Neither a pending
     * signal nor a delayed give alone proves that IDLE ran this time. */
    xSemaphoreTake(idle_signal, 0);
    atomic_store_explicit(&idle_waiting, true, memory_order_release);
    const BaseType_t signaled = xSemaphoreTake(idle_signal, 1);
    const bool pending = atomic_load_explicit(&idle_waiting, memory_order_acquire);
    atomic_store_explicit(&idle_waiting, false, memory_order_release);
    /* A timeout already paid one tick. A stale signal with no idle
     * observation needs the caller's ordinary one-tick fallback. */
    return !signaled || !pending;
#else
    return 0;
#endif
}
#endif

/* An async turn can contain many ready continuations. Use the same sleep
 * history as the outer loop, so an idle timer wakeup does not immediately
 * incur another tick delay. Unsigned subtraction handles tick wraparound. */
#ifdef UVM_ASYNC_IDLE_ACK
IRAM_ATTR
#endif
int32_t uvm_owner_checkpoint_due(void) {
    const TickType_t interval = pdMS_TO_TICKS(10) ? pdMS_TO_TICKS(10) : 1;
    return (TickType_t)(xTaskGetTickCount() - rested) >= interval;
}

void uvm_owner_record_rest(void) {
    rested = xTaskGetTickCount();
}

static void owner_deadline(void *unused) {
    (void)unused;
    xSemaphoreGive(owner_signal);
}

void uvm_owner_initialize(void) {
    /* Called once on the owner, before workers or notifying interrupts. No
     * task's notification slot is borrowed from an IDF driver or library. */
    owner_signal = xSemaphoreCreateBinaryStatic(&owner_signal_storage);
    configASSERT(owner_signal);
    const esp_timer_create_args_t timer = { .callback = owner_deadline, .name = "silicts-owner" };
    /* Without it, deadlines round up to whole ticks. */
    if (esp_timer_create(&timer, &owner_timer) != ESP_OK) owner_timer = NULL;
    rested = xTaskGetTickCount();
}

void uvm_owner_notify(void) {
    /* Coalesce wakeups, not events: the owning subsystem retains every result
     * until acknowledgement. A notification before the wait remains pending. */
    if (owner_signal) xSemaphoreGive(owner_signal);
}

void IRAM_ATTR uvm_owner_notify_from_isr(BaseType_t *woken) {
    if (owner_signal) xSemaphoreGiveFromISR(owner_signal, woken);
}

static TickType_t ticks_for(uint32_t microseconds) {
    uint64_t ticks = ((uint64_t)microseconds * configTICK_RATE_HZ + 999999u) / 1000000u;
    return ticks > portMAX_DELAY - 1 ? portMAX_DELAY - 1 : (TickType_t)ticks;
}

void uvm_owner_sleep(uint32_t microseconds) {
    if (!owner_signal) {
        vTaskDelay(microseconds ? ticks_for(microseconds) : 1);
        return;
    }
    if ((TickType_t)(xTaskGetTickCount() - rested) >= UVM_OWNER_REST_TICKS) {
        vTaskDelay(1);
        rested = xTaskGetTickCount();
        return;
    }
    if (microseconds == 0) {
        /* Work is ready: whatever notified is served by this turn anyway. */
        xSemaphoreTake(owner_signal, 0);
        return;
    }
    bool timed = owner_timer && esp_timer_start_once(owner_timer, microseconds) == ESP_OK;
    /* The timer ends the sleep on time; the tick timeout is only a backstop. */
    TickType_t timeout = ticks_for(microseconds) + (timed ? 1 : 0);
    TickType_t started = xTaskGetTickCount();
    xSemaphoreTake(owner_signal, timeout);
    if (timed) esp_timer_stop(owner_timer);
    TickType_t now = xTaskGetTickCount();
    if (now != started) rested = now;
}

/* The uvm_owner.h interval wait, kept for native code built against it. */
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

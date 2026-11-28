/* uVM ESP-IDF task-watchdog handoff. Project license not yet selected. */
#include "uvm_platform.h"
#include "sdkconfig.h"
#include "esp_task_wdt.h"

/* uVM owns the global TWDT configuration in this firmware profile. Native
 * libraries may have subscribers, which we never remove, but must not change
 * the global timeout/panic policy behind this owner. They share its timeout.
 * The interrupt and boot watchdogs are separate and are never changed here. */
static esp_task_wdt_user_handle_t application_watchdog;
/* ESP-IDF 5.5's timer-group TWDT programs timeout_ms * 4 into the
 * 32-bit second-stage counter. Reject values that would wrap that stage. */
#define UVM_WATCHDOG_MAX_TIMEOUT_MS (UINT32_MAX / 4U)

static esp_task_wdt_config_t automatic_config(void) {
    esp_task_wdt_config_t config = {
        .timeout_ms = CONFIG_ESP_TASK_WDT_TIMEOUT_S * 1000U,
        .idle_core_mask = 0,
        .trigger_panic = false,
    };
#ifdef CONFIG_ESP_TASK_WDT_CHECK_IDLE_TASK_CPU0
    config.idle_core_mask |= 1U;
#endif
#ifdef CONFIG_ESP_TASK_WDT_CHECK_IDLE_TASK_CPU1
    config.idle_core_mask |= 2U;
#endif
#ifdef CONFIG_ESP_TASK_WDT_PANIC
    config.trigger_panic = true;
#endif
    return config;
}

int32_t uvm_watchdog_stop(void) {
    if (!application_watchdog) return ESP_OK;
    /* Restore automatic protection before releasing the application entry.
     * Failed cleanup keeps our handle so later shutdown can retry it. */
    esp_task_wdt_config_t config = automatic_config();
    esp_err_t error = esp_task_wdt_reconfigure(&config);
    if (error != ESP_OK) return error;
    error = esp_task_wdt_delete_user(application_watchdog);
    if (error == ESP_OK) application_watchdog = NULL;
    return error;
}

int32_t uvm_watchdog_start(uint32_t timeout_ms) {
    if (!timeout_ms || timeout_ms > UVM_WATCHDOG_MAX_TIMEOUT_MS) return ESP_ERR_INVALID_ARG;
    if (application_watchdog) return ESP_ERR_INVALID_STATE;
    /* Subscribe first: takeover never leaves an initialized TWDT without a
     * monitored entry. Reconfiguration removes only its default idle entries. */
    esp_err_t error = esp_task_wdt_add_user("uVM application", &application_watchdog);
    if (error != ESP_OK) return error;
    esp_task_wdt_config_t config = {
        .timeout_ms = timeout_ms,
        .idle_core_mask = 0,
        .trigger_panic = true,
    };
    error = esp_task_wdt_reconfigure(&config);
    if (error == ESP_OK) error = esp_task_wdt_reset_user(application_watchdog);
    if (error != ESP_OK) {
        esp_err_t cleanup = uvm_watchdog_stop();
        if (cleanup != ESP_OK) return cleanup;
    }
    return error;
}

int32_t uvm_watchdog_feed(void) {
    return application_watchdog ? esp_task_wdt_reset_user(application_watchdog) : ESP_ERR_INVALID_STATE;
}

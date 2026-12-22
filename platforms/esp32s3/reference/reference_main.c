/* SilicTS benchmark reference startup. Project license not selected.
 * The reference source is compiled with its app_main renamed. It then runs on
 * the same main task and console driver as an application image. */
#include "uvm_console.h"
#include "esp_err.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

void reference_app_main(void);

void app_main(void) {
    ESP_ERROR_CHECK(uvm_console_initialize());
    /* Let the host reopen USB after the reset that ends an upload. */
    vTaskDelay(pdMS_TO_TICKS(1500));
    reference_app_main();
    for (;;) vTaskDelay(portMAX_DELAY);
}

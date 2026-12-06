/* SilicTS selected GC9A01A native panel. Project license not selected. */
#pragma once
#include "esp_lcd_panel_io.h"
#include "esp_lcd_panel_vendor.h"
#ifdef __cplusplus
extern "C" {
#endif
esp_err_t uvm_new_panel_gc9a01(esp_lcd_panel_io_handle_t io,
    const esp_lcd_panel_dev_config_t *config, esp_lcd_panel_handle_t *out);
#ifdef __cplusplus
}
#endif

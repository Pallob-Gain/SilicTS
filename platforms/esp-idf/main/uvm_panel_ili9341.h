/* SilicTS ILI9341(V) RGB565 panel bridge. Project license not yet selected. */
#pragma once
#include "esp_lcd_panel_io.h"
#include "esp_lcd_panel_vendor.h"
esp_err_t uvm_new_panel_ili9341(esp_lcd_panel_io_handle_t io,
    const esp_lcd_panel_dev_config_t *config, esp_lcd_panel_handle_t *out);

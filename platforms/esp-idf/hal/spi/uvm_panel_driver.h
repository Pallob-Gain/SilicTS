/* SilicTS selected SPI panel factory for ESP-IDF. MIT licensed. */
#pragma once
#include "esp_lcd_panel_io.h"
#include "esp_lcd_panel_vendor.h"

#ifndef UVM_SELECTED_PANEL_FACTORY
#error "Select a panel factory before including the SPI panel interface"
#endif

#ifdef __cplusplus
extern "C" {
#endif
esp_err_t UVM_SELECTED_PANEL_FACTORY(esp_lcd_panel_io_handle_t io,
    const esp_lcd_panel_dev_config_t *config, esp_lcd_panel_handle_t *out);
#ifdef __cplusplus
}
#endif

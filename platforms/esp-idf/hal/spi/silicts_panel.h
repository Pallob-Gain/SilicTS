/* SilicTS SPI panel operations for ESP-IDF. MIT licensed.
 * The selected controller owns its state. Its first member is the native
 * panel itself, so the platform's existing callbacks need no second dispatch.
 */
#pragma once
#include "esp_lcd_panel_io.h"
#include "esp_lcd_panel_vendor.h"
#include "esp_lcd_panel_interface.h"
#include "driver/gpio.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

typedef esp_err_t silicts_panel_status_t;
typedef esp_lcd_panel_t silicts_panel_t;
typedef esp_lcd_panel_io_handle_t silicts_panel_io_t;
typedef esp_lcd_panel_dev_config_t silicts_panel_config_t;

#define SILICTS_PANEL_OK ESP_OK
#define SILICTS_PANEL_INVALID_ARG ESP_ERR_INVALID_ARG
#define SILICTS_PANEL_INVALID_STATE ESP_ERR_INVALID_STATE
#define SILICTS_PANEL_NO_MEMORY ESP_ERR_NO_MEM
#define SILICTS_PANEL_UNSUPPORTED ESP_ERR_NOT_SUPPORTED

#define silicts_panel_bits(config) ((config)->bits_per_pixel)
#define silicts_panel_reset_pin(config) ((config)->reset_gpio_num)
#define silicts_panel_reset_high(config) ((config)->flags.reset_active_high)
#define silicts_panel_rgb(config) ((config)->rgb_ele_order == LCD_RGB_ELEMENT_ORDER_RGB)
#define silicts_panel_bgr(config) ((config)->rgb_ele_order == LCD_RGB_ELEMENT_ORDER_BGR)

#define silicts_panel_valid_output GPIO_IS_VALID_OUTPUT_GPIO
static inline __attribute__((always_inline)) silicts_panel_status_t silicts_panel_prepare_reset(int pin) {
    gpio_config_t config = { .pin_bit_mask = 1ULL << pin, .mode = GPIO_MODE_OUTPUT };
    return gpio_config(&config);
}
#define SILICTS_DETAIL_PANEL_WRITE_RESET gpio_set_level
#define SILICTS_DETAIL_PANEL_DELAY_MS(ms) vTaskDelay(pdMS_TO_TICKS(ms))
#define SILICTS_DETAIL_PANEL_COMMAND esp_lcd_panel_io_tx_param
/* Pixel bytes remain borrowed through the panel IO completion callback. */
#define SILICTS_DETAIL_PANEL_PIXELS esp_lcd_panel_io_tx_color

/* Bind the controller's named callbacks in the existing device instance.
 * Controllers without gap or sleep support pass NULL for those operations. */
#define SILICTS_PANEL_OPS(prefix, gap_fn, sleep_fn) (silicts_panel_t) { \
    .del = prefix##_delete, .reset = prefix##_reset, .init = prefix##_init, \
    .draw_bitmap = prefix##_draw, .swap_xy = prefix##_swap, .mirror = prefix##_mirror, \
    .set_gap = gap_fn, .invert_color = prefix##_invert, .disp_on_off = prefix##_on, \
    .disp_sleep = sleep_fn, \
}

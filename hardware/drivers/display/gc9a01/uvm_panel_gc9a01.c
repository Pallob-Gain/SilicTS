/* SilicTS GC9A01A RGB565 native panel adapter. Project license not selected.
 *
 * Initialization values adapted from Waveshare LCD_1IN28.c V1.0 (2020-12-16),
 * by Waveshare team, commit aa5edc3f73ee4c92e4477ab19b713d61474fd2f2.
 * Copyright 2026 Waveshare. Licensed under Apache-2.0; see LICENSE.
 * Changes: packed register table, selected ESP-IDF panel/DMA transport,
 * checked rectangles, configurable orientation/color and propagated errors.
 */
#include "uvm_panel_gc9a01.h"
#include "esp_lcd_panel_interface.h"
#include "driver/gpio.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include <stdlib.h>
#include <stdint.h>

typedef struct {
    esp_lcd_panel_t base;
    esp_lcd_panel_io_handle_t io;
    int reset;
    uint8_t madctl;
    bool reset_active_high;
    bool initialized;
} gc9a01;

static esp_err_t send(gc9a01 *p, int command, const void *data, size_t length) {
    return esp_lcd_panel_io_tx_param(p->io, command, data, length);
}
static esp_err_t panel_delete(esp_lcd_panel_t *base) {
    /* The shared transport owns GPIOs, panel IO and in-flight DMA buffers. */
    free(base);
    return ESP_OK;
}
static esp_err_t panel_reset(esp_lcd_panel_t *base) {
    gc9a01 *p = (gc9a01 *)base;
    p->initialized = false;
    esp_err_t error;
    if (p->reset >= 0) {
        gpio_config_t config = { .pin_bit_mask = 1ULL << p->reset, .mode = GPIO_MODE_OUTPUT };
        error = gpio_config(&config);
        if (error != ESP_OK) return error;
        error = gpio_set_level(p->reset, !p->reset_active_high);
        if (error != ESP_OK) return error;
        vTaskDelay(pdMS_TO_TICKS(100));
        error = gpio_set_level(p->reset, p->reset_active_high);
        if (error != ESP_OK) return error;
        vTaskDelay(pdMS_TO_TICKS(100));
        error = gpio_set_level(p->reset, !p->reset_active_high);
        if (error != ESP_OK) return error;
        vTaskDelay(pdMS_TO_TICKS(120));
        return ESP_OK;
    }
    error = send(p, 0x01, NULL, 0);
    if (error == ESP_OK) vTaskDelay(pdMS_TO_TICKS(120));
    return error;
}
static esp_err_t panel_init(esp_lcd_panel_t *base) {
    gc9a01 *p = (gc9a01 *)base;
    p->initialized = false;
    /* Command, byte count, data. No per-frame allocation or parsing. */
    static const uint8_t commands[] = {
        0xEF,0,
        0xEB,1,0x14,
        0xFE,0,
        0xEF,0,
        0xEB,1,0x14,
        0x84,1,0x40,
        0x85,1,0xFF,
        0x86,1,0xFF,
        0x87,1,0xFF,
        0x88,1,0x0A,
        0x89,1,0x21,
        0x8A,1,0x00,
        0x8B,1,0x80,
        0x8C,1,0x01,
        0x8D,1,0x01,
        0x8E,1,0xFF,
        0x8F,1,0xFF,
        0xB6,2,0x00,0x20,
        0x3A,1,0x05,
        0x90,4,0x08,0x08,0x08,0x08,
        0xBD,1,0x06,
        0xBC,1,0x00,
        0xFF,3,0x60,0x01,0x04,
        0xC3,1,0x13,
        0xC4,1,0x13,
        0xC9,1,0x22,
        0xBE,1,0x11,
        0xE1,2,0x10,0x0E,
        0xDF,3,0x21,0x0C,0x02,
        0xF0,6,0x45,0x09,0x08,0x08,0x26,0x2A,
        0xF1,6,0x43,0x70,0x72,0x36,0x37,0x6F,
        0xF2,6,0x45,0x09,0x08,0x08,0x26,0x2A,
        0xF3,6,0x43,0x70,0x72,0x36,0x37,0x6F,
        0xED,2,0x1B,0x0B,
        0xAE,1,0x77,
        0xCD,1,0x63,
        0x70,9,0x07,0x07,0x04,0x0E,0x0F,0x09,0x07,0x08,0x03,
        0xE8,1,0x34,
        0x62,12,0x18,0x0D,0x71,0xED,0x70,0x70,0x18,0x0F,0x71,0xEF,0x70,0x70,
        0x63,12,0x18,0x11,0x71,0xF1,0x70,0x70,0x18,0x13,0x71,0xF3,0x70,0x70,
        0x64,7,0x28,0x29,0xF1,0x01,0xF1,0x00,0x07,
        0x66,10,0x3C,0x00,0xCD,0x67,0x45,0x45,0x10,0x00,0x00,0x00,
        0x67,10,0x00,0x3C,0x00,0x00,0x00,0x01,0x54,0x10,0x32,0x98,
        0x74,7,0x10,0x85,0x80,0x00,0x00,0x4E,0x00,
        0x98,2,0x3E,0x07,
        0x35,0,
        0x21,0,
    };
    for (size_t at = 0; at < sizeof(commands);) {
        uint8_t command = commands[at++], length = commands[at++];
        esp_err_t error = send(p, command, commands + at, length);
        if (error != ESP_OK) return error;
        at += length;
    }
    esp_err_t error = send(p, 0x36, &p->madctl, 1);
    if (error != ESP_OK) return error;
    error = send(p, 0x11, NULL, 0);
    if (error != ESP_OK) return error;
    vTaskDelay(pdMS_TO_TICKS(120));
    p->initialized = true;
    /* Display-on is separate so mount orientation is applied before first light. */
    return ESP_OK;
}
static esp_err_t panel_draw(esp_lcd_panel_t *base, int x1, int y1, int x2, int y2, const void *pixels) {
    gc9a01 *p = (gc9a01 *)base;
    if (!pixels || x1 < 0 || y1 < 0 || x2 <= x1 || y2 <= y1 || x2 > 240 || y2 > 240) return ESP_ERR_INVALID_ARG;
    if (!p->initialized) return ESP_ERR_INVALID_STATE;
    uint8_t columns[] = { x1 >> 8, x1, (x2 - 1) >> 8, x2 - 1 };
    uint8_t rows[] = { y1 >> 8, y1, (y2 - 1) >> 8, y2 - 1 };
    esp_err_t error = send(p, 0x2A, columns, sizeof(columns));
    if (error == ESP_OK) error = send(p, 0x2B, rows, sizeof(rows));
    /* Borrow pixels until the native IO completion callback, without copying. */
    if (error == ESP_OK) error = esp_lcd_panel_io_tx_color(p->io, 0x2C, pixels, (size_t)(x2 - x1) * (y2 - y1) * 2);
    return error;
}
static esp_err_t panel_swap(esp_lcd_panel_t *base, bool swap) {
    gc9a01 *p = (gc9a01 *)base;
    uint8_t next = (p->madctl & ~0x20) | (swap ? 0x20 : 0);
    esp_err_t error = send(p, 0x36, &next, 1);
    if (error == ESP_OK) p->madctl = next;
    return error;
}
static esp_err_t panel_mirror(esp_lcd_panel_t *base, bool mirror_x, bool mirror_y) {
    gc9a01 *p = (gc9a01 *)base;
    uint8_t next = (p->madctl & ~0xC0) | (mirror_x ? 0x40 : 0) | (mirror_y ? 0x80 : 0);
    esp_err_t error = send(p, 0x36, &next, 1);
    if (error == ESP_OK) p->madctl = next;
    return error;
}
static esp_err_t panel_gap(esp_lcd_panel_t *base, int x, int y) {
    (void)base;
    return x == 0 && y == 0 ? ESP_OK : ESP_ERR_NOT_SUPPORTED;
}
static esp_err_t panel_invert(esp_lcd_panel_t *base, bool invert) {
    return send((gc9a01 *)base, invert ? 0x21 : 0x20, NULL, 0);
}
static esp_err_t panel_on(esp_lcd_panel_t *base, bool on) {
    gc9a01 *p = (gc9a01 *)base;
    if (on && !p->initialized) return ESP_ERR_INVALID_STATE;
    esp_err_t error = send(p, on ? 0x29 : 0x28, NULL, 0);
    if (error == ESP_OK && on) vTaskDelay(pdMS_TO_TICKS(20));
    return error;
}
static esp_err_t panel_sleep(esp_lcd_panel_t *base, bool sleep) {
    gc9a01 *p = (gc9a01 *)base;
    if (!p->initialized) return ESP_ERR_INVALID_STATE;
    esp_err_t error = send(p, sleep ? 0x10 : 0x11, NULL, 0);
    if (error == ESP_OK) vTaskDelay(pdMS_TO_TICKS(120));
    return error;
}
esp_err_t uvm_new_panel_gc9a01(esp_lcd_panel_io_handle_t io,
    const esp_lcd_panel_dev_config_t *config, esp_lcd_panel_handle_t *out) {
    if (!out) return ESP_ERR_INVALID_ARG;
    *out = NULL;
    if (!io || !config || config->bits_per_pixel != 16 || config->reset_gpio_num < -1 ||
        (config->reset_gpio_num >= 0 && !GPIO_IS_VALID_OUTPUT_GPIO(config->reset_gpio_num))) return ESP_ERR_INVALID_ARG;
    if (config->rgb_ele_order != LCD_RGB_ELEMENT_ORDER_RGB && config->rgb_ele_order != LCD_RGB_ELEMENT_ORDER_BGR) return ESP_ERR_NOT_SUPPORTED;
    gc9a01 *p = calloc(1, sizeof(*p));
    if (!p) return ESP_ERR_NO_MEM;
    p->io = io;
    p->reset = config->reset_gpio_num;
    p->reset_active_high = config->flags.reset_active_high;
    p->madctl = config->rgb_ele_order == LCD_RGB_ELEMENT_ORDER_BGR ? 0x08 : 0;
    p->base = (esp_lcd_panel_t) {
        .del = panel_delete, .reset = panel_reset, .init = panel_init,
        .draw_bitmap = panel_draw, .swap_xy = panel_swap, .mirror = panel_mirror,
        .set_gap = panel_gap, .invert_color = panel_invert, .disp_on_off = panel_on,
        .disp_sleep = panel_sleep,
    };
    *out = &p->base;
    return ESP_OK;
}

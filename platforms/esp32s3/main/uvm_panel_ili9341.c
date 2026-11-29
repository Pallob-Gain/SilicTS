/* SilicTS ILI9341(V) ESP-IDF panel adapter. Project license not yet selected.
 *
 * The initialization register table is adapted from LVGL's ILI9341 driver
 * (based on LovyanGFX), distributed under the following MIT license:
 * Copyright (c) 2021 LVGL Kft
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 * The above copyright notice and this permission notice shall be included in
 * all copies or substantial portions of the Software.
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
 * THE SOFTWARE.
 */
#include "uvm_panel_ili9341.h"
#include "esp_lcd_panel_interface.h"
#include "driver/gpio.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include <stdlib.h>

typedef struct {
    esp_lcd_panel_t base;
    esp_lcd_panel_io_handle_t io;
    int reset;
    uint8_t madctl;
} ili9341;

static esp_err_t send(ili9341 *p, int command, const void *data, size_t length) {
    return esp_lcd_panel_io_tx_param(p->io, command, data, length);
}
static esp_err_t panel_delete(esp_lcd_panel_t *base) {
    free(base);
    return ESP_OK;
}
static esp_err_t panel_reset(esp_lcd_panel_t *base) {
    ili9341 *p = (ili9341 *)base;
    esp_err_t error;
    if (p->reset >= 0) {
        gpio_config_t config = { .pin_bit_mask = 1ULL << p->reset, .mode = GPIO_MODE_OUTPUT };
        error = gpio_config(&config);
        if (error != ESP_OK) return error;
        error = gpio_set_level(p->reset, 0);
        if (error != ESP_OK) return error;
        vTaskDelay(pdMS_TO_TICKS(10));
        error = gpio_set_level(p->reset, 1);
    } else {
        /* ES3C28P LCD reset shares CHIP_PU: never drive the MCU reset line. */
        error = send(p, 0x01, NULL, 0);
    }
    vTaskDelay(pdMS_TO_TICKS(120));
    return error;
}
static esp_err_t panel_init(esp_lcd_panel_t *base) {
    ili9341 *p = (ili9341 *)base;
    static const uint8_t commands[] = {
        0xCF,3,0x00,0xC1,0x30, 0xED,4,0x64,0x03,0x12,0x81,
        0xE8,3,0x85,0x00,0x78, 0xCB,5,0x39,0x2C,0x00,0x34,0x02,
        0xF7,1,0x20, 0xEA,2,0x00,0x00, 0xC0,1,0x23, 0xC1,1,0x10,
        0xC5,2,0x3E,0x28, 0xC7,1,0x86, 0xB1,2,0x00,0x13,
        0xB6,2,0x0A,0xA2, 0xF6,3,0x09,0x30,0x00, 0xF2,1,0x00,
        0x26,1,0x01,
        0xE0,15,0x0F,0x31,0x2B,0x0C,0x0E,0x08,0x4E,0xF1,0x37,0x07,0x10,0x03,0x0E,0x09,0x00,
        0xE1,15,0x00,0x0E,0x14,0x03,0x11,0x07,0x31,0xC1,0x48,0x08,0x0F,0x0C,0x31,0x36,0x0F,
        0x3A,1,0x55, /* 16-bit RGB565 over SPI. */
    };
    for (size_t at = 0; at < sizeof(commands);) {
        uint8_t command = commands[at++], length = commands[at++];
        esp_err_t error = send(p, command, commands + at, length);
        if (error != ESP_OK) return error;
        at += length;
    }
    esp_err_t error = send(p, 0x36, &p->madctl, 1);
    if (error == ESP_OK) error = send(p, 0x11, NULL, 0);
    vTaskDelay(pdMS_TO_TICKS(120));
    return error;
}
static esp_err_t panel_draw(esp_lcd_panel_t *base, int x1, int y1, int x2, int y2, const void *pixels) {
    ili9341 *p = (ili9341 *)base;
    int width = (p->madctl & 0x20) ? 320 : 240;
    int height = (p->madctl & 0x20) ? 240 : 320;
    if (!pixels || x1 < 0 || y1 < 0 || x2 <= x1 || y2 <= y1 || x2 > width || y2 > height) return ESP_ERR_INVALID_ARG;
    uint8_t columns[] = { x1 >> 8, x1, (x2 - 1) >> 8, x2 - 1 };
    uint8_t rows[] = { y1 >> 8, y1, (y2 - 1) >> 8, y2 - 1 };
    esp_err_t error = send(p, 0x2A, columns, sizeof(columns));
    if (error == ESP_OK) error = send(p, 0x2B, rows, sizeof(rows));
    if (error == ESP_OK) error = esp_lcd_panel_io_tx_color(p->io, 0x2C, pixels, (size_t)(x2 - x1) * (y2 - y1) * 2);
    return error;
}
static esp_err_t panel_swap(esp_lcd_panel_t *base, bool swap) {
    ili9341 *p = (ili9341 *)base;
    uint8_t next = (p->madctl & ~0x20) | (swap ? 0x20 : 0);
    esp_err_t error = send(p, 0x36, &next, 1);
    if (error == ESP_OK) p->madctl = next;
    return error;
}
static esp_err_t panel_mirror(esp_lcd_panel_t *base, bool mirror_x, bool mirror_y) {
    ili9341 *p = (ili9341 *)base;
    uint8_t next = (p->madctl & ~0xC0) | (mirror_x ? 0x40 : 0) | (mirror_y ? 0x80 : 0);
    esp_err_t error = send(p, 0x36, &next, 1);
    if (error == ESP_OK) p->madctl = next;
    return error;
}
static esp_err_t panel_invert(esp_lcd_panel_t *base, bool invert) {
    return send((ili9341 *)base, invert ? 0x21 : 0x20, NULL, 0);
}
static esp_err_t panel_on(esp_lcd_panel_t *base, bool on) {
    return send((ili9341 *)base, on ? 0x29 : 0x28, NULL, 0);
}
esp_err_t uvm_new_panel_ili9341(esp_lcd_panel_io_handle_t io,
    const esp_lcd_panel_dev_config_t *config, esp_lcd_panel_handle_t *out) {
    if (!io || !config || !out || config->bits_per_pixel != 16) return ESP_ERR_INVALID_ARG;
    *out = NULL;
    if (config->rgb_ele_order != LCD_RGB_ELEMENT_ORDER_RGB && config->rgb_ele_order != LCD_RGB_ELEMENT_ORDER_BGR) return ESP_ERR_NOT_SUPPORTED;
    ili9341 *p = calloc(1, sizeof(*p));
    if (!p) return ESP_ERR_NO_MEM;
    p->io = io;
    p->reset = config->reset_gpio_num;
    p->madctl = 0x40 | (config->rgb_ele_order == LCD_RGB_ELEMENT_ORDER_BGR ? 0x08 : 0);
    p->base = (esp_lcd_panel_t) {
        .del = panel_delete, .reset = panel_reset, .init = panel_init,
        .draw_bitmap = panel_draw, .swap_xy = panel_swap, .mirror = panel_mirror,
        .invert_color = panel_invert, .disp_on_off = panel_on,
    };
    *out = &p->base;
    return ESP_OK;
}

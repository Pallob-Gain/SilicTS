/* SilicTS GC9A01A RGB565 SPI panel. See gc9a01.h for register data.
 *
 * Initialization values adapted from Waveshare LCD_1IN28.c V1.0 (2020-12-16),
 * by Waveshare team, commit aa5edc3f73ee4c92e4477ab19b713d61474fd2f2.
 * Copyright 2026 Waveshare. Licensed under Apache-2.0; see LICENSE.
 * Changes: packed register table, platform-selected SPI transport,
 * checked rectangles, configurable orientation/color and propagated errors.
 */
#include <SilicTS.h>
#include "gc9a01.h"
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>

typedef struct {
    silicts_panel_t base;
    silicts_panel_io_t io;
    int reset;
    uint8_t madctl;
    bool reset_active_high;
    bool initialized;
} gc9a01;

static silicts_panel_status_t send(gc9a01 *p, int command, const void *data, size_t length) {
    return silicts_panel_command(p->io, command, data, length);
}
static silicts_panel_status_t panel_delete(silicts_panel_t *base) {
    /* The shared transport owns GPIOs, panel IO and in-flight DMA buffers. */
    free(base);
    return SILICTS_PANEL_OK;
}
static silicts_panel_status_t panel_reset(silicts_panel_t *base) {
    gc9a01 *p = (gc9a01 *)base;
    p->initialized = false;
    silicts_panel_status_t error;
    if (p->reset >= 0) {
        error = silicts_panel_prepare_reset(p->reset);
        if (error != SILICTS_PANEL_OK) return error;
        error = silicts_panel_write_reset(p->reset, !p->reset_active_high);
        if (error != SILICTS_PANEL_OK) return error;
        silicts_panel_delay_ms(100);
        error = silicts_panel_write_reset(p->reset, p->reset_active_high);
        if (error != SILICTS_PANEL_OK) return error;
        silicts_panel_delay_ms(100);
        error = silicts_panel_write_reset(p->reset, !p->reset_active_high);
        if (error != SILICTS_PANEL_OK) return error;
        silicts_panel_delay_ms(120);
        return SILICTS_PANEL_OK;
    }
    error = send(p, GC9A01_SWRESET, NULL, 0);
    if (error == SILICTS_PANEL_OK) silicts_panel_delay_ms(120);
    return error;
}
static silicts_panel_status_t panel_init(silicts_panel_t *base) {
    gc9a01 *p = (gc9a01 *)base;
    p->initialized = false;
    static const uint8_t commands[] = GC9A01_INIT_COMMANDS;
    for (size_t at = 0; at < sizeof(commands);) {
        uint8_t command = commands[at++], length = commands[at++];
        silicts_panel_status_t error = send(p, command, commands + at, length);
        if (error != SILICTS_PANEL_OK) return error;
        at += length;
    }
    silicts_panel_status_t error = send(p, GC9A01_MADCTL, &p->madctl, 1);
    if (error != SILICTS_PANEL_OK) return error;
    error = send(p, GC9A01_SLPOUT, NULL, 0);
    if (error != SILICTS_PANEL_OK) return error;
    silicts_panel_delay_ms(120);
    p->initialized = true;
    /* Display-on is separate so mount orientation is applied before first light. */
    return SILICTS_PANEL_OK;
}
static silicts_panel_status_t panel_draw(silicts_panel_t *base, int x1, int y1, int x2, int y2, const void *pixels) {
    gc9a01 *p = (gc9a01 *)base;
    if (!pixels || x1 < 0 || y1 < 0 || x2 <= x1 || y2 <= y1 || x2 > 240 || y2 > 240) return SILICTS_PANEL_INVALID_ARG;
    if (!p->initialized) return SILICTS_PANEL_INVALID_STATE;
    uint8_t columns[] = { x1 >> 8, x1, (x2 - 1) >> 8, x2 - 1 };
    uint8_t rows[] = { y1 >> 8, y1, (y2 - 1) >> 8, y2 - 1 };
    silicts_panel_status_t error = send(p, GC9A01_CASET, columns, sizeof(columns));
    if (error == SILICTS_PANEL_OK) error = send(p, GC9A01_PASET, rows, sizeof(rows));
    /* Borrow pixels until the native IO completion callback, without copying. */
    if (error == SILICTS_PANEL_OK) error = silicts_panel_pixels(p->io, GC9A01_RAMWR, pixels, (size_t)(x2 - x1) * (y2 - y1) * 2);
    return error;
}
static silicts_panel_status_t panel_swap(silicts_panel_t *base, bool swap) {
    gc9a01 *p = (gc9a01 *)base;
    uint8_t next = (p->madctl & ~0x20) | (swap ? 0x20 : 0);
    silicts_panel_status_t error = send(p, GC9A01_MADCTL, &next, 1);
    if (error == SILICTS_PANEL_OK) p->madctl = next;
    return error;
}
static silicts_panel_status_t panel_mirror(silicts_panel_t *base, bool mirror_x, bool mirror_y) {
    gc9a01 *p = (gc9a01 *)base;
    uint8_t next = (p->madctl & ~0xC0) | (mirror_x ? 0x40 : 0) | (mirror_y ? 0x80 : 0);
    silicts_panel_status_t error = send(p, GC9A01_MADCTL, &next, 1);
    if (error == SILICTS_PANEL_OK) p->madctl = next;
    return error;
}
static silicts_panel_status_t panel_gap(silicts_panel_t *base, int x, int y) {
    (void)base;
    return x == 0 && y == 0 ? SILICTS_PANEL_OK : SILICTS_PANEL_UNSUPPORTED;
}
static silicts_panel_status_t panel_invert(silicts_panel_t *base, bool invert) {
    return send((gc9a01 *)base, invert ? GC9A01_INVON : GC9A01_INVOFF, NULL, 0);
}
static silicts_panel_status_t panel_on(silicts_panel_t *base, bool on) {
    gc9a01 *p = (gc9a01 *)base;
    if (on && !p->initialized) return SILICTS_PANEL_INVALID_STATE;
    silicts_panel_status_t error = send(p, on ? GC9A01_DISPON : GC9A01_DISPOFF, NULL, 0);
    if (error == SILICTS_PANEL_OK && on) silicts_panel_delay_ms(20);
    return error;
}
static silicts_panel_status_t panel_sleep(silicts_panel_t *base, bool sleep) {
    gc9a01 *p = (gc9a01 *)base;
    if (!p->initialized) return SILICTS_PANEL_INVALID_STATE;
    silicts_panel_status_t error = send(p, sleep ? GC9A01_SLPIN : GC9A01_SLPOUT, NULL, 0);
    if (error == SILICTS_PANEL_OK) silicts_panel_delay_ms(120);
    return error;
}
silicts_panel_status_t uvm_new_panel_gc9a01(silicts_panel_io_t io,
    const silicts_panel_config_t *config, silicts_panel_t **out) {
    if (!out) return SILICTS_PANEL_INVALID_ARG;
    *out = NULL;
    if (!io || !config || silicts_panel_bits(config) != 16 || silicts_panel_reset_pin(config) < -1 ||
        (silicts_panel_reset_pin(config) >= 0 && !silicts_panel_valid_output(silicts_panel_reset_pin(config)))) return SILICTS_PANEL_INVALID_ARG;
    if (!silicts_panel_rgb(config) && !silicts_panel_bgr(config)) return SILICTS_PANEL_UNSUPPORTED;
    gc9a01 *p = calloc(1, sizeof(*p));
    if (!p) return SILICTS_PANEL_NO_MEMORY;
    p->io = io;
    p->reset = silicts_panel_reset_pin(config);
    p->reset_active_high = silicts_panel_reset_high(config);
    p->madctl = silicts_panel_bgr(config) ? 0x08 : 0;
    p->base = SILICTS_PANEL_OPS(panel, panel_gap, panel_sleep);
    *out = &p->base;
    return SILICTS_PANEL_OK;
}

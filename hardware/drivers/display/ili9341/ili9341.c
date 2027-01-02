/* SilicTS ILI9341(V) portable SPI panel. MIT licensed.
 * See ili9341.h for the LVGL initialization table and its license. */
#include <SilicTS.h>
#include "ili9341.h"
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>

typedef struct {
    silicts_panel_t base;
    silicts_panel_io_t io;
    int reset;
    uint8_t madctl;
} ili9341;

static silicts_panel_status_t send(ili9341 *p, int command, const void *data, size_t length) {
    return silicts_panel_command(p->io, command, data, length);
}
static silicts_panel_status_t panel_delete(silicts_panel_t *base) {
    free(base);
    return SILICTS_PANEL_OK;
}
static silicts_panel_status_t panel_reset(silicts_panel_t *base) {
    ili9341 *p = (ili9341 *)base;
    silicts_panel_status_t error;
    if (p->reset >= 0) {
        error = silicts_panel_prepare_reset(p->reset);
        if (error != SILICTS_PANEL_OK) return error;
        error = silicts_panel_write_reset(p->reset, 0);
        if (error != SILICTS_PANEL_OK) return error;
        silicts_panel_delay_ms(10);
        error = silicts_panel_write_reset(p->reset, 1);
    } else {
        /* No dedicated reset pin. Never pulse a shared board reset. */
        error = send(p, ILI9341_SWRESET, NULL, 0);
    }
    silicts_panel_delay_ms(120);
    return error;
}
static silicts_panel_status_t panel_init(silicts_panel_t *base) {
    ili9341 *p = (ili9341 *)base;
    static const uint8_t commands[] = ILI9341_INIT_COMMANDS;
    for (size_t at = 0; at < sizeof(commands);) {
        uint8_t command = commands[at++], length = commands[at++];
        silicts_panel_status_t error = send(p, command, commands + at, length);
        if (error != SILICTS_PANEL_OK) return error;
        at += length;
    }
    silicts_panel_status_t error = send(p, ILI9341_MADCTL, &p->madctl, 1);
    if (error == SILICTS_PANEL_OK) error = send(p, ILI9341_SLPOUT, NULL, 0);
    silicts_panel_delay_ms(120);
    return error;
}
static silicts_panel_status_t panel_draw(silicts_panel_t *base, int x1, int y1, int x2, int y2, const void *pixels) {
    ili9341 *p = (ili9341 *)base;
    int width = (p->madctl & 0x20) ? 320 : 240;
    int height = (p->madctl & 0x20) ? 240 : 320;
    if (!pixels || x1 < 0 || y1 < 0 || x2 <= x1 || y2 <= y1 || x2 > width || y2 > height) return SILICTS_PANEL_INVALID_ARG;
    uint8_t columns[] = { x1 >> 8, x1, (x2 - 1) >> 8, x2 - 1 };
    uint8_t rows[] = { y1 >> 8, y1, (y2 - 1) >> 8, y2 - 1 };
    silicts_panel_status_t error = send(p, ILI9341_CASET, columns, sizeof(columns));
    if (error == SILICTS_PANEL_OK) error = send(p, ILI9341_PASET, rows, sizeof(rows));
    if (error == SILICTS_PANEL_OK) error = silicts_panel_pixels(p->io, ILI9341_RAMWR, pixels, (size_t)(x2 - x1) * (y2 - y1) * 2);
    return error;
}
static silicts_panel_status_t panel_swap(silicts_panel_t *base, bool swap) {
    ili9341 *p = (ili9341 *)base;
    uint8_t next = (p->madctl & ~0x20) | (swap ? 0x20 : 0);
    silicts_panel_status_t error = send(p, ILI9341_MADCTL, &next, 1);
    if (error == SILICTS_PANEL_OK) p->madctl = next;
    return error;
}
static silicts_panel_status_t panel_mirror(silicts_panel_t *base, bool mirror_x, bool mirror_y) {
    ili9341 *p = (ili9341 *)base;
    uint8_t next = (p->madctl & ~0xC0) | (mirror_x ? 0x40 : 0) | (mirror_y ? 0x80 : 0);
    silicts_panel_status_t error = send(p, ILI9341_MADCTL, &next, 1);
    if (error == SILICTS_PANEL_OK) p->madctl = next;
    return error;
}
static silicts_panel_status_t panel_invert(silicts_panel_t *base, bool invert) {
    return send((ili9341 *)base, invert ? ILI9341_INVON : ILI9341_INVOFF, NULL, 0);
}
static silicts_panel_status_t panel_on(silicts_panel_t *base, bool on) {
    return send((ili9341 *)base, on ? ILI9341_DISPON : ILI9341_DISPOFF, NULL, 0);
}
silicts_panel_status_t uvm_new_panel_ili9341(silicts_panel_io_t io,
    const silicts_panel_config_t *config, silicts_panel_t **out) {
    if (!io || !config || !out || silicts_panel_bits(config) != 16) return SILICTS_PANEL_INVALID_ARG;
    *out = NULL;
    if (!silicts_panel_rgb(config) && !silicts_panel_bgr(config)) return SILICTS_PANEL_UNSUPPORTED;
    ili9341 *p = calloc(1, sizeof(*p));
    if (!p) return SILICTS_PANEL_NO_MEMORY;
    p->io = io;
    p->reset = silicts_panel_reset_pin(config);
    p->madctl = 0x40 | (silicts_panel_bgr(config) ? 0x08 : 0);
    p->base = SILICTS_PANEL_OPS(panel, NULL, NULL);
    *out = &p->base;
    return SILICTS_PANEL_OK;
}

/* uVM portable LVGL bridge. Project license not yet selected. */
#ifndef UVM_LVGL_H
#define UVM_LVGL_H
#include <stddef.h>
#include <stdint.h>
#include "uvm_canvas2d.h"
#ifdef __cplusplus
extern "C" {
#endif
typedef struct uvm_lvgl uvm_lvgl;
/* Immutable validated font bytes borrowed until destroy. */
typedef struct { const uint8_t *data; size_t length; } uvm_lvgl_font_data;
/* Inclusive coordinates; packed pixels, row-major. format: 0=BGRA8888, 1=RGB565 native endian.
 * The callback must consume/copy pixels synchronously. LVGL owns this partial buffer. */
typedef void (*uvm_lvgl_flush_fn)(void *, int32_t, int32_t, int32_t, int32_t, const uint8_t *, size_t);
typedef uint32_t (*uvm_lvgl_tick_fn)(void);
/* Borrowed only for upsert; LVGL copies strings and chart samples. */
typedef struct {
    uint32_t enabled, interactive, native_input;
    const char *string_value, *placeholder, *options, *label;
    int32_t max_length, password, keyboard, minimum, maximum, selected, variant, direction;
    uint32_t series_count, point_count;
    const int32_t *points;
    const uint32_t *series_colors;
} uvm_lvgl_control;
typedef struct {
    uint32_t id; int32_t parent; uint32_t kind;
    int32_t x, y, width, height;
    uint32_t hidden, foreground, background, border;
    int32_t font_size; uint32_t font_face, font_fallback;
    int32_t align, padding, radius, border_width;
    int32_t value, fit, image_width, image_height;
    /* image_format: 0 = straight-alpha BGRA8888, 1 = RGB565, 2 = RGB565A8 (the
     * RGB565 plane, then one alpha byte per pixel), both native endian. */
    uint32_t image_format;
    const char *text; const uint8_t *pixels;
    const uvm_lvgl_control *control;
} uvm_lvgl_widget;
uvm_lvgl *uvm_lvgl_create(uint32_t width, uint32_t height, uint32_t format,
    uvm_lvgl_flush_fn flush, void *user, const uvm_lvgl_font_data *fonts, size_t font_count, uvm_lvgl_tick_fn tick);
void uvm_lvgl_destroy(uvm_lvgl *);
void uvm_lvgl_set_flush(uvm_lvgl *, uvm_lvgl_flush_fn, void *);
void uvm_lvgl_clear(uvm_lvgl *);
void uvm_lvgl_clear_images(uvm_lvgl *);
int uvm_lvgl_begin(uvm_lvgl *, uint32_t count);
int uvm_lvgl_ensure_font(uvm_lvgl *, int32_t size, uint32_t face, uint32_t fallback);
int uvm_lvgl_measure(uvm_lvgl *, const char *, int32_t size, uint32_t face, uint32_t fallback, int32_t *width, int32_t *height);
int uvm_lvgl_transfer_canvases(uvm_lvgl *, uvm_lvgl *);
/* draw=0 is for a hidden canvas: state and path commands apply, pixels stay. */
int uvm_lvgl_canvas_apply(uvm_lvgl *, uint32_t, uint64_t, const uvm_canvas_command *, size_t, int draw);
uint64_t uvm_lvgl_canvas_sequence(uvm_lvgl *, uint32_t);
int uvm_lvgl_upsert(uvm_lvgl *, const uvm_lvgl_widget *);
/* Update a retained image source without changing layout/style. NULL detaches. */
int uvm_lvgl_set_image(uvm_lvgl *, uint32_t id, uint32_t width, uint32_t height, uint32_t format, const uint8_t *pixels);
/* Retain borrowed immutable RGB565 pixels until replacement or context destruction. */
int uvm_lvgl_set_video(uvm_lvgl *, uint32_t, uint32_t, uint32_t, const uint8_t *);
void uvm_lvgl_pointer(uvm_lvgl *, int32_t x, int32_t y, int32_t pressed);
void uvm_lvgl_cancel_pointer(uvm_lvgl *);
/* Event kinds: 1 click, 2 slider, 3 boolean, 4 number, 5 UTF-8 string. */
int uvm_lvgl_poll_event(uvm_lvgl *, uint32_t *id, uint32_t *kind, int32_t *number, char *text, size_t capacity, size_t *length);
int uvm_lvgl_rect(uvm_lvgl *, uint32_t id, int32_t *x, int32_t *y, int32_t *width, int32_t *height);
int uvm_lvgl_keyboard_rect(uvm_lvgl *, int32_t *x, int32_t *y, int32_t *width, int32_t *height);
void uvm_lvgl_render(uvm_lvgl *);
/* Advance native timers before resolving visible assets. Never flushes pixels. */
uint32_t uvm_lvgl_prepare(uvm_lvgl *);
/* Apply pending scene layout without advancing timers. */
void uvm_lvgl_update_layout(uvm_lvgl *);
int uvm_lvgl_needs_redraw(uvm_lvgl *);
/* Flush only pending invalid areas. Does not run timers or force a full frame. */
void uvm_lvgl_present(uvm_lvgl *);
#ifdef __cplusplus
}
#endif
#endif

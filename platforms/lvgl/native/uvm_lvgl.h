/* uVM portable LVGL bridge. Project license not yet selected. */
#ifndef UVM_LVGL_H
#define UVM_LVGL_H
#include <stddef.h>
#include <stdint.h>
#ifdef __cplusplus
extern "C" {
#endif
typedef struct uvm_lvgl uvm_lvgl;
/* Inclusive coordinates; packed pixels, row-major. format: 0=BGRA8888, 1=RGB565 native endian.
 * The callback must consume/copy pixels synchronously. LVGL owns this partial buffer. */
typedef void (*uvm_lvgl_flush_fn)(void *, int32_t, int32_t, int32_t, int32_t, const uint8_t *, size_t);
typedef struct {
    uint32_t id; int32_t parent; uint32_t kind;
    int32_t x, y, width, height;
    uint32_t hidden, foreground, background, border;
    int32_t font_size, bold, align, padding, radius, border_width;
    int32_t value, fit, image_width, image_height;
    const char *text; const uint8_t *pixels;
} uvm_lvgl_widget;
uvm_lvgl *uvm_lvgl_create(uint32_t width, uint32_t height, uint32_t format,
    uvm_lvgl_flush_fn flush, void *user, const uint8_t *regular, size_t regular_size,
    const uint8_t *bold, size_t bold_size);
void uvm_lvgl_destroy(uvm_lvgl *);
void uvm_lvgl_set_flush(uvm_lvgl *, uvm_lvgl_flush_fn, void *);
void uvm_lvgl_clear(uvm_lvgl *);
void uvm_lvgl_clear_images(uvm_lvgl *);
int uvm_lvgl_begin(uvm_lvgl *, uint32_t count);
int uvm_lvgl_measure(uvm_lvgl *, const char *, int32_t size, int32_t bold, int32_t *width, int32_t *height);
int uvm_lvgl_upsert(uvm_lvgl *, const uvm_lvgl_widget *);
void uvm_lvgl_render(uvm_lvgl *);
#ifdef __cplusplus
}
#endif
#endif

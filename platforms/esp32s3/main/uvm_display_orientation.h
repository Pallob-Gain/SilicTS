/* SilicTS TFT orientation in native portrait coordinates. No license selected. */
#pragma once
#include <stdbool.h>
#include <stdint.h>

static inline bool uvm_rotation_valid(uint32_t rotation) {
    return rotation == 0 || rotation == 90 || rotation == 180 || rotation == 270;
}

/* Native mounting mirrors precede rotation. MX/MY remain native-axis bits even
 * when MV exchanges the address axes. ILI9341's conventional portrait origin
 * has MX set; ST7789's conventional origin does not. Color order is separate. */
static inline uint8_t uvm_orientation_madctl(uint32_t rotation, uint32_t mirrors, bool portrait_mx) {
    uint8_t bits = rotation == 90 ? 0x60 : rotation == 180 ? 0xC0 : rotation == 270 ? 0xA0 : 0;
    return bits ^ (portrait_mx ? 0x40 : 0) ^ ((mirrors & 1) ? 0x40 : 0) ^ ((mirrors & 2) ? 0x80 : 0);
}

/* Convert a native point into logical UI coordinates using inverse rotation.
 * Mirrors describe the input coordinate frame. LCD address-order correction
 * is not FT6336G sensor calibration: the touch adapter passes zero mirrors.
 * No framebuffer rotation or application callback is needed. */
static inline bool uvm_orientation_point(uint32_t rotation, uint32_t mirrors,
    uint32_t native_width, uint32_t native_height, uint32_t px, uint32_t py,
    uint32_t *x, uint32_t *y) {
    if (!uvm_rotation_valid(rotation) || mirrors > 3 || !x || !y ||
        px >= native_width || py >= native_height) return false;
    if (mirrors & 1) px = native_width - 1 - px;
    if (mirrors & 2) py = native_height - 1 - py;
    switch (rotation) {
        case 90: *x = py; *y = native_width - 1 - px; break;
        case 180: *x = native_width - 1 - px; *y = native_height - 1 - py; break;
        case 270: *x = native_height - 1 - py; *y = px; break;
        default: *x = px; *y = py; break;
    }
    return true;
}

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
 * is not FT6336G sensor calibration: each uses its own mirror settings.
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

/* Touch mounting is independent of LCD address order. A swapped sensor frame
 * has raw extents native_height x native_width. Normalize it to native portrait
 * first, apply native-axis mirrors, then apply the shared display rotation.
 * flags: bit 0 mirrorX, bit 1 mirrorY, bit 2 swapXY. */
static inline bool uvm_touch_orientation_point(uint32_t rotation, uint32_t flags,
    uint32_t native_width, uint32_t native_height, uint32_t px, uint32_t py,
    uint32_t *x, uint32_t *y) {
    if (flags > 7 || !native_width || !native_height) return false;
    uint32_t raw_width = (flags & 4) ? native_height : native_width;
    uint32_t raw_height = (flags & 4) ? native_width : native_height;
    if (px >= raw_width || py >= raw_height) return false;
    if (flags & 4) { uint32_t temporary = px; px = py; py = temporary; }
    return uvm_orientation_point(rotation, flags & 3, native_width, native_height, px, py, x, y);
}

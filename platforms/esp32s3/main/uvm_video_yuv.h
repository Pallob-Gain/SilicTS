/* SilicTS I420 conversion for packed and padded planes. Project license not selected. */
#pragma once
#include <stdint.h>
#include <string.h>

static inline unsigned clip(int value) {
    return value < 0 ? 0 : value > 255 ? 255 : (unsigned)value;
}

/* Limited-range BT.601, with fixed point nearest-neighbour scaling. */
static void uvm_blit_i420(const uint8_t *src, const uint8_t *u, const uint8_t *v,
                 unsigned y_stride, unsigned uv_stride, unsigned w, unsigned h,
                 uint16_t *pixels, unsigned width, unsigned height) {
    unsigned dw = width, dh = height;
    if (w * height > h * width) dh = (h * width + w / 2) / w;
    else dw = (w * height + h / 2) / h;
    if (!dw) dw = 1;
    if (!dh) dh = 1;
    if (dw != width || dh != height) memset(pixels, 0, width * height * sizeof(*pixels));
    unsigned dx = (w << 16) / dw, dy = (h << 16) / dh;
    pixels += (height - dh) / 2 * width + (width - dw) / 2;
    for (unsigned row = 0, y = dy / 2; row < dh; ++row, y += dy, pixels += width) {
        unsigned sy = y >> 16;
        const uint8_t *luma = src + sy * y_stride;
        unsigned uv = (sy / 2) * uv_stride;
        for (unsigned col = 0, x = dx / 2; col < dw; ++col, x += dx) {
            unsigned sx = x >> 16, c = uv + sx / 2;
            int l = 298 * (luma[sx] - 16) + 128, d = u[c] - 128, e = v[c] - 128;
            unsigned r = clip((l + 409 * e) >> 8);
            unsigned g = clip((l - 100 * d - 208 * e) >> 8);
            unsigned b = clip((l + 516 * d) >> 8);
            pixels[col] = (uint16_t)(((r & 248) << 8) | ((g & 252) << 3) | (b >> 3));
        }
    }
}

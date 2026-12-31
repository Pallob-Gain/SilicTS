/* SilicTS I420 conversion for packed and padded planes. Project license not selected. */
#pragma once
#include <stdint.h>
#include <string.h>

static inline unsigned clip(int value) {
    return value < 0 ? 0 : value > 255 ? 255 : (unsigned)value;
}

/* Xtensa -Os otherwise emits one call per pixel. */
static inline __attribute__((always_inline)) uint16_t uvm_rgb565(uint8_t y, int red, int green, int blue) {
    int luma = 298 * (y - 16) + 128;
    unsigned r = clip((luma + red) >> 8);
    unsigned g = clip((luma + green) >> 8);
    unsigned b = clip((luma + blue) >> 8);
    return (uint16_t)(((r & 248) << 8) | ((g & 252) << 3) | (b >> 3));
}

/* Limited-range BT.601, with fixed point nearest-neighbour scaling. */
static void uvm_blit_i420(const uint8_t *src, const uint8_t *u, const uint8_t *v,
                 unsigned y_stride, unsigned uv_stride, unsigned w, unsigned h,
                 uint16_t *pixels, unsigned width, unsigned height) {
    /* At native resolution each I420 chroma pair colors a 2x2 pixel block.
     * Decoder planes may have padding even when the picture fits exactly. */
    if (w == width && h == height && ((w | h) & 1) == 0) {
        for (unsigned row = 0; row < h; row += 2) {
            const uint8_t *top = src + row * y_stride;
            const uint8_t *bottom = top + y_stride;
            unsigned uv = (row / 2) * uv_stride;
            uint16_t *out = pixels + row * width;
            for (unsigned x = 0; x < w; x += 2, ++uv) {
                int d = u[uv] - 128, e = v[uv] - 128;
                int red = 409 * e, green = -100 * d - 208 * e, blue = 516 * d;
                out[x] = uvm_rgb565(top[x], red, green, blue);
                out[x + 1] = uvm_rgb565(top[x + 1], red, green, blue);
                out[width + x] = uvm_rgb565(bottom[x], red, green, blue);
                out[width + x + 1] = uvm_rgb565(bottom[x + 1], red, green, blue);
            }
        }
        return;
    }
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
            int d = u[c] - 128, e = v[c] - 128;
            pixels[col] = uvm_rgb565(luma[sx], 409 * e, -100 * d - 208 * e, 516 * d);
        }
    }
}

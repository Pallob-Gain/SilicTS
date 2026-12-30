/* SilicTS ESP32-S3 single-stream software H.264 decoder.
 * The video worker owns the decoder and converts its borrowed I420 output
 * directly into the next leased RGB565 slot. Project license not selected. */
#include "uvm_h264.h"
#include "esp_h264_dec_sw.h"
#include <string.h>

static esp_h264_dec_handle_t decoder;

void uvm_h264_close(void) {
    if (!decoder) return;
    esp_h264_dec_close(decoder);
    esp_h264_dec_del(decoder);
    decoder = NULL;
}

static inline unsigned clip(int value) {
    return value < 0 ? 0 : value > 255 ? 255 : (unsigned)value;
}

/* Limited-range BT.601, with fixed point nearest-neighbour scaling. */
static void blit(const uint8_t *src, unsigned w, unsigned h,
                 uint16_t *pixels, unsigned width, unsigned height) {
    unsigned dw = width, dh = height;
    if (w * height > h * width) dh = (h * width + w / 2) / w;
    else dw = (w * height + h / 2) / h;
    if (!dw) dw = 1;
    if (!dh) dh = 1;
    if (dw != width || dh != height) memset(pixels, 0, width * height * sizeof(*pixels));
    const uint8_t *u = src + w*h, *v = u + w*h/4;
    unsigned dx = (w << 16) / dw, dy = (h << 16) / dh;
    pixels += (height - dh) / 2 * width + (width - dw) / 2;
    for (unsigned row = 0, y = dy / 2; row < dh; ++row, y += dy, pixels += width) {
        unsigned sy = y >> 16;
        const uint8_t *luma = src + sy * w;
        unsigned uv = (sy / 2) * (w / 2);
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

static const char *decode(uint8_t *data, size_t length, uint16_t *pixels, unsigned width, unsigned height) {
    if (!data || length < 5 || length > 61440 || !pixels || !width || !height ||
        width > 640 || height > 480 || width * height > 153600 ||
        data[0] || data[1] || (data[2] != 1 && (data[2] || data[3] != 1)))
        return "EINVAL: invalid H.264 Annex B input or surface";
    if (!decoder) {
        esp_h264_dec_cfg_sw_t cfg = { .pic_type = ESP_H264_RAW_FMT_I420 };
        if (esp_h264_dec_sw_new(&cfg, &decoder) != ESP_H264_ERR_OK || !decoder)
            return "ENOMEM: H.264 decoder allocation failed";
        if (esp_h264_dec_open(decoder) != ESP_H264_ERR_OK) return "EIO: cannot start H.264 decoder";
    }
    esp_h264_dec_in_frame_t in = {0};
    in.raw_data.buffer = data;
    in.raw_data.len = (uint32_t)length;
    unsigned pictures = 0;
    while (in.raw_data.len) {
        esp_h264_dec_out_frame_t out = {0};
        in.consume = 0;
        if (esp_h264_dec_process(decoder, &in, &out) != ESP_H264_ERR_OK ||
            !in.consume || in.consume > in.raw_data.len)
            return "EIO: invalid or unsupported H.264 access unit";
        in.raw_data.buffer += in.consume;
        in.raw_data.len -= in.consume;
        if (!out.out_size) continue; /* SPS, PPS or other non-picture NAL */
        esp_h264_dec_param_sw_handle_t param = NULL;
        esp_h264_resolution_t res = {0};
        if (++pictures != 1 || !out.outbuf ||
            esp_h264_dec_sw_get_param_hd(decoder, &param) != ESP_H264_ERR_OK || !param ||
            esp_h264_dec_get_resolution(param, &res) != ESP_H264_ERR_OK)
            return "EIO: expected one H.264 picture";
        unsigned w = res.width, h = res.height;
        if (!w || !h || (w | h) & 1 || w > 640 || h > 480 || out.out_size != w*h*3/2)
            return "EINVAL: expected I420 video up to 640x480";
        blit(out.outbuf, w, h, pixels, width, height);
    }
    return pictures ? NULL : "EIO: H.264 access unit did not produce a picture";
}

const char *uvm_h264_decode(uint8_t *data, size_t length, uint16_t *pixels, unsigned width, unsigned height) {
    const char *error = decode(data, length, pixels, width, height);
    if (error) uvm_h264_close();
    return error;
}

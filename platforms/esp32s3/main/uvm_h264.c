/* SilicTS ESP32-S3 single-stream software H.264 decoder.
 * The video worker owns the decoder and converts its borrowed I420 output
 * directly into the next leased RGB565 slot. Project license not selected. */
#include "uvm_h264.h"
#include <stdbool.h>
#include "esp_h264_dec_sw.h"
#include "uvm_video_yuv.h"

static esp_h264_dec_handle_t decoder;

void uvm_h264_close(void) {
    if (!decoder) return;
    esp_h264_dec_close(decoder);
    esp_h264_dec_del(decoder);
    decoder = NULL;
}

static const char *decode(uint8_t *data, size_t length, uint16_t *pixels, unsigned width, unsigned height, bool advance) {
    if (!data || length < 5 || length > 262144 || (!advance && !pixels) || !width || !height ||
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
        // The compact backend only accepts Constrained Baseline. Check the
        // SPS in the native adapter so other sinks can use Main and High.
        const uint8_t *nal = in.raw_data.buffer;
        unsigned start = in.raw_data.len >= 4 && nal[2] == 1 ? 3 : 4;
        if (in.raw_data.len > start && (nal[start] & 31) == 7 &&
            (in.raw_data.len < start + 4 || nal[start + 1] != 66 || !(nal[start + 2] & 64)))
            return "ENOTSUP: H.264 profile requires --h264-decoder openh264 or conversion";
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
        if (!advance)
            uvm_blit_i420(out.outbuf, out.outbuf + w*h, out.outbuf + w*h + w*h/4,
                          w, w/2, w, h, pixels, width, height);
    }
    return pictures ? NULL : "EIO: H.264 access unit did not produce a picture";
}

const char *uvm_h264_decode(uint8_t *data, size_t length, uint16_t *pixels, unsigned width, unsigned height) {
    const char *error = decode(data, length, pixels, width, height, false);
    if (error) uvm_h264_close();
    return error;
}

const char *uvm_h264_advance(uint8_t *data, size_t length, unsigned width, unsigned height) {
    const char *error = decode(data, length, NULL, width, height, true);
    if (error) uvm_h264_close();
    return error;
}

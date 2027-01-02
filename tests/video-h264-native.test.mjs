// SilicTS H.264 native wrapper. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { findClang } from '../tools/aot.mjs';

const root = resolve(import.meta.dirname, '..');

// Mirror only the decoder calls used on the board. Desktop tests need no
// ESP-IDF installation or Xtensa binary to exercise the real wrapper.
const header = String.raw`
#pragma once
#include <stdint.h>
#include <stdbool.h>
typedef void *esp_h264_dec_handle_t;
typedef void *esp_h264_dec_param_handle_t;
typedef esp_h264_dec_param_handle_t esp_h264_dec_param_sw_handle_t;
typedef int esp_h264_err_t;
enum { ESP_H264_ERR_OK = 0, ESP_H264_ERR_FAIL = -1, ESP_H264_RAW_FMT_I420 = 1 };
typedef struct { int pic_type; } esp_h264_dec_cfg_sw_t;
typedef struct { uint16_t width, height; } esp_h264_resolution_t;
typedef struct { uint8_t *buffer; uint32_t len; } esp_h264_pkt_t;
typedef struct { esp_h264_pkt_t raw_data; uint32_t consume, dts, pts; } esp_h264_dec_in_frame_t;
typedef struct { int frame_type; uint8_t *outbuf; uint32_t out_size, dts, pts; } esp_h264_dec_out_frame_t;
esp_h264_err_t esp_h264_dec_sw_new(const esp_h264_dec_cfg_sw_t *, esp_h264_dec_handle_t *);
esp_h264_err_t esp_h264_dec_open(esp_h264_dec_handle_t);
esp_h264_err_t esp_h264_dec_sw_get_param_hd(esp_h264_dec_handle_t, esp_h264_dec_param_sw_handle_t *);
esp_h264_err_t esp_h264_dec_get_resolution(esp_h264_dec_param_handle_t, esp_h264_resolution_t *);
esp_h264_err_t esp_h264_dec_process(esp_h264_dec_handle_t, esp_h264_dec_in_frame_t *, esp_h264_dec_out_frame_t *);
esp_h264_err_t esp_h264_dec_close(esp_h264_dec_handle_t);
esp_h264_err_t esp_h264_dec_del(esp_h264_dec_handle_t);
`;

const harness = String.raw`
#include <assert.h>
#include <string.h>
#include "uvm_h264.c"

enum { W = 320, H = 192, SCREEN_H = 240, TOP = (SCREEN_H - H) / 2 };
static uint8_t i420[W * H * 3 / 2];
static uint16_t screen[W * SCREEN_H];
static int creates, opens, closes, deletes, calls, pictures;
static enum { OK, NO_MEMORY, STALL, OVERRUN, BAD_SIZE, SHORT_OUTPUT, NO_PICTURE, FAIL_PROCESS } fault;
static int decoder_id;

int esp_h264_dec_sw_new(const esp_h264_dec_cfg_sw_t *cfg, void **out) {
    assert(cfg->pic_type == ESP_H264_RAW_FMT_I420 && creates == deletes);
    if (fault == NO_MEMORY) { *out = NULL; return 0; }
    creates++;
    *out = &decoder_id;
    return 0;
}
int esp_h264_dec_open(void *d) { assert(d == &decoder_id && opens == closes); opens++; return 0; }
int esp_h264_dec_close(void *d) { assert(d == &decoder_id && opens == closes+1); closes++; return 0; }
int esp_h264_dec_del(void *d) { assert(d == &decoder_id && creates == deletes+1); deletes++; return 0; }
int esp_h264_dec_sw_get_param_hd(void *d, void **out) { *out = d; return 0; }
int esp_h264_dec_get_resolution(void *d, esp_h264_resolution_t *res) {
    assert(d == &decoder_id);
    res->width = fault == BAD_SIZE ? 0 : W;
    res->height = H;
    return 0;
}
int esp_h264_dec_process(void *d, esp_h264_dec_in_frame_t *in, esp_h264_dec_out_frame_t *out) {
    assert(d == &decoder_id && creates == deletes+1);
    const uint8_t *p = in->raw_data.buffer;
    uint32_t n = in->raw_data.len;
    assert(++calls < 80 && n >= 5);
    assert(!p[0] && !p[1] && !p[2] && p[3] == 1);
    out->out_size = 0;
    if (fault == FAIL_PROCESS) return ESP_H264_ERR_FAIL;
    if (fault == STALL) { in->consume = 0; return 0; }
    if (fault == OVERRUN) { in->consume = n + 1; return 0; }
    // Consume SPS and PPS separately. The wrapper has to advance the input
    // pointer as well as the remaining length before asking for the picture.
    if (p[4] == 0x67) { assert(n == 29); in->consume = 12; return 0; }
    if (p[4] == 0x68) { assert(n == 17); in->consume = 8; return 0; }
    assert(n == 9 && (p[4] == 0x65 || p[4] == 0x41));
    in->consume = n;
    if (fault == NO_PICTURE) return 0;
    memset(i420, 128, sizeof i420);
    memset(i420, p[4] == 0x65 ? 235 : 16, W * H);
    out->outbuf = i420;
    out->out_size = sizeof i420 - (fault == SHORT_OUTPUT);
    pictures++;
    return 0;
}

// Constrained baseline SPS, PPS and a dummy IDR. Only the vendor decoder
// is mocked. The wrapper performs the actual YUV conversion and placement.
static uint8_t first[] = {
    0,0,0,1,0x67,0x42,0xc0,0x15,0xda,0x05,0x06,0x64,
    0,0,0,1,0x68,0xce,0x3c,0x80,
    0,0,0,1,0x65,0x88,0x84,0x01,0x80,
};
static uint8_t predicted[] = {0,0,0,1,0x41,0x9a,0x20,0x02,0x80};

// Compare against the per-pixel BT.601 conversion, including saturated
// channels and negative intermediates. Strides are independent in OpenH264.
static unsigned channel(int value) {
    return value <= 0 ? 0 : value >= 255 * 256 ? 255 : (unsigned)value / 256;
}
static void check_native_size(unsigned ys, unsigned cs) {
    static uint8_t y[(W + 7) * SCREEN_H], u[(W / 2 + 5) * (SCREEN_H / 2)], v[sizeof u];
    for (unsigned i = 0; i < sizeof y; ++i) y[i] = (uint8_t)(73 * i + i / W);
    for (unsigned i = 0; i < sizeof u; ++i) {
        u[i] = (uint8_t)(37 * i + 19);
        v[i] = (uint8_t)(i / 3 + 127);
    }
    uvm_blit_i420(y, u, v, ys, cs, W, SCREEN_H, screen, W, SCREEN_H);
    for (unsigned row = 0; row < SCREEN_H; ++row) {
        for (unsigned col = 0; col < W; ++col) {
            unsigned c = (row / 2) * cs + col / 2;
            int l = 298 * (y[row * ys + col] - 16) + 128, d = u[c] - 128, e = v[c] - 128;
            unsigned r = channel(l + 409 * e), g = channel(l - 100 * d - 208 * e), b = channel(l + 516 * d);
            assert(screen[row * W + col] == ((r / 8 << 11) | (g / 4 << 5) | (b / 8)));
        }
    }
}

int main(void) {
    check_native_size(W, W / 2);
    check_native_size(W + 7, W / 2 + 5);
    assert(uvm_h264_decode(first, sizeof first, screen, 0, SCREEN_H));
    assert(uvm_h264_decode(first, 262145, screen, W, SCREEN_H));
    assert(uvm_h264_decode(first + 3, sizeof first - 3, screen, W, SCREEN_H));
    assert(uvm_h264_decode(first, sizeof first, NULL, W, SCREEN_H));
    assert(uvm_h264_advance(NULL, 0, W, SCREEN_H));
    assert(creates == 0);
    fault = NO_MEMORY;
    assert(uvm_h264_decode(first, sizeof first, screen, W, SCREEN_H));
    assert(opens == 0 && deletes == 0);
    fault = OK;
    memset(screen, 0xaa, sizeof screen);
    assert(!uvm_h264_decode(first, sizeof first, screen, W, SCREEN_H));
    assert(calls == 3 && pictures == 1 && opens == 1);
    for (int y = 0; y < SCREEN_H; ++y) {
        const uint16_t expected = y < TOP || y >= TOP + H ? 0 : 0xffff;
        assert(screen[y * W] == expected && screen[(y + 1) * W - 1] == expected);
    }
    assert(!uvm_h264_advance(predicted, sizeof predicted, W, SCREEN_H));
    assert(pictures == 2 && screen[(TOP + 1) * W + 8] == 0xffff);
    assert(!uvm_h264_decode(predicted, sizeof predicted, screen, W, SCREEN_H));
    assert(pictures == 3 && creates == 1 && opens == 1 && closes == 0);
    assert(!screen[(TOP + 1) * W + 8]);
    uvm_h264_close();
    uvm_h264_close();
    assert(closes == 1 && deletes == 1);
    first[5] = 100;
    assert(strstr(uvm_h264_decode(first, sizeof first, screen, W, SCREEN_H), "openh264"));
    assert(creates == deletes && opens == closes);
    first[5] = 66;

    for (int error = STALL; error <= FAIL_PROCESS; error++) {
        fault = OK;
        assert(!uvm_h264_decode(first, sizeof first, screen, W, SCREEN_H));
        fault = error;
        assert(uvm_h264_decode(predicted, sizeof predicted, screen, W, SCREEN_H));
        assert(creates == deletes && opens == closes);
        fault = OK;
        assert(!uvm_h264_decode(first, sizeof first, screen, W, SCREEN_H));
        fault = error;
        assert(uvm_h264_advance(predicted, sizeof predicted, W, SCREEN_H));
        assert(creates == deletes && opens == closes);
    }
    return 0;
}
`;

test('H.264 wrapper consumes separate NALs, converts packed and padded I420, letterboxes and retires failed streams', () => {
	const out = join(root, 'out');
	mkdirSync(out, {recursive: true});
	const dir = mkdtempSync(join(out, 'h264-native-'));
	try {
		writeFileSync(join(dir, 'esp_h264_dec_sw.h'), header);
		writeFileSync(join(dir, 'test.c'), harness);
		const exe = join(dir, process.platform === 'win32' ? 'test.exe' : 'test');
		const opts = { encoding: 'utf8', windowsHide: true, timeout: 20000 };
		const build = spawnSync(findClang(), ['-std=c11', '-I', dir, '-I', join(root, 'platforms/esp-idf/main'),
			join(dir, 'test.c'), '-o', exe], opts);
		assert.equal(build.status, 0, build.error?.message ?? build.stderr);
		const run = spawnSync(exe, [], {...opts, timeout: 5000});
		assert.equal(run.status, 0, run.error?.message ?? run.stderr);
	} finally {
		assert.equal(dirname(dir), out);
		rmSync(dir, {recursive: true, force: true});
	}
});

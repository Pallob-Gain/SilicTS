// SilicTS hardware JPEG worker lifecycle with an instrumented IDF boundary. MIT licensed.
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { findClang } from '../tools/clang.mjs';

for (const internal of [false, true]) test('P4 JPEG packs padded DMA frames and frees allocations on cancellation with ' +
	(internal ? 'internal RAM' : 'PSRAM'), t => {
	let clang;
	try { clang = findClang(); }
	catch (error) { if (process.env.UVM_REQUIRE_LLVM === '1') throw error; return t.skip(error.message); }
	const dir = mkdtempSync(join(tmpdir(), 'silicts-p4-worker-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	for (const path of ['soc', 'freertos', 'driver']) mkdirSync(join(dir, path));
	const put = (path, body) => writeFileSync(join(dir, path), body);
	put('sdkconfig.h', internal ? '#define CONFIG_CACHE_L2_CACHE_LINE_SIZE 128\n' : '#define CONFIG_SPIRAM 1\n');
	put('soc/soc_caps.h', '#define SOC_JPEG_DECODE_SUPPORTED 1\n');
	put('freertos/FreeRTOS.h', `
typedef int portMUX_TYPE;
typedef void* TaskHandle_t;
#define portMUX_INITIALIZER_UNLOCKED 0
#define portENTER_CRITICAL(p) ((void)p)
#define portEXIT_CRITICAL(p) ((void)p)
#define pdTRUE 1
#define pdPASS 1
#define portMAX_DELAY 0xffffffff
`);
	put('freertos/task.h', `
#define xTaskCreate(fn,name,stack,arg,priority,handle) (*(handle)=(void*)1,pdPASS)
#define ulTaskNotifyTake(a,b) ((void)0)
#define xTaskNotifyGive(task) ((void)(task))
`);
	put('esp_heap_caps.h', `
#include <stdlib.h>
#define MALLOC_CAP_8BIT 1
#define MALLOC_CAP_INTERNAL 2
#define MALLOC_CAP_SPIRAM 4
#define MALLOC_CAP_DMA 8
static int blocks, fail_alloc;
static void *alloc(size_t n) { void *p = malloc(n); if (p) blocks++; return p; }
static void *heap_caps_malloc(size_t n, unsigned caps) {
#ifdef CONFIG_SPIRAM
    assert(caps == (MALLOC_CAP_8BIT | MALLOC_CAP_SPIRAM));
#else
    assert(caps == (MALLOC_CAP_8BIT | MALLOC_CAP_INTERNAL));
#endif
    return alloc(n);
}
#ifndef CONFIG_SPIRAM
static void *heap_caps_aligned_calloc(size_t alignment, size_t n, size_t size, unsigned caps) {
    assert(caps == (MALLOC_CAP_8BIT | MALLOC_CAP_DMA | MALLOC_CAP_INTERNAL));
    assert(alignment == 128 && n == 1 && size%alignment == 0);
    return fail_alloc ? NULL : alloc(size);
}
#endif
static void heap_caps_free(void *p) { if (p) blocks--; free(p); }
`);
	put('driver/jpeg_decode.h', `
typedef int *jpeg_decoder_handle_t;
typedef struct { int timeout_ms; } jpeg_decode_engine_cfg_t;
typedef struct { int buffer_direction; } jpeg_decode_memory_alloc_cfg_t;
typedef struct { int output_format, rgb_order, conv_std; } jpeg_decode_cfg_t;
enum { ESP_OK, JPEG_DECODE_OUT_FORMAT_GRAY, JPEG_DECODE_OUT_FORMAT_RGB565, JPEG_DEC_ALLOC_OUTPUT_BUFFER,
       JPEG_DEC_RGB_ELEMENT_ORDER_BGR, JPEG_YUV_RGB_CONV_STD_BT601 };
int jpeg_new_decoder_engine(const jpeg_decode_engine_cfg_t *, jpeg_decoder_handle_t *);
int jpeg_del_decoder_engine(jpeg_decoder_handle_t);
void *jpeg_alloc_decoder_mem(size_t,const jpeg_decode_memory_alloc_cfg_t *,size_t *);
int jpeg_decoder_process(jpeg_decoder_handle_t,const jpeg_decode_cfg_t *,const uint8_t *,uint32_t,uint8_t *,uint32_t,uint32_t *);
`);
	put('test.c', `
#include <assert.h>
#define UVM_VIDEO_JPEG 1
#include "uvm_video_p4.c"
static int opens, closes, notices, calls, abort_decode, short_output;
void uvm_owner_notify(void) { notices++; }
int jpeg_new_decoder_engine(const jpeg_decode_engine_cfg_t *cfg, jpeg_decoder_handle_t *handle) {
    assert(cfg->timeout_ms > 0); opens++; *handle = &opens; return ESP_OK;
}
int jpeg_del_decoder_engine(jpeg_decoder_handle_t handle) { assert(handle == &opens); closes++; return ESP_OK; }
#ifdef CONFIG_SPIRAM
void *jpeg_alloc_decoder_mem(size_t n,const jpeg_decode_memory_alloc_cfg_t *cfg,size_t *size) {
    assert(cfg->buffer_direction == JPEG_DEC_ALLOC_OUTPUT_BUFFER);
    if (fail_alloc) return NULL;
    *size = (n+63)&~63u; return alloc(*size);
}
#endif
int jpeg_decoder_process(jpeg_decoder_handle_t handle,const jpeg_decode_cfg_t *cfg,const uint8_t *input,
                         uint32_t n,uint8_t *dst,uint32_t bytes,uint32_t *out) {
    calls++;
    assert(handle == &opens && n > 20 && input[0] == 255 && cfg->rgb_order == JPEG_DEC_RGB_ELEMENT_ORDER_BGR);
    assert(cfg->conv_std == JPEG_YUV_RGB_CONV_STD_BT601 && bytes%64 == 0);
    if (abort_decode) { uvm_video_cancel(job.token); return -1; }
    if (cfg->output_format == JPEG_DECODE_OUT_FORMAT_GRAY) {
        assert(bytes >= 160); *out = 16*8;
        for (unsigned i=0;i<*out;i++) dst[i] = i%16 == 0 ? 255 : 0;
    } else {
        assert(cfg->output_format == JPEG_DECODE_OUT_FORMAT_RGB565 && bytes >= 512); *out = 16*16*2;
        for (unsigned i=0;i<*out/2;i++) ((uint16_t*)dst)[i] = i;
    }
    if (short_output) (*out)--;
    return ESP_OK;
}
static uint8_t color[] = {
    255,216,255,224,0,4,255,192,255,192,0,17,8,0,8,0,10,3,1,0x22,0,2,0x11,1,3,0x11,1,
    255,218,0,12,3,1,0,2,0x11,3,0x11,0,63,0,1,255,217
};
static uint8_t gray[] = {
    255,216,255,192,0,11,8,0,8,0,10,1,1,0x11,0,255,218,0,8,1,1,0,0,63,0,1,255,217
};
static uint32_t take(int status, int mono) {
    uint64_t token; uint32_t widget, width, height, slot; const uint8_t *p; char err[120];
    assert(uvm_video_take(&token,&widget,&width,&height,&p,&slot,err,sizeof(err)) == status);
    if (!status) return 0;
    assert(token == 1 && widget == 2 && width == 10 && height == 8);
    if (status == -1) { assert(p == NULL && err[0]); return 0; }
    assert(!err[0] && p == frames[slot].pixels);
    for (int y=0;y<8;y++) for (int x=0;x<10;x++)
        assert(((const uint16_t*)p)[10*y+x] == (mono ? (x==0 ? 65535 : 0) : y*16+x));
    return slot;
}
#define send(input) assert(!uvm_video_submit(1,2,10,8,input,sizeof(input)))
int main(void) {
    assert(uvm_video_submit(1,2,640,480,color,sizeof(color)) == -1);
    send(color); color[0]=0; worker_step(); color[0]=255;
    uint32_t first=take(1,0);
    send(color); worker_step(); uint32_t second=take(1,0);
    assert(first!=second && opens==1 && calls==2 && notices==2);
    send(gray); worker_step(); assert(calls==2); take(0,0);
    uvm_video_release(first); worker_step(); assert(take(1,1)==first && opens==2 && closes==1);
    uvm_video_release(first);
    color[19]=0; send(color); worker_step(); take(-1,0); assert(calls==3); color[19]=0x22;
    short_output=1; send(color); worker_step(); take(-1,0); short_output=0;
    abort_decode=1; send(color); worker_step(); take(0,0); worker_step(); assert(uvm_video_ready());
    assert(uvm_video_shutdown()); worker_step(); assert(blocks==1 && opens==closes);
    uvm_video_release(second); worker_step(); assert(blocks==0);
    fail_alloc=1; send(color); worker_step(); take(-1,0); assert(blocks==0);
    send(gray); assert(!uvm_video_shutdown()); worker_step(); assert(blocks==0 && uvm_video_ready());
    return 0;
}
`);
	const root = resolve(import.meta.dirname, '..');
	const exe = join(dir, process.platform === 'win32' ? 'p4.exe' : 'p4');
	const options = { cwd: dir, encoding: 'utf8', windowsHide: true, timeout: 30000 };
	const built = spawnSync(clang, ['-std=c11', '-DESP_PLATFORM', '-I', dir, '-I', join(root, 'platforms/esp32s3/main'),
		'-I', join(root, 'platforms/esp-idf/media'), 'test.c', '-o', exe], options);
	assert.equal(built.status, 0, built.stderr);
	const ran = spawnSync(exe, [], options);
	assert.equal(ran.status, 0, ran.stderr);
});

/* SilicTS ESP32-P4 JPEG worker. MIT licensed.
 * The worker owns the hardware engine, compressed input and DMA allocations.
 * The UI owner leases packed RGB565 frames without a second full-frame copy. */
#include "uvm_video.h"
#include "uvm_owner.h"
#include "soc/soc_caps.h"
#include "driver/jpeg_decode.h"
#include "uvm_media_heap.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include <stdbool.h>
#include <stdio.h>
#include <string.h>

#if !SOC_JPEG_DECODE_SUPPORTED || !defined(UVM_VIDEO_JPEG) || defined(UVM_VIDEO_H264)
#error "This video worker requires the hardware JPEG decoder and JPEG-only playback"
#endif

typedef struct {
    uint8_t *pixels;
    size_t capacity;
    bool leased;
} frame_t;
typedef struct {
    uint64_t token;
    uint32_t widget, width, height, length, slot;
    uint8_t *data;
    const char *error;
    bool done, cancelled;
} request_t;

static portMUX_TYPE lock = portMUX_INITIALIZER_UNLOCKED;
static TaskHandle_t worker;
static request_t job;
static frame_t frames[2];
static bool stopping;
static jpeg_decoder_handle_t engine;
static bool engine_gray;

static uint32_t be16(const uint8_t *p) {
    return ((uint32_t)p[0] << 8) | p[1];
}

/* Validate baseline dimensions and sampling before submitting to IDF. Its
 * output is padded to the luminance MCU, not just the logical row width. */
static bool dimensions(const request_t *input, uint32_t *stride, uint32_t *rows, bool *gray) {
    const uint8_t *p = input->data;
    size_t end = input->length - 2;
    if (be16(p) != 0xffd8 || be16(p + end) != 0xffd9) return false;
    bool sof = false;
    for (size_t at = 2; at < end;) {
        if (p[at++] != 0xff) return false;
        while (at < end && p[at] == 0xff) at++;
        if (end - at < 3) return false;
        uint8_t marker = p[at++];
        size_t size = be16(p + at);
        if (size < 2 || size > end - at) return false;
        const uint8_t *s = p + at;
        if (marker == 0xc0) {
            if (sof || size < 8 || s[2] != 8 || be16(s+3) != input->height || be16(s+5) != input->width
                || (s[7] != 1 && s[7] != 3) || size != 8u + 3u*s[7]) return false;
            *gray = s[7] == 1;
            uint8_t y = s[9];
            if (y != 0x11 && (*gray || (y != 0x21 && y != 0x22))) return false;
            if (!*gray && (s[12] != 0x11 || s[15] != 0x11)) return false;
            for (unsigned i = 0; i < s[7]; i++) if (s[10 + 3*i] > 3) return false;
            uint32_t mw = 8u*(y >> 4), mh = 8u*(y & 15);
            *stride = (input->width + mw - 1) & ~(mw - 1);
            *rows = (input->height + mh - 1) & ~(mh - 1);
            sof = true;
        } else if (marker == 0xda) {
            return sof && size == (*gray ? 8u : 12u) && s[2] == (*gray ? 1 : 3)
                && s[size - 3] == 0 && s[size - 2] == 63 && s[size - 1] == 0 && at + size < end;
        } else if (marker == 0xdd) {
            if (size != 4) return false;
        } else if (marker != 0xdb && marker != 0xc4 && marker != 0xfe && (marker < 0xe0 || marker > 0xef)) {
            return false;
        }
        at += size;
    }
    return false;
}

static void close_engine(void) {
    if (engine) jpeg_del_decoder_engine(engine);
    engine = NULL;
}

static const char *decode(const request_t *input, frame_t *frame) {
    uint32_t stride = 0, rows = 0;
    bool gray = false;
    if (!dimensions(input, &stride, &rows, &gray))
        return "EINVAL: expected a supported baseline JPEG matching Video dimensions";
    const uint32_t count = input->width * input->height;
    const uint32_t output = stride * rows * (gray ? 1u : 2u);
    const uint32_t required = output > count*2 ? output : count*2;
    if (frame->capacity < required) {
        heap_caps_free(frame->pixels);
#if UVM_CODEC_INTERNAL
        /* IDF's jpeg_alloc_decoder_mem always allocates in SPIRAM. Match
         * its DMA output alignment so cache invalidation stays in bounds. */
        const size_t line = CONFIG_CACHE_L2_CACHE_LINE_SIZE;
        frame->capacity = (required + line - 1) & ~(line - 1);
        frame->pixels = heap_caps_aligned_calloc(line, 1, frame->capacity,
                                                  MALLOC_CAP_DMA | MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
#else
        const jpeg_decode_memory_alloc_cfg_t alloc = { .buffer_direction = JPEG_DEC_ALLOC_OUTPUT_BUFFER };
        frame->pixels = jpeg_alloc_decoder_mem(required, &alloc, &frame->capacity);
#endif
        if (!frame->pixels || frame->capacity < required) {
            heap_caps_free(frame->pixels);
            frame->pixels = NULL;
            frame->capacity = 0;
            return "ENOMEM: JPEG DMA frame allocation failed";
        }
    }
    /* IDF keeps color conversion state in the engine. Recreate when changing
     * output formats and after a device error, never once per ordinary frame. */
    if (engine && gray != engine_gray) close_engine();
    if (!engine) {
        const jpeg_decode_engine_cfg_t init = { .timeout_ms = 250 };
        if (jpeg_new_decoder_engine(&init, &engine) != ESP_OK) {
            engine = NULL;
            return "EIO: cannot initialize the hardware JPEG decoder";
        }
        engine_gray = gray;
    }
    const jpeg_decode_cfg_t config = {
        .output_format = gray ? JPEG_DECODE_OUT_FORMAT_GRAY : JPEG_DECODE_OUT_FORMAT_RGB565,
        .rgb_order = JPEG_DEC_RGB_ELEMENT_ORDER_BGR, /* little-endian RGB565 */
        .conv_std = JPEG_YUV_RGB_CONV_STD_BT601,
    };
    uint32_t written = 0;
    if (jpeg_decoder_process(engine, &config, input->data, input->length, frame->pixels,
                             (uint32_t)frame->capacity, &written) != ESP_OK || written != output) {
        close_engine();
        return "EIO: hardware JPEG decoding failed";
    }
    if (stride != input->width) {
        const size_t bpp = gray ? 1 : 2;
        for (uint32_t y = 1; y < input->height; y++)
            memmove(frame->pixels + y*input->width*bpp, frame->pixels + y*stride*bpp, input->width*bpp);
    }
    if (gray) {
        /* IDF decodes monochrome sources only to GRAY8. Expand in place. */
        uint16_t *rgb = (uint16_t *)frame->pixels;
        for (uint32_t i = count; i-- > 0;) {
            uint16_t v = frame->pixels[i];
            rgb[i] = ((v >> 3) << 11) | ((v >> 2) << 5) | (v >> 3);
        }
    }
    return NULL;
}

static void worker_step(void) {
    portENTER_CRITICAL(&lock);
    if (stopping || job.cancelled) {
        bool shutdown = stopping;
        uint8_t *data = job.data;
        job = (request_t){0};
        uint8_t *retired[2] = {0};
        if (shutdown) for (unsigned i = 0; i < 2; i++) {
            if (!frames[i].leased) {
                retired[i] = frames[i].pixels;
                frames[i] = (frame_t){0};
            }
        }
        portEXIT_CRITICAL(&lock);
        heap_caps_free(data);
        for (unsigned i = 0; i < 2; i++) heap_caps_free(retired[i]);
        if (shutdown) close_engine();
        return;
    }
    if (!job.token || job.done || (frames[0].leased && frames[1].leased)) {
        portEXIT_CRITICAL(&lock);
        return;
    }
    job.slot = frames[0].leased ? 1 : 0;
    request_t input = job;
    portEXIT_CRITICAL(&lock);

    const char *error = decode(&input, &frames[input.slot]);
    heap_caps_free(input.data);
    portENTER_CRITICAL(&lock);
    job.data = NULL;
    job.error = error;
    job.done = true;
    bool notify = !job.cancelled && !stopping;
    portEXIT_CRITICAL(&lock);
    if (notify) uvm_owner_notify();
    /* Cancellation and shutdown during DMA each queue a worker notification. */
}

static void video_task(void *unused) {
    (void)unused;
    for (;;) {
        ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
        worker_step();
    }
}

int uvm_video_prepare(void) {
    if (worker) return 0;
    return xTaskCreate(video_task, "silicts-video", 8192, NULL, 3, &worker) == pdPASS ? 0 : -1;
}

int uvm_video_submit(uint64_t token, uint32_t widget, uint32_t width, uint32_t height,
                     const uint8_t *data, uint32_t length) {
    if (!token || widget >= 4096 || !width || width > 640 || !height || height > 480
        || width*height > 153600 || (width*height)%8 || !data || length < 4 || length > 61440
        || uvm_video_prepare()) return -1;
    uint8_t *copy = heap_caps_malloc(length, UVM_CAP_CODEC_RAM | MALLOC_CAP_8BIT);
    if (!copy) return -1;
    memcpy(copy, data, length);
    portENTER_CRITICAL(&lock);
    bool available = !job.token;
    if (available) {
        stopping = false;
        job = (request_t){ .token = token, .widget = widget, .width = width, .height = height,
                           .data = copy, .length = length };
    }
    portEXIT_CRITICAL(&lock);
    if (!available) {
        heap_caps_free(copy);
        return -1;
    }
    xTaskNotifyGive(worker);
    return 0;
}

int uvm_video_take(uint64_t *token, uint32_t *widget, uint32_t *width, uint32_t *height,
                   const uint8_t **pixels, uint32_t *slot, char *error, size_t capacity) {
    if (!token || !widget || !width || !height || !pixels || !slot || !error || !capacity) return -1;
    portENTER_CRITICAL(&lock);
    if (!job.done || job.cancelled || stopping) {
        portEXIT_CRITICAL(&lock);
        return 0;
    }
    request_t result = job;
    job = (request_t){0};
    if (!result.error) frames[result.slot].leased = true;
    portEXIT_CRITICAL(&lock);
    *token = result.token;
    *widget = result.widget;
    *width = result.width;
    *height = result.height;
    *slot = result.slot;
    *pixels = result.error ? NULL : frames[result.slot].pixels;
    snprintf(error, capacity, "%s", result.error ? result.error : "");
    return result.error ? -1 : 1;
}

void uvm_video_release(uint32_t slot) {
    if (slot >= 2) return;
    portENTER_CRITICAL(&lock);
    frames[slot].leased = false;
    bool wake = stopping || (job.token && !job.done);
    portEXIT_CRITICAL(&lock);
    if (worker && wake) xTaskNotifyGive(worker);
}

void uvm_video_cancel(uint64_t token) {
    portENTER_CRITICAL(&lock);
    if (job.token == token) job.cancelled = true;
    portEXIT_CRITICAL(&lock);
    if (worker) xTaskNotifyGive(worker);
}

int uvm_video_shutdown(void) {
    portENTER_CRITICAL(&lock);
    stopping = true;
    bool ready = !job.token;
    portEXIT_CRITICAL(&lock);
    if (worker) xTaskNotifyGive(worker);
    return ready;
}

int uvm_video_ready(void) {
    portENTER_CRITICAL(&lock);
    bool ready = !job.token;
    portEXIT_CRITICAL(&lock);
    return ready;
}

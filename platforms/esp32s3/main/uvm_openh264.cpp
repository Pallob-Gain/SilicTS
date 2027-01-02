/* SilicTS optional OpenH264 decoder for the ESP32-S3 video worker.
 * Each call submits one Annex B access unit or drains one delayed picture.
 * Project license not selected. */
#include "uvm_h264.h"
#include <stdio.h>
#include "uvm_video_yuv.h"
#include "codec_api.h"
#include "uvm_media_heap.h"

static ISVCDecoder *decoder;
static bool draining;

// Called only on reference queue allocation/growth. The input buffers and
// decoder context are already live. This checks the main mandatory allocations
// using the pinned port's geometry. The allocator still handles fragmentation.
extern "C" bool uvm_openh264_fits(int mbWidth, int mbHeight, int pictures, bool scratch) {
    if (mbWidth <= 0 || mbWidth > 40 || mbHeight <= 0 || mbHeight > 30 ||
        pictures <= 0 || pictures > 18) return false;
    const unsigned blocks = mbWidth * mbHeight;
    const unsigned paddedWidth = (mbWidth * 16 + 64 + 31) & ~31u;
    const unsigned paddedHeight = (mbHeight * 16 + 64 + 31) & ~31u;
    const unsigned planes = paddedWidth * paddedHeight * 3 / 2;
    // Per macroblock: 2x64 motion bytes, 2x16 reference indices, 5 flag/type bytes.
    const unsigned perPicture = planes + blocks * 165 + 1024;
    const unsigned coefficients = scratch ? blocks * 768 : 0;
    const unsigned working = scratch ? blocks * 1200 : 0; // Includes coefficients and prediction data.
    const unsigned caps = UVM_CAP_CODEC_RAM | MALLOC_CAP_8BIT;
    const size_t largest = heap_caps_get_largest_free_block(caps);
    return largest >= planes && largest >= coefficients &&
           heap_caps_get_free_size(caps) >= perPicture * pictures + working;
}

extern "C" void uvm_h264_close(void) {
    if (!decoder) return;
    decoder->Uninitialize();
    WelsDestroyDecoder(decoder);
    decoder = nullptr;
    draining = false;
}

static int fail(const char **error, const char *message) {
    if (error) *error = message;
    uvm_h264_close();
    return -1;
}

static int decode(uint8_t *data, size_t length, uint16_t *pixels, unsigned width,
                  unsigned height, const char **error, bool advance) {
    if (error) *error = nullptr;
    if (advance && !length) return fail(error, "EINVAL: missing H.264 access unit");
    if (!length && !decoder) return 0;
    if ((!advance && !pixels) || !width || !height || width > 640 || height > 480 || width * height > 153600)
        return fail(error, "EINVAL: invalid H.264 output surface");

    SBufferInfo info = {};
    unsigned char *planes[3] = {};
    DECODING_STATE status;
    if (length) {
        if (draining || !data || length < 5 || length > 262144 ||
            data[0] || data[1] || (data[2] != 1 && (data[2] || data[3] != 1)))
            return fail(error, "EINVAL: invalid H.264 Annex B access unit");
        if (!decoder) {
            if (WelsCreateDecoder(&decoder) != 0 || !decoder)
                return fail(error, "ENOMEM: cannot allocate OpenH264 decoder");
            // Use the calling worker only. OpenH264 defaults to zero extra decoder threads.
            SDecodingParam config = {};
            config.sVideoProperty.eVideoBsType = VIDEO_BITSTREAM_AVC;
            config.eEcActiveIdc = ERROR_CON_DISABLE;
            if (decoder->Initialize(&config) != cmResultSuccess)
                return fail(error, "ENOMEM: cannot initialize OpenH264 decoder");
        }
        status = decoder->DecodeFrameNoDelay(data, static_cast<int>(length), planes, &info);
    } else {
        // Even DecodeFrameNoDelay can buffer B pictures for presentation in POC order.
        if (!draining) {
            int eos = 1;
            if (decoder->SetOption(DECODER_OPTION_END_OF_STREAM, &eos) != cmResultSuccess)
                return fail(error, "EIO: cannot finish H.264 stream");
            draining = true;
        }
        status = decoder->FlushFrame(planes, &info);
    }

    if (status & dsOutOfMemory) return fail(error, "ENOMEM: insufficient " UVM_CODEC_RAM_NAME " for H.264 reference pictures and decoding workspace");
    if (status != dsErrorFree && status != dsFramePending) {
        // Only the video worker owns the decoder. The caller copies this
        // diagnostic before the next submission.
        static char detail[100];
        snprintf(detail, sizeof(detail), "EIO: invalid or unsupported H.264 access unit (status 0x%x, %u bytes)",
                 static_cast<unsigned>(status), static_cast<unsigned>(length));
        return fail(error, detail);
    }
    if (!info.iBufferStatus) {
        if (draining) uvm_h264_close();
        return 0;
    }
    const auto &image = info.UsrData.sSystemBuffer;
    const int w = image.iWidth, h = image.iHeight;
    const int yStride = image.iStride[0], uvStride = image.iStride[1];
    if (info.iBufferStatus != 1 || !planes[0] || !planes[1] || !planes[2] ||
        image.iFormat != videoFormatI420 || w <= 0 || h <= 0 || ((w | h) & 1) ||
        w > 640 || h > 480 || yStride < w || uvStride < w / 2 ||
        yStride > 65535 || uvStride > 65535)
        return fail(error, "EINVAL: expected OpenH264 I420 video up to 640x480");
    if (advance) return 0;
    // OpenH264 owns the padded planes until the next decoder call.
    uvm_blit_i420(planes[0], planes[1], planes[2], yStride, uvStride, w, h, pixels, width, height);
    return 1;
}

extern "C" int uvm_openh264_decode(uint8_t *data, size_t length, uint16_t *pixels,
                                  unsigned width, unsigned height, const char **error) {
    return decode(data, length, pixels, width, height, error, false);
}

extern "C" const char *uvm_h264_advance(uint8_t *data, size_t length, unsigned width, unsigned height) {
    const char *error = nullptr;
    decode(data, length, nullptr, width, height, &error, true);
    return error;
}

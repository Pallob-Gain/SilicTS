/* SilicTS ES8311 register traces. MIT licensed.
 * Build the same scenarios twice, with independent driver implementations. */
#include <assert.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static struct silicts_i2c_device {
    uint8_t regs[256];
    unsigned calls, fail_at;
} bus;

static int transfer(bool write, uint8_t reg, uint8_t *value) {
    if (++bus.calls == bus.fail_at) return -7;
    if (write) bus.regs[reg] = *value;
    else *value = bus.regs[reg];
    if (!bus.fail_at) printf("%c%02x=%02x\n", write ? 'W' : 'R', reg, *value);
    return 0;
}

#ifdef REFERENCE
#include "es8311_codec.h"
static const audio_codec_if_t *codec;
static bool opened(const audio_codec_ctrl_if_t *c) { return c != NULL; }
static int read_reg(const audio_codec_ctrl_if_t *c, int reg, int width, void *data, int size) {
    assert(c && width == 1 && size == 1);
    return transfer(false, reg, data);
}
static int write_reg(const audio_codec_ctrl_if_t *c, int reg, int width, void *data, int size) {
    assert(c && width == 1 && size == 1);
    return transfer(true, reg, data);
}
static void start(uint32_t rate, bool tx, bool rx) {
    static const audio_codec_ctrl_if_t ctrl = { .is_open = opened, .read_reg = read_reg, .write_reg = write_reg };
    es8311_codec_cfg_t cfg = {
        .ctrl_if = &ctrl, .pa_pin = -1, .use_mclk = true, .no_dac_ref = true, .mclk_div = 256,
        .codec_mode = (tx ? ESP_CODEC_DEV_WORK_MODE_DAC : 0) | (rx ? ESP_CODEC_DEV_WORK_MODE_ADC : 0),
        .hw_gain = { .pa_voltage = 5.0f, .codec_dac_voltage = 3.3f }
    };
    esp_codec_dev_sample_info_t sample = {
        .bits_per_sample = 16, .channel = 1, .channel_mask = 1, .sample_rate = rate, .mclk_multiple = 256
    };
    codec = es8311_codec_new(&cfg);
    assert(codec && !codec->set_fs(codec, &sample) && !codec->enable(codec, true));
    if (rx) assert(!codec->set_mic_gain(codec, 24.0f));
}
static void level(unsigned percent, unsigned gain) {
    float db = percent ? ((float)percent - 100.0f) * 0.5f + (float)gain : -96.0f;
    assert(!codec->set_vol(codec, db) && !codec->mute(codec, percent == 0));
}
static void stop(void) {
    assert(!codec->enable(codec, false));
    free((void *)codec);
}
#else
#include "es8311.c"
static void start(uint32_t rate, bool tx, bool rx) { assert(!silicts_codec_start(&bus, rate, tx, rx)); }
static void level(unsigned percent, unsigned gain) { assert(!silicts_codec_level(&bus, percent, gain)); }
static void stop(void) { assert(!silicts_codec_stop(&bus)); }

static void check_failures(void) {
    /* Every I2C failure must propagate immediately, even a failed mute write. */
    for (unsigned op = 0; op < 3; ++op) {
        for (unsigned at = 1; ; ++at) {
            memset(&bus, 0, sizeof(bus));
            bus.fail_at = at;
            int error = op == 0 ? silicts_codec_start(&bus, 16000, true, true) :
                        op == 1 ? silicts_codec_level(&bus, 0, 24) : silicts_codec_stop(&bus);
            if (bus.calls < at) { assert(!error && bus.calls); break; }
            assert(error == -7 && bus.calls == at);
        }
    }
}
#endif

int main(void) {
    const uint32_t rates[] = {8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000};
    for (unsigned i = 0; i < sizeof(rates) / sizeof(rates[0]); ++i) {
        for (unsigned mode = 1; mode <= 3; ++mode) {
            bool tx = mode & 1, rx = mode & 2;
            printf("rate=%u tx=%d rx=%d\n", (unsigned)rates[i], tx, rx);
            /* Exercise preserved bits in read/modify/write sequences. */
            memset(bus.regs, 0xa5, sizeof(bus.regs));
            start(rates[i], tx, rx);
            if (tx) { level(0, 24); level(100, 0); }
            if (tx && rx && rates[i] == 16000)
                for (unsigned gain = 0; gain <= 24; ++gain)
                    for (unsigned percent = 0; percent <= 100; ++percent) level(percent, gain);
            stop();
        }
    }
#ifndef REFERENCE
    check_failures();
#endif
    return 0;
}

/* SilicTS portable ES8311 codec. See NOTICE.md and LICENSE.
 * SPDX-FileCopyrightText: 2023 Espressif Systems (Shanghai) CO LTD
 * SPDX-License-Identifier: Apache-2.0
 * Adapted from esp_codec_dev 1.3.6 for the SilicTS I2C and I2S HAL.
 * No separate codec allocation, vendor SDK, or runtime bus lookup. */
#include <SilicTS.h>
#include "es8311.h"

/* A failed I2C transfer must end the operation immediately, including the
 * read half of a read/modify/write. The caller can retry shutdown. */
#define ES8311_TRY(op) do { int status = (op); if (status) return status; } while (0)

static int read_reg(silicts_i2c_t bus, uint8_t reg, uint8_t *value) {
    return silicts_i2c_read_reg8(bus, reg, value, ES8311_TIMEOUT_MS);
}

static int write_reg(silicts_i2c_t bus, uint8_t reg, uint8_t value) {
    return silicts_i2c_write_reg8(bus, reg, value, ES8311_TIMEOUT_MS);
}

static int update_reg(silicts_i2c_t bus, uint8_t reg, uint8_t keep, uint8_t bits) {
    uint8_t value;
    ES8311_TRY(read_reg(bus, reg, &value));
    return write_reg(bus, reg, (value & keep) | bits);
}

static int write_sequence(silicts_i2c_t bus, const uint8_t sequence[][2], size_t length) {
    for (size_t i = 0; i < length; ++i)
        ES8311_TRY(write_reg(bus, sequence[i][0], sequence[i][1]));
    return 0;
}
#define ES8311_SEQUENCE(bus, seq) write_sequence(bus, seq, sizeof(seq) / sizeof((seq)[0]))

/* Read both sides of the serial port before changing either one. */
static int serial_ports(silicts_i2c_t bus, uint8_t keep, uint8_t dac_bits, uint8_t adc_bits) {
    uint8_t dac, adc;
    ES8311_TRY(read_reg(bus, ES8311_DAC_PORT, &dac));
    ES8311_TRY(read_reg(bus, ES8311_ADC_PORT, &adc));
    ES8311_TRY(write_reg(bus, ES8311_DAC_PORT, (dac & keep) | dac_bits));
    return write_reg(bus, ES8311_ADC_PORT, (adc & keep) | adc_bits);
}

static int silicts_codec_start(silicts_i2c_t bus, uint32_t rate, bool playback, bool capture) {
    static const uint8_t power_up[][2] = {
        /* The repeated first write is intentional for I2C noise immunity. */
        {0x44, 0x08}, {0x44, 0x08}, {0x01, 0x30}, {0x02, 0x00},
        {0x03, 0x10}, {0x16, 0x24}, {0x04, 0x10}, {0x05, 0x00},
        {0x0b, 0x00}, {0x0c, 0x00}, {0x10, 0x1f}, {0x11, 0x7f}, {0x00, 0x80}
    };
    static const uint8_t analog_setup[][2] = {
        {0x13, 0x10}, {0x1b, 0x0a}, {0x1c, 0x6a}, {0x44, 0x08}
    };
    static const uint8_t power_on[][2] = {
        {0x17, 0xbf}, {0x0e, 0x02}, {0x12, 0x00}, {0x14, 0x1a}
    };
    static const uint8_t ramp[][2] = {
        {0x0d, 0x01}, {0x15, 0x40}, {0x37, 0x08}, {0x45, 0x00}
    };

    ES8311_TRY(ES8311_SEQUENCE(bus, power_up));
    ES8311_TRY(update_reg(bus, ES8311_RESET, 0xbf, 0)); /* Codec is the clock slave. */
    ES8311_TRY(write_reg(bus, ES8311_CLOCK, 0x3f));
    ES8311_TRY(update_reg(bus, ES8311_BCLK, 0xdf, 0));
    ES8311_TRY(ES8311_SEQUENCE(bus, analog_setup));

    ES8311_TRY(serial_ports(bus, 0xff, 0x0c, 0x0c)); /* 16-bit words */
    ES8311_TRY(serial_ports(bus, 0xfc, 0, 0));       /* Philips I2S */
    /* MCLK = 256 * rate. Only the DAC oversampling ratio changes across
     * the nine rates supported by i2s-codec-v1. */
    ES8311_TRY(update_reg(bus, ES8311_MCLK, 0x07, 0));
    ES8311_TRY(write_reg(bus, ES8311_DIVIDERS, 0));
    ES8311_TRY(update_reg(bus, ES8311_ADC_OSR, 0x80, 0x10));
    ES8311_TRY(update_reg(bus, ES8311_DAC_OSR, 0x80, rate <= 16000 ? 0x20 : 0x10));
    ES8311_TRY(update_reg(bus, ES8311_LRCLK_HI, 0xc0, 0));
    ES8311_TRY(write_reg(bus, ES8311_LRCLK_LO, 0xff));
    ES8311_TRY(update_reg(bus, ES8311_BCLK, 0xe0, 3));

    ES8311_TRY(write_reg(bus, ES8311_RESET, 0x80));
    ES8311_TRY(write_reg(bus, ES8311_CLOCK, 0x3f));
    ES8311_TRY(serial_ports(bus, 0xbf, playback ? 0 : 0x40, capture ? 0 : 0x40));
    ES8311_TRY(ES8311_SEQUENCE(bus, power_on));
    ES8311_TRY(update_reg(bus, ES8311_MIC, 0xbf, 0)); /* Analog microphone */
    ES8311_TRY(ES8311_SEQUENCE(bus, ramp));
    return capture ? write_reg(bus, ES8311_MIC_GAIN, ES8311_MIC_GAIN_24DB) : 0;
}

static int silicts_codec_level(silicts_i2c_t bus, uint32_t percent, uint32_t gain_db) {
    /* The DAC uses half-dB steps from -95.5 dB. The existing 5 V amplifier
     * and 3.3 V DAC correction adds 7.22 steps before truncation. Thus the
     * register for (percent - 100) / 2 dB is 191 - 100 + 7 + percent.
     * Zero selects -96 dB with the same correction and forces hardware mute. */
    uint8_t level = percent ? (uint8_t)(98 + percent + 2 * gain_db) : 6;
    ES8311_TRY(write_reg(bus, ES8311_VOLUME, level));
    return update_reg(bus, ES8311_MUTE, 0x9f, percent ? 0 : 0x60);
}

static int silicts_codec_stop(silicts_i2c_t bus) {
    static const uint8_t suspend[][2] = {
        {0x32, 0x00}, {0x17, 0x00}, {0x0e, 0xff}, {0x12, 0x02}, {0x14, 0x00},
        {0x0d, 0xfa}, {0x15, 0x00}, {0x02, 0x10}, {0x00, 0x00}, {0x00, 0x1f},
        {0x01, 0x30}, {0x01, 0x00}, {0x45, 0x00}, {0x0d, 0xfc}, {0x02, 0x00}
    };
    return ES8311_SEQUENCE(bus, suspend);
}

/* SilicTS ES8311 register definitions. See NOTICE.md and LICENSE.
 * SPDX-FileCopyrightText: 2023 Espressif Systems (Shanghai) CO LTD
 * SPDX-License-Identifier: Apache-2.0
 * Adapted for the fixed SilicTS 16-bit mono I2S interface. */
#pragma once

enum {
    ES8311_TIMEOUT_MS = 100,
    ES8311_RESET = 0x00,
    ES8311_CLOCK = 0x01,
    ES8311_MCLK = 0x02,
    ES8311_ADC_OSR = 0x03,
    ES8311_DAC_OSR = 0x04,
    ES8311_DIVIDERS = 0x05,
    ES8311_BCLK = 0x06,
    ES8311_LRCLK_HI = 0x07,
    ES8311_LRCLK_LO = 0x08,
    ES8311_DAC_PORT = 0x09,
    ES8311_ADC_PORT = 0x0a,
    ES8311_MIC = 0x14,
    ES8311_MIC_GAIN = 0x16,
    ES8311_MIC_GAIN_24DB = 4,
    ES8311_MUTE = 0x31,
    ES8311_VOLUME = 0x32
};

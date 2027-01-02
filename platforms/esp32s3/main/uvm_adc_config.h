/* SilicTS ESP-IDF ADC1 oneshot configuration. MIT licensed. */
#pragma once
#include "esp_adc/adc_oneshot.h"
#include "soc/soc_caps.h"

/* ADC1 uses the RTC width in oneshot mode. Keep the SDK's 12-bit
 * contract on ESP32-S2, whose hardware only accepts a 13-bit read. */
#if SOC_ADC_RTC_MIN_BITWIDTH == 13 && SOC_ADC_RTC_MAX_BITWIDTH == 13
#define UVM_ADC_NATIVE_WIDTH ADC_BITWIDTH_13
#define UVM_ADC_SAMPLE(value) ((uint32_t)(value) >> 1)
#elif SOC_ADC_RTC_MIN_BITWIDTH <= 12 && SOC_ADC_RTC_MAX_BITWIDTH >= 12
#define UVM_ADC_NATIVE_WIDTH ADC_BITWIDTH_12
#define UVM_ADC_SAMPLE(value) (uint32_t)value
#else
#error "Unsupported ESP-IDF oneshot ADC resolution"
#endif

/* AP is the upper pin bound before IDF verifies the channel and unit.
 * Its width keeps S3 debug columns and the embedded ELF digest stable. */
#if CONFIG_IDF_TARGET_ESP32S3
#define AP 10
#else
#define AP (SOC_GPIO_PIN_COUNT - 1)
#endif

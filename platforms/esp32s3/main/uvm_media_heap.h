/* SilicTS media worker memory placement. MIT licensed. */
#pragma once
#ifdef ESP_PLATFORM
#include "sdkconfig.h"
#endif
#include "esp_heap_caps.h"

/* Keep media off the internal DMA heap on boards with external memory.
 * IDF omits CONFIG_SPIRAM when disabled, including on cores without PSRAM. */
#if defined(ESP_PLATFORM) && !CONFIG_SPIRAM
#define UVM_CODEC_INTERNAL 1
#define UVM_CAP_CODEC_RAM MALLOC_CAP_INTERNAL
#define UVM_CODEC_RAM_NAME "internal RAM"
#else
#define UVM_CODEC_INTERNAL 0
#define UVM_CAP_CODEC_RAM MALLOC_CAP_SPIRAM
#define UVM_CODEC_RAM_NAME "PSRAM"
#endif

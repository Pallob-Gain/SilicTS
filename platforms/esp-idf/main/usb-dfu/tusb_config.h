/* SilicTS DFU-runtime-only TinyUSB configuration. Project license not selected. */
#pragma once
#include "sdkconfig.h"
#if !CONFIG_IDF_TARGET_ESP32S3 || !CONFIG_SILICTS_USB_DFU_ON_BOOT
#error "SilicTS TinyUSB configuration requires ESP32-S3 DFU on boot"
#endif
#define CFG_TUSB_OS OPT_OS_FREERTOS
#define CFG_TUSB_RHPORT0_MODE (OPT_MODE_DEVICE | OPT_MODE_FULL_SPEED)
#define CFG_TUSB_DEBUG 0
#define CFG_TUSB_MEM_ALIGN __attribute__((aligned(4)))
#define CFG_TUD_ENDPOINT0_SIZE 64
#define CFG_TUD_TASK_QUEUE_SZ 16
#define CFG_TUD_DFU_RUNTIME 1
#define CFG_TUD_DFU 0
#define CFG_TUD_CDC 0
#define CFG_TUD_MSC 0
#define CFG_TUD_HID 0
#define CFG_TUD_MIDI 0
#define CFG_TUD_VENDOR 0
#define CFG_TUD_DWC2_SLAVE_ENABLE 1
#define CFG_TUD_DWC2_DMA_ENABLE 0

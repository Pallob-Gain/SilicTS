/* SilicTS selected native PCM audio adapter. Project license not selected. */
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "esp_err.h"
typedef struct {
    uint32_t port, control_port, control_hz, address;
    int mclk, bclk, ws, data_out, data_in, sda, scl, amplifier_pin;
    bool amplifier_active_low;
} uvm_audio_config;
typedef struct uvm_audio_device uvm_audio_device;
typedef struct {
    esp_err_t (*open)(const uvm_audio_config *, uint32_t, uint32_t, uint32_t, uvm_audio_device **);
    esp_err_t (*read)(uvm_audio_device *, void *, size_t, size_t *, uint32_t);
    esp_err_t (*write)(uvm_audio_device *, const void *, size_t, size_t *, uint32_t);
    esp_err_t (*volume)(uvm_audio_device *, uint32_t);
    /* Only clears the owner after all channels/devices were safely released. */
    esp_err_t (*close)(uvm_audio_device **);
    /* Actual allocated TX ring bytes, not an estimate of queued playback. */
    esp_err_t (*playback_capacity)(uvm_audio_device *, size_t *);
} uvm_audio_driver;
const uvm_audio_driver *uvm_audio_es8311_driver(void);

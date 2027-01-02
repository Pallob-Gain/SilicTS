// SilicTS native library target API. MIT licensed.
#ifndef SILICTS_H_INCLUDED
#define SILICTS_H_INCLUDED

// The same definitions are supplied during Clang discovery and compilation.
// Only the active chip, platform, vendor and architecture flags are defined.
// Use #if defined(SILICTS_PLATFORM_ESP_IDF), or #if SILICTS_HAS_I2C.
// SILICTS_HOST is 1 for desktop libraries, including the simulator.
#if !defined(SILICTS_DETAIL_CHIP) || !defined(SILICTS_DETAIL_PLATFORM)
#error "Build this library through SilicTS to select a native target"
#endif

#define SILICTS_TARGET_API_VERSION 1
#define SILICTS_CHIP_NAME SILICTS_DETAIL_CHIP
#define SILICTS_PLATFORM_NAME SILICTS_DETAIL_PLATFORM
#define SILICTS_VENDOR_NAME SILICTS_DETAIL_VENDOR
#define SILICTS_ARCH_NAME SILICTS_DETAIL_ARCH

// Driver HAL contracts. A translation unit gets the interface selected for
// its driver.json. Ordinary FFI libraries see only the target API above.
#ifdef SILICTS_DETAIL_DRIVER_HEADER
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#if defined(SILICTS_HAL_AUDIO)
// i2s-codec-v1. The platform owns a shared I2C device and clocks a 16-bit
// mono I2S stream with MCLK = 256 * rate. Register transactions are synchronous.
// Return zero for success or the original bus error. Never retain the bus.
typedef struct silicts_i2c_device *silicts_i2c_t;
static inline int silicts_i2c_read_reg8(silicts_i2c_t bus, uint8_t reg,
                                      uint8_t *value, uint32_t timeout_ms);
static inline int silicts_i2c_write_reg8(silicts_i2c_t bus, uint8_t reg,
                                       uint8_t value, uint32_t timeout_ms);

// The device implements these hooks in its own .c or .cpp. The platform calls
// them directly with the amplifier muted during setup and shutdown.
static int silicts_codec_start(silicts_i2c_t bus, uint32_t rate, bool playback, bool capture);
static int silicts_codec_level(silicts_i2c_t bus, uint32_t percent, uint32_t gain_db);
static int silicts_codec_stop(silicts_i2c_t bus);

#elif defined(SILICTS_HAL_TOUCH)
// i2c-touch-report-v1. The driver supplies TOUCH_SETUP(irq), report geometry,
// register and event constants, and these first-contact decoders. The platform
// handles interrupt delivery, orientation and the event queue.
static inline uint8_t touch_report_count(const uint8_t report[TOUCH_REPORT_BYTES]);
static inline uint8_t touch_report_event(const uint8_t report[TOUCH_REPORT_BYTES]);
static inline uint32_t touch_report_x(const uint8_t report[TOUCH_REPORT_BYTES]);
static inline uint32_t touch_report_y(const uint8_t report[TOUCH_REPORT_BYTES]);
#endif

// The selected core may override a shared implementation at build time.
#include SILICTS_DETAIL_DRIVER_HEADER

#if defined(SILICTS_HAL_DISPLAY)
// spi-rgb565-v1. Native panel, IO and configuration types and SILICTS_PANEL_OPS
// come from the platform so the driver can embed the native panel directly.
// Commands complete synchronously. Pixel data stays valid until DMA completes.
static inline silicts_panel_status_t silicts_panel_command(silicts_panel_io_t io, int command,
                                                          const void *data, size_t bytes) {
    return SILICTS_DETAIL_PANEL_COMMAND(io, command, data, bytes);
}
static inline silicts_panel_status_t silicts_panel_pixels(silicts_panel_io_t io, int command,
                                                         const void *pixels, size_t bytes) {
    return SILICTS_DETAIL_PANEL_PIXELS(io, command, pixels, bytes);
}
static inline silicts_panel_status_t silicts_panel_prepare_reset(int pin);
static inline silicts_panel_status_t silicts_panel_write_reset(int pin, bool high) {
    return SILICTS_DETAIL_PANEL_WRITE_RESET(pin, high);
}
static inline void silicts_panel_delay_ms(uint32_t ms) {
    SILICTS_DETAIL_PANEL_DELAY_MS(ms);
}
#endif
#endif // SILICTS_DETAIL_DRIVER_HEADER

#endif

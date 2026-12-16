/* uVM ESP-IDF hardware bridge. Project license not yet selected. */
#pragma once
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif
int32_t uvm_gpio_open(uint32_t pin, uint32_t output, uint32_t initial, uint32_t pull);
/* mode: 0 input, 1 input-pullup, 2 input-pulldown, 3 output, 4 output-open-drain. */
int32_t uvm_gpio_set_mode(uint32_t pin, uint32_t mode, uint32_t initial);
int32_t uvm_gpio_read(uint32_t pin);
int32_t uvm_gpio_write(uint32_t pin, uint32_t value);
void uvm_gpio_close(uint32_t pin);
/* Shared GPIO ISR service leases. Call only on the execution owner, never an
 * ISR/worker. Acquire once per component lifecycle; remove its handlers and
 * stop its worker before releasing. ESP_OK/IDF error; a pre-existing external
 * service is borrowed and never uninstalled by these helpers. */
int32_t uvm_gpio_isr_service_acquire(void);
void uvm_gpio_isr_service_release(void);
int32_t uvm_uart_open(uint32_t port, uint32_t tx, uint32_t rx, uint32_t baud, uint32_t bits, uint32_t parity, uint32_t stop);
int32_t uvm_uart_read(uint32_t port, uint8_t *bytes, uint32_t length);
int32_t uvm_uart_write_some(uint32_t port, const uint8_t *bytes, uint32_t length);
void uvm_uart_close(uint32_t port);
/* Bus transfer status: 0 success, 1 recoverable NACK/timeout, other IDF error fatal. */
int32_t uvm_spi_transfer(uint32_t port, int32_t sck, int32_t mosi, int32_t miso, uint32_t hz, uint32_t mode, const uint8_t *tx, uint8_t *rx, uint32_t length);
int32_t uvm_i2c_transfer(uint32_t port, uint32_t sda, uint32_t scl, uint32_t hz, uint32_t address, const uint8_t *tx, uint32_t tx_length, uint8_t *rx, uint32_t rx_length);
void uvm_buses_close(void);
const char *uvm_board_id(void);
/* rotation=-1 preserves pre-UVM17 orientation and color behavior. */
int32_t uvm_display_open(uint32_t driver, uint32_t port, uint32_t width, uint32_t height, int32_t sck, int32_t mosi, int32_t miso, int32_t cs, int32_t dc, int32_t reset, uint32_t hz, uint32_t mode, int32_t rotation, uint32_t mirrors, uint32_t color_order, uint32_t invert_color);
/* Queues one rendered band for the display sender and returns without waiting
 * for SPI; a failed earlier transfer is reported by the next call. */
int32_t uvm_display_flush(int32_t x1, int32_t y1, int32_t x2, int32_t y2, const uint8_t *pixels, uint32_t length);
/* 1 while queued bands are still being sent; render the next frame after. */
int32_t uvm_display_busy(void);
void uvm_display_close(void);
int32_t uvm_display_set_brightness(double percent);
int32_t uvm_asset_read(uint32_t offset, uint8_t *bytes, uint32_t length);
int32_t uvm_asset_map(uint32_t offset, uint32_t length, const uint8_t **bytes, uint32_t *handle);
void uvm_asset_unmap(uint32_t handle);
int32_t uvm_console_read(uint8_t *bytes, uint32_t length);
void uvm_scheduler_yield(void);
int64_t uvm_wall_time_ms_i64(void);
int64_t uvm_monotonic_us_i64(void);
#ifdef UVM_PROFILE
uint32_t uvm_profile_cycle_count(void);
#endif
void uvm_memory_profile(uint32_t *values);
int32_t uvm_watchdog_start(uint32_t timeout_ms);
int32_t uvm_watchdog_feed(void);
int32_t uvm_watchdog_stop(void);
void uvm_delay(uint32_t milliseconds);
void uvm_reboot(void);
void uvm_firmware_main(void);
#ifdef __cplusplus
}
#endif


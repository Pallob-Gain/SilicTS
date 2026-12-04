/* SilicTS FT6336G single-pointer input. Project license not yet selected.
 * Poll only on the runtime owner. No application callbacks or allocations in ISR.
 */
#include "uvm_touch_ft6336.h"
#include "uvm_i2c.h"
#include "uvm_platform.h"
#include "uvm_display_orientation.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include <stdbool.h>

static i2c_master_dev_handle_t touch;
static uint32_t display_rotation;
static uint32_t touch_calibration;
static bool pressed;
static uint32_t last_x, last_y;
static int32_t reset_pin = -1, interrupt_pin = -1;
static int64_t next_poll;

#ifdef UVM_PROFILE
static uvm_touch_profile_t profile;
static int64_t last_read_started;
void uvm_touch_profile_read(uvm_touch_profile_t *out) {
    if (out) *out = profile;
}
void uvm_touch_profile_reset(void) {
    profile = (uvm_touch_profile_t){0};
    last_read_started = 0;
}
#endif

void uvm_touch_close(void) {
    if (touch) { if(uvm_i2c_device_close(touch)!=ESP_OK)return; touch = NULL; }
    if (reset_pin >= 0) uvm_gpio_close(reset_pin);
    if (interrupt_pin >= 0) uvm_gpio_close(interrupt_pin);
    reset_pin = interrupt_pin = -1;
    pressed = false;
    last_x = last_y = 0;
    next_poll = 0;
    display_rotation = touch_calibration = 0;
}
esp_err_t uvm_touch_open(uint32_t port, uint32_t sda, uint32_t scl, uint32_t hz,
    uint32_t address, int32_t reset, int32_t interrupt, uint32_t width, uint32_t height,
    int32_t rotation, uint32_t calibration_flags) {
    uvm_touch_close();
    if (!((width == 240 && height == 320) || (width == 320 && height == 240)) ||
        port > 1 || hz < 1 || hz > 400000 || address != 0x38 || calibration_flags > 7 || reset < -1 || interrupt < -1 ||
        (reset >= 0 && ((uint32_t)reset == sda || (uint32_t)reset == scl || reset == interrupt)) ||
        (interrupt >= 0 && ((uint32_t)interrupt == sda || (uint32_t)interrupt == scl))) return ESP_ERR_INVALID_ARG;
    if (rotation == -1) rotation = width > height ? 90 : 0;
    if (!uvm_rotation_valid(rotation) ||
        ((rotation == 90 || rotation == 270) ? width != 320 || height != 240 : width != 240 || height != 320)) return ESP_ERR_INVALID_ARG;
    display_rotation = rotation;
    touch_calibration = calibration_flags;
    esp_err_t error = ESP_OK;
    if (reset >= 0) {
        error = uvm_gpio_open(reset, 1, 0, 0);
        if (error == ESP_OK) {
            reset_pin = reset;
            error = uvm_gpio_write(reset, 0);
            if (error == ESP_OK) {
                vTaskDelay(pdMS_TO_TICKS(10));
                error = uvm_gpio_write(reset, 1);
            }
            if (error == ESP_OK) vTaskDelay(pdMS_TO_TICKS(200));
        }
    }
    if (error == ESP_OK && interrupt >= 0) {
        error = uvm_gpio_open(interrupt, 0, 0, 1);
        if (error == ESP_OK) interrupt_pin = interrupt;
    }
    if (error == ESP_OK) error = uvm_i2c_device_open(port, sda, scl, hz, address, &touch);
    /* Probe and select polling mode; INT is reserved but never calls the VM. */
    const uint8_t mode[] = { 0xA4, 0x00 };
    if (error == ESP_OK) error = i2c_master_transmit(touch, mode, sizeof(mode), 20);
    if (error != ESP_OK) uvm_touch_close();
#ifdef UVM_PROFILE
    else uvm_touch_profile_reset();
#endif
    return error;
}
int32_t uvm_touch_poll(uint32_t *x, uint32_t *y) {
    if (!touch || !x || !y) return 0;
    int64_t now = esp_timer_get_time();
    if (now < next_poll) return 0;
    next_poll = now + 20000; /* At most 50 reads/s and one 20 ms bounded I2C wait. */
    uint8_t address = 0x02, data[5];
#ifdef UVM_PROFILE
    int64_t read_started = esp_timer_get_time();
#endif
    esp_err_t error = i2c_master_transmit_receive(touch, &address, 1, data, sizeof(data), 20);
#ifdef UVM_PROFILE
    uint64_t duration = (uint64_t)(esp_timer_get_time() - read_started);
    if (profile.samples) {
        uint64_t gap = (uint64_t)(read_started - last_read_started);
        if (gap > profile.max_gap_us) profile.max_gap_us = gap;
    }
    last_read_started = read_started;
    profile.samples++;
    if (duration > profile.max_read_us) profile.max_read_us = duration;
    if (error != ESP_OK) profile.errors++;
#endif
    if (error != ESP_OK) return -1;
    uint8_t count = data[0] & 0x0F, event = data[1] >> 6;
    if (count == 0 || event == 1) {
        if (!pressed) return 0;
        pressed = false;
        *x = last_x; *y = last_y;
#ifdef UVM_PROFILE
        profile.up++;
#endif
        return 3;
    }
    if (count > 2 || event == 3) return 0;
    uint32_t px = ((data[1] & 0x0F) << 8) | data[2];
    uint32_t py = ((data[3] & 0x0F) << 8) | data[4];
    /* Sensor mounting is independent of the LCD's address-order correction.
     * Explicit touch calibration precedes the shared logical display rotation. */
    if (!uvm_touch_orientation_point(display_rotation, touch_calibration, 240, 320, px, py, x, y)) return 0;
    if (pressed && *x == last_x && *y == last_y) return 0;
    int32_t result = pressed ? 2 : 1;
#ifdef UVM_PROFILE
    if (pressed) profile.move++;
    else profile.down++;
#endif
    pressed = true;
    last_x = *x; last_y = *y;
    return result;
}

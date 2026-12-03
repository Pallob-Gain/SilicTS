/* SilicTS native I2C touch ABI v1. Project license not yet selected. */
#pragma once
#include <stdint.h>
#include "esp_err.h"

#ifdef __cplusplus
extern "C" {
#endif

esp_err_t uvm_touch_open(uint32_t port, uint32_t sda, uint32_t scl, uint32_t hz,
    uint32_t address, int32_t reset, int32_t interrupt, uint32_t width, uint32_t height,
    int32_t rotation, uint32_t calibration_flags);
void uvm_touch_close(void);
#ifdef UVM_PROFILE
/* Owner-task counters for actual I2C samples, not calls skipped by the poll gate.
 * Events count observations returned by this driver, not LVGL clicks. */
typedef struct {
    uint64_t samples, down, move, up, errors, max_gap_us, max_read_us;
} uvm_touch_profile_t;
void uvm_touch_profile_read(uvm_touch_profile_t *out);
void uvm_touch_profile_reset(void);
#endif
/* Owner-task poll: 1=down, 2=move, 3=up at last position, 0=no event,
 * -1=controller read failure. Only the first contact is tracked; no gestures. */
int32_t uvm_touch_poll(uint32_t *x, uint32_t *y);

#ifdef __cplusplus
}
#endif

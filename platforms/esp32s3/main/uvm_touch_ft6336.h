/* SilicTS bounded FT6336G input bridge. Project license not yet selected. */
#pragma once
#include <stdint.h>
#include "esp_err.h"
esp_err_t uvm_touch_open(uint32_t port, uint32_t sda, uint32_t scl, uint32_t hz,
    uint32_t address, int32_t reset, int32_t interrupt, uint32_t width, uint32_t height,
    int32_t rotation, uint32_t calibration_flags);
void uvm_touch_close(void);
/* Owner-task poll: 1=down, 2=move, 3=up at last position, 0=no event,
 * -1=controller read failure. Only the first contact is tracked; no gestures. */
int32_t uvm_touch_poll(uint32_t *x, uint32_t *y);

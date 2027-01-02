/* SilicTS native I2C touch ABI v1. MIT licensed. */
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
/* Worker acquisitions exclude owner dequeue calls. max_gap_us excludes
 * intentional interrupt-idle waits. Errors include queue overflow. */
typedef struct {
    uint64_t samples, down, move, up, errors, max_gap_us, max_read_us;
} uvm_touch_profile_t;
void uvm_touch_profile_read(uvm_touch_profile_t *out);
void uvm_touch_profile_reset(void);
/* Owner-only task lifetime high-water mark in bytes, or zero when closed. */
uint32_t uvm_touch_worker_stack_free(void);
#endif
/* Owner-task poll: 1=down, 2=move, 3=up at last position, 0=no event,
 * -1=controller read failure. Only the first contact is tracked; no gestures. */
int32_t uvm_touch_poll(uint32_t *x, uint32_t *y);

#ifdef __cplusplus
}
#endif

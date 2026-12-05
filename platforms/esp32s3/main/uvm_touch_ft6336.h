/* SilicTS bounded FT6336G input bridge. Project license not yet selected. */
#pragma once
#include <stdint.h>
#include "esp_err.h"
esp_err_t uvm_touch_open(uint32_t port, uint32_t sda, uint32_t scl, uint32_t hz,
    uint32_t address, int32_t reset, int32_t interrupt, uint32_t width, uint32_t height,
    int32_t rotation, uint32_t calibration_flags);
/* Owner-only lifecycle; removes ISR and acknowledges worker stop before I2C close. */
void uvm_touch_close(void);
#ifdef UVM_PROFILE
/* Worker hardware acquisitions, not owner dequeue calls or LVGL clicks.
 * max_gap_us excludes intentional interrupt-idle waits; fallback includes all
 * reads. errors counts I2C failures or an unrecoverable transition-queue overflow.
 * Read/reset are synchronized with acquisition and never change contact state. */
typedef struct {
    uint64_t samples, down, move, up, errors, max_gap_us, max_read_us;
} uvm_touch_profile_t;
void uvm_touch_profile_read(uvm_touch_profile_t *out);
void uvm_touch_profile_reset(void);
/* Owner-only minimum free stack bytes since task creation; 0 when closed.
 * profile reset does not reset FreeRTOS's task-lifetime high-water mark. */
uint32_t uvm_touch_worker_stack_free(void);
#endif
/* Owner-only bounded dequeue: 1=down, 2=move, 3=up at last position, 0=empty,
 * -1=read/queue failure (dispose input to avoid a stuck pointer). No I2C or wait.
 * Only the first contact is tracked; motion coalesces, down/up never overwrite. */
int32_t uvm_touch_poll(uint32_t *x, uint32_t *y);

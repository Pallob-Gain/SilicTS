/* SilicTS I2C register transfers for ESP-IDF. MIT licensed.
 * Borrow the existing device handle without allocating a wrapper or looking
 * up the bus. Only the platform converts the opaque token to a native handle. */
#pragma once
#include "uvm_i2c.h"

static inline int silicts_i2c_read_reg8(silicts_i2c_t bus, uint8_t reg,
                                        uint8_t *value, uint32_t timeout_ms) {
    return i2c_master_transmit_receive((i2c_master_dev_handle_t)bus, &reg, 1, value, 1, timeout_ms);
}
static inline int silicts_i2c_write_reg8(silicts_i2c_t bus, uint8_t reg,
                                         uint8_t value, uint32_t timeout_ms) {
    const uint8_t pair[] = {reg, value};
    return i2c_master_transmit((i2c_master_dev_handle_t)bus, pair, sizeof(pair), timeout_ms);
}

/* SilicTS owner-task I2C registry. Project license not yet selected. */
#pragma once
#include <stdint.h>
#include "driver/i2c_master.h"

#ifdef __cplusplus
extern "C" {
#endif

/* Devices share the declared controller/pins. Remove every device before
 * uvm_buses_close(); only that registry owns the bus and its GPIOs. */
esp_err_t uvm_i2c_device_open(uint32_t port, uint32_t sda, uint32_t scl,
    uint32_t hz, uint32_t address, i2c_master_dev_handle_t *device);

/* Serialized lifecycle removal; callers retain the device on failure. */
esp_err_t uvm_i2c_device_close(i2c_master_dev_handle_t device);

#ifdef __cplusplus
}
#endif

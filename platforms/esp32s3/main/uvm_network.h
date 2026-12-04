/* SilicTS owned networking transport. Project license not yet selected. */
#pragma once
#include <stdint.h>
#include <stddef.h>
#include "uvm_native_transport.h"
/* Arguments/results are owned copies. No managed pointer crosses this ABI. */
int uvm_network_submit(uint64_t token, const char *operation, const uvm_native_argument *arguments,
                       uint32_t count);
void uvm_network_cancel(uint64_t token);
void uvm_network_acknowledge(uint64_t token);
int uvm_network_next(uint64_t *token, int32_t *kind, double *number,
                     uint8_t *bytes, uint32_t capacity, uint32_t *length);
int uvm_network_shutdown(void);

/* SilicTS owned networking transport. Project license not yet selected. */
#pragma once
#include <stdint.h>
#include <stddef.h>
#include "uvm_native_transport.h"
/* Arguments/results are owned copies. No managed pointer crosses this ABI. */
/* operation is a uvm_network_operation code from uvm_network_ops.h. */
int uvm_network_submit(uint64_t token, uint32_t operation, const uvm_native_argument *arguments,
                       uint32_t count);
void uvm_network_cancel(uint64_t token);
void uvm_network_acknowledge(uint64_t token);
/* Lends the completion bytes until acknowledge/cancel of that token. */
int uvm_network_next(uint64_t *token, int32_t *kind, double *number,
                     const uint8_t **bytes, uint32_t *length);
int uvm_network_shutdown(void);

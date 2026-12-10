/* SilicTS build-selected firmware console. Project license not selected. */
#pragma once
#include <stdbool.h>
#include <stdint.h>

int32_t uvm_console_initialize(void);
#ifdef UVM_CONSOLE_INPUT
/* Test and profiling builds only: production firmware reads no console input. */
int32_t uvm_console_read(uint8_t *bytes, uint32_t length);
#endif
/* Test-mode binary frames: flushes stdio, then writes bytes unconverted. */
int32_t uvm_console_write(const uint8_t *bytes, uint32_t length);
const char *uvm_console_name(void);
bool uvm_console_uart_reserved(uint32_t port);

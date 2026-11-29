/* SilicTS build-selected firmware console. Project license not selected. */
#pragma once
#include <stdbool.h>
#include <stdint.h>

int32_t uvm_console_initialize(void);
int32_t uvm_console_read(uint8_t *bytes, uint32_t length);
const char *uvm_console_name(void);
bool uvm_console_uart_reserved(uint32_t port);

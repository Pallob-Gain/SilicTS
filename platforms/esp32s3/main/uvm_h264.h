/* SilicTS H.264 worker-only state. Project license not selected. */
#pragma once
#include <stddef.h>
#include <stdint.h>
const char *uvm_h264_decode(uint8_t *data, size_t length, uint16_t *pixels, unsigned width, unsigned height);
void uvm_h264_close(void);

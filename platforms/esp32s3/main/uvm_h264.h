/* SilicTS H.264 worker-only state. Project license not selected. */
#pragma once
#include <stddef.h>
#include <stdint.h>
#ifdef __cplusplus
extern "C" {
#endif
/* A zero-length input drains one delayed picture at a time. */
int uvm_openh264_decode(uint8_t *data, size_t length, uint16_t *pixels, unsigned width, unsigned height, const char **error);
const char *uvm_h264_decode(uint8_t *data, size_t length, uint16_t *pixels, unsigned width, unsigned height);
/* Validate and decode the next access unit without publishing RGB pixels. */
const char *uvm_h264_advance(uint8_t *data, size_t length, unsigned width, unsigned height);
void uvm_h264_close(void);
#ifdef __cplusplus
}
#endif

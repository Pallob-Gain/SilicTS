/* SilicTS FT6336G register and first-contact report protocol. MIT licensed. */
#pragma once
#include <stdint.h>

enum {
    FT6336G_ADDRESS = 0x38,
    FT6336G_MAX_HZ = 400000,
    FT6336G_WIDTH = 240,
    FT6336G_HEIGHT = 320,
    FT6336G_REPORT_REGISTER = 0x02,
    FT6336G_REPORT_BYTES = 5,
    FT6336G_MAX_CONTACTS = 2,
    FT6336G_LIFT = 1,
    FT6336G_RESERVED = 3,
    FT6336G_G_MODE = 0xA4,
    FT6336G_TRIGGERED = 1,
    FT6336G_POLLING = 0
};

/* G_MODE selects falling-edge data-ready interrupts or polling. */
#define FT6336G_SETUP(irq) { {FT6336G_G_MODE, (irq) ? FT6336G_TRIGGERED : FT6336G_POLLING} }

/* The low nibble counts up to two contacts. Use the first point. */
static inline uint8_t ft6336g_count(const uint8_t report[FT6336G_REPORT_BYTES]) {
    return report[0] & 0x0F;
}
static inline uint8_t ft6336g_event(const uint8_t report[FT6336G_REPORT_BYTES]) {
    return report[1] >> 6;
}

/* Raw 12-bit coordinates, before any mounting or display calibration. */
static inline uint32_t ft6336g_x(const uint8_t report[FT6336G_REPORT_BYTES]) {
    return ((report[1] & 0x0F) << 8) | report[2];
}
static inline uint32_t ft6336g_y(const uint8_t report[FT6336G_REPORT_BYTES]) {
    return ((report[3] & 0x0F) << 8) | report[4];
}

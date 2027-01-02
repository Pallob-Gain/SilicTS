/* SilicTS CST816S register and first-contact report protocol. MIT licensed. */
#pragma once
#include <stdint.h>

enum {
    CST816S_ADDRESS = 0x15,
    CST816S_MAX_HZ = 400000,
    CST816S_WIDTH = 240,
    CST816S_HEIGHT = 240,
    CST816S_REPORT_REGISTER = 0x02,
    CST816S_REPORT_BYTES = 5,
    CST816S_MAX_CONTACTS = 1,
    CST816S_LIFT = 1,
    CST816S_RESERVED = 3,
    CST816S_DISABLE_AUTO_SLEEP = 0xFE,
    CST816S_AUTO_RESET = 0xFB,
    CST816S_LONG_PRESS = 0xFC,
    CST816S_IRQ_CONTROL = 0xFA,
    CST816S_IRQ_TOUCH_CHANGE = 0x60
};

/* Keep the sensor awake, disable gesture resets during long drags, and
 * optionally enable touch and change interrupts. Send one pair per write. */
#define CST816S_SETUP(irq) { \
    {CST816S_DISABLE_AUTO_SLEEP, 1}, {CST816S_AUTO_RESET, 0}, {CST816S_LONG_PRESS, 0}, \
    {CST816S_IRQ_CONTROL, (irq) ? CST816S_IRQ_TOUCH_CHANGE : 0} \
}

/* The entire count byte must describe a single contact. */
static inline uint8_t cst816s_count(const uint8_t report[CST816S_REPORT_BYTES]) {
    return report[0];
}
static inline uint8_t cst816s_event(const uint8_t report[CST816S_REPORT_BYTES]) {
    return report[1] >> 6;
}

/* Raw 12-bit coordinates, before any mounting or display calibration. */
static inline uint32_t cst816s_x(const uint8_t report[CST816S_REPORT_BYTES]) {
    return ((report[1] & 0x0F) << 8) | report[2];
}
static inline uint32_t cst816s_y(const uint8_t report[CST816S_REPORT_BYTES]) {
    return ((report[3] & 0x0F) << 8) | report[4];
}

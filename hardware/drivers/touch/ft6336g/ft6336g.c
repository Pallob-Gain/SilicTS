/* SilicTS FT6336G portable I2C touch binding. MIT licensed. */
#include "ft6336g.h"

enum {
    TOUCH_WIDTH = FT6336G_WIDTH, TOUCH_HEIGHT = FT6336G_HEIGHT,
    TOUCH_ADDRESS = FT6336G_ADDRESS, TOUCH_MAX_HZ = FT6336G_MAX_HZ,
    TOUCH_REPORT_REGISTER = FT6336G_REPORT_REGISTER, TOUCH_REPORT_BYTES = FT6336G_REPORT_BYTES,
    TOUCH_MAX_CONTACTS = FT6336G_MAX_CONTACTS,
    TOUCH_LIFT = FT6336G_LIFT, TOUCH_RESERVED = FT6336G_RESERVED
};
#define TOUCH_SETUP FT6336G_SETUP
#define touch_report_count ft6336g_count
#define touch_report_event ft6336g_event
#define touch_report_x ft6336g_x
#define touch_report_y ft6336g_y

#include <SilicTS.h>

/* SilicTS CST816S portable I2C touch binding. MIT licensed. */
#include "cst816s.h"

enum {
    TOUCH_WIDTH = CST816S_WIDTH, TOUCH_HEIGHT = CST816S_HEIGHT,
    TOUCH_ADDRESS = CST816S_ADDRESS, TOUCH_MAX_HZ = CST816S_MAX_HZ,
    TOUCH_REPORT_REGISTER = CST816S_REPORT_REGISTER, TOUCH_REPORT_BYTES = CST816S_REPORT_BYTES,
    TOUCH_MAX_CONTACTS = CST816S_MAX_CONTACTS,
    TOUCH_LIFT = CST816S_LIFT, TOUCH_RESERVED = CST816S_RESERVED
};
#define TOUCH_SETUP CST816S_SETUP
#define touch_report_count cst816s_count
#define touch_report_event cst816s_event
#define touch_report_x cst816s_x
#define touch_report_y cst816s_y

#include <SilicTS.h>

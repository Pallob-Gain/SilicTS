/* uVM LVGL configuration. Project license not yet selected. */
#ifndef LV_CONF_H
#define LV_CONF_H
/* Firmware generates a package-specific inventory. Desktop builds keep every
 * existing control so one simulator can open any package without rebuilding. */
#ifdef UVM_LVGL_FIRMWARE_WIDGETS
#include "uvm_lvgl_widgets.h"
#else
#define UVM_LVGL_USE_ARC 1
#define UVM_LVGL_USE_BAR 1
#define UVM_LVGL_USE_BUTTON 1
#define UVM_LVGL_USE_BUTTONMATRIX 1
#define UVM_LVGL_USE_CALENDAR 1
#define UVM_LVGL_USE_CALENDAR_HEADER_DROPDOWN 1
#define UVM_LVGL_USE_CHART 1
#define UVM_LVGL_USE_CHECKBOX 1
#define UVM_LVGL_USE_DROPDOWN 1
#define UVM_LVGL_USE_IMAGE 1
#define UVM_LVGL_USE_KEYBOARD 1
#define UVM_LVGL_USE_SLIDER 1
#define UVM_LVGL_USE_SWITCH 1
#define UVM_LVGL_USE_TABVIEW 1
#define UVM_LVGL_USE_TEXTAREA 1
#define UVM_LVGL_USE_CANVAS2D 1
/* Desktop hosts keep LVGL's grid layout and L8, AL88 and I1 blending. The
 * renderer tests can build firmware's omissions instead (build.rs,
 * UVM_LVGL_OMIT_UNUSED_DRAW=1) to show that their pixels do not change. */
#ifdef UVM_LVGL_OMIT_UNUSED_DRAW
#define UVM_LVGL_USE_GRID 0
#define UVM_LVGL_DRAW_SW_AL88 0
#define UVM_LVGL_DRAW_SW_I1 0
#define UVM_LVGL_DRAW_SW_L8 0
#else
#define UVM_LVGL_USE_GRID 1
#define UVM_LVGL_DRAW_SW_AL88 1
#define UVM_LVGL_DRAW_SW_I1 1
#define UVM_LVGL_DRAW_SW_L8 1
#endif
#endif
#define LV_COLOR_DEPTH 32
#define LV_USE_OS LV_OS_NONE
#define LV_USE_STDLIB_MALLOC LV_STDLIB_CLIB
#define LV_USE_STDLIB_STRING LV_STDLIB_CLIB
#define LV_USE_STDLIB_SPRINTF LV_STDLIB_CLIB
#define LV_USE_LOG 0
#define LV_USE_ASSERT_NULL 0
#define LV_USE_ASSERT_MALLOC 0
#define LV_USE_ASSERT_OBJ 0
#define LV_USE_ASSERT_STYLE 0
#define LV_USE_ASSERT_MEM_INTEGRITY 0
#define LV_USE_DRAW_SW 1
#define LV_DRAW_SW_DRAW_UNIT_CNT 1
/* Displays, layers, images and Canvas2D use RGB565, RGB565A8, ARGB8888 or
 * XRGB8888; TinyTTF glyphs and masks are A8, and SilicTS lays out with flex
 * only. Firmware omits L8, AL88 and I1 blending and grid layout unless a
 * linked native library needs them (tools/firmware-widgets.mjs). */
#define LV_DRAW_SW_SUPPORT_L8 UVM_LVGL_DRAW_SW_L8
#define LV_DRAW_SW_SUPPORT_AL88 UVM_LVGL_DRAW_SW_AL88
#define LV_DRAW_SW_SUPPORT_I1 UVM_LVGL_DRAW_SW_I1
#define LV_USE_GRID UVM_LVGL_USE_GRID
#define LV_CACHE_DEF_SIZE 0
#define LV_IMAGE_HEADER_CACHE_DEF_CNT 0
#define LV_USE_TINY_TTF 1
#define LV_TINY_TTF_FILE_SUPPORT 0
#define LV_TINY_TTF_CACHE_GLYPH_CNT 0
#define LV_USE_THEME_DEFAULT 1
#define LV_THEME_DEFAULT_TRANSITION_TIME 0
#define LV_USE_THEME_SIMPLE 0
#define LV_USE_THEME_MONO 0
#define LV_USE_ANIMIMG 0
#define LV_USE_ARC UVM_LVGL_USE_ARC
#define LV_USE_BAR UVM_LVGL_USE_BAR
#define LV_USE_BUTTON UVM_LVGL_USE_BUTTON
#define LV_USE_BUTTONMATRIX UVM_LVGL_USE_BUTTONMATRIX
#define LV_USE_CALENDAR UVM_LVGL_USE_CALENDAR
#define LV_USE_CALENDAR_HEADER_DROPDOWN UVM_LVGL_USE_CALENDAR_HEADER_DROPDOWN
#define LV_USE_CALENDAR_HEADER_ARROW 0
#define LV_USE_CANVAS 0
/* Only ref/context Canvas needs the pinned native path rasterizer. */
#define LV_USE_THORVG_INTERNAL UVM_LVGL_USE_CANVAS2D
#define LV_USE_VECTOR_GRAPHIC UVM_LVGL_USE_CANVAS2D
#define LV_USE_MATRIX UVM_LVGL_USE_CANVAS2D
#define LV_USE_FLOAT UVM_LVGL_USE_CANVAS2D
#define LV_USE_LOTTIE 0
#define LV_USE_CHART UVM_LVGL_USE_CHART
#define LV_USE_CHECKBOX UVM_LVGL_USE_CHECKBOX
#define LV_USE_DROPDOWN UVM_LVGL_USE_DROPDOWN
#define LV_USE_IMAGE UVM_LVGL_USE_IMAGE
#define LV_USE_IMAGEBUTTON 0
#define LV_USE_KEYBOARD UVM_LVGL_USE_KEYBOARD
#define LV_USE_LED 0
#define LV_USE_LINE 0
#define LV_USE_LIST 0
#define LV_USE_MENU 0
#define LV_USE_MSGBOX 0
#define LV_USE_ROLLER 0
#define LV_USE_SCALE 0
#define LV_USE_SLIDER UVM_LVGL_USE_SLIDER
#define LV_USE_SPAN 0
#define LV_USE_SPINBOX 0
#define LV_USE_SPINNER 0
#define LV_USE_SWITCH UVM_LVGL_USE_SWITCH
#define LV_USE_TABLE 0
#define LV_USE_TABVIEW UVM_LVGL_USE_TABVIEW
#define LV_USE_TEXTAREA UVM_LVGL_USE_TEXTAREA
#define LV_USE_TILEVIEW 0
#define LV_USE_WIN 0
#endif

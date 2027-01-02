/* SilicTS ILI9341(V) portable panel commands. MIT licensed.
 *
 * The initialization register table is adapted from LVGL's ILI9341 driver
 * (based on LovyanGFX), distributed under the following MIT license:
 * Copyright (c) 2021 LVGL Kft
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 * The above copyright notice and this permission notice shall be included in
 * all copies or substantial portions of the Software.
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
 * THE SOFTWARE.
 */
#pragma once

#define ILI9341_SWRESET 0x01
#define ILI9341_SLPOUT 0x11
#define ILI9341_INVOFF 0x20
#define ILI9341_INVON 0x21
#define ILI9341_DISPOFF 0x28
#define ILI9341_DISPON 0x29
#define ILI9341_CASET 0x2A
#define ILI9341_PASET 0x2B
#define ILI9341_RAMWR 0x2C
#define ILI9341_MADCTL 0x36

/* Packed command, parameter count and parameter bytes. The adapter owns storage. */
#define ILI9341_INIT_COMMANDS { \
    0xCF,3,0x00,0xC1,0x30, 0xED,4,0x64,0x03,0x12,0x81, \
    0xE8,3,0x85,0x00,0x78, 0xCB,5,0x39,0x2C,0x00,0x34,0x02, \
    0xF7,1,0x20, 0xEA,2,0x00,0x00, 0xC0,1,0x23, 0xC1,1,0x10, \
    0xC5,2,0x3E,0x28, 0xC7,1,0x86, 0xB1,2,0x00,0x13, \
    0xB6,2,0x0A,0xA2, 0xF6,3,0x09,0x30,0x00, 0xF2,1,0x00, \
    0x26,1,0x01, \
    0xE0,15,0x0F,0x31,0x2B,0x0C,0x0E,0x08,0x4E,0xF1,0x37,0x07,0x10,0x03,0x0E,0x09,0x00, \
    0xE1,15,0x00,0x0E,0x14,0x03,0x11,0x07,0x31,0xC1,0x48,0x08,0x0F,0x0C,0x31,0x36,0x0F, \
    0x3A,1,0x55, /* 16-bit RGB565 over SPI. */ \
}

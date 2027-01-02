# GC9A01A native driver notices

The SilicTS SPI driver uses the panel interface supplied by the selected platform.

The register initialization values are adapted from Waveshare team's LCD_1IN28.c
V1.0, dated 2020-12-16, published as LCD_1in28.cpp in
[ESP32-S3-Touch-LCD-1.28](https://github.com/waveshareteam/ESP32-S3-Touch-LCD-1.28/blob/aa5edc3f73ee4c92e4477ab19b713d61474fd2f2/examples/arduino/examples/ESP32-S3-Touch-LCD-1.28-Test/LCD_1in28.cpp).
Copyright 2026 Waveshare; the upstream Apache License 2.0 is included in LICENSE.

Changes: packed initialization table, checked rectangles and color format,
configurable native orientation, propagated I/O errors, platform-selected panel
factory, and direct borrowed RGB565 DMA transfers. Vendor drawing loops, font
rendering, and framebuffers are not included. The project MIT license does not replace the upstream license
for the register table.

Driver ID: `gc9a01`, controller: GC9A01A, native size: 240 x 240.
Physical color/orientation calibration and display timing still require hardware
validation. The shared platform owns panel IO, DMA completion and GPIO cleanup.

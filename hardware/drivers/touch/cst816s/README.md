# CST816S native touch driver

SilicTS single-contact input package. Project license not yet selected.

This selected `i2c-touch-v1` driver supports the Waveshare ESP32-S3-Touch-LCD-1.28
(SKU 25098) sensor at address `0x15`, with a native 240 x 240 coordinate frame.
It uses the existing shared I2C registry; the board may also use that bus for its
QMI8658 sensor. It does not own or destroy the shared bus.

## Acquisition and lifecycle

The GPIO falling-edge ISR only notifies a native FreeRTOS worker. The worker
reads a five-byte contact report starting at register `0x02`; the runtime owner
dequeues bounded native down/move/up events and remains responsible for callbacks.
Neither the ISR nor worker executes TypeScript or calls LVGL.

With interrupt wiring, the worker waits indefinitely while idle. A 20 ms
active-contact check recovers a lost/coalesced release notification. Omitting the
interrupt pin uses a 20 ms worker polling fallback. Owner dequeue calls perform
no I2C transactions. The 16-entry queue coalesces motion while preserving
transitions; unrecoverable transition overflow or an I2C failure reports an input
error instead of leaving a pointer pressed. The worker stack is 4096 bytes.

Initialization disables automatic sleep (`0xFE = 1`) for predictable GUI
response, disables gesture/long-press auto-reset (`0xFB = 0`, `0xFC = 0`), and
enables touch/change low-pulse interrupts (`0xFA = 0x60`; zero without an IRQ).
This favors interaction latency over the sensor's automatic standby power saving.
Gesture classification is not exposed.

Shutdown detaches the interrupt target, removes the ISR, joins the worker, and
only then closes the I2C device and releases reset/interrupt pins. Calibration
and display rotation use the shared native orientation functions. The board's
default calibration is identity; LCD address-order corrections are independent.

## Sources and validation

Register meanings and reset polarity were checked against Waveshare's
[CST816S register description](https://files.waveshare.com/wiki/common/CST816S_register_declaration.pdf)
and [datasheet](https://files.waveshare.com/wiki/common/CST816S_Datasheet_EN.pdf).
Contact event bits and coordinates agree with the
[pinned vendor example](https://github.com/waveshareteam/ESP32-S3-Touch-LCD-1.28/blob/aa5edc3f73ee4c92e4477ab19b713d61474fd2f2/examples/arduino/examples/ESP32-S3-Touch-LCD-1.28-Test/CST816S.cpp).
The worker, queue and ownership implementation follows SilicTS's existing
FT6336G driver; no Arduino runtime or vendor gesture library is linked.

Run `node --test tests/cst816s-native.test.mjs` for native mocked-hardware tests
covering partial setup failure, IRQ ownership, press/move/release ordering,
bounded queue behavior, rotation/calibration, shared-bus cleanup and disabled
profiling code. These tests do not establish physical touch accuracy or latency.
On the actual board, check all visible edges, dragging, quick taps, release,
long holds, idle-to-touch response and restart/disposal. Hardware validation is
pending because this board is not yet available.

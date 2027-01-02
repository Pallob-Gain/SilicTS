# Round display bring-up

SilicTS 240 x 240 TSX display, touch and brightness example. Project license not selected.

The controls stay inside the circular visible area of the Waveshare
ESP32-S3-Touch-LCD-1.28, SKU 25098. RGB bars check channel order; Tap and Reset
check touch coordinates; the slider checks continuous contact, release and
backlight PWM. Zero brightness turns the backlight off; reboot restores startup brightness.

```powershell
node tools/silicts.mjs build examples/round-display/src/main.ts --target waveshare-esp32-s3-touch-lcd-1.28 --assets external -o out/round-display.uvm
node tools/silicts.mjs firmware out/round-display.uvm -o out/round-display-device
node tools/silicts.mjs run out/round-display.uvm --gui
```

Board defaults supply the driver, geometry, rotation, bus wiring and touch
calibration. To test another rotation, pass `rotation: 90` (or 180/270) to
`createDisplay({ touch, rotation: 90 })` in main.ts and rebuild.

The simulator uses the board's circular [display edge](../../docs/display-touch-guide.md#simulator-display-edges)
for drawing and touch. The application still sees a 240 × 240 framebuffer. See the
[board guide](../../hardware/boards/waveshare-esp32-s3-touch-lcd-1.28/README.md)
for wiring, UART-console requirements and the pending hardware checklist.

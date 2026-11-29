# Display orientation: package v17

Status: experimental implemented contract. UVM17 extends [UVM16](package-v16.md)
with display orientation and panel calibration. Existing instructions and the
LLVM AOT ABI are unchanged. Earlier package encodings remain supported.

## Header and payload

The 16-byte header contains magic **`UVMH`**, numeric format and package ABI version
**17**, payload byte length and CRC-32. Integers are little endian. After the complete
UVM16 payload, including its touch descriptor, append:

| Field | Encoding |
| --- | --- |
| Display orientation presence | `u8`: 0 absent, 1 present; must match display presence |
| Rotation, when present | `u16`: 0, 90, 180, or 270 clockwise degrees |
| Mirror X, when present | `u8`: 0 or 1 |
| Mirror Y, when present | `u8`: 0 or 1 |
| Color order, when present | `u8`: 0 RGB, 1 BGR |
| Color inversion, when present | `u8`: 0 or 1 |

Display width and height in the existing hardware section are the final logical
viewport dimensions. They are not swapped again when loading the package. A
240×320 ILI9341 panel therefore requires 240×320 at 0/180 degrees or 320×240 at
90/270 degrees. ST7789 dimensions must fit its 240×320 native bounds, exchanged for
quarter-turn orientations. SSD1306 currently accepts only 0/180-degree rotation;
this declaration support does not add a physical SSD1306 firmware driver.
Virtual displays retain arbitrary valid logical sizes.

Rotation describes the application orientation. Mirror and color fields are
resolved board/driver calibration. Applications can override native X/Y mirrors
using `createDisplay({ mirrorX?, mirrorY?, mirrorXY? })`; color order and inversion
remain board calibration settings. `mirrorXY` is a source-only shorthand for both
mirrors and does not swap axes. Each axis resolves its individual option first,
then the shorthand, then the matching board display default, then false. Explicit
false overrides true. Only the resolved X/Y Boolean fields are encoded, so these
source options require no package-layout change.
Mounting mirrors apply in native portrait coordinates before application rotation.
These are LCD address-order corrections, not touch-sensor calibration. FT6336G
input uses the shared rotation with its own native portrait coordinates; it does
not copy the display's mirror flags. This platform mapping correction does not
change the UVM17 encoding.
Physical hosts configure panel addressing and map touch observations to the same
logical viewport. Simulator and diagnostic input already uses logical coordinates.

Unknown rotation/color values, non-Boolean flags, a missing orientation for an
existing display, orientation without a display, incompatible geometry, truncated
descriptors, and trailing bytes are rejected before application startup. UVM16's
touch bus, address, pin ownership, and geometry checks still apply.

## Metadata and source API

UVM17 package descriptions and runtime snapshots add `rotation`, `mirrorX`,
`mirrorY`, `colorOrder` (`"rgb"` or `"bgr"`), and `invertColor` to
`application.display`. Touch remains a separate descriptor in `application.touch`,
sharing the declared hardware bus table. Moving source-level attachment does not
duplicate touch resources or change their ownership rules.

Applications attach a separately configured touch handle with
`createDisplay({ width?, height?, rotation?, mirrorX?, mirrorY?, mirrorXY?, touch? })` and call
`render(App, { display })`. The older render-level touch option remains a deprecated
source compatibility spelling; specifying touch at both locations is rejected.
Omitted dimensions/rotation resolve from applicable board display defaults during
compilation; the package always contains the resolved values. `createDisplay()`
and `createTouch()` accept omitted options for board defaults.
Mirror defaults likewise apply only to the matching onboard driver and wiring;
custom wiring resolves omitted mirror flags to false. Display mirroring does not
alter the independent touch calibration or logical simulator input.
New bootstrap GUI builds select UVM17 even when rotation/touch is omitted.

## Compatibility

UVM1–16 retain their existing encodings and orientation behavior. UVM16 retains
explicit touch absence/presence; UVM1–15 retain the older implicit Hosyond touch
rules. Older snapshots omit the new orientation fields. Recompiling source emits
resolved orientation and current board calibration; it does not modify an old
package in place. Headless programs and legacy direct TSX keep feature-based
version selection.

See the [display/touch guide](../display-touch-guide.md) for dimensions, migration,
custom wiring, and physical testing. Bytecode and host-side tests do not establish
that a particular physical panel revision has the expected calibration.

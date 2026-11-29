# UVM20: touch-controller calibration

UVM20 extends [UVM19](package-v19.md) with optional touch-axis calibration.
Instructions, widget records, and the LLVM AOT ABI are unchanged. Calibration is
immutable hardware metadata, validated before mounting the application and passed
to the physical touch adapter on each reset.

## Header and payload

The 16-byte header contains magic **`UVMK`**, numeric format and package ABI
version **20**, payload byte length, and CRC-32. Both numeric version fields must
match the magic. The length and checksum cover the complete payload, including
the calibration byte.

After the complete UVM19 native-widget descriptor table, append exactly one byte:

| Bits | Meaning |
| --- | --- |
| 0 | `mirrorX` |
| 1 | `mirrorY` |
| 2 | `swapXY` |
| 3-7 | Reserved; must be zero |

The byte is present in every UVM20 package, even when zero. A nonzero value
requires an explicit `ft6336g` touch resource with an I2C connection. Absent touch,
virtual touch, and headless packages accept only zero. Existing touch validation
still checks display geometry, controller, address, bus frequency, and pin
ownership. Reserved bits, missing bytes, extra payload bytes, and incompatible
touch resources are rejected before startup.

The compiler selects UVM20 when the resolved touch calibration contains at least
one true flag. All-false calibration is omitted from the normalized hardware
description and does not by itself upgrade an older package format. A UVM20 reader
accepts a zero byte and represents it as absent calibration.

## Coordinate contract

Calibration is independent of the LCD's UVM17 `mirrorX`/`mirrorY` address-order
settings. It applies to raw physical touch observations in this order:

1. Validate the raw sensor coordinate bounds. FT6336G uses 240 by 320 when
   `swapXY` is false, or 320 by 240 when true.
2. Swap the raw axes when `swapXY` is true, producing native portrait coordinates.
3. Apply `mirrorX` and `mirrorY` in that 240 by 320 portrait space, using
   `x = 239 - x` and `y = 319 - y` respectively.
4. Apply the existing display-rotation mapping to the logical viewport.

The display width and height remain the final logical viewport dimensions.
Calibration does not add scaling, offsets, multitouch, or gesture recognition.
Simulator and diagnostic coordinates are already logical and must not receive
this physical-controller transform a second time.

## Metadata and lifecycle

When nonzero, package descriptions and runtime snapshots add an `orientation`
object to `application.touch`:

```json
{
	"driver": "ft6336g",
	"connection": { "kind": "i2c", "bus": 1, "address": 56, "reset": 18, "interrupt": 17 },
	"orientation": { "mirrorX": false, "mirrorY": true, "swapXY": false }
}
```

The Rust platform interface exposes the same data as
`Touch.orientation: Option<TouchOrientation>` and
`ResolvedTouch.orientation: Option<TouchOrientation>`, with Boolean fields
`mirror_x`, `mirror_y`, and `swap_xy`. The AOT tooling uses the same verified
package reader and description, preserving calibration in firmware metadata
without a separate compiler interpretation.

Calibration acquires no resources of its own. Reset uses the original immutable
configuration; disposal, panic, and partial configuration failure retain the
existing touch-device-before-bus cleanup rules.

## Compatibility

UVM1-19 retain their existing byte layouts, calibration behavior, and JSON shapes.
They do not read a calibration byte and omit `application.touch.orientation`.
UVM1-15 retain implicit onboard touch where applicable; UVM16 and later retain
explicit touch presence or absence. UVM20 with zero flags produces the same
hardware metadata as an otherwise identical UVM19 package.

Host validation and coordinate tests establish the format and transform contract;
physical panel calibration still needs testing on the selected board revision.

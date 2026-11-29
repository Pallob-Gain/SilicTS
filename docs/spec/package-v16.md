# Explicit display input: package v16

Status: experimental implemented contract. UVM16 extends [UVM15](package-v15.md) with a separate optional touch-controller declaration. Existing instructions and the LLVM AOT ABI are unchanged. Earlier package encodings remain supported.

This is the historical UVM16 contract. New bootstrap GUI builds use
[UVM17](package-v17.md), which appends display orientation and attaches touch at
`createDisplay` in the preferred source API. The UVM16 encoding below stays unchanged.

## Header and payload

The 16-byte header contains magic **`UVMG`**, numeric format and package ABI version **16**, payload byte length and CRC-32. Integers are little endian. The payload retains every UVM15 section and appends the following descriptor after the raw-resource table:

| Field | Encoding |
| --- | --- |
| Touch presence | `u8`: 0 absent, 1 present |
| Driver, when present | `string`: `u32` UTF-8 byte count followed by bytes |
| Connection kind, when present | `u8`: 0 virtual, 1 I2C |
| Bus index, I2C only | `u16`, index into the existing hardware bus table |
| Device address, I2C only | `u8` |
| Reset GPIO, I2C only | `u16`; 65535 means absent |
| Interrupt GPIO, I2C only | `u16`; 65535 means absent |

The descriptor is mandatory in UVM16, even when touch is absent. At its introduction, bootstrap GUI builds used UVM16 so `render(App, { display })` explicitly leaves physical touch disabled. `render(App, { display, touch })` attaches the separately configured controller. An SDK `none` selection becomes presence 0; `none` is not an encoded driver. Headless programs and legacy direct TSX can retain their earlier package versions.

Supported driver combinations are:

- `virtual`: desktop target, connection kind 0. No physical pins or bus are claimed.
- `ft6336g`: connection kind 1, existing I2C bus at 1–400,000 Hz, address `0x38`, and an associated display sized 240×320 or 320×240. Optional reset and interrupt GPIOs are reserved exclusively when present. The bus owns SDA/SCL; the touch descriptor does not claim those pins a second time.

Touch requires a display. Unknown drivers, incompatible connections, out-of-range bus indices, malformed presence/connection tags, conflicting GPIO assignments, unsupported dimensions and trailing bytes are rejected before application startup. Physical hosts own driver setup and cleanup; the package does not contain executable touch-driver code.

## Older packages and metadata

UVM1–15 retain their previous behavior. A Hosyond package using the exact onboard ILI9341 wiring still implicitly owns FT6336G on I2C0, SDA16/SCL15, address `0x38`, reset18 and interrupt17. The runtime resolves that legacy configuration without appending a synthetic bus to its original bus table or changing existing bus indices. Other old packages do not gain a physical controller.

For UVM16, package descriptions and runtime snapshots include `application.touch` as either `null` or `{ driver, connection }`. An I2C connection includes `kind`, `bus`, `address`, `reset` and `interrupt`. Virtual connections are `null`. Earlier descriptions omit the touch field so tooling can preserve legacy board inference. The Hosyond display backlight remains a display resource even when explicit touch is absent.

The GTK simulator's mouse/keyboard activation and the diagnostic `click`/`touch` commands remain injected input. They work without a physical touch declaration and do not establish the presence, electrical behavior, or accuracy of a hardware touch controller. No application callbacks run from a hardware ISR.

## Validation

- [Portable loader, legacy compatibility, conflict and injected-input tests](../../runtime/src/hardware.rs)
- [Compiler and interpreter integration](../../tests/display-touch.test.mjs)
- [Package encoder](../../compiler/bytecode.mjs)

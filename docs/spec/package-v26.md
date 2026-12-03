# UVM26: frozen board and selected driver policy

UVM26 uses magic `UVMQ`, version 26, and required package ABI 26. It retains the UVM25 instruction and resource encodings and appends one required board-policy record after storage metadata. AOT ABI remains v5; native-library ABI1/ABI2 are unchanged.

New bootstrap builds carry this record. Older packages retain their previous validation paths. Legacy direct TSX without a bootstrap application is unchanged. Driver implementations and JSON source files are not embedded in this record.

## Encoding

All integers are little-endian. A string is a `u32` UTF-8 byte count followed by its bytes, using the existing bounded string reader. Optional pins use sentinel `65535`. The whole policy is bounded to 64 KiB.

| Order | Field | Encoding |
| --- | --- | --- |
| 1 | Policy schema version | `u8`, currently 1 |
| 2 | Build configuration digest | string, 64 lowercase hexadecimal SHA-256 characters |
| 3 | Pin capabilities and availability | `u16` count; each entry `u8` pin, `u16` capabilities, `u8` available |
| 4 | SPI ports | `u8` count, then `u8` ports |
| 5 | I2C ports | same |
| 6 | UART ports | same |
| 7 | CPU frequencies in MHz | `u8` count, then `u16` values |
| 8 | Flash capacity in MiB | `u8` |
| 9 | Console UART | `u8` presence, then `u8` port/TX/RX and `u32` baud |
| 10 | Selected onboard backlight pin | `u16` pin or sentinel |
| 11 | ADC-capable pins | `u8` count, then `u8` pins |
| 12 | Peripheral capacities | `u8` LEDC channels, PCNT units, MCPWM groups, RMT TX channels |
| 13 | Selected drivers | `u8` count, at most 2; entries below |

Pin capability bits, from least to most significant: input, output, pull-up, pull-down, open-drain, interrupt, SPI, I2C, UART, ADC. Unknown bits are invalid.

Each selected driver is encoded as:

1. ID string, package version string, and source/manifest SHA-256 string.
2. `u8` kind: display 0 or touch 1.
3. `u8` transport: virtual 0, SPI 1, I2C 2, none 3.
4. `u8` geometry presence. When present: `u16` native width, `u16` native height, `u8` exact-geometry flag, `u8` allowed rotation mask. Bits 0..3 mean 0/90/180/270 degrees. Then `u8` allowed-size count (0..16), followed by `u16` width/height pairs in native orientation. Count zero means no additional discrete-size restriction.
5. `u16` I2C address or sentinel.
6. `u32` maximum transfer frequency in Hz.

Target/chip/revision, actual buses, GPIOs, UARTs, display, touch, and storage remain in their existing application fields. Policy complements those fields; it does not override conflicting resource declarations.

## Validation and execution

The compiler validates board configuration and installed driver packages, then freezes the required limits and driver identities. Rust independently checks the bounded policy, supported platform limits, used driver geometry/transport, pin ownership, controllers, console settings, and storage bounds before execution. New boards and controllers using these contracts do not require additions to board-name or driver-name whitelists.

The digest identifies a build configuration; it is not a signature and does not grant trust to self-declared hardware capabilities. Package CRC and compiled-program identity checks remain required. Firmware construction verifies the selected native driver's content identity against installed sources. The generated firmware manifest retains the verified hardware description for upload and artifact verification.

Parsing occurs at load/mount, outside operation and rendering loops. The format adds no JSON parser, runtime package discovery, or per-transfer driver selection. Native source and dependencies are selected by the build tooling. See the [board and driver guide](../board-and-driver-guide.md).

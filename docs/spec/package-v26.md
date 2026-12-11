# UVM26: frozen board and selected driver policy

UVM26 uses magic `UVMQ`, version 26, and required package ABI 26. It retains the UVM25 instruction and resource encodings and appends one required board-policy record after storage metadata. AOT ABI remains v5; native-library ABI1/ABI2 are unchanged.

New bootstrap builds carry this record. Older packages retain their previous validation paths. Legacy direct TSX without a bootstrap application is unchanged. Driver implementations and JSON source files are not embedded in this record.

## Encoding

All integers are little-endian. A string is a `u32` UTF-8 byte count followed by its bytes, using the existing bounded string reader. Optional pins use sentinel `65535`. The whole policy is bounded to 64 KiB.

| Order | Field | Encoding |
| --- | --- | --- |
| 1 | Policy schema version | `u8`; original layout 1, extensions 2/3 described below and in UVM28 |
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

The compiler validates board configuration and installed driver packages, then freezes the required limits and driver identities. The normal Rust loader independently checks the bounded policy, supported platform limits, used driver geometry/transport, pin ownership, controllers, and storage bounds. Firmware build tools also check console and native-library resource claims. New boards and controllers using these contracts do not require additions to board-name or driver-name whitelists.

The digest identifies a build configuration; it is not a signature and does not grant trust to self-declared hardware capabilities. Safe loaders keep the package CRC check and every loader keeps compiled-program identity checks; fixed AOT firmware moves package checksums to the builder, as described below. Firmware construction verifies the selected native driver's content identity against installed sources. The generated firmware manifest retains the verified hardware description for upload and artifact verification.

### Fixed AOT firmware validation boundary

The fixed MCU build moves general static hardware validation to the development computer. The AOT CLI's `--fixed-firmware` registration path reads one bounded, owned byte snapshot and fully validates that same snapshot with the normal Rust loader before lowering native code; it does not reopen the file after validation. Console/native claims and selected driver sources are checked by the firmware builder before linking.

Current fixed AOT firmware links the stripped fixed image the builder derives from that snapshot, never the package, and loads it with the unsafe `Package::from_fixed_aot_execution_with_registries`. That loader also moves bytecode verification and every package checksum to the builder: the registration asserts at compile time that the linked image has the length and header (including the source package CRC32) it was generated with, and the ESP-IDF bootloader verifies the application image that contains it against its appended SHA-256 on every boot. The device keeps bounded parsing, native ABI/program identity, external asset/font/resource length and CRC checks, and live operation/resource safety; see [fixed execution descriptor version 2](aot-abi-v5.md#fixed-execution-descriptor-version-2).

The older hardware-only fixed loader, `Package::from_fixed_aot_bytes_with_registries`, embeds the whole package with `include_bytes!` and receives its independently emitted length and whole-file CRC32 (header included), rejecting a different length or CRC32. Only repeated general hardware-policy checks are omitted on that path, allowing their code to be removed by the linker; bounded decoding, package format and payload checksum checks, bytecode verification, native ABI/program identity, lazy asset integrity and live operation/resource safety remain enabled. Its safety contract requires the immutable bytes and registries to come from the trusted, fully checked build and match the linked native program.

On both paths, CRCs and hashes detect accidental replacement or corruption; they are not authentication or permission to accept arbitrary unvalidated packages, and the public text emitter alone does not establish this provenance. Allocation limits, bounds checks, cancellation/watchdog checkpoints and cleanup are unchanged. Neither path changes the `.uvm` encoding or AOT ABI.

Safe public loaders, desktop simulation, ordinary host registration and `--mode vm` firmware continue full on-load hardware validation, including older packages. Fixed AOT firmware can still use an older package when it has passed the full host checks; it is not a general loader for new runtime-supplied packages.

Parsing occurs at load/mount, outside operation and rendering loops. The format adds no JSON parser, runtime package discovery, or per-transfer driver selection. Native source and dependencies are selected by the build tooling. See the [board and driver guide](../board-and-driver-guide.md).

## Board policy v3: hardware memory

Policy schema v3 extends v2 (including its I2S port vector and optional audio driver) with two bytes after the I2S ports: `u8` PSRAM interface (`0` absent, `1` quad, `2` octal), then `u8` capacity in MiB. An absent interface requires zero capacity. Quad supports declared capacities 2/4/8 MiB; octal supports 4/8/16/32/64 MiB. Flash retains its existing field. Package and AOT ABI versions do not change: this is an independently versioned board-policy record.

The description JSON includes `psram: null` or `{ "sizeMiB": 2, "interface": "quad" }`; those fields and I2S ports participate in the canonical policy digest. New board files use root-level `memory.flash` and `memory.psram` declarations. The builder reconstructs these from the package; it does not reread the source board file. Policy v1/v2 retain their original bytes and historical ESP32-S3 octal/8 MiB defaults. Boards without explicit memory metadata retain their earlier policy version.

The firmware builder selects the declared PSRAM interface, uses ESP-IDF capacity auto-detection at 80 MHz, and validates the resolved Kconfig. Declared capacity is hardware metadata, not proof of the installed chip or an application memory-fit guarantee. Current ESP32-S3 firmware requires PSRAM; an explicit absent PSRAM is rejected instead of silently selecting octal. This adds no per-operation memory-mode dispatch.

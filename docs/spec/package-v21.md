# uVM package v21: board storage devices

UVM21 (`UVML`, numeric version and minimum runtime version 21) extends [UVM20](package-v20.md). Linked filesystem native operations select this version. Merely declaring board drives or importing an unused helper does not select UVM21 or reserve storage pins.

The package header, CRC, instruction set, callable metadata, and existing value representations remain unchanged. The filesystem uses existing Promise/native-call instructions and opaque native handles; it adds no opcode. Older packages decode with an empty drive table.

## Storage table

Append the following after the UVM20 touch-calibration byte. Integers are little-endian. Strings use the existing `u32` UTF-8 byte-length prefix and count toward the decoded-string budget.

| Field | Encoding |
| --- | --- |
| Drive count | `u16`, at most 4 |
| Drive name, device type, filesystem | Three strings |
| Partition present | `u8`, exactly 0 or 1 |
| Partition, when present | Label string, `u32` offset, `u32` byte size |
| Connection present | `u8`, exactly 0 or 1 |
| Connection, when present | Kind string, `u8` controller, `u8` width, `u32` frequency Hz, `u8` pin count, pin-count `u8` GPIOs |

Drive names are 1–16 lowercase ASCII letters, digits, underscores or hyphens, starting with a letter. Names are unique; reserved DOS device names are rejected for portable host paths. Partition labels follow the same length rule without hyphens and must be unique and distinct from firmware-owned labels.

Supported combinations:

- `directory` / `host`: desktop only, no partition or connection. The host supplies a private per-package directory; no absolute host path appears in the package.
- `flash` / `fatfs`: ESP32-S3 only, partition required, no connection. Offsets/sizes are 4 KiB aligned; partitions start at or beyond 8 MiB, fit the board flash, and do not overlap. Current partition sizes are 64 KiB–8 MiB. This preserves the existing first-8-MiB firmware/assets layout.
- `sdcard` / `fatfs`: connection required, no partition. `spi` uses controller 2 or 3, width 0, and exactly SCK/MOSI/MISO/CS pins. `sdmmc` uses controller 0 or 1, width 1 or 4, and CLK/CMD/D0… pins.
- `emmc` / `fatfs`: SDMMC user-data area, width 1, 4 or 8, otherwise the same connection rules. Boot/RPMB partitions are not exposed.

Storage clocks are bounded to 400 kHz–40 MHz. Pins must be exposed and unreserved, and cannot be claimed by another resource. SD SPI owns its controller exclusively in this version. All configured drives are retained when filesystem calls are linked, since a drive name may be computed at runtime.

The compiler resolves board data through generic native-binding hardware requirements. The Rust parser validates the serialized table independently before startup. Firmware generation additionally compares it with the selected board and checks generated partition layout, console/native claims and component selection.

## Native API and lifecycle

Trusted asynchronous bindings use `silicts.fs.*`, binding version 1. Their minimum package version is 21. Old packages cannot acquire these imports by rewriting the version header. File handles use existing mount-bound capability kind 17; IDs/generations are checked on use and invalidated on cleanup.

Mount/unmount/format, open/read/write/sync/close, stat/readdir/mkdir/unlink/rmdir/rename pass owned bounded payloads to a filesystem worker. Only the runtime owner settles Promises. Reset, disposal and panic cancel pending operations and retire the provider before releasing storage resources. Cancellation cannot undo filesystem writes that already completed.

Mount never formats a drive. Formatting requires a separate explicit operation on an unmounted drive. The physical implementation initially formats flash only; SD/eMMC must be provisioned externally. Firmware upload includes no filesystem image and preserves the storage partition contents.

See the [filesystem guide](../filesystem-guide.md) for API signatures, path restrictions, limits, persistence and current compatibility gaps. Interpreter/LLVM SDK behavior is covered by filesystem integration tests; [metadata tests](../../tests/filesystem-hardware.test.mjs) check selection, conflicts, malformed tables and older-version rejection. Firmware link checks and simulator tests do not establish physical SD/eMMC behavior.

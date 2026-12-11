# UVM27: font assets

UVM27 uses magic `UVMR`, format version 27 and minimum runtime version 27. The existing UVM26 layout is unchanged; the following font section follows its board/driver policy. Native AOT ABI remains v5. New bootstrap GUI applications select UVM27; headless applications retain UVM26 and legacy direct TSX retains UVM1.

All integers below are little endian. A string is a `u32` UTF-8 byte length followed by those bytes.

| Field | Encoding |
| --- | --- |
| Face count | `u16`, 1..64 |
| Each face | `u8` format (0 = TrueType glyf), `u32` byte length, `u32` whole-face CRC32, `u8` storage |
| Embedded face, storage 0 | Exactly byte-length font bytes |
| External face, storage 1 | String `assets/<64 lowercase hex digits>.ttf` |
| Family count | `u16`, 1..64 |
| Each family | `u16` normal face ID, `u16` bold face ID |
| Default family | `u16` family ID |
| Widget font reference count | `u16`, at most 4096 and at most the widget count |
| Each reference | `u16` widget ID, `u16` family ID |

IDs are zero-based. Duplicate widget references, invalid IDs, unknown format/storage values, malformed paths and trailing bytes are rejected. Each font is 12 bytes..4 MiB; aggregate font bytes are bounded to 64 MiB, and the existing 8 MiB package limit still applies. Font references are separate from style JSON and are inherited by descendants. A family may use the same face for both weights; a distinct bold face falls back to its normal face for missing characters.

The loader indexes embedded offsets or retains bounded bytes depending on its input API. External descriptors remain metadata until `load_font` is called. Loading checks exact length, CRC and the supported native TrueType profile before returning an opaque `ValidatedFont` owner. Platform mappings require an immutable address-stable lifetime; native font users must be destroyed before the owner is dropped. CRC detects changed inputs, not authenticity or parser safety.

Snapshot and description JSON add `fonts`, `fontFamilies`, and `defaultFontFamily`. Font descriptors contain `id`, `format: "ttf"`, `byteLength`, `crc32`, and `storage`; embedded descriptors include `offset`, external descriptors include `path`. Families contain numeric `normal` and `bold` IDs. Explicit widget references appear as numeric `fontFamily` fields. Font byte data is not included in snapshots, image asset commands, or HTTP resource tables.

Firmware builds select the packaged faces and omit legacy builtin fonts for UVM27. The package's asset-storage mode applies to default and custom faces alike.

The trusted fixed AOT build validates every exact font payload with the ordinary safe `load_font` path before emitting native registration. External font files are frozen from the same bytes packed into `assets.bin`; later reads of the application's original sidecars cannot substitute different inputs. `--fixed-firmware` always performs these checks, including when `--validate-fonts` was not explicitly passed.

Only a package loaded through a fixed AOT loader can use the unsafe `load_fixed_font` optimization. It requires those same build-validated immutable font bytes, retains exact length checks and byte-owner lifetimes, and omits the general TrueType structure scan on the MCU. External faces and faces of a package loaded through `from_fixed_aot_bytes_with_registries` (whose whole-file length/CRC guard remains in force) also keep their CRC check. Embedded faces of a stripped fixed image are borrowed in place without a CRC pass, because the bootloader's application hash covers the linked image; see [fixed execution descriptor version 2](aot-abi-v5.md#fixed-execution-descriptor-version-2). These guards detect corruption and mismatched artifacts; they do not authenticate arbitrary font files. Replacing a sidecar with untrusted data is outside this unsafe API's contract even if a checksum matches.

Safe `load_font`, the simulator and VM firmware retain complete supported-profile validation before exposing font bytes to the native parser. Native rasterization, bounded font caches, allocation checks, Unicode guards and numeric clamps remain present in every rendering mode. Firmware manifests record `fontValidation: "build-time"` for fixed AOT or `"load-time"` for VM mode. Artifact verification checks that policy and rejects fixed firmware containing the general `uvm_runtime::font_validation` scan.

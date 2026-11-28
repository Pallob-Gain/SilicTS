# Embedded image assets: package v5

Status: experimental uVM desktop contract. This extends [package v4](package-v4.md) with immutable RGBA8 assets and static Image widgets. Assets are part of the `.uvm` package; no runtime source paths, sidecar files, or new VM instructions are introduced.

[Package v8](package-v8.md) adds an optional external-asset record without changing this embedded encoding. The current file-based loader streams embedded data and loads individual images on demand; the native renderer uses a bounded cache for both storage modes.

[Package v7](package-v7.md) adds `serial.onData(buffer => { ... })` and immutable byte buffers while retaining this format unchanged for applications without the new API. Legacy `onReadable`/`read()` FIFO semantics remain supported.

[Package v6](package-v6.md) retains this complete payload and appends typed visibility/Progress bindings. Bundled-image applications without those later features retain UVM5. Images on hidden v6 pages retain their IDs and packaged pixels; visibility changes do not trigger another asset transfer or application remount.

## Header and compatibility

V5 uses ASCII `UVM5`, format version `5`, and native ABI `5`. The existing 16-byte little-endian header retains payload length and CRC-32/ISO-HDLC. The checksum covers application metadata and asset bytes together; it is not authentication.

The maximum entire v5 file is 8 MiB. Its header plus the application prefix before the asset-count field must fit within 1 MiB. UVM1 through UVM4 retain their exact encodings and 1 MiB file limit. Bootstrap entries with bundled Image assets and no v6 properties select UVM5; applications without either feature retain the appropriate earlier version. Legacy direct exported-`App` TSX does not support image assets.

The v5 prefix is the complete v4 payload, including UART and exception-handler counts even when zero. Existing widget records remain 7 bytes. Kind 3 is Image; its text constant must be the empty string. An Image requires an earlier View parent and cannot own children, a text binding, or an event. The existing root View and optional-display requirements remain in force.

## Asset and reference tables

After the complete v4 prefix, append a u16 asset count, at most 128. Asset IDs are their zero-based table positions. Each record contains:

| Field | Encoding and validation |
| --- | --- |
| Kind | u8, exactly 0 for RGBA8 |
| Width | u16, 1..1024 |
| Height | u16, 1..1024 |
| Byte length | u32, exactly `width × height × 4` |
| Pixels | Byte length raw bytes, in row-major R/G/B/A order |

Pixels run left-to-right and rows top-to-bottom. Each channel is an unsigned 8-bit sample. Alpha is straight/unassociated: 0 is transparent and 255 is opaque; color channels are not premultiplied. Aggregate pixel storage across assets must not exceed 4 MiB. Validate dimensions, checked byte-length arithmetic, remaining input, and aggregate limits before allocating/copying pixels. Compressed PNG bytes are not part of the package.

Then append a u16 Image-reference count, at most 4096. Each reference contains a u16 widget ID, u16 asset ID, and u8 fit: 0 = contain, 1 = cover, 2 = stretch. Every Image must have exactly one reference, and other widget kinds must have none. Reject duplicate widget references, out-of-range indices, unsupported fit values, unsupported asset kinds, truncated records, and trailing bytes.

Image style is a static JSON object with only width, height, and backgroundColor. Explicit width/height values are integers from 1 through 1024. Omitted source dimensions use natural size or infer the missing axis from the source aspect ratio, rounding half upward to a minimum of one pixel; the compiler stores both resolved dimensions. An inferred axis above 1024 is rejected. Fit defaults to contain in source and is always explicit in the binary reference table. Sources/fit/styles cannot be changed through event instructions or property updates.

As with older widget styles, Rust validates JSON syntax and bounded nesting; the compiler and renderer enforce supported style names and values. Pixel dimensions in the asset table and widget/asset references are validated independently by Rust before execution.

Asset buffers are immutable package data rather than scalar state, constant-pool strings, or VM registers. Existing string-content quotas remain separate from the asset-byte bound. None of these content limits claim a complete heap quota.

## Metadata and asset transfer

Snapshots and read-only package inspection expose asset metadata without pixel bytes:

```json
{
	"assets": [
		{ "id": 0, "kind": "rgba8", "width": 2, "height": 1, "byteLength": 8 }
	]
}
```

An Image widget record includes its ordinary id/parent/text/style fields, `kind: "Image"`, numeric `asset`, and string `fit` (`"contain"`, `"cover"`, or `"stretch"`). Metadata and references describe immutable resources; ordinary text updates still target Text or Button only.

The arrays are present for all package versions, empty for UVM1 through UVM4. Asset metadata remains visible after panic/disposal, even though active Image widgets are released.

The runtime accepts a read-only `assets` command and returns metadata with a `data` field alongside each descriptor:

```json
{
	"type": "assets",
	"assets": [
		{ "id": 0, "kind": "rgba8", "width": 2, "height": 1, "byteLength": 8, "data": "/wAA/wD/AP8=" }
	]
}
```

`data` is base64-encoded RGBA8 bytes. The command executes no application instructions and preserves pending logs, log levels, serial TX, execution metrics, and failure status. It is allowed while faulted or disposed because it reads verified package data, not active application resources. It does not reset or remount the application.

The current native host reads metadata at mount and loads individual images as needed, including for UVM5 packages. Its file-based loader records embedded offsets instead of retaining all pixels. A bounded image cache shares asset IDs across Image instances and evicts unused images when necessary; reset, panic, and disposal release it. The explicit bulk `assets` diagnostic remains available, but normal rendering does not call it. See [v8 loading rules](package-v8.md#on-demand-reads-and-cache-ownership) for the current host behavior; eager copies in the older Tk host are an archived implementation detail.

## Compiler and renderer responsibilities

The compiler resolves supported relative default PNG imports, decodes bounded source data, and bundles images actually referenced by static Image widgets. Repeated references share packaged data. Source directories are an organizational convention; the package never requires them at runtime. PNG input restrictions and the user workflow are documented in the [assets guide](../assets-guide.md).

The renderer applies static dimensions, contain/cover/stretch fitting, nearest-neighbor scaling, and alpha composition. It neither executes application expressions nor reads PNG source paths. No PNG decoder runs in the Rust VM. Physical display transfer, target-specific image formats, color-management fidelity, animation, font/audio assets, and arbitrary file APIs remain outside this milestone.

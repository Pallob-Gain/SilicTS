# External assets and lazy loading: package v8

Status: experimental uVM desktop contract. This extends [package v7](package-v7.md) with external RGBA8 asset records. The build chooses `--assets embedded` (default) or `--assets external`. Referenced external images select UVM8; builds without external images keep their earlier feature-selected format. No new VM instruction or application filesystem API is introduced.

[Package v9](package-v9.md) adds ordinary callable functions and native GPIO bindings while retaining these asset records and loading rules. Builds using those features select UVM9 regardless of asset storage mode.

## Header and asset records

The existing 16-byte header uses magic `UVM8`, format version 8, native ABI 8, payload length, and CRC-32/ISO-HDLC. The payload contains the complete UVM7 table sequence. Only the asset-record encoding gains a new kind; the image references, property bindings, Progress descriptors, and UART data-callback tables retain their existing order and encoding, including empty counts.

Each asset starts with:

| Field | Encoding |
| --- | --- |
| Kind | u8: 0 for embedded RGBA8, 1 for external RGBA8 |
| Width | u16, 1..1024 |
| Height | u16, 1..1024 |
| Byte length | u32, exactly width × height × 4 |

Kind 0 then contains exactly byte-length raw RGBA8 bytes, as in UVM5. Kind 1 instead contains:

| Field | Encoding |
| --- | --- |
| Relative path | u32 byte length followed by UTF-8 bytes |
| Pixel checksum | u32 CRC-32/ISO-HDLC of the external RGBA8 bytes |

An external path must exactly match `assets/` followed by 64 lowercase hexadecimal characters and `.rgba8`. Absolute paths, parent traversal, backslashes, extra components, alternate extensions, and arbitrary names are rejected. The compiler generates the basename from SHA-256 of u16LE width, u16LE height, then raw RGBA8 pixels. The runtime validates the name grammar and the declared pixel CRC; the name and CRC are not package authentication.

Pixels retain the row-major, straight-alpha RGBA8 representation from UVM5. External files contain only those bytes, without a PNG header or another asset header. PNG decoding remains a compilation task.

The package file limit remains 8 MiB, with a 1 MiB executable prefix before the asset table. At most 128 assets are allowed. Embedded pixels retain a 4 MiB aggregate sublimit; a manifest containing external assets may describe at most 64 MiB of total pixel data. A single asset can be at most 4 MiB. These describe storage bounds, independently of the renderer cache budget.

The compiler emits one selected storage mode per build; the loader also validates mixed kind-0/kind-1 tables. Older UVM5–UVM7 records retain their original limits and encoding. All existing widget-reference, handler, dataflow, hardware, and instruction checks still apply.

## Publication and relocation

External assets are published below `assets/` beside the output package, before the package is replaced. Identical existing content may be reused; conflicting content is rejected. A failed build cannot publish a package referencing assets that were not successfully written. The builder does not delete other packages' assets or remove previous build generations.

Move the `.uvm` file together with its adjacent `assets/` directory. Runtime resolution is relative to the package, independently of the working directory. Desktop hosts accept regular asset files confined to that directory and reject symlinks/reparse-point escapes. Application source paths are never consulted.

## On-demand reads and cache ownership

File-based package loading validates the package CRC in bounded chunks and records embedded pixel offsets without retaining every image in RAM. The portable runtime exposes metadata and one-asset reads; platform hosts supply the external-file reader. Existing in-memory `Package::from_bytes` callers retain their eager embedded-buffer behavior because they already supply the complete package bytes.

An embedded asset read checks its recorded length and checksum. An external read checks the exact declared byte length and pixel CRC before returning pixels. Missing, truncated, oversized, or changed external files fail when read; metadata inspection does not need all external images to be present. Neither path evaluates application code.

The native renderer reads only images needed by visible widgets. The GTK4 host caches one Cairo image surface per asset ID under a least-recently-used byte budget, defaults to 4 MiB, and evicts unused images when space is needed. `--asset-cache-mib 1..64` overrides the host budget. Visible assets are counted once even when several widgets reference them. A visible working set larger than the budget produces a host error rather than silently exceeding the limit. Reset, panic, disposal, and window closure release the image cache.

The cache accounts for four bytes per pixel, not total process or graphics-driver memory. The GTK4 renderer converts loaded RGBA buffers in place to Cairo's premultiplied ARGB32 storage. Display drawing buffers, fonts, and native graphics overhead are additional allocations. Lazy loading reduces resident image data; it does not imply zero-copy flash mapping or an embedded heap guarantee. MCU storage backends remain future work.

## Metadata and diagnostic protocol

Existing embedded metadata retains its shape. External descriptors additionally expose `storage: "external"`, `path`, and numeric `crc32`, alongside `id`, `kind: "rgba8"`, `width`, `height`, and `byteLength`.

`asset ID` returns one descriptor with base64 pixels:

```json
{
	"type": "asset",
	"asset": { "id": 0, "kind": "rgba8", "width": 1, "height": 1, "byteLength": 4, "data": "/wAA/w==" }
}
```

The external storage fields are included for external descriptors. Invalid IDs and read failures return a command error. The older `assets` command keeps its array response, but rejects catalogs whose total pixels exceed 4 MiB before loading anything. This bulk diagnostic command is deliberately eager; the native simulator never uses it to mount an application.

Both asset commands preserve logs, serial TX, metrics, failure state, and application resources. They remain available after disposal or panic and never reset the application. A native rendering read failure appears in the host console, stops application interaction/serial transport, and leaves Reset available; it is not a catchable TypeScript exception.

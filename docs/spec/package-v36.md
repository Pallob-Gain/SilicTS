# SilicTS package v36

UVM36 uses magic `UVMa` and numeric format/minimum reader version 36. The
four-byte magic ran out of capital letters at `UVMZ`, so v36 continues with
lowercase letters. It retains the v35 sections and adds two image pixel formats.

A package selects v36 only when it contains an image in one of the new formats.
The compiler emits them for every target with an RGB565 panel, which today means
every firmware board target. Desktop-target builds keep RGBA8 images and their
previous format, so simulator packages are unchanged.

## Why

Every firmware display is an RGB565 panel. Before v36 the board converted each
RGBA8 image when it first showed it: four bytes per pixel to read from flash or
the SD card, a conversion pass, and a cached ARGB8888 copy that LVGL blended
onto the RGB565 frame. The compiler now converts once, so the board reads 2 or 3
bytes per pixel and caches them as they are.

## Asset records

The asset kind byte keeps its meaning in bit 0 and gains a format above it:

| Bits | Meaning | Since |
| --- | --- | --- |
| 0 | 0 embedded, 1 external | v8 (embedded since v5) |
| 1–7 | Pixel format: 0 RGBA8, 1 RGB565, 2 RGB565A8 | v36 |

So kinds 0 and 1 remain embedded and external RGBA8, kinds 2 and 3 are
embedded and external RGB565, and kinds 4 and 5 are embedded and external
RGB565A8. The loader rejects formats 1 and 2 in packages older than v36, and
any other format in every version. Width, height, byte length and the
embedded/external fields are unchanged.

| Format | Bytes | Layout |
| --- | --- | --- |
| RGBA8 | `width × height × 4` | Row-major straight-alpha R, G, B, A bytes (v5) |
| RGB565 | `width × height × 2` | Row-major little-endian RGB565, every pixel opaque |
| RGB565A8 | `width × height × 3` | The RGB565 plane, then one alpha byte per pixel in the same order |

The byte length must equal the format's size exactly. RGB565A8 is LVGL's own
layout: an alpha row is half the length of an RGB565 row in bytes.

The compiler keeps each channel's top 5, 6 and 5 bits:
`((r & 0xF8) << 8) | ((g & 0xFC) << 3) | (b >> 3)`. This is the same truncation
LVGL applies when it draws RGBA8 onto an RGB565 frame, so an unscaled opaque
image looks identical in both formats. An image whose pixels all have alpha 255
uses RGB565; any other alpha value selects RGB565A8. Alpha stays straight, not
premultiplied.

## External files

An external image path is `assets/` followed by 64 lowercase hexadecimal digits,
a dot and the format name: `.rgba8`, `.rgb565` or `.rgb565a8`. The extension
must match the record's format. The digest is SHA-256 of u16LE width, u16LE
height and the stored bytes. The files hold only those bytes. Hosts accept the
same three extensions beside `.bin` web resources and `.ttf` fonts.

## Limits and cache

Storage limits count stored bytes, so the 4 MiB embedded and 64 MiB external
limits hold more panel-format images. The renderer's image cache also counts
stored bytes. A 320×240 opaque image therefore occupies 153,600 bytes instead
of 307,200.

## Rendering

The LVGL renderer passes RGB565 and RGB565A8 pixels to LVGL without conversion.
Unscaled opaque pixels draw exactly as their RGBA8 form would, and translucent
pixels within one step of each channel, from blend rounding. Scaled images can
differ in a few rows: LVGL scales in strips of rows whose height depends on bytes
per pixel, and each strip rounds its source-row step separately, so a row may
sample the neighbouring source row. The GTK simulator renders v36 packages built
for a board target as well.

## Metadata

Console and snapshot descriptors report `kind` as `"rgba8"`, `"rgb565"` or
`"rgb565a8"`, and `byteLength` as the stored size. The bulk `assets` command
returns the stored bytes in base64.

See the [assets guide](../assets-guide.md),
[package v5](package-v5.md) for embedded records and
[package v8](package-v8.md) for external records.

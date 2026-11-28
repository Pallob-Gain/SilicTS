# Embed static images in the application package

The original single-file decision below is extended by [decision 0007](0007-asset-storage-and-cache.md): builds may now use external resources, and the native renderer loads images on demand into a bounded cache. UVM5 embedded encoding remains unchanged.

Status: implemented desktop image milestone; device image storage/rendering remains future work.

Applications import PNGs as typed compile-time assets and reference them from static Image widgets. The compiler decodes the referenced images to RGBA8 and embeds deduplicated immutable pixel data in UVM5. The [assets guide](../assets-guide.md) describes source organization and usage; [package v5](../spec/package-v5.md) defines the binary and desktop transfer contract.

A single `.uvm` file keeps code, widget references, and images versioned together. The runtime validates one artifact and its CRC without reopening source paths or discovering sidecar files. Files merely placed in a source assets directory are not copied automatically. Asset names and source paths are not executable runtime file access.

Sidecar bundles could support separate large-asset updates, but would require an explicit deployment, integrity, path-resolution, and activation design. Those concerns are deferred until the device filesystem/update model exists. RGBA8 similarly gives the current renderer a simple bounded pixel representation while leaving compression, flash mapping, palettes, and device-specific formats for a later measured design.

The runtime owns validated immutable assets and references; the native Rust renderer fetches pixels once and owns cached image surfaces. Reset/panic/disposal release native objects without mutating the package. Images add no new opcodes, general object values, dynamic sources, or filesystem API. Fonts, audio, animation, SVG, JPEG, and generic raw assets remain unsupported.

V5 expands the total file limit to 8 MiB but retains a 1 MiB application prefix and 4 MiB aggregate pixel limit. Older formats remain unchanged. These limits bound package contents, not total renderer memory or MCU memory requirements. Tests should distinguish import/decoder rejection, package/reference validation, and native rendering/lifecycle from future hardware performance claims.

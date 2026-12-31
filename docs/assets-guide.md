# Images, web resources, storage, and memory

Fonts also follow `--assets embedded|external`, including the default display fonts. Import a `.ttf` into `style.fontFamily`; see the [font asset guide](font-assets-guide.md) for inheritance, native flash mapping and supported formats. New bootstrap GUI packages use UVM27, superseding the older feature-version examples below.

Web resources use a separate byte-preserving path from display images. Build with `--public-dir DIR` to package CSS, original PNG/SVG files, static HTML, or other regular files under routes relative to that directory. `--assets embedded|external` applies to both paths. Display PNG imports still become decoded pixels; files in the public directory retain their original bytes.

```sh
node tools/silicts.mjs build examples/wifi-server/src/main.ts --target desktop --public-dir examples/wifi-server/public --assets external -o out/wifi-server-desktop.uvm
```

Use `await response.file('/styles.css')` from an HTTP handler, or inspect/read bounded ranges with `@silicts/resources.info(route)` and `read(id, offset, maxBytes)`. Reads return at most 4096 bytes. File/flash mounts index embedded offsets and verify checksums without retaining whole resources; external files are verified on first use and then read by range. Keep generated sidecars immutable while mounted and restart after a rebuild. Metadata lookup does not load file bytes.

External web files use `assets/<sha256>.bin`; their routes and MIME types live in the UVM15 manifest. AOT builds copy declared sidecars beside the executable. Firmware builds pack them into the same assets partition as declared image files; the manifest-based uploader includes that partition. Source directories are never accessed at runtime. The [UVM15 specification](spec/package-v15.md) defines resource limits, integrity, and path confinement; the [Wi-Fi example](../examples/wifi-server/README.md) demonstrates serving them.

The remainder of this guide covers retained-display images.

Import a PNG in a bootstrap TypeScript/TSX application and use it as an `Image` source. The compiler decodes referenced PNGs to the target display's pixel format: RGBA8 for desktop builds, and the RGB565 panel format for firmware board targets (see [below](#panel-format-on-boards)). Choose whether those pixels are embedded in the `.uvm` package or published in an adjacent `assets/` directory. In either mode, the native simulator reads image pixels on demand and bounds its image cache; it never reopens source PNGs.

## Try the example

```sh
npm run build:assets
node tools/silicts.mjs inspect out/assets.uvm
node tools/silicts.mjs run out/assets.uvm
```

The [assets example](../examples/assets/src/main.tsx) demonstrates images alongside a reactive text/button interface. The default build embeds its images, so copying that `.uvm` file is sufficient. The selected runtime and simulator must support the generated package version.

## Choose storage during compilation

```sh
# One self-contained package (the default).
node tools/silicts.mjs build examples/smart-hub/src/main.ts --assets embedded -o out/smart-hub.uvm

# Small application package with adjacent compiled image files.
node tools/silicts.mjs build examples/smart-hub/src/main.ts --assets external -o out/smart-hub.uvm
node tools/silicts.mjs run out/smart-hub.uvm --asset-cache-mib 4
```

| Mode | Output to deploy together | Storage tradeoff |
| --- | --- | --- |
| `embedded` | The `.uvm` file | Convenient single-file distribution; images increase package size |
| `external` | The `.uvm` file and adjacent `assets/` directory | Small bytecode package; image files can share content between builds |

External images use UVM8 and generated content-addressed filenames such as `assets/<64-hex-digits>.rgba8`, or `.rgb565`/`.rgb565a8` for board targets. They contain compiler-converted pixels, not original PNGs. Keep the generated names and deploy the directory beside the package; lookup is independent of the current working directory. The compiler writes all image files before replacing the package and never deletes unrelated or previous assets. A reused filename must contain the exact expected bytes.

External mode reduces the `.uvm` file size, not total image storage. A future compressed or device-specific format could reduce storage further. Embedded builds keep their feature-selected UVM5/UVM6/UVM7 encoding; choosing external mode without any used images does not force a new format.

## Load only the images in use

The file loader scans package checksums in bounded chunks, retains the executable and asset descriptors, and records locations of embedded pixels. External descriptors identify files to read later. Neither the standalone runtime nor native simulator preloads every image at startup.

The shared LVGL renderer requests images that are visible within the display and their parent clips. It converts loaded RGBA8 pixels in place to straight-alpha BGRA8888, uses board-target RGB565 pixels as stored, and retains that single buffer. Repeated references share its LVGL image descriptor data. Images for previous pages can stay in a least-recently-used cache until space is needed; hidden images are then evicted and read again when needed.

The default cache limit is **4 MiB** of stored pixel data: four bytes per pixel for RGBA8, two for RGB565 and three for RGB565A8. Set `--asset-cache-mib N` on `run` for a limit from 1 through 64 MiB. The Runtime inspector shows resident image bytes, image count, and the configured limit. If all images needed by one visible screen exceed that limit, the host reports an error; reduce that screen's image dimensions or raise the cache limit. Reset, panic, disposal, and closing the simulator release cached images.

This is a pixel-cache budget, not total RAM usage: executable state, display drawing buffers, fonts, windowing, and GTK/compositor overhead also consume memory. The loaded image buffer becomes the cached LVGL image data instead of keeping a second decoded copy. `Package::from_bytes` remains an eager API for callers that already hold a whole package in memory. The native file-based launch path uses the streaming loader. The diagnostic bulk `assets` command is also deliberately eager and bounded; normal rendering requests individual assets.

## Organize source files

An `assets/` directory is a convention, not a special compiler input directory:

```text
my-application/
  main.ts
  app.tsx
  assets/
    logo.png
    status.png
```

Use a relative default import from the module that uses the image. Supported source images can live in other directories as well. The compiler packages images referenced by Image widgets, rather than copying every file in an assets directory; unused imports are neither decoded nor bundled. Repeated paths and identical decoded dimensions/pixels share packaged data. Ordinary TypeScript module imports retain their existing named-import restrictions.

For example, `app.tsx` can contain:

```tsx
// SilicTS image example. Project license not yet selected.
import { Image, View } from '@silicts/ui';
import logo from './assets/logo.png';

export function App() {
	return (
		<View style={{ padding: 12, backgroundColor: '#101820' }}>
			<Image source={logo} fit="contain" style={{ width: 64, height: 64 }} />
		</View>
	);
}
```

Import that component from a bootstrap `main.ts`, attach an optional touch resource to `createDisplay({ width, height, touch })`, and call `render(App, { display })` as in the [application guide](application-guide.md#display-application). For display-only applications, omit the display's `touch`; see [display and touch setup](display-touch-guide.md). A local component in a bootstrap `.tsx` entry works too. Legacy direct exported-`App` TSX builds do not support Image assets.

The PNG import is a typed, compile-time `ImageSource` handle; static const aliases are supported. It is not a filename string, a general runtime object, or a filesystem API. Image source and fit are static; changing them requires rebuilding the package. An Image has no children, click handler, or reactive binding. Use adjacent Text and Button widgets for labels and interactions.

## Size, fit, and transparency

Image styles accept only `width`, `height`, and `backgroundColor`. Explicit dimensions are integers from 1 through 1024 logical pixels. With neither dimension set, the image uses its natural size. With one dimension set, the other is inferred from the source aspect ratio and rounded to the nearest pixel, with a minimum of one. If that inferred dimension exceeds 1024, provide both dimensions within the limit. Container styles, padding, text color, and font size do not apply to Image.

| `fit` | Behavior within the image rectangle |
| --- | --- |
| `contain` (default) | Preserve aspect ratio, center the complete image, and leave background where needed |
| `cover` | Preserve aspect ratio, center the image, and crop excess pixels to fill the rectangle |
| `stretch` | Fill the rectangle without preserving aspect ratio |

The desktop renderer uses nearest-neighbor scaling. Transparency comes from straight-alpha pixels (RGBA8, or the RGB565A8 alpha plane) and is displayed against the image's background. Preview resizing does not alter the compiled image or its static dimensions. LVGL draws both the desktop and firmware scenes. RGB565 output has lower color precision than the desktop framebuffer; color management is not implemented.

## Supported inputs and limits

The initial asset type is non-interlaced static PNG, decoded during compilation with pinned pngjs 7.0.0. The supported input combinations are:

| PNG color type | Supported bit depths |
| --- | --- |
| Grayscale (0) | 1, 2, 4, 8, 16 |
| RGB (2) | 8, 16 |
| Indexed/palette (3) | 1, 2, 4, 8 |
| Grayscale with alpha (4) | 8, 16 |
| RGBA (6) | 8, 16 |

Source files must be regular files no larger than 8 MiB. Preflight checks the PNG signature, chunks/CRCs, dimensions, supported header values, palette/transparency layout, and bounded decompressed size before decoding. Sample data is normalized to RGBA8 without applying gamma or color-profile transformations. Transparent palette/color inputs are supported; this is not a color-management implementation.

Interlaced PNG, animated PNG, SVG, JPEG, audio, arbitrary raw image imports and URL image sources are unsupported. Convert unsupported image formats to a supported static PNG before importing them. No separate Icon component, animation or tint API is provided; a small PNG uses the same Image widget. TrueType imports use the separate [font asset API](font-assets-guide.md), and application files use [the filesystem API](filesystem-guide.md).

The package allows at most 128 assets and dimensions from 1 through 1024 on each axis. Embedded pixels have a 4 MiB aggregate limit; external catalogs may describe up to 64 MiB. Each desktop image uses exactly `width × height × 4` bytes, regardless of how small its compressed source PNG was; board targets use 2 bytes per pixel for opaque images and 3 for images with transparency. A 320×240 image therefore occupies 307,200 pixel bytes on desktop and 153,600 in an opaque board build. Image/widget metadata and application code use additional space. These storage limits are separate from the resident cache limit.

UVM5–UVM8 package files may be at most 8 MiB, while the header and pre-asset application prefix retain a 1 MiB limit. UVM1–UVM4 retain their 1 MiB file limit. External image bytes are outside the package-file limit. Desktop builds store RGBA8; board targets store the panel format described below. Image compression and zero-copy image flash mapping remain future work; packaged fonts already support direct flash-backed access.

Build-time image errors stop compilation. Runtime package validation checks dimensions, byte counts, asset references, and Image restrictions before executing startup. Each image read checks exact length and checksum before caching. Missing or changed external files report an error when needed, including after cache eviction; metadata inspection can succeed without reading them. Windows and Linux hosts confine external lookup to the generated adjacent directory and reject symlink/reparse-point escapes; other systems require an equivalent provider. CRC detects corruption, not malicious package replacement or authenticity.

LVGL scales each Image instance while drawing, so differently sized copies reuse the same source pixel buffer. Reset reads resources again as needed; the application should treat packaged and external assets as immutable between builds.

## Panel format on boards

Every firmware display is an RGB565 panel, so a build for a board target converts images at compile time, not on the device. Opaque images become little-endian RGB565 (2 bytes per pixel). Images with any transparency become RGB565A8: the RGB565 plane followed by one alpha byte per pixel. Each channel keeps its top 5, 6 or 5 bits, the same truncation LVGL applies when it draws RGBA8 onto RGB565, so an unscaled opaque image looks the same as before. The device then reads half or three quarters of the bytes, skips the conversion pass and caches the pixels as stored.

These packages use UVM36 (`UVMa`). Desktop builds keep RGBA8 and their earlier format. The GTK simulator can still run a board build: LVGL draws the panel formats directly. See [package v36](spec/package-v36.md) for the encoding.

See [package v5](spec/package-v5.md) for embedded encoding, [package v8](spec/package-v8.md) for external records and lazy reads, [package v36](spec/package-v36.md) for panel-format images, and [the asset storage decision](decisions/0007-asset-storage-and-cache.md) for the design.

# Font assets

Display fonts are static assets selected in TSX styles. A font is inherited by descendant text and native widgets, alongside `fontSize` and `fontWeight`:

```tsx
import { View, Text, Button } from '@silicts/ui';
import regular from './assets/dashboard.ttf';
import bold from './assets/dashboard-bold.ttf';

export function App() {
	return <View style={{ fontFamily: { normal: regular, bold }, fontSize: 16 }}>
		<Text style={{ fontSize: 20, fontWeight: 'bold' }}>Monthly target</Text>
		<Button>Continue</Button>
	</View>;
}
```

Use the normal `main.ts` bootstrap with `createDisplay` and `render`. Direct legacy `App.tsx` entry packages retain their existing fonts; custom font imports require a bootstrap entry.

`fontFamily: regular` also works. That exact face serves both normal and bold text, without synthetic emboldening. With a two-face family, missing bold glyphs fall back to its normal face. An omitted family inherits its parent's family. An application without a root custom family retains the existing DejaVu Sans regular and Montserrat Bold defaults. Setting a root family removes those default faces unless another explicit reference needs their bytes. Imported faces are deduplicated by content; unused imports do not load or package a file.

A bold face is packaged only when text can be bold: some static style sets `fontWeight: 'bold'`, or a reactive style computes `fontWeight`. Otherwise every family uses its normal face for both weights, which renders the same text, and the bold faces (including the default Montserrat Bold) are left out of the package and its external assets. Families that then name the same face share one table entry. The firmware builder and `verify-firmware` reject a package whose font table holds a face that no style can select (`firmware.json` `fontSelection`); rebuild such a package from source.

## Storage

The default faces come from the pinned LVGL setup. Run `python platforms/lvgl/setup.py`
once if that cache has not been installed; a missing font produces an explicit
build error. A root custom family uses its imported files instead.

```sh
node tools/silicts.mjs build examples/widgets/main.ts --target hosyond-esp32s3-2.8cap --assets external -o out/widgets.uvm
node tools/silicts.mjs firmware out/widgets.uvm -o out/widgets-device --console usb
node tools/upload-firmware.mjs --directory out/widgets-device --port COM46
```

`--assets embedded` includes font bytes in the `.uvm` package. `--assets external` writes `assets/<sha256>.ttf` beside the package, including the default fonts when selected. Firmware assembly packs referenced sidecars into `assets.bin`; the ordinary manifest-based uploader flashes it together with the application. Font assets are separate from HTTP public resources and are not served automatically.

Moving fonts outside `firmware.bin` reduces the application image, but does not by itself reduce total flash usage. Choosing a smaller font family and excluding unnecessary faces reduces total storage. Fonts retain their glyph sets; the compiler does not silently remove characters that dynamic text might use. External assets must fit the selected flash partition.

## Native rendering and memory

The ESP32 maps external fonts into its flash address space once when the renderer mounts. Embedded fixed AOT fonts are borrowed directly from the immutable program image. Neither path copies the complete font into RAM. LVGL receives stable native pointers; character rendering performs no filesystem lookup, resource lookup, or VM call. Font instances are cached by face, fallback and size. Reset and disposal destroy native font objects before releasing their mappings.

Desktop hosts read each selected font into immutable owned memory once. Images continue using their independent bounded image cache. The simulator and VM firmware validate font structure and integrity when loading a face, outside the redraw loop.

Glyph bitmaps use an on-demand 8 KiB cache per native face/size instance. Set the
build environment variable `UVM_TTF_CACHE_BYTES=0` to disable it, or select a budget
within 0..65536 bytes. The maximum 128 instances can retain 1 MiB of charged data
at the default setting, plus allocator overhead; typical applications use fewer.
Oversized glyphs and cache allocation failures fall back to transient rendering.
See the measured speed and memory tradeoffs in the validation report below.

Fixed AOT firmware validates the exact packaged font bytes during the build. External font validation uses a frozen copy of the payload packed into `assets.bin`. The MCU then checks each face's length before borrowing or mapping those immutable bytes, and the CRC of external faces (and of faces in packages loaded by `from_fixed_aot_bytes_with_registries`); it does not repeat the general TrueType structure scan. Embedded faces of a stripped fixed image (`SFXI`) are borrowed in place without a CRC, because the bootloader's application SHA-256 covers them; see [fixed execution descriptor version 3](spec/aot-abi-v5.md#fixed-execution-descriptor-version-4). This removes validation code and startup work from the device without changing the native rasterizer or glyph cache. Safe font-loading APIs still validate structure. CRC and image-hash checks detect accidental corruption, not authenticity, and this optimization cannot be used for arbitrary downloaded fonts.

The supported input is a single static TrueType `.ttf` with `glyf` outlines. TTC collections, CFF/OTF, WOFF, variable fonts, and unsupported outline/table profiles are rejected. Each face is limited to 4 MiB, with at most 64 faces and 64 families. Font sizes are 0..256 logical pixels; zero renders as one pixel. Family selection is static, not a runtime string or dynamically loaded URL. The native parser's supported table and outline structures are checked before use; a checksum alone is not treated as font validation.

New bootstrap GUI packages use [UVM27](spec/package-v27.md). Headless applications remain UVM26 and do not link fonts or LVGL. Older GUI packages remain supported through the legacy builtin-font path.

See [device measurements and validation](font-assets-validation.md) for timing, memory, flash-size results and reproduction commands. Display-transfer timing alone does not measure text rasterization or touch-to-photon latency.

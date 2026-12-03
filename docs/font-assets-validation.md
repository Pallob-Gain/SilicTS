# Font asset validation and measurements

Measured on 2026-12-03 with the Hosyond ESP32-S3 2.8-inch board on COM46,
240 MHz, USB console, LLVM `-O2`, and the widgets application. These are device
measurements, not desktop timing estimates. See the [font guide](font-assets-guide.md)
for the API and storage options.

## Text rendering

The profiling-only `text-benchmark 3` command renders an isolated 320 × 240
RGB565 scene with 18 labels, three sizes and two font weights. Seven samples
follow one warmup. Values below are medians; redraw/update totals are divided
by three. Its discard sink excludes LCD SPI transfers and physical input latency.

| Configuration | Cold scene, ms | Full redraw, ms/frame | Changing text, ms/frame |
| --- | ---: | ---: | ---: |
| Previous builtin-font firmware | 194.243 | 95.519 | 106.240 |
| External fonts, corrected parser, no bitmap cache | 236.587 | 113.023 | 123.140 |
| External fonts, 2 KiB cache per instance | 239.075 | 113.511 | 128.224 |
| External fonts, selected 8 KiB cache per instance | 198.271 | 48.619 | 60.611 |

The selected configuration reduced repeated redraw time by 49.1% and changing
text time by 43.0% relative to the previous firmware. Cold scene creation was
2.1% slower. This is not a claim that every application or every frame is faster.

The old pinned TrueType parser used incorrect GPOS offsets that disabled kerning
for both default faces. The new renderer fixes those offsets, so the old and new
builds do not perform exactly the same work. Against the corrected **uncached**
renderer, the 8 KiB cache reduces redraw time by 57.0% and changing text time by
50.8%. Cached and uncached corrected renderers produce identical pixels across
42 test scenes, including missing glyphs and sizes from 8 to 256 pixels.

The 2 KiB trial was rejected because it could not retain this scene's glyph
working set. The 8 KiB budget is allocated on demand per native face/size instance;
it is not an 8 KiB whole-font copy. The maximum 128 instances can retain at most
1 MiB of charged cache payload, plus allocator and empty-cache overhead. Smaller
programs use fewer instances. `UVM_TTF_CACHE_BYTES=0` disables bitmap caching for
memory-constrained builds. Oversized glyphs and failed cache allocations retain
the uncached rendering path.

## Flash and memory

For the same widgets example with text profiling enabled:

| Payload | Previous firmware | Selected external-font firmware |
| --- | ---: | ---: |
| Application image | 2,090,944 bytes | 1,235,264 bytes |
| External assets | 111,104 bytes | 976,956 bytes |
| Application plus assets | 2,202,048 bytes | 2,212,220 bytes |

The application image shrank by 855,680 bytes (40.9%). Total application-plus-asset
storage grew by 10,172 bytes (0.46%): moving the same 865,852 font bytes does not
remove them from flash. The new metadata, mapping and rendering support has a
small code cost. Supplying a smaller root font family excludes the defaults and
can reduce total storage; the compiler does not silently discard dynamic glyphs.
These totals exclude unchanged bootloader and partition-table payloads.

The final normal widgets build, with profiling disabled, has a 1,222,064-byte
application and 976,956 bytes of external assets. The previous normal build had
a 2,075,936-byte application and 111,104 bytes of external assets: a 41.1% smaller
application, and 11,980 bytes (0.55%) more combined storage. This normal image was
restored to COM46 after the measurements.

After the selected benchmark, the reported free internal heap was 152,963 bytes,
free PSRAM 8,108,932 bytes, and minimum remaining main stack 49,608 bytes. These
are observations for this application, not universal memory requirements.

## Lifetime and build validation

Reset testing found that ESP-IDF can return a new handle for an already-mapped
flash range without retaining its original mapping. The platform now shares one
reference-counted mapping of the used asset range across font slices and renderer
generations. The final owner unmaps it. This avoids both reset invalidation and
overlapping small-font mapping hazards, without copying font files to RAM.

The fixed AOT emitter validates the exact embedded bytes and frozen external
font payloads before emitting native code. Tests reject missing, truncated,
checksum-corrupt and structurally malformed fonts, including malformed payloads
with a matching CRC. Firmware verification confirms the general validation bodies
are absent from fixed images. Safe loaders retain the full supported-profile scan.

A separate firmware with a single custom embedded 109,780-byte face passed twelve
button/dispose/reset cycles on COM46. Its package contains only that face, with
neither default font included and no external asset payload. A headless fixture
built and passed linked-image verification with GUI, fonts, networking and
filesystem support omitted; its application image was 867,888 bytes.

The restored widgets image passed nine tab changes, four calendar changes, two
button callbacks and reset, followed by twelve external-font dispose/remount
cycles and another 24 tab changes. These were logical input commands sent to the
physical firmware; they do not measure finger-to-screen latency. No panic or
watchdog error occurred, and the final serial check confirmed profiling disabled.

## Software regression results

- TypeScript checking passed.
- `cargo test --workspace` passed 513 tests. Subsequent 8 KiB-cache tests passed,
  including the 42-scene pixel comparison against corrected uncached rendering.
- All 18 focused JavaScript font, frozen-payload and firmware-policy tests passed.
- The full JavaScript/LLVM run reported 775/778 passing results. Two underlying
  failures account for the three failures, including an enclosing AOT test:
  a Windows native `--inspect` preflight exited with `0xC0000374` (heap corruption),
  and offline TinyUSB extraction encountered a Windows directory-rename access
  denial. The isolated TinyUSB tests then passed 2/2; a rebuilt copy of the exact
  headless fixture passed 500 consecutive identical inspection probes, and all
  six example AOT/interpreter comparisons passed. Neither failure reproduced.
  Their original causes remain unresolved, so this is not a clean full-suite
  result. The failed temporary executable had already been removed by build
  cleanup, preventing examination of that exact image.

To reproduce text measurements, build with `--profile`, upload that directory,
then run `tools/benchmark-text.py --port COM46 --iterations 3 --samples 7 --output RESULT.json`
using the toolchain Python environment. Keep the same application, board and
compiler settings when comparing cache budgets. Normal firmware should be built
without `--profile`.

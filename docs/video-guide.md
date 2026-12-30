# Native video playback

SilicTS can decode baseline JPEG frames into a ref-owned native `Video` surface on ESP32-S3. The S3 uses Espressif's **software** `esp_new_jpeg` decoder; it has no hardware JPEG/H.264 video decoder. Compressed bytes cross the async boundary once, and decoded RGB565 pixels stay in native memory. TS never loops over decoded pixels.

```tsx
import { View, render } from '@silicts/ui';
import { Video } from '@silicts/widgets';
import { createVideoRef } from '@silicts/video';
import { createDisplay } from '@silicts/display';

const video = createVideoRef();
function App() {
  return <View style={{ width: 320, height: 240 }}>
    <Video ref={video} width={320} height={240} />
  </View>;
}
render(App, { display: createDisplay() });
// After render, submit one complete baseline JPEG with the same dimensions.
await video.current!.presentJpeg(jpegBytes);
```

Create the ref at module scope. `current` is null before mounting and after disposal. `width` and `height` describe decoded pixels, and each JPEG must match them exactly. Style controls the widget's layout; scaling a video adds native rendering work, so use one source pixel per screen pixel when possible. The surface accepts no TSX children or reactive pixel arrays.

## Playing video from an SD card

The [card-video example](../examples/card-video/README.md) walks `/sd/video`
with an async directory iterator. To play just one file, mount the drive,
render a surface and call `playVideoFile`. The caller owns the mount. The
SDK opens and closes the file, including on read or decode failure.

```tsx
import { View, render } from '@silicts/ui';
import { Video } from '@silicts/widgets';
import { createDisplay } from '@silicts/display';
import { createVideoRef } from '@silicts/video';
import { playVideoFile } from '@silicts/video/file';
import * as fs from '@silicts/fs/promises';

const video = createVideoRef();
function App() {
  return <View style={{ width: 320, height: 240 }}>
    <Video ref={video} width={320} height={240} />
  </View>;
}
render(App, { display: createDisplay() });
await fs.mount('sd');
try {
  const frames = await playVideoFile(video.current!, '/sd/video/demo.mp4');
  console.log('Frames presented', frames);
} finally {
  await fs.unmount('sd');
}
```

| Entry point | Use |
| --- | --- |
| `@silicts/video/file` | `playVideoFile(surface, path, mjpegFps = 7)` selects by extension. `playMp4File(surface, path)` and `playMjpegFile(surface, path, fps = 7)` are available for known formats. |
| `@silicts/video/mp4` | `playMp4(surface, reader, size)` plays one video track from a seekable source. `readMp4(reader, size, sink)` delivers compressed samples and relative timestamps to custom `jpeg` and `h264` callbacks. |
| `@silicts/video/mjpeg` | `playMjpeg(surface, reader, maximumFrames)` reads a sequential MJPEG source at the available display rate. |
| `@silicts/video` | `createVideoRef()` provides a mounted surface with `presentJpeg`, `presentH264` and `closeH264`. |

### Supported MP4 tracks

The reader selects the first video track of a non-fragmented MP4. It reads
the sample tables in small windows and seeks within one `mdat` box. Audio
tracks are ignored. The maximum input is 16 MiB. A reader implements
`read(maximum: int, position: int): Promise<Buffer>` with absolute byte
positions. Each request is at most 4 KiB. Short reads are supported.
The source remains owned by its caller.

- **H.264** uses `avc1` with Constrained Baseline profile and even dimensions
  up to 640×480. The reader converts length-prefixed NAL units to Annex B
  and prepends the configuration parameter sets to the first picture.
  The native worker fits I420 output into the RGB565 surface, preserving
  aspect ratio with black bars. It uses a fixed limited-range BT.601 conversion.
- **Motion JPEG** accepts baseline JPEG samples matching the surface size,
  including FFmpeg's `mp4v` with JPEG object type `0x6c`.
- Each submitted picture must fit in 60 KiB including any parameter sets.
  Presentation follows the MP4 sample time deltas. The clock waits only
  when ahead. If decoding falls behind, frames play more slowly.

Low-level H.264 callers submit one complete Annex B picture at a time
to `presentH264` and call `closeH264()` in `finally` before starting another
stream. The high-level player does this automatically. The worker owns
the decoder's reference pictures across calls, and only the UI owner
publishes a finished RGB565 frame.

## Streaming MJPEG

The separate `@silicts/video/mjpeg` entry scans concatenated JPEGs or the JPEG frames inside a multipart MJPEG stream. It honors JPEG marker lengths, so marker-looking bytes inside metadata do not split a frame. A bounded native framer processes each chunk, including marker lengths and entropy escapes; TypeScript does not iterate over bytes or markers. It reads at most 4096 bytes per call, copies complete frames into owned buffers, and awaits each submitted frame before continuing.

```ts
import { playMjpeg } from '@silicts/video/mjpeg';
import { requestStream } from '@silicts/http/stream';

const response = await requestStream({
  host: '192.168.1.100', path: '/stream', timeoutMs: 10000,
});
try {
  if (response.status !== 200) throw new Error('MJPEG source rejected the request');
  const reader = { read: (bytes: int) => response.readStream(bytes, 10000) };
  await playMjpeg(video.current!, reader, 300);
} finally {
  await response.close();
}
```

`readStream` supplies a per-read timeout suitable for a long-lived body; HTTP chunk framing is still processed by the HTTP client. Use the HTTPS client entry and its normal trust/time configuration for TLS. Only import networking when a network source is needed. A filesystem `FileHandle` also supplies the `read(bytes)` shape; close it in `finally`. [The local fixture example](../examples/video/README.md) plays from packaged flash resources without Wi-Fi or a filesystem.

The helper returns the presented frame count. EOF returns normally between frames; EOF inside a JPEG, malformed markers and oversized frames reject. `maximumFrames` is a positive integer, defaults to 1,000,000, and stops after that many frames. The caller owns and closes its input. This is sequential playback with backpressure, not an audio/video clock or a live-camera frame-dropping policy. It runs as fast as reading, decoding and displaying allow.

## Memory, ownership and selected builds

The initial limits are one Video surface, 1..640 pixels wide, 1..480 high, at most 153,600 pixels, and **60 KiB per encoded JPEG**. A 320x240 surface uses two reusable 153,600-byte RGB565 buffers in PSRAM (300 KiB total), plus one in-flight encoded copy, decoder working memory and an 8 KiB native task stack. `playMjpeg` additionally owns a native 60 KiB framing buffer and 4 KiB input buffer, charged against retained memory, plus the current completed encoded frame. Its private handle is owner/mount-bound and closes on return or error; reset also drops its storage. Only one MJPEG stream may be framed at a time. Native submission also uses the existing bounded owned async payload transport; these are not a zero-copy compressed-input API.

The native worker decodes into an unleased buffer. Only the GUI owner installs it in LVGL, and the old frame remains alive until replaced or the renderer is destroyed. There is one in-flight submission; callers await it instead of creating unbounded queues. Cancellation/disposal retire pending work before memory is reused. Pixel buffers never enter snapshots or managed objects.

A reachable `presentJpeg` call selects the JPEG service and pinned decoder dependency. Unused video imports omit the native JPEG worker and vendor decoder. Portable Video/framing glue currently shares the native-widget Rust runtime. The builder records `videoDecoder` in the firmware manifest and verifies that JPEG decode symbols are linked only when selected, without linking the vendor encoder. The application keeps the `.uvm` package; this control selects [UVM31](spec/package-v31.md).

The vendor dependency is pinned to `esp_new_jpeg` 1.0.2 with archive SHA-256 `7d80c5f055fc327b588c7b30e4c081f5be42c06e890f705d52657c65c9679f50`. The vendor license permits use on Espressif products, and its notice is copied into the generated firmware directory. See the [component registry](https://components.espressif.com/components/espressif/esp_new_jpeg).

Firmware with reachable H.264 presentation links the single-task software
decoder from [Espressif esp_h264 1.1.3](https://components.espressif.com/components/espressif/esp_h264/versions/1.1.3).
The builder checks the archive and individual files and copies the license
into the firmware output. JPEG-only programs omit this dependency.
See [the preparation helper](../examples/card-video/README.md#prepare-a-clip-on-the-computer)
for converting phone videos or splitting long clips on a computer.

## Current limits and verification

Progressive JPEG, Main/High profile H.264, H.265, fragmented MP4, synchronized A/V, frame-rate conversion and on-device video encoding are unsupported. JPEG dimensions cannot change during playback. Native firmware requires PSRAM for frame storage. The desktop simulator can mount the Video placeholder and run the MP4 reader with a custom sink. JPEG and H.264 presentation reject with `ENOTSUP`.

Focused tests cover multipart marker boundaries at every chunk split, malformed and oversized input, stale refs, compiler contracts, double-buffer leasing, cancellation, reset and LVGL RGB565 ownership. Measure completed frame playback on the device for an end-to-end rate: a vendor decode-only benchmark excludes TS framing, flash/network reads, LVGL drawing and SPI transfers.

## Device measurement

The generated 24-frame 320x240 fixture was tested on ES3C28P at 240 MHz with the board's 20 MHz ILI9341 SPI configuration and function profiling disabled. Three runs took 3,273,859, 3,273,948 and 3,273,952 microseconds: approximately **7.33 FPS end to end**, including flash reads, native framing, decode, LVGL and completed display transfers. This is not a codec-only throughput claim or a guarantee for other JPEG content, dimensions or network sources.

Reset and disposal during playback both cancelled the old stream and allowed a fresh 24-frame playback to complete. After completion, managed binary storage returned to zero; the two native display frames remained owned by the mounted renderer. The measurement firmware was 1,369,680 bytes, with networking, filesystem and audio omitted. These measurements include the retained-renderer unchanged-view optimization. An earlier build measured 7.38 FPS; the final build is approximately 0.6% slower in this small two-widget fixture, so this change does not establish a Video throughput improvement. Rerun the fixture when changing that path.

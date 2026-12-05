# Native JPEG and MJPEG video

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
  const reader = { read: (bytes: number) => response.readStream(bytes, 10000) };
  await playMjpeg(video.current!, reader, 300);
} finally {
  await response.close();
}
```

`readStream` supplies a per-read timeout suitable for a long-lived body; HTTP chunk framing is still processed by the HTTP client. Use the HTTPS client entry and its normal trust/time configuration for TLS. Only import networking when a network source is needed. A filesystem `FileHandle` also supplies the `read(bytes)` shape; close it in `finally`. [The local fixture example](../examples/video/README.md) plays from packaged flash resources without Wi-Fi or a filesystem.

The helper returns the presented frame count. EOF returns normally between frames; EOF inside a JPEG, malformed markers and oversized frames reject. `maximumFrames` is a positive integer, defaults to 1,000,000, and stops after that many frames. The caller owns and closes its input. This is sequential playback with backpressure, not an audio/video clock or a live-camera frame-dropping policy. It runs as fast as reading, decoding and displaying allow.

## Memory, ownership and selected builds

The initial limits are one Video surface, 1..640 pixels wide, 1..480 high, at most 153,600 pixels, and **60 KiB per encoded JPEG**. A 320x240 surface uses two reusable 153,600-byte RGB565 buffers in PSRAM (300 KiB total), plus one in-flight encoded copy, decoder working memory and an 8 KiB native task stack. `playMjpeg` additionally owns a native 60 KiB framing buffer and 4 KiB input buffer, charged against retained memory, plus the current completed encoded frame. Its private handle is owner/mount-bound and closes on return or error; reset also drops its storage. Only one MJPEG stream may be framed at a time. Native submission also uses the existing bounded owned async payload transport; these are not a zero-copy compressed-input API.

The native worker decodes into an unleased buffer. Only the GUI owner installs it in LVGL, and the old frame remains alive until replaced or the renderer is destroyed. There is one in-flight submission; callers await it instead of creating unbounded queues. Cancellation/disposal retire pending work before memory is reused. Pixel buffers never enter JSON snapshots or managed objects.

A reachable `presentJpeg` call selects the JPEG service and pinned decoder dependency. Unused video imports omit the native JPEG worker and vendor decoder. Portable Video/framing glue currently shares the native-widget Rust runtime. The builder records `videoDecoder` in the firmware manifest and verifies that JPEG decode symbols are linked only when selected, without linking the vendor encoder. The application keeps the `.uvm` package; this control selects [UVM31](spec/package-v31.md).

The vendor dependency is pinned to `esp_new_jpeg` 1.0.2 with archive SHA-256 `7d80c5f055fc327b588c7b30e4c081f5be42c06e890f705d52657c65c9679f50`. The vendor license permits use on Espressif products, and its notice is copied into the generated firmware directory. See the [component registry](https://components.espressif.com/components/espressif/esp_new_jpeg).

## Current limits and verification

Progressive JPEG, H.264/H.265, MP4 demuxing, synchronized A/V, frame-rate conversion and video encoding are not implemented. JPEG dimensions cannot change during playback. Native firmware requires PSRAM for frame storage. The desktop simulator can mount the Video placeholder but JPEG submission rejects with `ENOTSUP`; it does not pretend to decode or use the Espressif-only library on a PC.

Focused tests cover multipart marker boundaries at every chunk split, malformed and oversized input, stale refs, compiler contracts, double-buffer leasing, cancellation, reset and LVGL RGB565 ownership. Measure completed frame playback on the device for an end-to-end rate: a vendor decode-only benchmark excludes TS framing, flash/network reads, LVGL drawing and SPI transfers.

## Device measurement

The generated 24-frame 320x240 fixture was tested on ES3C28P at 240 MHz with the board's 20 MHz ILI9341 SPI configuration and function profiling disabled. Three runs took 3,273,859, 3,273,948 and 3,273,952 microseconds: approximately **7.33 FPS end to end**, including flash reads, native framing, decode, LVGL and completed display transfers. This is not a codec-only throughput claim or a guarantee for other JPEG content, dimensions or network sources.

Reset and disposal during playback both cancelled the old stream and allowed a fresh 24-frame playback to complete. After completion, managed binary storage returned to zero; the two native display frames remained owned by the mounted renderer. The measurement firmware was 1,369,680 bytes, with networking, filesystem and audio omitted. These measurements include the retained-renderer unchanged-view optimization. An earlier build measured 7.38 FPS; the final build is approximately 0.6% slower in this small two-widget fixture, so this change does not establish a Video throughput improvement. Rerun the fixture when changing that path.

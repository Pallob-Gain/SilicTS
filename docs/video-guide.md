# Native video playback

SilicTS separates the MP4 reader from video decoding. You can inspect a track, deliver its compressed samples to a custom decoder, or play it on a mounted `Video` surface. The ESP32-S3 uses software decoding. A native worker converts pictures to RGB565 and the UI owner presents them. Decoded pixels stay in native memory.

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

Create the ref at module scope. `current` is null before mounting and after disposal. `width` and `height` describe decoded pixels, and each JPEG must match them exactly. Style controls the widget's layout; scaling a video adds native rendering work, so use one source pixel per screen pixel when possible. The surface accepts TSX children as overlays. Use them for controls that stay above each decoded frame. See the [full-screen example](../examples/card-video/src/main.tsx).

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
import { playVideoFile } from '@silicts/video/av';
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
| `@silicts/video/av` | `playVideoFile(surface, path, { mjpegFps: 7 })` plays MP4 with AAC-LC or silent MJPEG. The options object can be omitted. |
| `@silicts/video/file` | `playVideoFile(surface, path, mjpegFps = 7)` selects by extension. `playMp4File(surface, path)` and `playMjpegFile(surface, path, fps = 7)` are available for known formats. |
| `@silicts/video/mp4` | `playMp4(surface, reader, size)` plays one video track from a seekable source. `probeMp4(reader, size)` inspects track metadata. `readMp4(reader, size, sink)` delivers compressed samples to `jpeg`, `h264` or `av1`. |
| `@silicts/video/mjpeg` | `playMjpeg(surface, reader, maximumFrames)` reads a sequential MJPEG source at the available display rate. |
| `@silicts/video` | `createVideoRef()` provides a mounted surface with `presentJpeg`, `presentH264` and `closeH264`. |

### Playback controls

Create a new `VideoControls` for each file. Give it to `playVideoFile` and
call its methods from UI event handlers. For a touch UI, create the display
with a touch controller as shown in [card-video](../examples/card-video/src/main.tsx).

```ts
import { VideoControls, playVideoFile } from '@silicts/video/av';

const controls = new VideoControls();
const playback = playVideoFile(surface, path, {
  controls,
  onProgress: (positionMs: int, durationMs: int) => {
    // Update the time labels or slider here.
  },
});
// UI callbacks can call controls.pause(true), controls.pause(false),
// controls.seek(12000) or controls.stop() during playback.
await playback;
```

A seek takes an absolute time in milliseconds and preserves the pause state.
The next picture comes from the preceding sync sample. AAC resumes using that
picture's timestamp. Progress reports the actual position in the file.
For H.264, the SDK resends the parameter sets after a seek. The reader skips
whole chunks using the MP4 index and does not decode intervening frames.
Use the [speaker output](#mp4-sound) to control volume independently of
pause, seek and stop.

A stopped player releases its resources before its promise settles. Await it
before starting the next file on the same surface.

When using `readMp4` directly, pass a fourth argument with `startMs`,
`duration(ms)` or `cancelled()`. Packet timestamps stay absolute. For raw
MJPEG, interactive playback first counts frames and builds a bounded seek
index. The original sequential reader still starts with the first frame.

### MP4 sound

Omit `audio` to use the board codec. To choose a speaker explicitly, pass an
[output handle](audio-guide.md#select-an-input-or-output) to the player.

```ts
import { createAudioOutput } from '@silicts/audio';
import { playVideoFile } from '@silicts/video/av';

const speaker = createAudioOutput({ volume: 100 });
await playVideoFile(surface, path, { audio: speaker });
```

Set the initial level on `createAudioOutput` as a whole percentage from
0 through 100. It defaults to 25%. A slider can call `speaker.setVolume(value)`
synchronously, even during pause. Reuse the speaker across files to retain
the requested level through seeks and track changes. Read that level with
`speaker.getVolume()`. See [Speaker volume](audio-guide.md#speaker-volume)
for a TSX example.

For a silent build use `await playVideoFile(surface, path, { audio: false })`.
Pause, seek and progress reporting still work. If no other call uses audio,
the firmware omits the codec driver and AAC decoder. To mute playback
while keeping audio available, call `speaker.setVolume(0)`.

`@silicts/video/av` reads the first sound track with an independent file handle,
wraps AAC-LC packets in ADTS headers and feeds the native speaker decoder
in batches of at most 4 KiB. Missing audio is silent. Unsupported tracks
log `Audio skipped` and leave video playable.

The first validated picture waits for audio startup. Short files signal EOF
to start the decoder even below its prebuffer threshold. The timeline samples
the number of PCM frames submitted to I2S and interpolates with the monotonic
timer between samples. Without a hardware clock it uses the timer alone.
When the display falls behind, the player can decode a late H.264 frame
without painting it. This preserves the reference pictures needed by later
frames. If audio has already reached the next indexed keyframe in the
current timing run, the reader can bypass the intervening payloads and
resume at that keyframe. It still checks the skipped sample sizes and
offsets. With no sync index it continues decoding every reference. The
first and final samples are kept. Complex clips can still run late. The sample count measures submission to the speaker
driver, so it cannot account for the exact audible delay of the codec.

For a video shown at native size, LVGL compares the two existing RGB565
frames in bands and repaints only the changed spans. Identical frames
need no video transfer. The first picture, scaled video, or movement across
the whole screen can still require a full refresh. H.264 must still decode
the reference pictures. A full 320 × 240 RGB565 picture is 153,600 bytes,
which takes at least 30.72 ms to transfer at 40 MHz over single-lane SPI.

The reader groups adjacent AAC samples from one MP4 chunk in reads of up to
4 KiB. For small H.264 packets the next read overlaps the pending decode.
The player waits for the last audio buffer on completion and cancels outstanding
audio on a video error. Complex edit lists and alternate tracks are unsupported.

### Supported MP4 tracks

The reader selects the first video track of a non-fragmented MP4. It reads
the sample tables in small windows and seeks within one `mdat` box. A read-only
file can occupy up to 2,147,483,647 bytes. Use `@silicts/video/file` for
video-only builds that omit the speaker and decoder dependencies.
The caller owns the source. Its `read(maximum: int, position: int)` method
returns a `Promise<Buffer>` from an absolute byte position. Each request
is at most 4 KiB. Short reads work.

```ts
import { probeMp4, readMp4 } from '@silicts/video/mp4';

// Open the file on an already mounted drive. Read metadata without a decoder.
const file = await fs.open(path, 'r');
try {
  const size = int((await fs.stat(path)).size);
  const source = { read: (n: int, pos: int) => file.read(n, pos) };
  const format = await probeMp4(source, size);
  console.log(format.codec, format.width, format.height, format.profile);
  if (format.codec === 'av1') {
    await readMp4(source, size, {
      async av1(unit: Buffer, atMs: int): Promise<void> {
        console.log('AV1 temporal unit', atMs, unit.length);
      },
    });
  }
} finally {
  await file.close();
}
```

- **H.264** (`avc1`) arrives as Annex B, with SPS and PPS prepended to
  the first access unit. The reader accepts tracks above the ESP32-S3
  resolution limits. A platform can reject a track in `checkH264`.
- **AV1** (`av01`) arrives as a low-overhead OBU stream. The reader validates
  the `av1C` version and prepends any configuration OBUs once. A playback
  surface can supply `presentAv1` and `closeAv1`. The ESP32-S3 has no AV1
  backend here. Convert these clips on a computer for that board.
- **Motion JPEG** accepts JPEG entries and FFmpeg's `mp4v` with object
  type `0x6c`. The ESP32-S3 requires baseline pictures matching the surface.
- `Mp4Sink.configure(format)` can check the selected track before the first
  media sample. `Mp4Format` includes `codec`, `width`, `height`, `profile`,
  `level` and `constrainedBaseline`. Profile and level are numeric fields from
  the codec configuration. A custom sink only needs the callbacks it uses.
- Each callback receives a compressed buffer and a relative decode timestamp
  in milliseconds from `stts`. Input order follows the bitstream. The native
  decoder reorders B pictures and drains delayed output at the end. This
  player does not apply edit lists or `ctts` presentation offsets. Irregular
  frame timing may differ from a desktop player. Slow decoding extends
  playback time.
- Packet budgets include the initial headers. Defaults are 60 KiB for JPEG
  and 256 KiB for H.264 and AV1. A custom sink can set `maxSampleBytes` up
  to 1 MiB, subject to the runtime's available buffer storage. This changes
  only the reader's budget. Hardware backends enforce their own limits.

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

The initial limits are one Video surface, 1..640 pixels wide, 1..480 high, at most 153,600 pixels, and **60 KiB per encoded JPEG**. A 320x240 surface uses two reusable 153,600-byte RGB565 buffers in PSRAM (300 KiB total), plus one in-flight encoded copy, decoder working memory and a native task stack of 8 KiB by default or 32 KiB with OpenH264. `playMjpeg` additionally owns a native 60 KiB framing buffer and 4 KiB input buffer, charged against retained memory, plus the current completed encoded frame. Its private handle is owner/mount-bound and closes on return or error; reset also drops its storage. Only one MJPEG stream may be framed at a time. Native submission also uses the existing bounded owned async payload transport; these are not a zero-copy compressed-input API.

The native worker decodes into an unleased buffer. Only the GUI owner installs it in LVGL, and the old frame remains alive until replaced or the renderer is destroyed. There is one in-flight submission; callers await it instead of creating unbounded queues. Cancellation/disposal retire pending work before memory is reused. Pixel buffers never enter snapshots or managed objects.

A reachable `presentJpeg` call selects the JPEG service and pinned decoder dependency. Unused video imports omit the native JPEG worker and vendor decoder. Portable Video/framing glue currently shares the native-widget Rust runtime. The builder records `videoDecoder` in the firmware manifest and verifies that JPEG decode symbols are linked only when selected, without linking the vendor encoder. The application keeps the `.uvm` package; this control selects [UVM31](spec/package-v31.md).

The vendor dependency is pinned to `esp_new_jpeg` 1.0.2 with archive SHA-256 `7d80c5f055fc327b588c7b30e4c081f5be42c06e890f705d52657c65c9679f50`. The vendor license permits use on Espressif products, and its notice is copied into the generated firmware directory. See the [component registry](https://components.espressif.com/components/espressif/esp_new_jpeg).

### Selecting an H.264 decoder

The firmware builder accepts `--h264-decoder esp-h264|openh264`. The same
package works with either backend. Only a reachable H.264 presentation
selects a dependency. JPEG-only builds omit both H.264 decoders.

| Backend | When to use it |
| --- | --- |
| `esp-h264` (default) | Small [Espressif decoder](https://components.espressif.com/components/espressif/esp_h264/versions/1.1.3) for Constrained Baseline clips. |
| `openh264` | [Pinned OpenH264 port](https://github.com/jonasborn/openh264-esp32/tree/4a7856e61919d2c7b580413151f3cfb1323a3585) for 8-bit 4:2:0 Baseline, Main or High, including B pictures. 8 MiB of PSRAM is recommended. Actual needs depend on the picture size, reference frames and free contiguous memory. |

Both ESP32-S3 backends use even dimensions up to 640×480 and a 256 KiB
limit per access unit. The output is fitted and letterboxed to the surface
with limited-range BT.601 conversion. The native binding charges compressed
requests against the existing pending-byte budget. Other async operations
retain their 64 KiB request limit.

The OpenH264 builder checks both the archive and the adapted decoder tree.
It compiles only common and decoder files, copies the notices into
`licenses/` and verifies the linked decoder symbols. The port uses PSRAM
for decoder buffers, checks the reference-picture queue against available
space on creation and growth, and reuses a row of B-prediction scratch.
A clip can fit the resolution limit but require too many reference pictures.
The decoder reports `ENOMEM` instead of silently dropping those references.

See [the preparation helper](../examples/card-video/README.md#prepare-a-clip-on-the-computer)
for converting phone videos or splitting long clips on a computer.

## Current limits and verification

Progressive JPEG, H.265, fragmented MP4, frame-exact A/V synchronization, frame-rate conversion and on-device video encoding are unsupported. JPEG dimensions cannot change during playback. Native firmware uses PSRAM for frame storage when available. Without it, frame buffers and decoder workspace must fit in internal RAM. A stream can fail to open even when the application itself fits. The desktop simulator can mount the Video placeholder and run the MP4 reader with a custom sink. JPEG and H.264 presentation reject with `ENOTSUP`.

Focused tests cover multipart marker boundaries at every chunk split, malformed and oversized input, stale refs, compiler contracts, double-buffer leasing, cancellation, reset and LVGL RGB565 ownership. Measure completed frame playback on the device for an end-to-end rate: a vendor decode-only benchmark excludes TS framing, flash/network reads, LVGL drawing and SPI transfers.

## Device measurement

The generated 24-frame 320x240 fixture was tested on ES3C28P at 240 MHz with the board's 20 MHz ILI9341 SPI configuration and function profiling disabled. Three runs took 3,273,859, 3,273,948 and 3,273,952 microseconds: approximately **7.33 FPS end to end**, including flash reads, native framing, decode, LVGL and completed display transfers. This is not a codec-only throughput claim or a guarantee for other JPEG content, dimensions or network sources.

Reset and disposal during playback both cancelled the old stream and allowed a fresh 24-frame playback to complete. After completion, managed binary storage returned to zero; the two native display frames remained owned by the mounted renderer. The measurement firmware was 1,369,680 bytes, with networking, filesystem and audio omitted. These measurements include the retained-renderer unchanged-view optimization. An earlier build measured 7.38 FPS; the final build is approximately 0.6% slower in this small two-widget fixture, so this change does not establish a Video throughput improvement. Rerun the fixture when changing that path.

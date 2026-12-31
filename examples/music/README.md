# Music player

A 320×240 TSX music player inspired by the [LVGL music demo](https://github.com/lvgl/lvgl/tree/71d59e8d9727f7e0e1d45d0f6b382f80dec440d6/demos/music).
The ES3C28P plays audio through its ES8311 speaker output. MP3 and AAC decoding
runs as native code on the ESP32-S3 CPU; ES8311 performs PCM ADC/DAC conversion,
not compressed-format decoding.

Open **ALL TRACKS** to browse the drive before playback. Swipe vertically
below the volume slider to scroll. Use **Prev** and **Next** above the
slider to change pages, then tap a song to play it. Changing pages keeps
the current song playing. **NOW PLAYING** returns to the player.

Pressing **▶** first starts the bundled **Spinning Wheels** track.
The initial “Waiting for true love” sleeve is a visual preview.
Each page includes the bundled track, supported files from `/music`
and the configured HTTP radio station. Playback can advance across page
boundaries independently of the page you are viewing.

The player can seek within the bundled PCM track and PCM WAV files.
The heart, chart, download, chat, shuffle and loop icons are decorative.

## Native compressed playback

[compressed.ts](src/compressed.ts) connects a bounded file/HTTP reader to
`@silicts/audio/mp3` or `@silicts/audio/aac`. The streaming HTTP response reads
body chunks without collecting the whole response or including the collecting
text/JSON helpers. No PC relay or transcoding is required for supported MP3/AAC
sources.

```text
File / HTTP body
    ↓ owned encoded chunks, at most 4096 bytes each
64 KiB native encoded ring in PSRAM
    ↓ native MP3 or AAC-LC decoder task
S16 PCM → native stereo-to-mono mix → I2S DMA → ES8311 → speaker
```

The producer retains at most two 4096-byte SDK chunks outside the native ring:
the current chunk and one overlapping lookahead read.
Playback prebuffers 16 KiB, or starts when EOF arrives for a shorter file.
Decoding and I2S submission continue independently of TSX drawing. Backpressure
bounds memory use; pause, volume, status and close can pass a waiting producer
write. No PCM samples return through TypeScript for compressed playback.

`decoder.pause(true)` preserves the buffered stream and decoder state. Audio
already submitted to DMA can finish before silence; this is at most roughly
85 ms for an 8192-byte mono ring at 48 kHz. Closing discards queued playback,
joins native cleanup and releases the physical codec. EOF uses `finish()` to
drain the remaining decoded audio. The example closes the source and decoder
before waiting for its producer to settle on a track change or error.

The native worker uses a reserved 8 KiB internal stack and bounded PSRAM buffers.
Playback opens only the I2S output direction; it does not allocate microphone
DMA. Build-time reachability selects MP3 and AAC independently. This example
uses both because it discovers both file types; applications importing only
one codec do not link the other. Applications without audio omit these audio
components entirely.

Bundled PCM and WAV playback use `openStream()` with one 4096-byte source
chunk in flight and one lookahead. A slider move can submit a volume change
during a PCM write. While a change is pending, the slider holds the newest
requested level. Playback waits for that operation before draining at EOF or
closing on pause, seek or track change. PCM resumes at the submitted byte
offset, so closing can skip queued samples that had yet to play.

## Canvas animation

The shared ref in [canvas.ts](src/canvas.ts) is attached with
`<Canvas ref={spectrum}>`. Drawing uses
`spectrum.current.getContext('2d')`; there is no reactive command-array property
on the application’s Canvas.

The ring around the album image follows the spectrum drawing of the LVGL music
demo. Its forty bars, twenty per side, mirror each other across the vertical
axis. Their centres sit 9° apart, starting 4.5° from the top. Each bar starts
under the 112 px cover and rests two pixels outside it. The cover's View and
Image backgrounds are explicitly transparent, so the square image bounds do not
hide the diagonal bars.

Each frame derives four values from the eight amplitude levels, standing in for
the demo's bass, low, mid and high spectrum bands. Raised-cosine weights spread
them across 20, 8, 4 and 2 of the twenty bar positions on each side. Quiet
frames rotate the ring by one position. Every second strong bass hit, at least
six frames apart, moves the bars to the next offset in the demo's shuffle table.
A bar's colour follows its length, in four steps from pale lilac (`#e9dbfc`) to
blue (`#6f8af6`).

Geometry uses precomputed `f32` directions and reused packed buffers. Ten bars
are prepared per synchronous turn, with timer yields between groups so the owner
can deliver queued touch events and handle I/O. The finished frame then replaces
the previous one in a single synchronous batch: one `clearRect`, then one
`context.strokeLines(...)` call for each colour in use, at most four. The
renderer never shows partial geometry or an empty canvas between frames, which
prevents flicker. Pause/clear invalidates unfinished work and restores the short
resting bars.

A single owner timer waits 150 ms after drawing completes before starting the
next frame. Frames never overlap or catch up. Radio visual updates pause below
8 KiB of buffered input and resume at 16 KiB, so refilling audio takes priority.
This is adaptive pacing, not a fixed frame-rate guarantee. The album image
remains a child above the persistent Canvas bitmap.

The dated device measurements below used the earlier 40-bar animation. The ring
has not been measured on the board.

Opening **ALL TRACKS** cancels any frame still computing geometry. The
animation sleeps while the player is hidden. During that time PCM playback
skips amplitude calculations and progress updates, and decoder status checks
skip copying levels and formatting elapsed time.

[Control notifications](src/control-wake.ts) wake playback through a Promise
continuation. PCM volume changes wait for those notifications without a timer.
Compressed playback checks decoder status every 150 ms independently of
slider activity, so dragging the slider neither triggers extra reads nor
delays detection of track completion.

The FT6336 touch controller signals data-ready on its interrupt pin. A native
worker reads coordinates independently of the application loop and retains
press/release events in a bounded queue; only consecutive moves are coalesced.
Idle IRQ operation does not periodically read the sensor. A contact-only release
recovery check and a no-interrupt-board fallback are documented in the
[display/touch guide](../../docs/display-touch-guide.md). UI callbacks and drawing
still execute on their owner; a hardware interrupt never runs TSX code.

For compressed playback, native code samples at most 32 PCM positions per
decoded frame and exposes eight coarse amplitude envelopes. The UI samples
these levels separately from audio delivery. This is an amplitude visualization,
not an FFT or a frequency analyzer. The PCM path likewise reuses an eight-value
analysis buffer. See the [Canvas guide](../../docs/canvas-guide.md) for the
context API and limits.

## Configure and run

Create a private configuration if one does not exist:

```powershell
Copy-Item examples/music/config.example.ts examples/music/config.ts
```

`config.ts` is ignored by Git. Set `settings.wifi.ssid` and `password` for the
physical board, and select `settings.drive` (`flash` or the board’s `sd` drive).
An empty SSID skips Wi-Fi startup; bundled/local music remains usable. The
simulator uses the host’s network connection instead of physical Wi-Fi.

```powershell
npm run sim:music

npm run build:music
npm run upload:music   # COM46
```

### Simulator behavior

The simulator draws the native Canvas UI and reads packaged files, private
filesystem files and real HTTP streams. Its default GTK `system` audio mode
plays PCM through the selected OS output and decodes MP3/AAC-LC ADTS on the host.
Decoder frame counts and levels come from that playback pipeline. Devices can be
listed or selected using the [audio simulator options](../../docs/audio-guide.md#desktop-system-audio).

`--audio silent` and headless execution keep the deterministic test model:
PCM is discarded, capture returns silence, and MP3/AAC input is an unpaced byte
sink. The example adds preview pacing only when audio reports `simulated: true`.
In that mode live radio can read successfully while the UI stays at `0:00` with
stationary bars; it has no decoded playback clock or levels.

Use the device to measure MCU decoder throughput, I2S timing, memory and
underruns. Host sound and zero silent-model underruns do not establish smooth
hardware playback. See the [simulator support matrix](../../docs/feature-status.md#simulator-support-for-media-and-networking).

### Direct internet radio

The example configuration uses SomaFM Groove Salad:

```typescript
station: {
	title: 'Groove Salad',
	artist: 'SomaFM · personal listening',
	host: 'ice5.somafm.com',
	port: 80,
	path: '/groovesalad-128-mp3',
},
```

Select it in **ALL TRACKS** after the board connects to Wi-Fi. The host is the
radio server, not the PC running the simulator. Consult the station’s
[official direct links](https://somafm.com/groovesalad/directstreamlinks.html)
if an endpoint changes. Availability and listening terms belong to the provider.

The current station entry intentionally uses plain HTTP MP3. It requests no
ICY metadata and rejects a metadata-interleaved response, non-200 status or
unsupported framing. It does not follow redirects, playlists or HLS manifests.
There is a bounded deadline for each body read rather than a single deadline
for the entire live stream.

For an HTTPS source, adapt the reader to `requestStream` from
`@silicts/https/stream`, provide explicit PEM CA trust and establish trusted
wall-clock time with `@silicts/tls.setTime(...)` before connecting. Keep
hostname and certificate-date verification enabled. Changing `port` to 443
alone does not enable TLS, and there is no automatic plaintext fallback.
See [network protocols](../../docs/network-protocols-guide.md).

`relay.mjs` remains an optional legacy development utility for transcoding to
raw PCM with ffmpeg. The current station reader consumes HTTP MP3, not that
utility’s raw-PCM TCP output.

### Add files

Put supported files in `/music` on the selected FAT drive. Use a FAT MicroSD
card with `settings.drive = 'sd'`, or an already prepared `flash` filesystem.

The player opens a [directory cursor](../../docs/filesystem-guide.md#reading-large-directories)
on the first visit to **ALL TRACKS** or the first play request. It reads
eight directory entries plus one lookahead to decide whether to enable
**Next**. Files appear in drive order. Subfolders and unsupported files
use positions but stay hidden, so track numbers may skip and some pages
may contain only the bundled track and radio. WAV headers are read when
you select a song.

Forward browsing resumes from the cursor. Going back reopens the folder
and walks the required prefix, so returning to a late page can take longer.
The player reuses the same rows and keeps no full directory index. Restart
after changing the files. If the drive or `/music` is unavailable, the
bundled track and radio remain available.

The player never formats a volume automatically. `src/format.ts` is an explicit
first-time formatter that erases **every file** on the `flash` drive; do not run
it on a volume whose contents you want to retain.

Supported formats:

| File | Supported audio |
| --- | --- |
| `.wav` | Signed 16-bit little-endian mono PCM at 8, 16, 32, 44.1 or 48 kHz |
| `.mp3` | MPEG Layer III, mono/stereo; native decoding and mono speaker output |
| `.aac` | ADTS AAC-LC, mono/stereo; native decoding and mono speaker output |

The compressed ES8311 path accepts 8, 11.025, 12, 16, 22.05, 24, 32, 44.1 and
48 kHz without resampling. `.m4a`/MP4 containers, LATM, HE-AAC, OGG and format
changes within a stream are not supported by this implementation.

For the simulator, after explicitly preparing its private `flash` volume,
copy files into `out/music.uvm.storage/flash/music/`. Keep the package path
`out/music.uvm` unchanged so the simulator selects the same private storage.
The bundled WAV does not require a filesystem volume.

## Device validation — 2026-12-04

The normal application image is **4,496,368 bytes**, with 1,905,768 external
asset bytes. It includes both MP3 and AAC, Canvas/LVGL, Wi-Fi/TCP and the
selected board filesystem backends. It uses the 6 MiB application layout; the
filesystem partition remains at 0x800000 and ordinary upload does not format it.
The default Music firmware has function profiling and diagnostic timing logs
disabled.

A headless native-decoder probe ran on the ES3C28P connected to COM46 using
local test fixtures:

| Input | Decoded PCM sample frames | Wall-clock playback/drain |
| --- | ---: | ---: |
| MP3, 44.1 kHz stereo | 1,060,992 | 24.242048 s |
| ADTS AAC-LC, 48 kHz stereo | 1,153,024 | 24.176028 s |

Both reached `ended`, reported zero encoded-input starvation transitions and
reported 9,664 bytes (MP3) and 9,552 bytes (AAC) of minimum free decoder
stack in the earlier 12 KiB build, rechecked on 2026-12-05. These historical
measurements do not validate the current 8 KiB allocation. They include
the probe’s setup/drain behavior and establish working native decoding with
real-time pacing for those fixtures. They do not measure acoustic quality or
sample-accurate speaker position.

A separate Music GUI run streamed the public 128 kbit/s MP3 station with the
40-bar visualization enabled. Between status samples it submitted 31.843 seconds
of 44.1 kHz audio over 31.922 wall seconds, with zero encoded-input starvation
transitions. A 15-second pause preserved buffered playback; resume submitted
10.318 seconds over 10.234 wall seconds, again with zero starvation. The minimum
free native decoder stack was 9,560 bytes of the earlier 12 KiB allocation.
Status sampling and queued DMA account for small timing differences. This is a
transport/decoder timing check, not an acoustic-quality measurement.

The animation is deliberately adaptive and can skip frames while refilling;
it is not a fixed-frame-rate visualization. Unchanged asynchronous completions
and Canvas-only updates reuse the retained GUI layout. The remaining checked
packed-buffer geometry work is still a visible CPU cost. Timing observations
are saved in `out/music-profile-observations.json`; the diagnostic firmware also
passed pause, resume and reset without a watchdog or unexpected runtime fault.

## Input and rendering validation — 2026-12-05

The updated normal application is 4,560,832 bytes with 1,905,768 external asset
bytes. Function, touch and owner-loop profiling are disabled in this build.
The additional cooperative animation/control paths increase code size compared
with the earlier image; this is a responsiveness change, not a flash-size win.

The square cover backgrounds had obscured 24 of the 40 radial bar directions.
A native RGB565 regression now checks every direction for all three covers,
silent and active geometry, and cancellation before partial frames are published.
The device uses that same native Canvas renderer. Physical appearance and finger
response still require checking the actual panel.

A separate diagnostic image, with function timing disabled, compared live-radio
operation on ES3C28P/COM46:

| Observation | Earlier owner-polling build | Updated IRQ/byte-copy build |
| --- | ---: | ---: |
| Mean application event-processing phase | 232.35 ms | 166.79 ms |
| Maximum application event-processing phase | 313.67 ms | 255.95 ms |
| Internal RAM free at radio sample | 4,527 bytes | 4,455 bytes |
| Minimum internal RAM free during run | 423 bytes | 839 bytes |

These are two live-stream runs, not identical recorded inputs. The mean phase
was about 28% shorter; this is not measured finger-to-photon latency. The owner
still has substantial managed execution work. Interrupt capture prevents a busy
owner from controlling sensor acquisition, but callbacks and display updates
still wait for their owner. No periodic sensor reads occurred in the measured
idle-contact IRQ window. The touch worker reported 3,012 bytes of free stack
after initialization; this does not establish worst-case physical-contact use.

The updated radio test submitted 15.856327 seconds of audio over a 15.797-second
status-sample window, with zero encoded-input starvation transitions, no decoder
error and 5,576 bytes of minimum free decoder stack. Queued output and sample
boundaries explain the small timing difference; this is not an acoustic test.
Reducing the decoder reserve from 12 KiB to 8 KiB recovered the 4 KiB needed by
the touch reader. Both MP3 and AAC-LC were independently revalidated at 8 KiB;
see the [audio measurements](../../docs/audio-guide.md#decoder-stack-revalidation-8-kib-2026-12-05).

Two bounded hot-path changes contributed to this update: `Buffer.from` now uses
a native bulk copy for native buffers and unsigned byte views, and one decoder
status JSON parse uses one heap-accounting scan instead of 21. Numeric view
conversion, independent-copy semantics and memory quota checks remain intact.
Playback also avoids constructing readiness Promises when already unpaused.
The cooperative geometry is not an isolated CPU speedup: a host AOT microbenchmark
measured about 140.47 microseconds per old frame versus 144.65 microseconds for the
chunked version. Its benefit is shorter uninterrupted work, at a small additional
call cost; these host timings are not MCU rendering times. The attempted faster
50 ms animation cadence caused audio starvation before the byte-copy change and
was rejected; the current cadence remains 150 ms after each complete frame. No general Promise scheduling or fixed-layout object change was
made in this update.

Evidence is saved in `out/music-touch-baseline.json`,
`out/music-touch-bulk-check.json`, `out/music-touch-bulk-verified.json` and
`out/music-interrupt-final-verified.json`. The diagnostic files are separate from
the normal upload image. Console-injected controls bypass the physical sensor.

The normal-build PCM playback/seek, volume, radio pause/resume, previous/next and
reset checks passed, with no watchdog or unexpected runtime fault. Reset can log
expected cancellation of the old asynchronous startup before the new ready state.
The image was left paused and COM46 released. Its SHA-256 is
`24f08360034322f6b7dd6ef8ad4a438e910ef20e0f5ec42c6c857eafb76cbd49`;
control results are in `out/music-interrupt-final-device.json`.

A 16-sample serial playlist-click plus full-snapshot check did **not** demonstrate
an end-to-end improvement: median 297 ms before versus 312 ms afterward (updated
range 218–421 ms). Snapshot generation/transfer and scheduling are included;
these separate live-stream runs are not physical touch measurements. Preserve
this limitation when reporting the shorter event-processing phase. Evidence:
`out/music-touch-before.json` and `out/music-touch-interrupt-final.json`.


## Silent board fixture

`src/silent.tsx` runs the player screens, WAV reader, spectrum and PCM queue code on
the bundled track. It opens no codec, drive or network and reads no settings, so
the speaker amplifier stays off. Use it to compare memory and redraw timing. It
logs late chunks, not missed codec refills. The track needs external assets,
because it does not fit beside the code in the application partition.

```sh
node tools/silicts.mjs build examples/music/src/silent.tsx --target ES3C28P --assets external --public-dir examples/music/public -o out/silent/silent.uvm
```

## Current boundaries

- One exclusive audio device; microphone recording and compressed playback do
  not share the device simultaneously.
- Compressed seek and duration indexing are not implemented. The seek control
  is disabled for MP3/AAC and live radio; elapsed time uses native submitted
  sample frames. PCM progress likewise measures submitted audio, not exact
  DAC position.
- `underruns` in decoder status counts transitions waiting for encoded input,
  including an incomplete frame. It is not an electrical DMA-underrun counter.
- Live network playback still depends on source throughput and the bounded
  buffer. A disconnect or unsupported response is reported and the player
  advances to the next track; it does not provide seamless radio reconnection.
- This native MP3/AAC implementation is CPU software decoding on ESP32-S3,
  separate from the ES8311 physical audio driver. Unused formats are omitted
  from application firmware by build-time selection.

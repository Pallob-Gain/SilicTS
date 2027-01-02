# PCM and native compressed audio

`@silicts/audio` records microphone PCM and sends PCM to a speaker through the board's selected native codec driver. The initial ESP32-S3 implementation uses ES8311 and I2S DMA. The application keeps its ordinary async scheduler; an internal native worker owns the blocking device operations and never runs TypeScript callbacks.

```ts
import { open } from '@silicts/audio';

const audio = await open({ sampleRate: 16000, volume: 20 });
try {
  const pcm = await audio.read(2048);
  let offset = 0;
  while (offset < pcm.length) {
    offset += await audio.write(pcm.subarray(offset));
  }
  await audio.drain();
} finally {
  await audio.close();
}
```

This example demonstrates API ownership. For microphone monitoring, avoid feeding a nearby speaker continuously: the board has no acoustic echo cancellation. The [audio example](../examples/audio/src/main.ts) instead plays a short quiet tone, then captures microphone samples with the output muted.

## Select an input or output

`createAudioOutput()` and `createAudioInput()` describe physical endpoints at build
time. They do not open hardware. Pass the handles to the SDK call that needs
them. With no selectors, existing calls use the board's `defaultAudio`.

```ts
import { createAudioInput, createAudioOutput, open } from '@silicts/audio';

const speaker = createAudioOutput({ volume: 20 });
const mic = createAudioInput();
const device = await open({ output: speaker, input: mic, sampleRate: 16000 });
try {
  const samples = await device.read(1024);
  console.log('Recorded bytes', samples.length);
} finally {
  await device.close();
}
```

| Use | Static options |
| --- | --- |
| Playback only | `open({ output: speaker })` or `openStream({ output: speaker })` |
| Capture only | `open({ input: mic })` |
| Playback and capture | `open({ output: speaker, input: mic })` or `openStream({ output: speaker, input: mic })` |
| Compressed audio | `aac.open({ output: speaker })` or `mp3.open({ output: speaker })` |
| [Video with controls](video-guide.md#mp4-sound) | `playVideoFile(surface, path, { audio: speaker })` or `{ audio: false }` for silent video |

Declare the handles as top-level constants. Use a literal options object or
a `const` object reserved for these calls. The compiler resolves the wiring
and initial speaker volume at build time. A declaration that no reachable
call selects reserves no GPIOs or drivers.

### Speaker volume

`createAudioOutput({ volume: 100 })` starts the speaker at full volume.
The default is 25%. Use whole percentages from 0 (muted) to 100.

```tsx
import { createAudioOutput } from '@silicts/audio';
import { Slider, state } from '@silicts/ui';

const speaker = createAudioOutput({ volume: 100 });

export function VolumeSlider() {
  const level = state(100);
  return <Slider value={level.value} onChange={value => {
    speaker.setVolume(value);
    level.value = speaker.getVolume();
  }} />;
}
```

`speaker.setVolume(value)` returns immediately. The output remembers the
requested level across seeks and files. `speaker.getVolume()` reads that
request without querying the codec. Keep the slider's display in sync by
updating its state in the same callback.

Pass `output: speaker` to the PCM, AAC or MP3 open call, or `audio: speaker`
to the video player, so live changes reach that session. An explicit
`volume` supplied to a PCM or decoder open call takes precedence at open.
You can still await `device.setVolume(percent)` or `decoder.setVolume(percent)`
to control an individual session. Those methods do not change the saved
speaker level. Use the speaker setter for a slider that follows the user
across files. Rapid changes during a pending write keep only the latest
request.

### External ES8311 example

A board without `defaultAudio` can use a supported codec with explicit wiring.
This example uses pins available on `uvm-esp32s3-reference`. Set them to match
the actual connections. I²C configures the codec and I²S carries PCM.

```ts
import { createAudioOutput } from '@silicts/audio';
import * as aac from '@silicts/audio/aac';

const speaker = createAudioOutput({
  driver: 'es8311',
  control: { port: 'I2C0', sda: 16, scl: 15, address: 0x18, frequencyHz: 400000 },
  connection: { port: 'I2S0', mclk: 4, bclk: 5, ws: 7, dataOut: 14 },
  amplifier: { enablePin: 1, activeLevel: 0 },
});
const decoder = await aac.open({ output: speaker, volume: 25 });
try {
  // Feed framed AAC data here.
} finally {
  await decoder.close();
}
```

Omitted fields inherit settings from a matching board codec. For example,
`createAudioOutput({ connection: { dataOut: 14 }, amplifier: null })` changes
the data pin and disables the board amplifier control. Use `dataIn` for a
microphone. The compiler combines the two directions into one codec
configuration and rejects incompatible clocks, control buses, pin conflicts
and competing routes. Use the same handles for every call to an external codec.

The current ESP32-S3 driver is ES8311. Selecting an endpoint does not add
a runtime driver lookup, a separate audio worker per endpoint or a second
codec. The compiler writes the resolved wiring into the existing audio record
and only selects operations used by the program.

## PCM API and format

| Operation | Behavior |
| --- | --- |
| `open(options?)` | Open the build-selected codec. Defaults to 16000 Hz, one channel and the selected speaker level (25% by default). One open device owns the controller. |
| `openStream(options?)` | Open the same device with buffered speaker playback. Requires a speaker. The microphone remains available between replies. |
| `read(bytes = 2048, timeoutMs = 1000)` | Return owned mono PCM bytes; request an even count from 2 through 4096. A timeout after partial progress returns that aligned progress. |
| `write(pcm, timeoutMs = 1000)` | Submit 2 to 4096 bytes of even-sized PCM. Advance by the returned byte count. Native submission snapshots the bytes before returning control. |
| `drain(timeoutMs?)` | Wait for queued audio to play. Defaults to 1000 ms for `open()` and 2000 ms for `openStream()`. A timeout rejects the call. Closing can cancel it. |
| `simulated` | Readonly Boolean: silent/headless mode returns true; system-audio simulation and physical ESP32 I2S return false. |
| `setVolume(percent)` | Integer 0 through 100; volume is applied by the codec. Zero mutes output. |
| `setOutputGain(decibels)` | Integer 0 through 24, default 0 at open. Raises the speaker above the volume until changed or closed; a volume of zero still mutes. Use it for quiet material such as microphone recordings. The gain multiplies the samples, so a sample it pushes past full scale clips. |
| `close()` | Disable the amplifier, release codec/I2S resources and invalidate the handle. Repeating a successful close is harmless. |

PCM is signed 16-bit little-endian, mono. Supported sample rates are 8000, 16000, 32000, 44100 and 48000 Hz; the MCU path has no software format conversion or resampling. The desktop system-audio backend converts the selected OS endpoint format as described below. Use `readInt16LE`/`writeInt16LE` for samples. Timeouts are integers from 1 through 60000 ms. Await each operation on the same SDK device. The one exception is that an `openStream()` device permits one pending `write()` and one pending `setVolume()` in either order. Await both before draining. `close()` may cancel pending I/O; handle the pending operationÃ¢â‚¬â„¢s rejection. The PCM API does not expose concurrent full-duplex streaming, stereo output, mixing or echo cancellation. Compressed playback uses the separate selected decoder APIs below.

### Choosing a playback mode

Use `open()` for direct I/O. On the ESP32-S3, its writes report acceptance into I2S DMA. For speech or continuous music, import `openStream` from `@silicts/audio`. The existing worker accepts PCM into an additional 8192-byte queue and feeds I2S while application code handles network packets or rendering. The queue holds up to 256 ms at 16 kHz or 85 ms at 48 kHz, in addition to DMA. Firmware includes this queue implementation and the TX diagnostic only if it imports the stream operation. Rebuild the app package and firmware together when upgrading the selected audio driver.

The stream worker preserves the unsent part of a partial DMA write and combines short chunks into complete descriptors. A delay between packets never ends a block. A final short block stays queued until more samples arrive, a microphone read starts or the app calls `drain()`. Always drain at the end of a clip, even for a single short write. A queued write waits for room up to its timeout. A later write or drain reports a driver error encountered after acceptance. Close and reopen the stream after a driver failure. While waiting for DMA, the worker checks for volume changes between I/O slices of at most 20 ms. Applications should keep just the latest desired volume while a previous change is pending.

In both modes, accepted samples can still be waiting to play. Call `drain()` before graceful EOF close or mute. It sends the queued tail followed by one physical DMA ring of silence. Close immediately to discard pending audio on cancellation, pause or seek. Reset and disposal close owned resources before releasing shared buses. Failed cleanup retains ownership so the bus cannot be released underneath a live codec.

A `PCM TX missed … descriptor refills` warning at drain reports ES8311 transmit queue overflows between active writes. This is a driver signal, separate from the Voice Assistant estimate based on when the application submitted each block. Neither metric measures the sound coming out of the speaker.

For continuous playback, prepare the next PCM chunk while the previous native write is pending. Submit it before expensive visualization or source processing. Hardware I2S paces writes; do not add per-chunk sleeps to hardware playback. The silent simulator does not model real-time timing, so a UI preview may apply pacing only when `audio.simulated` is true. The ES8311 adapter uses four 1024-frame mono16 descriptors (8192 bytes per enabled direction), matching 2048-byte/4096-byte chunk boundaries. That is 256 ms at 16 kHz or about 85 ms at 48 kHz; sustained producer delays longer than the available queued audio still cause gaps. Larger buffers alone cannot correct a producer that is slower than playback.

## Native MP3 and AAC playback

Import the format the application uses:

```ts
import { open } from '@silicts/audio/mp3';
// For AAC-LC in ADTS framing, use '@silicts/audio/aac' instead.

const player = await open({ volume: 25 });
try {
  // source.read() returns 1..4096 compressed bytes, or an empty Buffer at EOF.
  // It can wrap a filesystem handle or an HTTP response body.
  while (true) {
    const bytes = await source.read(4096);
    if (bytes.length === 0) break;
    let offset = 0;
    while (offset < bytes.length) {
      const written = await player.write(bytes.subarray(offset), 10000);
      if (written <= 0) throw new Error('Audio source made no progress');
      offset += written;
    }
  }
  await player.finish(30000);
} finally {
  await player.close();
}
```

`source` above is supplied by the application; the decoder does not open URLs or files. Chunks may split frame headers or payloads at any byte. The native parser assembles bounded frames, skips bounded MP3 ID3 metadata, and rejects unsupported or truncated input. An MP3 file, an AAC elementary stream and an M4A container are different inputs: changing the import or filename does not convert one to another.

| Format | Current support |
| --- | --- |
| MP3 | MPEG Layer III frames, mono or stereo input; bounded ID3 skipping. |
| AAC | AAC-LC in ADTS frames, mono or stereo input. |
| Unsupported containers/profiles | M4A/MP4, LATM/LOAS, raw AAC without ADTS, HE-AAC/AAC+, HLS playlists, Ogg, and compressed microphone recording. |
| Physical output | ES8311 mono S16LE; stereo decoded samples are averaged natively. Supported decoded rates: 8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100 and 48000 Hz. No resampling; a rate/channel change within one stream is rejected. |

ESP32-S3 runs the optimized native decoder on its CPU. It has no dedicated MP3/AAC decompressor; ES8311 performs the analog audio conversion and I2S supplies DMA transport. The implementation uses codec-specific entry points from the pinned [Espressif esp_audio_codec 2.6.2 package](https://components.espressif.com/components/espressif/esp_audio_codec/versions/2.6.2/readme). SilicTS deliberately exposes a smaller format set than the vendor package.

### Decoder ownership and controls

`info()` uses a version 2 typed native reply. The ESP32 decoder copies a fixed 180-byte scalar status record under its lock; the runtime validates it and creates the ordinary `DecoderInfo` object on the owner thread. Desktop providers return the equivalent owned record directly. This removes internal JSON formatting and parsing from status polling. The version 1 JSON reply was removed with [UVM37](spec/package-v37.md#native-bindings-shipped-with-v37); rebuild older packages. See [typed native replies](native-async-guide.md#typed-metadata-replies) and the [offline decoder/status benchmark](../tests/fixtures/audio-metadata-benchmark/README.md).

| Operation | Behavior |
| --- | --- |
| `open(options?)` | Open one decoder with optional `output` and `volume`. The speaker uses the selected output level or defaults to 25%. PCM and compressed playback cannot own the codec simultaneously. The first decoded frame supplies the speaker sample rate. |
| `write(bytes, timeoutMs = 10000)` | Copy/enqueue 1..4096 encoded bytes; return the count accepted. Partial acceptance requires submitting the remaining bytes. Await each write before the next write or finish. |
| `finish(timeoutMs = 30000)` | Mark EOF, finish decoding and drain the speaker DMA tail. Call only at actual source EOF. EOF is permanent for this handle, including when waiting for finish times out; retry finish or close, rather than writing more data. |
| `pause(paused)` | Pause/resume native decoding while retaining buffered data. Already queued DMA audio can still finish before silence. Pausing is not an immediate speaker mute. |
| `info()` | Return a coherent bounded diagnostics snapshot; may be used while a write/finish is pending. |
| `setVolume(percent)` | Integer 0..100; zero mutes. Can be used while data submission is waiting. |
| `close()` | Cancel pending work, stop playback and free this stream. Repeating a completed close is harmless. Reset/disposal also close owned streams. |
| `simulated` | True for silent/headless ownership/sink mode; false for GTK system mode with real host decoding/output and physical ESP32 playback. |

Timeouts are integers from 1 through 60000 ms. A full input queue applies backpressure; write waits up to its deadline and can report partial progress. A timeout does not rewind or discard bytes already accepted. Pause can fill the queue, so stop feeding or expect bounded write timeouts until resumed. `close()` can cancel pending writes/finish; their Promises reject and should be handled. A failed close retains ownership for a retry rather than pretending hardware was released. The native queue preserves data/EOF order while allowing pause, volume and info to pass a waiting data operation.

The native task owns framing, decompression, optional stereo downmix and PCM submission. TypeScript never receives every decoded sample or runs in that worker. Awaiting these methods uses the ordinary application async scheduler; it does not create an application `Thread` or share its managed heap.

### Buffering and diagnostics

Compressed playback uses a 64 KiB encoded ring and a 16 KiB startup threshold. The ring and decoder scratch buffers use PSRAM when configured and internal RAM otherwise. Finishing a short stream releases the threshold so a valid file smaller than 16 KiB can play. At 128 kbit/s, 16 KiB represents about one second of encoded audio; it is a buffering policy, not a measured start latency. The native worker uses bounded frame and PCM scratch buffers plus the selected speaker's DMA queue. A persistent 8 KiB internal task stack is reserved before GUI/WiFi allocations and reused across close/reset; it is not included in PCM-only builds. Codec-private allocations are additional to these buffers. The ES8311 creates the board's paired I2S channels and its 8 KiB TX DMA queue at firmware start, before GUI and WiFi setup take most internal DMA memory, and keeps them for the firmware's lifetime: PCM and compressed opens reuse them (reconfiguring only the clock for the sample rate and overwriting stale queued samples with silence), and close disables them instead of freeing them. Microphone RX DMA is still allocated on the first PCM read and then kept the same way; playback-only use does not pay for unused RX buffers. Without the early reservation, a WiFi-enabled build can fail every speaker open with `ESP_ERR_NO_MEM`.

Keep reading/submitting while playback is active, without artificial per-chunk sleeps on hardware. Sampling `info()` and drawing at a bounded UI rate avoids spending application time on a snapshot per decoded frame. A larger ring cannot compensate indefinitely for a source slower than the stream's bitrate.

`info()` includes:

- `state`: `buffering`, `playing`, `paused`, `ended` or `error`; `error` contains the failure detail.
- `sampleRate` and `channels`: decoded stream format, initially zero until known. `channels` describes the input; the board output remains mono.
- `encodedBytes` and `bufferedBytes`: total compressed bytes accepted and bytes currently in the encoded ring.
- `decodedFrames` and `playedFrames`: PCM sample frames decoded and submitted to I2S, respectively. **`playedFrames` is not an acoustic playback position** and can lead the speaker by the DMA queue.
- `underruns`: input-starvation transitions, not an electrical DMA underrun counter or proof of audible gaps.
- `levels`: eight bounded 0..100 amplitude envelopes sampled natively for visualization; these are not FFT frequency bands.
- `stackFree`: sampled native decoder task minimum free stack in bytes; this is separate from application stack use.

### Files and HTTP/HTTPS sources

For local storage, mount a configured drive and read a file in bounded chunks with `@silicts/fs`; see the [filesystem guide](filesystem-guide.md). For a network source, use `@silicts/http/stream` or `@silicts/https/stream`. Decoding does not implicitly link filesystem, WiFi or TLS support: the source APIs used by the program select those dependencies.

Use `requestStream(options)` from a dedicated `/stream` module when the application only needs media bytes; it omits the collecting `text()`/`json()` helpers and their parser dependencies. A live response should use `response.readStream(4096, 10000)`. This gives each body read its own deadline, including chunk framing. Ordinary `response.read()` and the full `request()` response's `text()` retain the request's total deadline and are inappropriate for an indefinitely live stream. Reads remain bounded and serialized; an empty Buffer denotes normal EOF. The response retains a 2 GiB total-body limit, so a long-running radio application should close/reconnect at that limit and handle server disconnects.

For example, after WiFi is connected and trusted certificate time is set:

```ts
import { requestStream } from '@silicts/https/stream';
import { setTime } from '@silicts/tls';

// Supply a trusted current Unix time before connecting.
await setTime(trustedEpochMilliseconds);
const response = await requestStream({
  host: streamHost,
  path: streamPath,
  timeoutMs: 15000,
  headers: { 'icy-metadata': '0' },
});
try {
  if (response.status !== 200) throw new Error('Unexpected stream HTTP status');
  // Feed response.readStream(4096, 10000) to the decoder loop above.
} finally {
  await response.close();
}
```

Use a direct MP3 or AAC-LC/ADTS media endpoint. Verify its status and content type before feeding it; HTML pages, playlist files, error documents and interleaved ICY metadata are not audio frames. Redirects are not followed automatically: choose the final endpoint or validate redirects explicitly. Request metadata-free radio bytes, and reject a response with `icy-metaint` unless the application explicitly removes those metadata blocks. HTTPS verifies the hostname and dates against the public roots by default. Supply `ca` for private trust and set a trusted clock before connecting. See the [TLS guide](network-protocols-guide.md#tls-streams).

### Build selection, flash layout and license

Only reachable `@silicts/audio/mp3`/`aac` open calls select their respective native decoders. Unused imports do not add them, PCM-only firmware does not link them, and a headless decoder does not add GUI. The builder verifies the pinned archive SHA-256 and every reused dependency file, directly links the required codec entry points without the vendor's all-codec registry or simple-container parser, and verifies selected/omitted decoder symbols in the final ELF.

GUI firmware with selected compressed audio decoding uses the `media-6m` layout: application at `0x10000` with 6 MiB capacity, assets at `0x610000` with `0x1f0000` bytes (1.9375 MiB) capacity. Both end before the existing filesystem region at `0x800000`; filesystem offsets/data are not moved or flashed by ordinary upload. Oversized external assets fail the build with their required/available sizes. Other programs, including JPEG-only GUI applications, retain the existing 3 MiB or networking 4 MiB application layouts. Layout capacity is not application size; the build still links only selected features.

During this milestone, isolating streaming HTTP from text/JSON collection removed 279,616 application bytes in a comparable Music build. The complete Music image still exceeds the 4 MiB application partition, so GUI plus compressed audio selects the 6 MiB application layout. The final measured image size and device playback checks are recorded in the [Music example](../examples/music/README.md#device-validation--2026-12-04). A JPEG-only example keeps the smaller layout; see its [measured result](video-guide.md#device-measurement). These are application-image measurements, not merged upload-image sizes.

The decoder dependency uses the [Espressif Modified MIT license](https://components.espressif.com/components/espressif/esp_audio_codec/versions/2.6.2/license), restricted to use with Espressif products. Its LICENSE and README are copied into the firmware output `licenses` directory. Review the linked vendor [third-party notices](https://docs.espressif.com/projects/esp-adf/en/latest/COPYRIGHT.html) when distributing firmware. The prebuilt Espressif decoder library is not linked into the desktop simulator.

Native parser/ownership/queue tests and firmware symbol checks validate bounded framing, cancellation, selection and lifecycle. They do not establish audible quality or sustained real-time playback for a particular network, bitrate and UI workload; those require measured device runs.

### Historical decoder-stack validation (12 KiB; 2026-12-05)

A headless ES3C28P probe tested both formats with the earlier **12 KiB native decoder stack** and lazy microphone RX allocation. The MP3 fixture completed 1,060,992 decoded/submitted frames at 44.1 kHz in 24.242048 seconds; AAC-LC/ADTS completed 1,153,024 frames at 48 kHz in 24.176028 seconds. Both reported `ended`, zero buffered bytes, zero input-starvation events and an empty error. The sampled minimum free decoder stack was 9,664 bytes after MP3 and 9,552 bytes after AAC; these are task-stack diagnostics, not a guarantee for every supported input. The current 8 KiB reserve leaves 5,456 bytes above the largest observed use (2,736 bytes); the historical results here do not constitute validation of that smaller allocation.

After both streams closed, managed binary storage returned to zero, internal free memory was 255,911 bytes and PSRAM free was 8,385,100 bytes. The final snapshot was not faulted. The verified application image was 1,158,640 bytes with GUI, networking and filesystem omitted. Evidence is in `out/codec-probe-final-device.json`, `out/codec-probe-final-device.log` and `out/codec-probe-final-verification.json`; the JSON report ties results to the firmware SHA-256. This verifies digital decode/drain and resource cleanup on the test fixtures, not acoustic quality.

### Decoder-stack revalidation (8 KiB; 2026-12-05)

The reduced 8 KiB reserve was tested again on ES3C28P/COM46. The MP3 fixture
completed 1,060,992 sample frames at 44.1 kHz in 24.240136 seconds; AAC-LC/ADTS
completed 1,153,024 frames at 48 kHz in 24.338155 seconds. Both ended with zero
buffered bytes, zero encoded-input starvation transitions and no decoder error.
Both reported 5,456 bytes of minimum free decoder stack. This recovers 4 KiB of
internal RAM for the independent touch acquisition task, with no change to the
encoded ring, PCM scratch or I2S DMA capacity. Revalidate stack usage when changing
the pinned codec, supported profiles or native call chain. These fixture results
do not prove a maximum stack requirement for arbitrary media.

Evidence: `out/codec-8k-device.json`, `out/codec-8k-device.log` and
`out/codec-8k-verified.json`. Digital timing does not establish acoustic quality.

## Compressed audio and Video milestone verification

The final TypeScript check and all **604 Rust workspace tests** pass. The broad JavaScript run completed 880 tests: 878 passed, one failed on an intermediate Music buffer type annotation, and one reached the compatibility compile-batch timeout; none were skipped. After correction, the fresh-config type-check test and all 22 LLVM fixture/optimization cases passed on focused reruns. Only the outer compile/link batch timeout was increased; executable deadlines and semantic assertions remain unchanged. The complete JavaScript suite was not repeated after these corrections. A stale Rust test expectation was updated to match the intentional pure-clock accounting-cache behavior; quota, GC and asynchronous-boundary checks remain covered.

`out/media-validation-summary.json` records commands, results and log paths. Final normal Music firmware was verified and restored to COM46 with profiling disabled, then checked in its paused ready state. PCM playback/seek, compressed streaming, volume, pause/resume, track switching and reset passed the device checks in `out/music-final-device.json`. The final image SHA-256 is `e310e08b1674db9631f9ce7ca39ec65f5a2efc2f5843e2f907a6d0860ceef0db`; decoder and Video measurements are documented separately above and in the [Video guide](video-guide.md). No changes were committed.

## Board configuration

The canonical LCDWIKI board is `hardware/boards/ES3C28P.json`. The old `hosyond-esp32s3-2.8cap` target is a compatibility alias; existing commands still select the same wiring while retaining their old target identity. New example commands use `--target ES3C28P`.

```json
"defaultAudio": {
  "driver": "es8311",
  "control": {
    "kind": "i2c", "port": 0,
    "pins": { "sda": 16, "scl": 15 },
    "address": 24, "frequencyHz": 400000
  },
  "bus": {
    "kind": "i2s", "port": 0,
    "pins": { "mclk": 4, "bclk": 5, "ws": 7, "dataOut": 8, "dataIn": 6 }
  },
  "speaker": { "channels": 1, "amplifier": { "enablePin": 1, "activeLevel": 0 } },
  "microphone": { "kind": "analog", "model": "LMA2718B381-OA7", "channels": 1 }
}
```

`dataOut` and `dataIn` are from the **MCU's perspective**: GPIO8 sends to ES8311 DSDIN; GPIO6 receives ES8311 ASDOUT. The codec control bus shares I2C0/SDA16/SCL15 with FT6336G touch, at a different address. GPIO1 low enables the external speaker amplifier. The microphone is analog and connects to the codec; it is not a standalone digital I2S microphone. I2S controller 0 is the software selection, not a fixed board trace.

The compiler validates exposed/capable pins, duplicate claims, supported controllers, codec address and shared I2C wiring and per-device frequency limits. Audio GPIOs are claimed only when audio calls are linked. A program using GPIO7 independently therefore works without audio, but conflicts when it also selects the board's I2S word-select GPIO7.

The pin evidence is the manufacturer's [specification](https://www.lcdwiki.com/res/ES3C28P/ES3C28P_ES2N28P_Specification_V1.0.pdf) (pin table), [user manual](https://www.lcdwiki.com/res/ES3C28P/2.8inch_IPS_ESP32-S3_ES3C28P_ES3N28P_User_Manual.pdf) (audio section) and [schematic](https://www.lcdwiki.com/res/ES3C28P/2.8inch_ESP32-S3_Display_Schematic.pdf). The manual names amplifier FM8002E while the schematic labels SC8002B; the configuration records verified enable polarity and avoids asserting the populated amplifier part.

## Selected native packages and cost

The [ES8311 driver](../hardware/drivers/audio/es8311/es8311.c) implements the codec hooks in [SilicTS.h](../native/include/SilicTS.h). It controls the chip through I²C register transfers. The [I²S HAL](../platforms/esp-idf/hal/i2s/silicts_codec.h) owns the clocks, DMA reservations and amplifier. Volume and gain changes use integer register calculations and leave the PCM samples untouched.

The driver ships with its [upstream notice](../hardware/drivers/audio/es8311/NOTICE.md). Firmware builds need no separate codec source download. A [host test](../tests/audio-es8311-parity.test.mjs) compares register traffic with Espressif’s `esp_codec_dev` 1.3.6 when cached and checks the recorded trace on clean machines.

With no reachable audio calls, the firmware omits the audio worker, codec, I2S driver dependency and audio configuration trailer. A board description alone does not enable them. The selected audio driver is part of the package's frozen board policy. JSON discovery, dependency selection and board resource checks run on the build host. MCU transfers use selected native function pointers once per bounded chunk, with no driver-name lookup or per-sample managed calls. PCM crosses the owned native completion boundary in bounded buffers; converting a captured native buffer to a mutable SDK Buffer currently performs a bounded copy.

## Desktop system audio

The GTK simulator defaults to the operating system's current input and output devices. The existing `.uvm` audio calls select this backend without recompiling the application. Speaker playback opens on the first write; microphone capture opens on the first read. Opening an SDK audio handle alone does not open either OS endpoint. Only the endpoints allowed by the compiled board audio description are available.

```sh
node tools/silicts.mjs run --list-audio-devices
node tools/silicts.mjs run out/audio.uvm --audio system
node tools/silicts.mjs run out/music.uvm --audio-output output:0
node tools/silicts.mjs run out/audio.uvm --audio-input input:0 --audio-output "Speakers (USB)"
node tools/silicts.mjs run out/audio.uvm --audio silent
```

Selectors accept `default`, the displayed `input:N` / `output:N` identifier, or an exact device name. IDs describe the current enumeration and can change after devices are connected or removed. Duplicate names require an ID. Missing devices and permission failures reject the application operation with a diagnostic; they do not silently substitute another endpoint. Close and reopen after selecting/reconnecting devices. Device selection is currently a launch option, not a live GTK selector.

System mode uses CPAL 0.16.0 for native audio callbacks and Symphonia 0.5.5 for MP3 / AAC-LC ADTS decoding. Both dependencies and the audio backend belong to the desktop simulator crate. A generic owner-local host-service hook routes existing audio bindings; it is excluded from ESP-IDF builds. Package format, SDK, compiler, firmware builder and selected MCU audio drivers are unchanged by this simulator feature. See [desktop audio dependency notices](../platforms/desktop-rust/THIRD_PARTY_AUDIO.md).

PCM remains mono signed 16-bit little-endian at the SDK boundary. The backend supports OS endpoints with float32 or signed/unsigned 16-bit samples, one through eight channels, and 8–192 kHz rates. Playback duplicates mono to the endpoint channels; capture averages them to mono. Linear interpolation converts sample rates. This bounded conversion is intended for application testing, not high-quality mastering or an acoustic echo canceller. A microphone read timeout returns available aligned partial progress when possible.

Playback and capture each have a fixed 32,768-sample mono ring. Compressed input has a separate 64 KiB byte ring and bounded decoder workspace; only actual complete decoded frames become audio. Writes return accepted bytes and apply backpressure when full. Callbacks allocate no storage, never access VM values and use a nonblocking ring lock; a contested output callback produces silence rather than blocking the device thread. When capture fills, the oldest samples are discarded so subsequent reads obtain recent input. Capture samples are held only in memory unless application code explicitly saves them.

`drain()` and encoded `finish()` wait for queue consumption and the CPAL timestamp of the last submitted output sample. `close()`, stop and reset cancel queued work, discard unfinished audio and join the decoder/device worker. Pause preserves pending audio but samples already submitted to the OS can finish playing. Encoded status reports decoded/played source frames and observed starvation; `bufferedBytes` describes the encoded ingress ring, excluding decoder read-ahead and the PCM queue. `levels` are bounded time-domain envelope measurements, not frequency-spectrum analysis. Desktop `stackFree` is zero because no MCU worker stack is being measured.

`--audio silent`, headless execution, direct synchronous `Session::load`, and smoke tests retain deterministic zero-filled capture and discarded playback. In silent mode compressed input is a byte sink, not a decoder, and `simulated` is true. System mode sets audio `simulated` false because device callbacks pace playback; other simulated peripherals keep their existing behavior. Silent mode requires no audio device. Desktop audio timing and quality do not establish MCU I2S performance.

Focused desktop tests cover PCM conversion and endpoint values, capture downmix/resampling, bounded queues, partial reads, live MP3/AAC decoding, malformed input, device selection, graceful drain, cancellation, reset and unchanged-package silent/system routing. A local Windows probe enumerated two output endpoints and one input endpoint, captured 2,048 samples from the OS microphone, measured RMS, and discarded the samples. A separate default-output probe delivered 3,200 synthetic-tone frames and waited through the last scheduled sample. These checks confirm device callback delivery and drain completion, not acoustic quality.

A compiled SDK program also completed playback, drain and microphone capture through selected OS endpoints; its captured samples were discarded. The final combined regression run passed 649 Rust tests and all 919 JavaScript/integration tests, with TypeScript checking and the workspace build. The two optional Rust device probes were run separately from that automatic suite. See [object-layout validation](object-layout-guide.md#regression-validation) for the independent runtime optimization and its MCU measurements.

## Run the example

```powershell
npm run build:audio
npm run upload:audio
# Simulator protocol/ownership check (silent):
npm run sim:audio
```

The upload script targets COM46. Firmware uses the native USB console. First-time builds provision the pinned codec source; subsequent verified-cache builds work offline. See [firmware setup](../CONTRIBUTING.md#set-up-the-firmware-toolchain) and [board/driver packages](board-and-driver-guide.md) for toolchain and custom-board details.

## Playback pacing and drain validation (2026-12-04)

A headless ES3C28P probe on COM46 completed three reset cycles with the aligned DMA descriptors. At 16 kHz it accepted 131,072 PCM bytes in 4.076559–4.076562 seconds, then completed drain in 256.828 ms. At 48 kHz the same byte count took 1.346576–1.346579 seconds plus 81.822 ms drain. At 8 kHz, 32,768 bytes took 2.029576–2.029581 seconds plus 511.827 ms drain. These match hardware-paced transfer rates with the expected queued tail; they exclude per-sample visualization and are not acoustic latency or audible-quality measurements.

Each cycle also rejected a 1 ms drain timeout, cancelled a pending drain with close, and completed five reopen/write/drain/close loops. Internal free memory varied by 24 bytes (272,743–272,767); PSRAM remained 8,385,100 bytes after cleanup. No error, panic or watchdog warning appeared. The ignored probe and evidence are `out/music-audio-probe/main.ts`, `serial.log` and `timings.json`. Its verified firmware omitted GUI, networking and filesystem support. This isolated check does not establish that a particular UI/source producer supplies every chunk on time.

## Device validation (2026-12-03)

On the ES3C28P attached to COM46, a dedicated native-firmware probe completed four reset cycles. Each cycle captured 16,384 bytes in 497,149Ã¢â‚¬â€œ497,153 microseconds at 16 kHz mono S16LE (0.512 seconds of PCM, with the first samples already buffered). This timing excludes per-sample TypeScript diagnostics and is not an end-to-end acoustic latency measurement.

The probe exercised write/volume, duplicate-open rejection, odd-sized read rejection, repeated close, read-after-close rejection, cancellation of an in-flight read by close, and five reopen/read/close loops per cycle. Internal free memory stayed within 16 bytes (271,255Ã¢â‚¬â€œ271,271) and PSRAM free remained 8,385,100 bytes after cleanup. No panic or watchdog warning was recorded. The separate example captured nonzero microphone samples. These checks prove digital transfers and lifecycle behavior; audible speaker quality and acoustic fidelity were not independently measured.

A combined display/touch/audio probe also completed two clean runs with 14 injected button updates and six reopen/capture/close cycles while the FT6336G touch driver polled the shared I2C bus. Capturing 49,152 bytes took 1.528 to 1.556 seconds per cycle (1.536 seconds of PCM), and PSRAM returned to the same 8,364,580 bytes after each run. No I2C error, panic or watchdog warning appeared. A separate deliberate reset during capture recovered successfully; its cancellation diagnostic is expected and is retained separately from the clean run. These are logical event and bus-coexistence checks, not measured physical finger-to-display latency.

The final audio example application binary is 984,112 bytes with GUI, networking, filesystem and application threading omitted. This is the application image size, not the larger merged flash image. The selected codec license is copied to the output `licenses` directory.

The local evidence is `out/audio-hardware-check.log` and `out/audio-gui-clean.log`; simulator/native ownership tests are in `tests/audio.test.mjs`, `tests/audio-native.test.mjs` and `runtime/src/audio_queue_tests.rs`. Board selection, optional dependency omission, alias compatibility and GUI/audio package coexistence are covered by `tests/audio-board.test.mjs`.

## Earlier PCM milestone verification

TypeScript checking and the final workspace build pass. The final `cargo test --workspace` run passed all 548 tests. The full JavaScript suite ran 816 tests with no skips: 813 passed immediately; three pre-audio fixture expectations failed because audio metadata fields and newly documented GPIO availability changed. Those expectations were corrected, and all 19 tests in the affected hardware/peripheral/network-client files pass on rerun. The complete suite was not rerun after those fixture-only corrections.

Additional focused checks cover audio interpreter/LLVM O0/O2 parity, native ownership and codec cleanup, seven board/audio policy cases, and microphone-only/speaker-only endpoint parity. Evidence is summarized in `out/audio-final-test-summary.json`. That earlier PCM milestone left the Widgets image on COM46 with profiling disabled. Current compressed-audio and Video validation is recorded in the [Music example](../examples/music/README.md) and [Video guide](video-guide.md); the current restoration target is Music. No changes were committed.

# Buffered I2S audio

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
} finally {
  await audio.close();
}
```

This example demonstrates API ownership. For microphone monitoring, avoid feeding a nearby speaker continuously: the board has no acoustic echo cancellation. The [audio example](../examples/audio/main.ts) instead plays a short quiet tone, then captures microphone samples with the output muted.

## API and format

| Operation | Behavior |
| --- | --- |
| `open(options?)` | Open the build-selected codec. Defaults: 16000 Hz, one channel, volume 25%. One open device owns the controller. |
| `read(bytes = 2048, timeoutMs = 1000)` | Return owned mono PCM bytes; request an even count from 2 through 4096. A timeout after partial progress returns that aligned progress. |
| `write(pcm, timeoutMs = 1000)` | Submit an even-sized Buffer of 2 through 4096 bytes; return the count accepted into I2S DMA. Submission snapshots the bytes before a worker accesses them. |
| `setVolume(percent)` | Integer 0 through 100; volume is applied by the codec. Zero mutes output. |
| `close()` | Disable the amplifier, release codec/I2S resources and invalidate the handle. Repeating a successful close is harmless. |

PCM is signed 16-bit little-endian, mono. Supported sample rates are 8000, 16000, 32000, 44100 and 48000 Hz; there is no software format conversion or resampling. Use `readInt16LE`/`writeInt16LE` for samples. Timeouts are integers from 1 through 60000 ms. Await the previous operation before issuing another read, write or volume operation on the same SDK device. `close()` may cancel pending I/O; handle the pending operation’s rejection. Concurrent full-duplex streaming, stereo, drain, compressed formats, mixing and echo cancellation are not exposed in this milestone.

`write()` reports DMA acceptance, not audible completion. Closing or muting immediately can truncate the queued tail. Keep the device open while streaming; the tone example waits for the configured DMA tail before muting. Reset/disposal cancel pending operations and close native resources before shared buses are released. Failed cleanup retains ownership rather than freeing a bus still used by the codec.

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

`hardware/drivers/audio/es8311/driver.json` selects the `i2s-codec-v1` adapter and pins Espressif `esp_codec_dev` 1.3.6 by archive/source hashes. The builder caches only ES8311 sources and their required headers/license, verifies cache content on reuse, and compiles the adapter plus three selected upstream C files. It does not link every codec or a generic sample conversion layer. A native C-only package can declare that it requires neither C++ exceptions nor RTTI; undeclared native requirements remain conservative.

With no reachable audio calls, the firmware omits the audio worker, codec, I2S driver dependency and audio configuration trailer. A board description alone does not enable them. Audio uses UVM28 with a version-2 frozen board policy; non-audio headless and GUI packages keep their existing versions. JSON discovery, dependency selection and board resource checks run on the build host. MCU transfers use selected native function pointers once per bounded chunk, with no driver-name lookup or per-sample managed calls. PCM crosses the owned native completion boundary in bounded buffers; converting a captured native buffer to a mutable SDK Buffer currently performs a bounded copy.

The simulator uses deferred Promise completions with deterministic silence capture and discarded playback. It does not access the host sound device or emulate real-time acoustic timing. Use physical hardware to assess capture quality, audible output and latency.

## Run the example

```powershell
npm run build:audio
npm run upload:audio
# Simulator protocol/ownership check (silent):
npm run sim:audio
```

The upload script targets COM46. Firmware uses the native USB console. First-time builds provision the pinned codec source; subsequent verified-cache builds work offline. See [firmware setup](../readme.md#set-up-the-firmware-toolchain) and [board/driver packages](board-and-driver-guide.md) for toolchain and custom-board details.

## Device validation (2026-12-03)

On the ES3C28P attached to COM46, a dedicated native-firmware probe completed four reset cycles. Each cycle captured 16,384 bytes in 497,149–497,153 microseconds at 16 kHz mono S16LE (0.512 seconds of PCM, with the first samples already buffered). This timing excludes per-sample TypeScript diagnostics and is not an end-to-end acoustic latency measurement.

The probe exercised write/volume, duplicate-open rejection, odd-sized read rejection, repeated close, read-after-close rejection, cancellation of an in-flight read by close, and five reopen/read/close loops per cycle. Internal free memory stayed within 16 bytes (271,255–271,271) and PSRAM free remained 8,385,100 bytes after cleanup. No panic or watchdog warning was recorded. The separate example captured nonzero microphone samples. These checks prove digital transfers and lifecycle behavior; audible speaker quality and acoustic fidelity were not independently measured.

A combined display/touch/audio probe also completed two clean runs with 14 injected button updates and six reopen/capture/close cycles while the FT6336G touch driver polled the shared I2C bus. Capturing 49,152 bytes took 1.528 to 1.556 seconds per cycle (1.536 seconds of PCM), and PSRAM returned to the same 8,364,580 bytes after each run. No I2C error, panic or watchdog warning appeared. A separate deliberate reset during capture recovered successfully; its cancellation diagnostic is expected and is retained separately from the clean run. These are logical event and bus-coexistence checks, not measured physical finger-to-display latency.

The final audio example application binary is 984,112 bytes with GUI, networking, filesystem and application threading omitted. This is the application image size, not the larger merged flash image. The selected codec license is copied to the output `licenses` directory.

The local evidence is `out/audio-hardware-check.log` and `out/audio-gui-clean.log`; simulator/native ownership tests are in `tests/audio.test.mjs`, `tests/audio-native.test.mjs` and `runtime/src/audio_queue_tests.rs`. Board selection, optional dependency omission, alias compatibility and GUI/audio package coexistence are covered by `tests/audio-board.test.mjs`.

## Software verification

TypeScript checking and the final workspace build pass. The final `cargo test --workspace` run passed all 548 tests. The full JavaScript suite ran 816 tests with no skips: 813 passed immediately; three pre-audio fixture expectations failed because audio metadata fields and newly documented GPIO availability changed. Those expectations were corrected, and all 19 tests in the affected hardware/peripheral/network-client files pass on rerun. The complete suite was not rerun after those fixture-only corrections.

Additional focused checks cover audio interpreter/LLVM O0/O2 parity, native ownership and codec cleanup, seven board/audio policy cases, and microphone-only/speaker-only endpoint parity. Evidence is summarized in `out/audio-final-test-summary.json`. The normal final-source Widgets image in `out/widgets-current-device` is left on COM46 with profiling disabled; the audio example remains ready in `out/audio-device`. No changes were committed.

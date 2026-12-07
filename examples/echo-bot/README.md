# Echo bot

A desk-robot face that listens through the microphone and repeats what it heard
in a higher, squeaky voice. The whole 320×240 screen is the robot: two glowing
eyes and a mouth drawn on a ref-owned Canvas. The character is an original
SilicTS design.

| Moment | Face | Status line |
| --- | --- | --- |
| Waiting for speech | Eyes wander and blink above a small smile | Say something! |
| Hearing a voice | Wide eyes that grow with loudness, an "o" mouth | Listening... |
| Take finished | Eyes glance up to one side | Hmm... |
| Replying | The mouth opens with the reply's loudness, cheeks blush | (empty) |
| After a reply or a tap | Happy arc eyes and a grin | Hehe! after a tap |
| 45 s without speech | Closed, sleepy eyes | Zzz... say something |

Tap the face to make the robot giggle. Speaking to a sleeping robot wakes it.

```powershell
npm run sim:echo-bot

npm run build:echo-bot
npm run upload:echo-bot   # COM46
```

The canonical target is `ES3C28P` with the native USB console. Connect a speaker
to the board's speaker connector; the board's analog microphone does the
listening. See the [audio guide](../../docs/audio-guide.md) for the device API
and its limits, and the [Canvas guide](../../docs/canvas-guide.md) for drawing.

## How it works

[voice.ts](voice.ts) runs one loop over the exclusive audio device, opened at
16 kHz mono:

1. **Listen.** Each 1024-byte (32 ms) microphone chunk goes to the detector in
   [echo.ts](echo.ts). It learns the room's noise level over the first eight
   chunks. A take starts after two consecutive chunks above
   `noise × 2.5 + 160`, clamped to 220..6000. It begins with the last six
   chunks (192 ms), so the 128 ms before the voice got loud keep the first
   syllable from being cut off.
2. **Decide.** Sixteen quiet chunks (512 ms) end a take, and 125 chunks (4 s)
   cut it off. A take with fewer than six loud chunks is a click or a knock and
   is discarded. The kept recording ends 128 ms after its last loud chunk.
3. **Reply.** The recording is pitch-shifted up by 1.6, about eight semitones,
   at the same length. The microphone's DC offset is removed and the peak is
   normalized. Each 128 ms slice is shifted just before it is queued, while the
   previous slice plays, so the reply starts without processing the whole take
   first.
4. **Listen again.** The board has no echo cancellation, so the robot never
   listens while it talks. After the speaker drains, it discards microphone
   input for at least 350 ms and until reads wait for live audio again. This
   stops it from hearing its own voice.

The pitch shifter uses synchronized overlap-add (SOLA). Grains of 20 ms read the
recording 1.6 times faster. Each grain cross-fades into the continuation of the
previous one, at the offset where the two correlate best (searched ±6 ms).
Without this alignment, the shifted tone snaps to multiples of the 50 Hz grain
rate and the cross-fades lose loudness.

[face.ts](face.ts) redraws only when something visible changes, at most once
every 80 ms and with at most about 75 Canvas commands per frame. During a reply
the mouth follows a loudness envelope. The envelope is computed for each 32 ms
block of shifted audio and read at the time elapsed since playback started.

## Tuning

| Constant | File | Effect |
| --- | --- | --- |
| `PITCH` | echo.ts | Pitch ratio. 1.6 is squeaky and 1.3 is milder; the length never changes. |
| `VOLUME` | voice.ts | Speaker volume in percent. |
| `MAX_CHUNKS` | echo.ts | Longest take, in 32 ms chunks. It also sizes the recording and reply buffers. |
| `HANGOVER` | echo.ts | Quiet chunks that end a take. |
| `MIN_VOICED` | echo.ts | Loud chunks a take needs before the robot replies. |
| `DOZE_AFTER` | voice.ts | Microseconds without speech before the robot dozes off. |

The regression test expects `PITCH` to be 1.6.

## Memory and firmware

- The recording and reply buffers are 128,000 bytes each, plus a 6,144-byte
  pre-roll ring. They are allocated once at startup.
- The face Canvas has a 240×160 ARGB bitmap (153,600 bytes) and a 1024-command
  queue (about 44 KiB).
- The firmware uses the default reference flash layout, which has a 3 MiB
  application partition. Embedded fonts overflowed it, so the build packages
  them as external assets (`--assets external`). The 2026-12-07 build used
  2,379,584 application bytes (75.64%) and 865,852 external asset bytes. Upload
  writes both.

## Simulator

`npm run sim:echo-bot` uses the GTK simulator's default `system` audio mode, so
the robot listens to the PC's microphone and talks through its speakers. To pick
devices:

```powershell
node tools/silicts.mjs run --list-audio-devices
```

```powershell
node tools/silicts.mjs run out/echo-bot.uvm --gui --audio-input input:0 --audio-output output:0
```

`--audio silent` has no microphone. In that mode, the example feeds the
detector a built-in two-syllable phrase about two seconds after startup and
again a few seconds after each reply, so the whole cycle can be watched.

Use `--gui`. The face's Canvas commands are drained only by a renderer, so a
headless run eventually stops with a Canvas capacity error.

## Tests

```powershell
npm run test:echo-bot
```

This builds the Rust runtime, compiles [echo.ts](echo.ts) and runs it in the VM.
It checks:

- the detector's pre-roll, click rejection and four-second cap;
- that the shifter raises a 200 Hz tone to 320 Hz at the same level;
- that slice-by-slice shifting matches a single pass.

## Current boundaries

- Not yet run on the physical board. Microphone thresholds, speaker level and
  acoustic quality are unmeasured. So is whether the ESP32-S3 shifts each slice
  before the previous one finishes playing.
- Half duplex: the robot cannot hear you while it talks.
- A take lasts at most four seconds.
- The detector reacts to loudness, not to speech, so any sustained loud sound
  is repeated too.
- The shifter raises formants together with pitch. That is what makes the voice
  cartoonish; it does not preserve the speaker's timbre.

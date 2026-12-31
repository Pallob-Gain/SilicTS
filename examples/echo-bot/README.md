# Echo bot

A desk-robot face that listens through the microphone and repeats what it
heard. The whole 320×240 screen is the robot: two glowing
eyes and a mouth drawn on a ref-owned Canvas. The character is an original
SilicTS design.

| Moment | Face | Status line |
| --- | --- | --- |
| Waiting for speech | Eyes wander and blink above a small smile | Say something! |
| Hearing a voice | Tall eyes, an "o" mouth that opens with loudness | Listening... |
| Take finished | Eyes glance up to one side | Hmm... |
| Replying | The mouth opens with the reply's loudness, cheeks blush | (empty) |
| After a reply or a tap | Happy arched eyes and a grin | Hehe! after a tap |
| 45 s without speech | Closed, sleepy eyes | Zzz... say something |

Tap the face to make the robot giggle. Speaking to a sleeping robot wakes it.

```powershell
npm run sim:echo-bot

npm run build:echo-bot
npm run upload:echo-bot   # COM46
```

The canonical target is `ES3C28P` with the native USB console. Connect a speaker
to the board's speaker connector; the board's analog microphone does the
listening. See the [audio guide](../../docs/audio-guide.md) for the device API,
the [thread guide](../../docs/thread-guide.md) for workers and the
[Canvas guide](../../docs/canvas-guide.md) for drawing.

## Two threads

Only the main owner thread may use the audio device and the display. On the
board, every TypeScript sample read also costs tens of microseconds. So the work
is split by what each thread is allowed to touch:

- **Main owner** ([voice.ts](src/voice.ts), [face.ts](src/face.ts)): reads the
  microphone, plays replies and draws the face. It never looks at a sample.
- **Ear** ([worker.ts](src/worker.ts)), a worker thread pinned to the other CPU
  core: runs the speech detector, keeps the pre-roll and the take, builds the
  lip-sync envelope and synthesizes the giggle.

The owner sends each 4096-byte microphone block to the ear and checks one shared
counter for news. The ear answers with small messages (speech started, its
loudness, a dropped click) and hands over a finished take as a header plus
4096-byte pieces. Messages are copied between threads. If the ear falls behind,
the owner drops a block instead of waiting; audio input never stalls.

## How it works

1. **Listen.** The codec runs at 16 kHz mono. The owner reads 128 ms blocks; the
   ear splits each into 32 ms chunks for the detector in [echo.ts](src/echo.ts). It
   learns the room's noise level over the first eight chunks. A take starts
   after two consecutive chunks above `noise × 3 + 40`, clamped to 60..6000.
   The level is the mean distance of the samples from their own mean; a quiet
   room measures about 3..14 on the board, so the floor of 60 usually decides
   and `THRESHOLD_FLOOR` sets the sensitivity. A take begins with the last six chunks (192 ms), so the 128 ms before
   the voice got loud keep the first syllable from being cut off.
2. **Decide.** Sixteen quiet chunks (512 ms) end a take, and 125 chunks (4 s)
   cut it off. A take with fewer than six loud chunks is a click or a knock and
   is discarded. The kept recording ends 128 ms after its last loud chunk.
3. **Reply.** While the face thinks, the owner collects the take from the ear.
   It then switches the face to talking, gives that frame 250 ms to finish and
   plays the take unchanged at 16 kHz, the rate it was recorded at, so the
   reply needs no computation and the codec stays open. Every sound plays at
   full volume (`VOLUME`, 100%). A reply is raised further, by up to 18 dB
   (`MAX_BOOST_DB`), so that its loudest chunk comes near the level the lip
   sync aims for: the ear sends the boost with the take, and the codec applies
   it while the reply plays and drops it afterwards. A quiet take gets the
   most. The mouth follows the level of each recorded chunk, which the
   detector already measured, scaled up for a quiet take so the mouth still
   moves.
4. **Listen again.** The board has no echo cancellation, so the robot never
   listens while it talks. After the speaker drains, the owner discards the
   input buffered meanwhile for at least 350 ms and until reads wait for live
   audio, and asks the ear to listen again.

[face.ts](src/face.ts) keeps every update small, because it runs on the same thread
as the audio transfers. On the board a canvas path command costs about 0.2 ms,
a fill about 4 ms and a fill colour change about 9 ms. Assigning the colour
already in use sends nothing. The eyes and the mouth are separate bands of the persistent canvas,
and a band is cleared and redrawn only when its look changes. Shapes are paths
of lines and quadratic curves, and the fill colour changes only for the pink
cheeks and tongue. Only the idle face glances and blinks, so while the robot
listens or talks a frame redraws at most the mouth. A new mood redraws
everything, the slowest frame, so the voice loop changes the mood before sound
starts.

## Measured on the board

ESP32-S3 at 240 MHz (ES3C28P) with the USB console. A diagnostic build of each
version replaced the microphone input with the same synthetic two-syllable
phrase (1.15 s at 16 kHz) and logged the owner's timings for two minutes. The
earlier example ran everything on the owner thread and shifted the pitch in
TypeScript. The ear-thread build replayed at 32 kHz, twice as fast as the
recording, and reopened the codec for every reply; the current example replays
at the recording rate.

| Measure | Earlier, one thread | Ear thread, 32 kHz replies |
| --- | --- | --- |
| Time to play a reply | 14.2 s for 1.15 s of sound | 0.69–0.70 s for 0.58 s of sound |
| Longest owner pause while the speaker plays | 1.5–1.6 s per pitch-shifted slice | 4.5 ms between writes |
| Longest gap between microphone reads while listening | 319–326 ms | 207–265 ms |
| Face frame | 175–240 ms | at most 83 ms while listening |
| Application flash | 2,379,584 bytes (75.6%) | 2,643,424 bytes (84.0%) |

The codec driver keeps four 64 ms buffers of microphone input, so reads more
than about 320 ms apart lose sound. The earlier version listened at that limit.
While it replied, each 128 ms slice of sound took 1.5 s to compute, so the
speaker ran dry for about 1.4 s between slices.

In the ear-thread build, 10 of 12 replies took 0.69–0.70 s: the sound, about
0.1 s for the codec to start, and the drain. The first reply after boot took
0.87 s and one other took 0.78 s. "Hmm..." lasted 0.46–0.49 s, collecting the
take while the codec reopened at 32 kHz, and reopening at 16 kHz to listen
again took 0.32–0.33 s. Replaying at the recording rate keeps the codec open,
so both reopens are gone, and each 4096-byte write holds 128 ms of sound
instead of 64 ms; these reply timings have not been measured again. Frames that change the mood took up to 101 ms; they happen before
or after the sound, not during it. The ear analyzed a 128 ms block in 82–88 ms
on average and 130–241 ms at most, and dropped none. No ESP-IDF errors or
warnings were logged.

## Tuning

| Constant | File | Effect |
| --- | --- | --- |
| `THRESHOLD_FLOOR` | echo.ts | Lowest speech level. Lower it for quieter voices, raise it for a noisy room. |
| `VOLUME` | echo.ts | Speaker volume in percent for the giggle and every reply. |
| `MAX_BOOST_DB` | echo.ts | Most decibels a quiet reply is raised above the volume. Lower it if the room's hiss is too loud in replies. |
| `MAX_CHUNKS` | echo.ts | Longest take, in 32 ms chunks. It also sizes the recording buffer. |
| `HANGOVER` | echo.ts | Quiet chunks that end a take. |
| `MIN_VOICED` | echo.ts | Loud chunks a take needs before the robot replies. |
| `DOZE_AFTER` | voice.ts | Microseconds without speech before the robot dozes off. |
| `POSE_MS` | voice.ts | Time given to the slowest face frame, a new mood, before sound starts. |

The audio SDK opens the codec at 8, 16, 32, 44.1 or 48 kHz. Replaying at a
higher rate raises the pitch but also speeds the reply up by the same factor;
keeping the speed needs per-sample pitch shifting, which took 1.5 s per 128 ms
slice on the owner.

## Memory and firmware

Importing `@silicts/thread` makes the firmware builder add thread support and
the thread memory policy: ordinary allocations prefer PSRAM, and ESP-IDF keeps
128 KiB of internal RAM as a separate pool for task stacks and DMA.

The builder sizes every worker stack from the largest native frame of any async
or indirectly called function in the whole program, SDK code included, plus a
fixed runtime reserve. Here the largest is the audio SDK's `open` (592 bytes),
which gives a 126,976-byte stack in one contiguous block of internal RAM. When
a spawn failed on the board, it reported 265,199 bytes of free internal RAM but
no block larger than 126,976 bytes. So:

- `startVoice` starts the ear before it opens the codec, whose DMA buffers also
  take internal RAM;
- every async function in the example keeps its frame at or below 592 bytes
  (`converse` 528, `reply` 464). One larger frame anywhere in the program raises
  every worker stack and the spawn fails, and the robot shows "No memory for
  the ear thread". A diagnostic build with a 688-byte frame did exactly that.

`thread-stacks.json` in the firmware output lists the frames and the stack.

| Buffer | Bytes | Thread |
| --- | --- | --- |
| Giggle | 13,440 | main owner |
| Take being replayed | up to 128,000 (4 s at 16 kHz) | main owner |
| Take being recorded | 128,000 | ear |
| Pre-roll | 6,144 | ear |
| Queued messages | up to 49,152, within the 64 KiB shared limit | both |

The build uses 2,635,184 of 3,145,728 application flash bytes (83.8%) and
89,655 bytes of static internal RAM.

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

`--audio silent` has no microphone. In that mode, the example feeds the ear a
built-in two-syllable phrase about two seconds after startup and again about
five seconds after each reply, so the whole cycle can be watched.

Use `--gui`. The face's Canvas commands are drained only by a renderer, so a
headless run eventually stops with a Canvas capacity error.

## Tests

```powershell
npm run test:echo-bot
```

This builds the Rust runtime, compiles [echo.ts](src/echo.ts) and
[worker.ts](src/worker.ts) and runs them in the VM. It checks:

- the detector's pre-roll, click rejection and four-second cap;
- the detector's level measure, the mouth envelope and the reply boost;
- that a soft voice, below the earlier threshold, starts a take;
- that the ear thread hands over the same take, envelope and boost
  as the detector running on one thread, and does so again after listening
  again.

## Current boundaries

- Audio is half-duplex. The board has no echo cancellation, so the robot does
  not listen while it talks, and it discards at least 350 ms of input after.
- The reply is the recording itself, at its own pitch and speed. A higher
  pitch at the same speed needs per-sample pitch shifting, which is too slow
  in TypeScript on the board.
- The boost raises the room's noise in the recording along with the voice,
  and a sample it pushes past full scale clips. It follows the loudest 32 ms
  chunk, so one loud syllable keeps the rest of the take quieter.
- The detector is a level gate with an adaptive noise floor, not a voice
  classifier: any loud sound with six loud 32 ms chunks is taken as speech.
  The low floor that lets the robot hear a normal voice also lets it hear a
  nearby conversation or music; raise `THRESHOLD_FLOOR` in a noisy room.
- The ear needs about two-thirds of the second core. A slower detector would
  fall behind, and the owner would drop whole blocks rather than stall the
  microphone.
- The worker stack fits the largest free internal block with no room to spare.
- With the ear busy on the other core, the owner's face drawing measured about
  a quarter slower than on firmware without threads. Face frames while
  listening take up to 83 ms against the read limit of about 320 ms; a face
  that animates more while it listens eats into that.
- The board timings came from the synthetic phrase in a diagnostic build. The
  speaker output and a real voice through the microphone still need checking
  by ear.

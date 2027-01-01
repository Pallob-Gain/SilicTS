# Voice assistant

The echo bot's desk-robot face, holding a spoken conversation with OpenAI's
GPT-Live model. Tap the face to call the robot, talk to it, and tap again to
hang up. Speech streams to the model while you talk and the answer streams
back as speech. Nothing in between turns speech into text or text into speech:
GPT-Live hears the audio and speaks its answer directly.

| Moment | Face | Status line |
| --- | --- | --- |
| Waiting for a tap | Eyes wander and blink above a small smile | Tap me to talk |
| Dialing | Eyes glance up to one side | Connecting... / Calling... |
| Listening | Tall eyes, an "o" mouth that opens with your voice | Listening... or your words |
| You paused | Eyes glance up to one side | Your words |
| Answering | The mouth follows the reply's loudness, cheeks blush | The robot's words |
| Call ended | Happy arched eyes and a grin | Bye! or the reason |
| A minute without a call | Closed, sleepy eyes | Zzz... tap me to talk |

## Setup

`config.ts` holds your settings and is ignored by git. A fresh checkout has
only [config.example.ts](config.example.ts): copy it to `config.ts`, then set:

- `openai.apiKey`: an API key from the OpenAI platform.
- `wifi.ssid` and `wifi.password` for the board. Leave the SSID empty for the
  desktop simulator, which uses the computer's network.
- Optionally `openai.instructions` (the robot's personality), `openai.voice`,
  `openai.greeting` (empty to wait for you to speak first), `hangUpAfterMs`
  and `maxCallMs`.

The key is compiled into the package and the firmware, so anyone with the
firmware image can read it. Use a project key with a monthly spending limit,
and never commit `config.ts`.

```powershell
npm run sim:voice-assistant

npm run build:voice-assistant
npm run upload:voice-assistant   # COM46
```

The simulator uses the computer's microphone and speakers. It also needs LLVM
Clang 20 (see the [AOT requirements](../../docs/aot-guide.md#requirements)): the
WebSocket client masks frames in C++, which `silicts run` compiles once for the
computer and caches. The canonical
board target is `ES3C28P` with the native USB console: connect a speaker to the
board's speaker connector; its analog microphone does the listening.

## Cost

OpenAI bills a GPT-Live WebSocket session for as long as it is open, whether
anyone is talking or not; see OpenAI's pricing page for the rate. The robot
therefore hangs up once neither side has said anything for `hangUpAfterMs`
(30 s), and in any case after `maxCallMs` (5 minutes). Only words GPT-Live
transcribed and its own answers count as speech, so background noise near the
microphone does not keep a call open. A tap ends the call at any time, or
cancels it while it connects. A model set in `openai.backendModel` is billed
separately. The log line at hang-up shows the seconds OpenAI billed.

## How a call works

1. **Clock.** TLS checks the server certificate's dates, and the board starts
   in 1970. Before the first call, `sync` from `@silicts/sntp` asks `ntpServer`
   for the time once over UDP and passes it to `@silicts/tls`. The simulator already
   knows the date and skips this.
2. **Connect.** `connect` from `@silicts/websocket/client` opens a verified TLS
   connection to `api.openai.com` and upgrades it to a WebSocket. Leave the example's
   `server.ca` blank to use the platform's [public roots](../../docs/network-protocols-guide.md#tls-streams).
   A nonempty PEM replaces public trust for a private endpoint.
3. **Start.** [live.ts](src/live.ts) sends `session.start` with the model, the
   instructions, the voice and 16 kHz PCM audio in both directions, then waits
   for `session.started`. The default instructions ask the model not to make
   backchannel sounds ("mm-hm") while you talk, since each one would mute the
   microphone.
4. **Listen.** [voice.ts](src/voice.ts) reads 128 ms microphone blocks (4096 bytes)
   and sends each as a `session.input_audio.append` event as soon as it is
   recorded. 16 kHz is the codec's own rate, so no sample is converted. The
   model listens all the time and decides by itself when you have finished.
5. **Answer.** GPT-Live streams its output as `session.output_audio.delta`
   events, including near-silence between turns. The robot keeps the latest
   128 ms of quiet audio so it can play a soft onset when it detects speech.
   It mutes the microphone (`session.input_audio.mute`) while speaking because
   the board has no echo cancellation. To keep the input stream running it
   sends 256 ms of silence every 256 ms. The mute command goes first.
   Normally playback starts with 320 ms of audio or after 320 ms of waiting.
   If new audio keeps arriving below 80% of real time, the player builds a longer
   lead in the same ring. It waits at most four seconds total or until it
   has 2.56 seconds of audio. A pause in speech, stalled input or recovery of the arrival rate ends the extra
   wait early. An isolated gap resumes immediately. Two gaps with an empty
   ring within two seconds can trigger another bounded wait.
   A server close ends the wait and lets the buffered reply finish, even for
   a short answer. A tap or the call time
   limit cancels playback, including queued audio. The next call reopens the
   speaker with the configured volume and gain.
6. **Listen again.** GPT-Live sends no end-of-answer event. The robot takes the
   answer as finished when its output stayed quiet for 700 ms (or none
   arrived) and everything has played. It discards the microphone input buffered meanwhile (its own echo)
   for at least 350 ms, unmutes and listens again.

The transcripts GPT-Live sends along the way (`input_transcript` and
`output_transcript` deltas) fill the status line. Only the last two lines fit,
and characters missing from the font are not drawn.

When GPT-Live wants the application to handle something
(`session.delegation.created`), the robot tells it there are no tools on this
device and asks it to answer aloud. Setting `openai.backendModel` makes
OpenAI's Responses API handle those questions instead; `openai.webSearch` lets
that model search the web. Say so in `openai.instructions` as well, so that
the robot does not deny it can.

## Keeping the board fast

The main owner runs the voice loop and draws the face. A native worker feeds
the speaker while the owner handles the display and WebSocket events. The
example uses native Buffer operations for bulk transfers.

- **Sending.** Each microphone block is base64-encoded natively into a reused
  buffer that already holds the event's JSON text, and goes out as one
  WebSocket message; the client's C++ framing masks it with a fresh random key. Recording never waits for the network: up to four frames
  (about half a second) queue for sending, and when the network falls further
  behind, new blocks are dropped and counted. The silent frame is encoded once
  per call. The log at hang-up shows blocks sent and dropped, the loudest
  microphone level (above 40 counts as sound) and how often the microphone was
  read too late to keep all its sound (its buffer holds 256 ms).
- **Receiving.** For flat audio events, including JSON with spaces, the
  receiver locates the Base64 field in the borrowed message and decodes
  straight into the 512 KiB playback ring. A slice that crosses the end of
  the ring goes through scratch space. The receiver waits when the ring is
  full. Large audio fields use 32,768-character slices. For the remaining
  messages up to 16 KiB, `decode<ServerEvent>` selects the variant by `type`
  and keeps only the declared fields. This handles escaped transcript text,
  usage, session changes, delegation and errors. Unknown event types are
  ignored. Larger frames and events that reach a decoder limit use windowed
  reads for audio, transcripts and session updates.
- **Framing.** The WebSocket client reads at most the 14 header bytes of each
  frame from TypeScript; payloads move with `Buffer.copy` into a message
  buffer that starts at 4 KiB and doubles up to 512 KiB as needed, and
  `receiveBytes` hands each message over without copying it again.
- **Playback.** `openStream` adds an 8 KiB playback queue ahead of the
  board's 8 KiB DMA buffer. Each holds 256 ms at 16 kHz. If a write accepts
  part of a block, the remaining samples stay in the ring for the next write.
  Packet timings do not end a PCM block. A short block stays queued until
  more samples arrive or the reply finishes. The robot calls `drain()`
  before listening again so the final samples reach the speaker.
- **Lip sync.** The robot samples each 32 ms chunk of accepted audio to
  estimate its loudness. The same pass checks for speech. After a gap the
  face's clock restarts with the next piece so the mouth stays in step.
  The log reports the reply length and estimates gaps from submission times.
- **Waiting.** Loops that wait for audio, ring space or the session sleep on
  signals that the receive loop raises, not on short polls.

## Reading the playback log

- `Reply` reports audio duration, time from playback start through drain
  and estimated gaps between submissions. The initial wait is separate.
- `Reply timing` reports the initial wait (`lead`), gaps after exhausting
  buffered audio, and how often the player rebuilt its lead. The three
  maxima in milliseconds measure time waiting for more audio, dispatching
  a received audio event (including waiting for ring space), and awaiting
  a speaker write. Writes normally wait when the hardware queue is full.
- `PCM TX missed` counts missed hardware refills. Each descriptor holds
  64 ms at 16 kHz. Compare this with the empty-ring count. A sustained
  delivery deficit can exhaust even the longer lead. If refills are missed
  with no empty-ring gaps, investigate scheduling and the speaker path.

## Limits

- You cannot interrupt the robot by talking, because it does not listen while
  it speaks. Tap the face to hang up instead.
- The model, not the device, decides when you have finished speaking. A long
  pause may get an answer before you meant to stop.
- A server message larger than 512 KiB ends the call: the client closes the
  connection with code 1009 and the status line shows why. A delegation or
  error event over 16 KiB is skipped and logged.
- The [event test](../../tests/voice-events.test.mjs) covers transcripts,
  billing, delegation, errors, session changes and base64 audio decoding.
  The [playback test](../../tests/voice-playback.test.mjs) uses a synthetic
  clock and speaker to exercise partial writes, delayed audio, soft speech,
  server closes and cancellation. The [pacing test](../../tests/voice-pacing.test.mjs)
  checks the outbound silence timer and backpressure. All run offline without
  loading private settings. Live-service timing and acoustic quality need separate measurement.

## Files

| File | Role |
| --- | --- |
| [main.tsx](src/main.tsx) | Screen layout; starts the face and the voice loop |
| [voice.ts](src/voice.ts) | Tap to call, listening, playback, echo handling, hang-up |
| [live.ts](src/live.ts) | GPT-Live events, audio delta decoding, the playback ring |
| [sound.ts](src/sound.ts) | Audio constants and loudness estimates |
| [face.ts](src/face.ts), [layout.ts](src/layout.ts), [display.ts](src/display.ts) | The echo bot's face, with a two-line status |
| [config.example.ts](config.example.ts), [config.d.ts](config.d.ts) | Settings template and its type |

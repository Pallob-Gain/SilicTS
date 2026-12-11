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
   connection to `api.openai.com` (trusting the two Google Trust Services roots
   in [openai-ca.ts](openai-ca.ts)) and upgrades it to a WebSocket.
3. **Start.** [live.ts](live.ts) sends `session.start` with the model, the
   instructions, the voice and 16 kHz PCM audio in both directions, then waits
   for `session.started`. The default instructions ask the model not to make
   backchannel sounds ("mm-hm") while you talk, since each one would mute the
   microphone.
4. **Listen.** [voice.ts](voice.ts) reads 128 ms microphone blocks (4096 bytes)
   and sends each as a `session.input_audio.append` event as soon as it is
   recorded. 16 kHz is the codec's own rate, so no sample is converted. The
   model listens all the time and decides by itself when you have finished.
5. **Answer.** GPT-Live streams its output as `session.output_audio.delta`
   events all the time, as near-silence when it has nothing to say. While the
   robot listens it drops that quiet output; the first output loud enough to
   be speech starts the answer and mutes the input (`session.input_audio.mute`): the
   board has no echo cancellation, so it never listens while it talks: the
   call is half duplex. OpenAI asks for an unbroken input stream, so while the
   robot is not listening it keeps sending 512 ms of silence every 512 ms in
   place of the microphone. Playback starts once 320 ms of audio has arrived, which
   rides out network jitter. When the answer arrives slower than it plays and
   playback runs dry, the robot gathers twice as much before it goes on (up to
   2 s, waiting at most 1.5 s), so it pauses a few times instead of stuttering.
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

Everything runs on the main owner thread, which alone may use the audio device
and the display; there is no worker thread. On the board each value
TypeScript touches costs time, so audio bytes move only through native Buffer
operations:

- **Sending.** Each microphone block is base64-encoded natively into a reused
  buffer that already holds the event's JSON text, and goes out as one
  WebSocket message; the client's C++ framing masks it with a fresh random key. Recording never waits for the network: up to four frames
  (about half a second) queue for sending, and when the network falls further
  behind, new blocks are dropped and counted. The silent frame is encoded once
  per call. The log at hang-up shows blocks sent and dropped, the loudest
  microphone level (above 40 counts as sound) and how often the microphone was
  read too late to keep all its sound (its buffer holds 256 ms).
- **Receiving.** Audio deltas are never parsed as JSON. Native string searches
  locate the base64 text, `Buffer.write` decodes it in 32,768-character slices,
  and `Buffer.copy` puts the audio in a 512 KiB playback ring (16 s). When the
  ring is full the receive loop waits, which slows the server through TCP.
  Other events are told apart by their `type` with the same searches and are
  read in place: transcript text, billed seconds and the close reason come
  straight from the message bytes. Only delegation requests and errors, which
  are rare and small, go through the recoverable `@silicts/json` parser (at
  most 16 KiB), as do transcript deltas with `\u` escapes. On the board that
  parser needs about half a second for 3 KiB, so `session.started`, which
  echoes the whole session with its instructions, is never parsed.
- **Framing.** The WebSocket client reads at most the 14 header bytes of each
  frame from TypeScript; payloads move with `Buffer.copy` into a message
  buffer that starts at 4 KiB and doubles up to 512 KiB as needed, and
  `receiveBytes` hands each message over without copying it again.
- **Lip sync.** As each piece of the answer is written to the codec, the
  loudness of every 32 ms chunk is estimated from 16 samples, as in the echo
  bot. The same pass tells whether the piece holds speech. When the network falls behind and the codec runs dry, the face's clock
  restarts with the next piece so the mouth stays in step. The log shows each
  answer's length and how many times it ran dry.
- **Waiting.** Loops that wait for audio, ring space or the session sleep on
  signals that the receive loop raises, not on short polls.

## Limits

- You cannot interrupt the robot by talking, because it does not listen while
  it speaks. Tap the face to hang up instead.
- The model, not the device, decides when you have finished speaking. A long
  pause may get an answer before you meant to stop.
- A server message larger than 512 KiB ends the call: the client closes the
  connection with code 1009 and the status line shows why. A delegation or
  error event over 16 KiB is skipped and logged.
- This example has no automated tests yet; `npm test` only type-checks it.
  It has been run against a local mock server in the headless runtime
  (with the face off: that host never acknowledges Canvas drawing). Its
  behaviour against the real service, network jitter and timing on the board
  have not been measured yet.

## Files

| File | Role |
| --- | --- |
| [main.tsx](main.tsx) | Screen layout; starts the face and the voice loop |
| [voice.ts](voice.ts) | Tap to call, listening, playback, echo handling, hang-up |
| [live.ts](live.ts) | GPT-Live events, audio delta decoding, the playback ring |
| [sound.ts](sound.ts) | Audio constants and loudness estimates |
| [face.ts](face.ts), [layout.ts](layout.ts), [display.ts](display.ts) | The echo bot's face, with a two-line status |
| [openai-ca.ts](openai-ca.ts) | Trust roots for `api.openai.com` |
| [config.example.ts](config.example.ts), [config.d.ts](config.d.ts) | Settings template and its type |

# SD card video player

This example plays supported videos and their AAC-LC soundtracks in `/video` on
the ES3C28P microSD card. It uses the same native 320×240 `Video` surface
as the [flash example](../video/README.md). It reads files from the card
in directory order. The picture fills the 320×240 display, with controls over the
picture. Connect a speaker to hear the soundtrack. Playback works offline.

## Try it

1. Create `video` in the root of a FAT-formatted microSD card. Copy clips
   into that folder. Leave the card in the board when it boots.
2. From the repository root, build and upload the example. The upload
   script targets COM46.

```powershell
npm run build:card-video
npm run upload:card-video
```

3. Open the serial monitor. The player reports each file, the number of
   frames played and any reason for skipping a file. It ignores subfolders
   and unrelated files. It never writes to or formats the card.

## Touch controls

Playback starts automatically and advances in SD directory order. Tap the
picture outside the controls to show or hide them. The panel hides after 3.5
seconds of inactivity during playback and stays open when you pause.

- **Pause** freezes the picture and pauses the speaker. **Play** resumes
  both. After the final clip, tap **Play** to replay it.
- **Previous** goes back one file or restarts the first. **Next** advances
  one file and wraps to the first after the last. Switching files starts playback.
  If a file fails to open, navigation continues in the requested direction.
- Drag the vertical **VOL** slider on the right to change speaker volume.
  It starts at 100%. Drag down to mute and up for louder sound. The level carries across seeks and files.
- Drag the blue slider between **elapsed time** and **duration**. The thumb moves
  immediately. After the last movement, the player waits 140 ms to combine
  drag events into one seek. A paused seek shows a still preview and stays quiet.

H.264 seeks land on the preceding keyframe. The converter places one every
two seconds, so the actual time can move back by up to two seconds. Raw
MJPEG has no index. The player counts frames once per open and keeps up to
1 KiB of offsets for subsequent seeks. Larger MJPEG files can take longer
to start.

## Which files play?

| Extension | Video requirements |
| --- | --- |
| `.mp4` | Classic MP4 with a single media data box. H.264 (`avc1`) Baseline, Main or High in 8-bit 4:2:0 with even dimensions up to 640×480, or baseline Motion JPEG at 320×240. |
| `.mjpeg`, `.mjpg` | Consecutive baseline 320×240 JPEG frames at 7 fps. |

The example selects `--h264-decoder openh264`. The general firmware
default remains `esp-h264` for smaller Constrained Baseline builds. The
first build downloads the selected decoder and checks its pinned source.
No codec download or network connection is needed on the board.

Read-only files can be up to 2,147,483,647 bytes. Each H.264 access unit
including initial headers must fit in 256 KiB. Each JPEG must fit in 60 KiB.
The decoder fits H.264 pictures to the screen with black bars as needed.
The speaker clock controls pacing when AAC is playing. On demanding clips
the decoder can process late frames without displaying them to reduce lag.
The serial monitor reports the submitted audio frames and buffer underruns.
The video frame count includes frames decoded only for prediction.
If a later keyframe is already due, playback can skip intervening samples
and resume there. These skipped samples do not count as decoded frames.
At native size, the display refreshes only changed spans of each frame.
Paused video can still update the controls without repainting the picture.

### Why a clip might be skipped

- **AV1** (`av01`) requires a decoder that this board does not provide.
- **Insufficient PSRAM** can happen even with 360p H.264. One 640×360
  sample requested 16 reference pictures, exceeding the board's 8 MiB.
  Reducing reference count during conversion lowers memory use.
- **Unsupported dimensions** means the decoder cannot process the source
  image. Scaling for the screen happens after decoding.

## Prepare a clip on the computer

Use an FFmpeg build that decodes the source. For AV1, check for an AV1
decoder such as `libdav1d`. This command uses `libx264` to produce
320×240, 10 fps Constrained Baseline MP4 parts with one reference frame.

```powershell
node tools/prepare-card-video.mjs --input "C:\Clips" --output "C:\SD Video" --format h264
```

The H.264 command converts the first audio track to mono AAC-LC at
32 kHz and 64 kb/s. If the source has no audio, the MP4 stays silent.
Add `--no-audio` to deliberately omit sound. Earlier conversions discarded
the soundtrack, so convert the original files again into an empty folder.

For silent, independent JPEG frames at 7 fps, use the default format.

```powershell
node tools/prepare-card-video.mjs -i "C:\Clips" -o "C:\SD Video"
```

`--input` accepts one MP4 file or a folder. The tool converts every MP4 in
that folder and skips subfolders. `--output` creates the destination if it
doesn't exist. Use a separate destination for H.264. The aliases `--in`
and `--out` also work. For several individual files, keep the positional form
`npm run prepare:card-video -- --out out/video first.mp4 second.mp4`.

The tool first checks the `FFMPEG` environment variable, then
`.cache/ffmpeg/ffmpeg.exe` on Windows (`.cache/ffmpeg/ffmpeg` elsewhere),
then your PATH. You can keep a local copy there without changing PATH.
Temporary H.264 parts use `.cache/card-video/` and are removed after conversion.

Use `--output out/card-video-ready` to keep converted clips in the project.
Copy the numbered files to `/video` on the SD card. The helper keeps parts
under 16 MiB for portability and refuses to overwrite files.

## Reuse the SDK

Create one speaker and reuse it across files. After rendering a `Video`
surface and mounting the drive, pass the speaker to the player.

```ts
import { createAudioOutput } from '@silicts/audio';
import { playVideoFile } from '@silicts/video/av';

const speaker = createAudioOutput({ volume: 100 });
await playVideoFile(video.current!, '/sd/video/demo.mp4', { audio: speaker });
```

The vertical slider calls `speaker.setVolume(value)` without waiting for
the next frame. `speaker.getVolume()` returns the requested percentage.
See [Speaker volume](../../docs/audio-guide.md#speaker-volume) for the
slider code and [external codec wiring](../../docs/audio-guide.md#external-es8311-example)
for boards without a built-in codec.

For silent firmware, use `audio: false`, remove the speaker and volume
slider, and rebuild. Playback, seeking and navigation still work.
See the [video guide](../../docs/video-guide.md) for file, reader and decoder APIs.

The desktop simulator can exercise SD reads and MP4 sample handling with a
test sink. Native software decoding and display use the ESP32-S3 firmware. The
desktop `Video` placeholder returns `ENOTSUP` on frame submission.

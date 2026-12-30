# SD card video player

This example plays the video track of each supported file in `/video` on
the ES3C28P microSD card. It uses the same native 320×240 `Video` surface
as the [flash example](../video/README.md). It reads files from the card
in directory order and leaves the last successful frame visible. Reset
the board to replay. There is no audio or Wi-Fi.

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

## Which files play?

| Extension | Video requirements |
| --- | --- |
| `.mp4` | Classic MP4 with one media data box and a video track containing H.264 Constrained Baseline (`avc1`, even dimensions up to 640×480) or baseline Motion JPEG (320×240). |
| `.mjpeg`, `.mjpg` | Consecutive baseline 320×240 JPEG frames at 7 fps. |

The current filesystem supports files up to **16 MiB**. Each compressed
picture must fit in **60 KiB**, including the first H.264 picture's parameter
sets. H.264 pictures are fitted to the display with black bars as needed.
The player uses MP4 sample timing. High frame rates can play more slowly
when decoding and display transfers take longer than a frame interval.

## Prepare a clip on the computer

Phone recordings often use High Profile H.264, HEVC or larger dimensions.
For these clips, fragmented MP4s or long files, install FFmpeg and run
the following from the project root. Substitute the path to your own clip.

```powershell
npm run prepare:card-video -- --out out/prepared-video "C:\Clips\demo.mp4"
```

You can also pass a folder of MP4s. If FFmpeg is outside your PATH, set
`$env:FFMPEG` to the full path of its executable. The helper fits each clip
to 320×240, omits audio and creates numbered 7 fps MJPEG parts within the
file size limit. Copy the resulting parts into `/video` in order. The
helper refuses to overwrite existing parts.

## Reuse the SDK

After rendering a `Video` surface and mounting the drive, the SDK call is
`await playVideoFile(video.current!, '/sd/video/demo.mp4')`. See the
[video guide](../../docs/video-guide.md) for file, reader and decoder APIs.

The desktop simulator can exercise SD reads and MP4 sample handling with a
test sink. Native software decoding and display use the ESP32-S3 firmware. The
desktop `Video` placeholder returns `ENOTSUP` on frame submission.

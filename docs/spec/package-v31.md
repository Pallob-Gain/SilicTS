# Package v31: native JPEG video surfaces

UVM31 uses magic `UVMV`, numeric/minimum version 31, and retains the UVM30 binary section layout. Packages without Video keep their existing feature-selected version.

Widget kind 17 is `Video`. Its immutable descriptor is `{ "width": 320, "height": 240 }`; width is 1..640, height 1..480, and their product is at most 153600. Only one Video is permitted per package. The widget has no data binding, event handler or pixel payload. Current packages allow ordinary widget children as overlays. Their parent IDs place them above the picture without changing the video descriptor or the decoded pixel buffer. The native LVGL control number is 18 (the native control numbering differs from the package numbering).

Trusted native imports (version 1):

- `silicts.video.jpeg.acquire(widget)`: acquire a mount-bound opaque capability for the declared surface.
- `silicts.video.jpeg.mounted(handle)`: report whether the current runtime owner/mount still owns the surface.
- `silicts.video.jpeg.findMarker(buffer, start)`: internal native search for byte 0xFF in a chunk of at most 4096 bytes; returns an offset or -1.
- `silicts.video.jpeg.openFramer()` / `closeFramer(handle)`: create/release one bounded owner-local MJPEG parser. Its opaque capability uses kind21 with a fresh generation for every open.
- `silicts.video.jpeg.nextFrame(handle, buffer)`: consume at most 4096 input bytes, returning one owned completed JPEG or an empty buffer. Empty input drains the retained chunk before new input is accepted.
- `silicts.video.jpeg.framerError(handle)` / `finishFramer(handle)`: bounded parse/EOF error text, thrown by the executable SDK so normal catch/finally cleanup runs. Retained parser capacity is 61440 + 4096 bytes; all byte and marker scanning is native.
- `silicts.video.jpeg.present(handle, buffer)`: asynchronous owned JPEG submission, returning void after successful native publication.

The capability has kind20, id=widget+1 and generation=(width<<16)|height, inside the existing owner/mount capability wrapper. Runtime capability checks must retain owner and mount identity; the numeric fields alone do not authorize access. Present is an effect and is forbidden in pure bindings.

Submission contains one complete baseline JPEG, 4..61440 encoded bytes, whose decoded dimensions match the descriptor. The ESP provider validates the envelope and dimensions before native decoding, decodes RGB565 little-endian into bounded PSRAM storage, and publishes only on the renderer owner. The vendor decoder parses the compressed payload; malformed payloads reject rather than publishing a partial frame. No decoded pixel data is serialized into the widget snapshot or passed to the VM.

The initial implementation permits one in-flight operation and two native output buffers. A frame lease remains valid through LVGL rendering and ends only after replacement or renderer destruction. Cancellation retires the worker's owned input/output before reusing them; a reset does not expose an old operation's completion in the new mount. Simulator submission explicitly reports unsupported decoding. See the [Video guide](../video-guide.md) for APIs, bounded MJPEG framing and current limitations.

<!-- SilicTS planning document. -->

# Change log: native-performance work

## Windows 0.1.4 and VS Code 0.1.4

The [Windows patch](https://github.com/Pallob-Gain/SilicTS/releases/tag/v0.1.4) comes from `77c206bfce4fbe0b4b77c86e35cc511b872a93a0`. It lets GTK resolve the Windows home directory to prevent simulator startup timeouts. The extension pins the verified 0.1.4 installer and retains earlier versions for rollback.

## Windows 0.1.3

The [Windows release](https://github.com/Pallob-Gain/SilicTS/releases/tag/v0.1.3) comes from `9bc04d045e7aad01d60c194a4bf72d43ead2a676`. The desktop simulator clips the picture and touch input to the display edge in the board definition or `createDisplay()`. The Waveshare 1.28-inch board uses a circle by default. The matching source map carries the outline, leaving package bytes unchanged. A local portable installation revealed a GTK startup delay when the Windows launcher assigned the project output directory to `HOME`. Removing that override restored startup while keeping temporary files and XDG directories in the project output.

## Windows 0.1.2 and VS Code 0.1.3

The [Windows release](https://github.com/Pallob-Gain/SilicTS/releases/tag/v0.1.2) comes from `98547b3142ccb2e6b8c9f5778802e6cdb8895e17`. The installer retries brief Windows directory locks after the simulator exits. The desktop simulator includes ADC controls, local serial TCP mirroring and storage selection. The extension adds starter pin selection and can launch a development checkout or a separate simulator.

## Chip core integration

- Shared driver code now lives in `hardware/drivers`. The selected core supplies its HAL through `SilicTS.h`, including ESP-IDF audio transport for ES8311. The Waveshare SKU 25098 board uses a 40 MHz display clock across all rotations. Its quad PSRAM setting is unchanged.
- Added a [simulator walkthrough](../../readme.md#simulate-the-touchscreen-and-hardware) with live ADC inputs, a TSX display and PWM output. Linked checkouts can reuse the primary checkout’s LLVM 20 installation. Windows source launches prioritize GTK’s companion DLLs in the simulator process.
- Corrected firmware loop verification when inspection supplies no package description. Added checks for pruned directory handles, completed the Core Blink editor files and documented the [binding setup for workspace tests](../../CONTRIBUTING.md#tests).

## Chip core development branch

- The [chip core guide](../chip-cores.md) covers nine ESP-IDF chip targets and the experimental Teensy 4.1 backend. Board memory determines which ESP-IDF profile is linked. Internal-only builds use the system heap and omit PSRAM initialization. GPIO and ADC channel selection happens on the host.
- Imported the [Arduino-ESP32 3.3.0 board profiles](../../hardware/boards/README.md) and added headless Blink and Analog Read projects to the CLI and VS Code.
- The GPIO, Display and Buffer builds on ESP32-S3 matched the original development checkout byte for byte, including the merged firmware. The internal-only ESP32-C2 and NINA-W10 Analog Read builds fit their 2 MiB flash layouts. The ARM build reads ADC1 with the native PJRC API.
- Verification used compiled packages, firmware links and upload dry runs. New board wiring, playback, peak runtime memory and performance still need physical testing. No hardware performance result follows from these build checks.

## Windows 0.1.1 and VS Code 0.1.2

The [Windows release](https://github.com/Pallob-Gain/SilicTS/releases/tag/v0.1.1) was built from `bf3b5ec3ec87b0e163881a90f4115ece7d3146bd`. The terminal setup instructions and extension installer use the verified 0.1.1 release. Version 0.1.0 remains available for existing applications.

## Manage installed tools, project packages and SDK help

- The Windows launcher and extension share release discovery, inventory verification and side-by-side installations. A matching project lock selects an installed engine. New downloads require a verified release and user authorization. Terminal selection, rollback and repair keep the project pin intact.
- The installer can remove its exact Windows installation. Core maintenance checks ownership and active users, and cache cleanup is limited to recognized compiler archives.
- VS Code provides offline TSX and hardware suggestions, per-file diagnostics, quick fixes and a project summary. The same SDK index generates a linked Markdown reference. Saving a file never initiates an installer prompt.
- Added reviewed GitHub package updates, repair and removal, contribution templates, and checks against modifying previously approved revisions. Chip profiles describe hardware. Firmware support for a new CPU still requires a backend.

## Prepare the VS Code Marketplace package

The [extension](../vscode-guide.md) includes the SilicTS icon, searchable metadata, a setup guide and a first-project walkthrough. The [Marketplace workflow](managed/github-delivery.md#publish-the-vs-code-extension) builds and checks a VSIX independently of the Windows installer. Only an explicit version request from `main` can publish through the publisher's GitHub policy.

## Adopt MIT for SilicTS

The [MIT license](../../LICENSE) covers original SilicTS code and documentation. The Windows bundle, installer, VS Code extension, project starters and firmware output include the notice. Third-party files retain their original terms. The existing signed builds predate this change.

## Sign Windows builds on dev and main

The [Windows workflow](managed/github-delivery.md#verify-a-windows-candidate-with-sigstore) now signs development builds on `dev` and release candidates on `main`. The verifier requires the reviewed commit and defaults to `main`. Use `--branch dev` for a development build. Promotion no longer needs a separate release branch. Publishing binaries remains a separate step.

## Sigstore provenance on the release branch

The Windows build initializes the x64 MSVC and Windows SDK paths before adding GTK and tests a Clang 20 DLL link before compiling the application.

The [Windows release workflow](managed/github-delivery.md#verify-a-windows-candidate-with-sigstore) builds and tests the installer and package, then sends only their hashes and the hashes of the five first-party binaries plus release metadata to the signing job. The local verifier checks the commit and all eight subjects together. A tester can request an encrypted copy. Public binary distribution remains separate.

## Local installation from Git

The quick start links directly to the Windows source build. The guide covers cloning the repository, preparing dependencies, building the local ZIP and checking the installed CLI. Contributor tests are separate.

## Download the portable Windows release

The [Windows guide](../portable-preview.md#download-the-portable-zip-from-github-releases) now starts with GitHub CLI and PowerShell download options. Both use the versioned ZIP and `release.json` produced by the release packager. The local preview instructions remain separate.

## Windows release installer and terminal quick start

The README begins the quick start with the planned GitHub Releases install, lists current chips and boards under Supported hardware and links to the contributor workflow for source builds. The first signed release is pending.

The [Windows installer rehearsal](managed/github-delivery.md#rehearse-the-windows-installer) embedded a verified preview manifest and installed the matching 1,829-entry ZIP under a temporary path. The CLI identity, doctor, project creation, check and Touch Counter simulator smoke test passed. No public release, physical upload or persistent PATH change was made.

## Application settings in the starter and editor

New apps list the schema defaults under `build`, leaving the instruction cache size to the selected performance profile. The Build Flags picker also edits `assets` and `warningsAsErrors` at the project level. The desktop target has a labeled Build Flags button. Checked Touch Counter with both modes. Embedded packaged the fonts in the app. External produced two separate font files.

## Widgets in the project README

The opening gallery links each screen of the SilicTS TSX port to its component. Captured the Profile, Analytics and Shop tabs with the native LVGL widget probe at 320 × 320 on a virtual display. The example keeps its board defaults. The introduction explains how reactive state and touch events connect to the controls.

## Reproducible device builds

The previous Windows preview added 1,936 bytes to ES3C28P Touch Counter despite an identical application object. Path-dependent Cargo identities changed the linked Rust code. The firmware builder now stages the local Rust dependencies inside one locked workspace and normalizes debug paths and ESP-IDF metadata. The project retains full source paths for debugging locally.

Built the same Touch Counter from different project directories on Windows using the checkout and a freshly packaged preview with the same toolchain. Both produced 1,594,048 application bytes and 91,771 bytes of static internal RAM. The ELF, application image and merged image matched byte for byte. The comparison command passed for the new pair and rejected the older pair. These checks did not flash a board.

## VS Code device actions

Added Build, Upload, Simulate and Monitor beside the selected hardware port. Desktop projects expose Simulate. The extension reads the closest saved app manifest on startup and editor or manifest changes. Discovery runs no tools and opens no ports. The existing commands still check the selected core, build and port, and ask before flashing. Verified the four buttons in the ES3C28P development window and exercised the action routing in the editor tests.

The arrow beside Build opens the project’s firmware flags. Save writes the selected overrides to `silicts.json`. A running Build or Upload becomes a cancel button for that exact task. Upload cancellation requires confirmation. An isolated Windows VS Code host saved settings to a temporary project and stopped two stand-in processes, including a check that declining upload cancellation kept the process running.

## M2 device builds from the Windows preview

The CLI and VS Code share the ESP32-S3 core. They reuse the checkout builder, AOT emitter and firmware checks. The package contains the matching host emitter and target sources. IDF, cross compilers and vendor dependencies stay in the shared installation. Builds leave serial devices alone. An explicit upload checks the board, current package and flash segments under the build lock. Installation identity, project location, target, entry, options and native locks separate build directories. The monitor, uploader and board kit also share a serial port lock.

On the development PC the installer verified an existing shared core offline. A separate preview installed outside the checkout flashed a USB-logging Touch Counter to an ES3C28P. The standalone monitor captured startup and a competing monitor received a busy result. The operator confirmed both Tap here and Reset. The physical test used a temporary project with additional console messages. The shipped starter is unchanged. Clean-machine installation and signed distribution remain open.

The two unmodified starters matched the checkout in UVM bytes, fixed image, application object after stripping debug paths, assets, selected drivers, SDK configuration and static RAM. Hello Serial used 402,976 application bytes and 76,219 static internal bytes. Touch Counter used 1,594,096 application bytes in the checkout and 1,596,032 in the packaged tree, with 91,771 static internal bytes in both. The extra 1,936 bytes appeared in linked flash code and read-only data, with different Rust crate identities and collection symbols. Building through the new CLI with the original checkout restored the exact size and LLVM IR. The resulting application differed only in the timestamp, ELF digest and integrity fields. These checks establish application code parity for these builds. They do not establish byte-for-byte reproducibility of linked images across directories.

## Clean checkout startup

The first Windows CI run found two starter tests reaching the checkout's optional native examples. Standalone checks now use the same library boundary as the preview. The source workspace skips uninstalled generated bindings for unrelated examples. Referencing a missing import, a partially installed binding or missing application pins still fails. CI now compiles the Primitives package before installing bindings. All eight local starter tests passed, including a workspace with no generated native folders. The clean runner subsequently compiled Primitives and Hello and exposed the missing LVGL font setup. CI now prepares the pinned fonts before running the touchscreen tests. The local preview and all 24 editor and project tests passed.

## Local VS Code workflow, project firmware settings and distribution checks

The [new front page](../../readme.md) shows three real Smart Hub LVGL frames, a tested counter, the earlier ES3C28P measurements, installation choices and [contribution paths](../../CONTRIBUTING.md). The [checkout guide](../checkout-guide.md) keeps advanced commands and the compilation diagram. No new performance claims come from the simulator.

The [local extension](../vscode-guide.md) runs under F5 or from an unsigned development VSIX. It discovers existing CLIs and can install a trusted local preview side by side with another version. The CLI provides the board catalog, default starter and target updates. The extension keeps serial port choices local. Firmware defaults live in the app's [build object](../checkout-guide.md#project-build-settings). The Display recipe uses its project for USB console selection. The [release check](managed/github-delivery.md#verify-a-local-release-candidate) verifies the archived inventory and emits an unsigned report. CI exercises its synthetic inputs.

Checks passed on the Windows development computer. The two VS Code host runs registered all eight commands. The command flows used simulated picker responses. Port enumeration included COM46 without opening it. The portable tests covered CLI target changes, simulation, relocation and lock failures. A separate temporary installation created an ES3C28P app, changed boards with build settings intact and ran a simulated tap. The ZIP contained 1,530 verified files. Focused checks passed for 23 editor and project tests, 31 firmware option and project tests, five archive tests and three Rust CLI tests. Display firmware built and passed host verification with USB logging. No board upload, clean-machine qualification, full suite, signed release or Marketplace publication was performed.

## Project and shared native libraries

The [standalone manager](../native-libraries-guide.md#manage-libraries-in-a-standalone-app) installs FFI and Arduino libraries locally by default. Shared versions require `--global` or `-g` and an explicit project selection. The app lock records exact inputs, binding identities and Arduino dependencies. The compiler, native host and firmware build read the same selected bindings. Managed projects use generated editor paths without installing npm packages. Existing source workspace commands retain their native library format.

The final focused run passed 40 JavaScript tests and three launcher tests. The Windows preview passed offline relocation, UI and failed-restore checks. Fresh copies of Native Callback, Native Numbers, Native Library and TFT_eSPI passed local installation, locked regeneration and global selection. A global Native Callback run produced 16 and 5. A local archive verified all 1,529 entries. No physical upload, clean-machine acceptance, full suite or public release was part of this check.

Added a read-only GitHub Actions workflow for the library lifecycle. [GitHub delivery](managed/github-delivery.md) records the proposed release and contributor pipelines. A user can choose a source build as a fallback. Release signing and publishing remain separate work.

## Standalone example projects

All 44 [examples](../../examples/README.md) now use the starter layout with an app manifest, local TypeScript configuration and a src directory. The checkout prepares editor paths on npm install. Exported apps can restore the preview offline. The default entry is the main program even when alternatives are declared. Each app owns its assets and settings. UDP now needs its own config.ts. The portable Windows preview includes the SDK host bindings. Project-specific C++ bindings still use the development toolchain.

Verified 44 fresh copies outside the checkout with public configuration templates. Forty passed the portable check and four passed the native source check. The root type check, focused project, example and board-kit tests, and the relocated Windows preview test passed. A copied Native Callback project also ran headlessly and returned 16 and 5. This check did not run the full suite, build firmware or flash hardware.

## M1b portable Windows simulator preview

Added a [Windows x64 preview](../portable-preview.md) built from this checkout. The Rust launcher finds the app and owns child process lifetime. Its versioned local adapter uses the existing project parser, compiler, package publisher and Rust hosts. The preview includes its own Node runtime, SDK, fonts, GTK libraries and notices. Touch Counter gets local schema completion, SDK declaration paths, VS Code tasks and an exact preview lock. A source comparison keeps separate outputs and uses the live checkout. Existing example locations are unchanged. The [migration proposal](managed/projects.md#standalone-examples) covers standalone copies.

On the development PC, the launcher unit test and 29 focused tests passed. The packaged integration test verified an app on a different drive, spaces and Unicode, nested lookup, syntax ranges, a visible edit, GTK button and reset, standalone copies of Display and Buffer, source comparison, locked offline relocation, unchanged install files, mismatched versions and missing files. An isolated VS Code 1.151.1 session returned SDK hover text, discovered both generated tasks and completed SilicTS check with exit code zero. Stopping the launcher closed the owned GTK and Node processes. An initial Windows staging rename encountered a transient sharing error. Packaging now retries before rollback. Clean-machine validation and redistribution review remain open. No device image was produced or flashed.

## M1a shared tools and project identity

The [product plan](managed/README.md) now has a working first step. The checkout, firmware builder and verification tools use a common resolver for installed or checkout-local ESP tools. Windows import validates source pins and archive checksums, recreates Python, seeds both Cargo locks and separates build state by checkout. Managed LVGL, USB and media dependencies are available offline. The simulator CLI, npm Cargo commands and development checks use those selected paths. The desktop simulator built offline. The IDE recognizes the workspace and two example apps via the v1 schema. See [setup and rollback](../shared-toolchain.md).

Compared offline Windows x64 builds with identical flags, including USB console and release LTO off. The UVM packages, LLVM IR, application objects, fixed data, driver selections and size reports matched. Both layouts passed firmware verification for Buffer on uvm-esp32s3-reference (557,600 app bytes and 75,623 static internal RAM bytes) and Display on ES3C28P (1,580,896 and 92,431). The application images differed only in ESP-IDF descriptor metadata and integrity bytes. No physical device or release installer was tested.

This file records every change made in the native-performance work so far and every change still in progress. With it, a successor can review, finish, merge or revert each piece. Read [README.md](README.md) first for the direction, the settled decisions and the rules. The plan for future stages is in [roadmap.md](roadmap.md).

**Conventions**
- Times are local time (UTC-6) on 2026-12-11 unless marked UTC.
- Sizes are in bytes (B). "App image" is the ESP-IDF application image (`applicationBytes` in `firmware.json`). The voice-assistant partition is 4,194,304 B.
- Benchmark figures are medians in microseconds per operation (µs/op), with the empty-loop cost subtracted, unless stated otherwise.
- **Unverified** means that a number or claim comes from an agent's transcript or partial log, and that no finished report or independent check confirms it.
- Each stage's verbatim report is in [status/reports/](status/reports/), and its task prompt is in the workflow scripts in [status/workflows/](status/workflows/). Those copies are refreshed by a local helper; see the README section "Continuing after the previous agent stopped".
- Raw evidence that lived in the Claude scratch folder (`C:/Users/pallo/AppData/Local/Temp/claude/s/836346528116/scratchpad`) is temporary. Text copies are in [design/phase1-baseline-evidence/](design/phase1-baseline-evidence/) and [design/board-config-evidence/](design/board-config-evidence/). Anything else from the scratch folder is marked "evidence not preserved" below.
- Historical references to `out/overnight-report.md` point to a local journal. The current checkout does not include it.

## Speaker volume in the audio SDK

The compiler validates `createAudioOutput({ volume })` and resolves the
selected driver and pins at build time. Wiring-only declarations still
compile away. A live speaker keeps its requested level across PCM, streaming
PCM, MP3 and AAC sessions. `speaker.setVolume(percent)` submits a change
without waiting for a video frame. While one change is pending, the speaker
retains just the latest request. Closing a session detaches its volume
callback so a late completion cannot modify the next session.

Card Video starts at 100% and reuses one speaker across seeks and files.
The `volume` playback option and `VideoControls.setVolume` have been removed.
The [audio guide](../audio-guide.md#speaker-volume) shows the new slider.
Silent video still excludes the audio driver and decoder.

Both SD clips finished on ES3C28P with zero reported speaker underruns and
60 and 151 picture updates respectively. The Card Video app image grew
from 2,347,280 to 2,357,472 bytes. Static internal RAM stayed at 107,835
bytes. These figures exclude dynamic allocations. The targeted audio and
video tests passed, including volume changes during open, pause and seek.
Music and Voice Assistant compiled as packages only.

## Card Video playback and partial refresh

Card Video uses a full-screen video surface with transparent touch targets,
centered transport buttons, seeking and live vertical volume starting at
100%. The speaker and video share a media clock. Late H.264 pictures can
advance reference state without RGB conversion. When a later sync sample
is due, the reader can resume there without loading the preceding payloads.
The decode worker keeps its scheduler-selected affinity. Forcing the other
core increased the backlog on both ES3C28P test clips.

SDMMC sector reads use DMA-capable internal memory. MP4 reads coalesce
adjacent AAC packets, use cached table entries synchronously and overlap
the next small video read with decoding. OpenH264 uses speed optimization
and native-size I420 conversion reuses chroma across a 2-by-2 block.
The LVGL video adapter compares both leased RGB565 frames before releasing
the old lease. It groups changes into at most 16 bands without a third
frame buffer. The first picture and scaled surfaces use full refreshes.
See [video playback](../video-guide.md) for timing and format limits.

On ES3C28P (COM46) both 320 × 240, 10 fps SD clips finished with zero
reported AAC underruns. The 15 s clip decoded 137 of 150 samples and
requested 60 display updates. The 30 s clip decoded 271 of 300 and requested
151 updates. The largest measured decode-start delays were 723 and 735 ms.
The viewer confirmed synchronized playback. These counters measure work
submitted and skipped, not physical screen-to-speaker latency.

## Compile-time audio routing

`createAudioOutput` and `createAudioInput` select board defaults or explicit
wiring for PCM, AAC, MP3 and video. The compiler resolves reachable endpoints
into one existing codec record and checks shared pins, I²C controller claims
and conflicting routes. Card-video selects only the speaker. Passing
`audio: false` selects silent playback before unused-code analysis.

Strict type checking and 101 focused tests passed, including simulator and
LLVM audio checks. With the same driver bytes, settings and assets, Music,
Voice Assistant, Echo Bot and Audio produced identical packages to
`fa2e369f2`. The external assets matched as well.

Both ES3C28P card-video images built and passed firmware verification.
The AAC image used 2,053,616 bytes of application flash and 107,739 bytes of
static internal RAM. The silent image used 1,820,000 and 104,859 bytes
respectively, with no ES8311 or AAC symbols. Both used 756,072 bytes of
external assets. Physical playback and recording were not tested in this step.

## Touch playback and SD seeking

Card-video now owns a single playback session with Previous, Play/Pause,
Next, a seek slider and elapsed/total times. MP4 seeks use timing and
sync tables with a matching AAC packet offset. The raw MJPEG player
indexes frame boundaries once per session with at most 1 KiB of offsets.
Navigation skips unplayable files without caching the directory.

Strict typecheck, 43 focused checks and an ES3C28P firmware build and
verification passed. After refining navigation, both affected simulator
checks passed again, including a corrupt clip between playable files.
One concurrent run reached the shared 15-second test deadline during
replay. Playback, replay and cleanup now have separate progress checks.
The app occupies 2,051,664 bytes of its 6 MiB partition. Physical touch,
audible sync and sustained frame rate still need a board check.

## SD video soundtracks

H.264 preparation now maps the first optional audio stream to 32 kHz mono
AAC-LC. The opt-in video/av module reuses the streaming sample reader and
native speaker decoder. Video-only builds still omit audio. Typecheck,
33 focused checks and an ES3C28P build plus firmware verification passed.
The headless sink checks ownership and drain, with physical sync untested.

## Local card-video tools and temporary files

Video preparation and its tests share a project-local FFmpeg lookup and
use `.cache/card-video/` for temporary files. An explicit `FFMPEG` path
takes priority. The helper falls back to the system PATH when the local
executable is absent. The selected output directory still controls where
the finished clips go.

## Explicit input and output paths for SD video conversion

The [card-video helper](../../examples/card-video/README.md#prepare-a-clip-on-the-computer)
accepts `--input` and `--output` (`-i` and `-o`) for a folder or a single MP4.
Positional inputs and `--out` still work. Ambiguous paths fail before
the tool creates a destination or launches FFmpeg.

## Portable MP4 input and selectable H.264 decoding on `codex_dev`

[Video playback](../video-guide.md#supported-mp4-tracks) now exposes
`probeMp4`, per-sink packet budgets, track configuration and AV1 OBU
delivery. The reader passes Main and High AVC to suitable decoders and
leaves display dimensions to the selected surface. Read-only filesystem
positions support signed 32-bit files. Writable files retain the 16 MiB
limit. H.264 accepts up to 256 KiB per access unit. Other native async
operations retain their request limits.

The [SD example](../../examples/card-video/README.md) selects a pinned
OpenH264 decoder with bounded reference-picture allocation and delayed
frame draining. The compact ESP decoder stays the default elsewhere.
The example's conversion helper can also prepare Constrained Baseline
MP4 clips with one reference picture. Native AV1 remains unavailable
on ESP32-S3. Other targets can supply an AV1 sink or playback surface.

Verification included project type checking, 21 video tests, 39 native
async tests and focused host and native filesystem checks. The ES3C28P
build and firmware verifier passed with a 1,674,448-byte application,
756,072 bytes of assets and 103,291 bytes of static internal RAM.
No physical playback or frame rate was measured for this build.

The SDK delivered all 300 samples of each of two 360p-class inputs to
a desktop decoder. A host build of the adapted OpenH264 wrapper decoded
298 pictures plus two delayed pictures from a 16-reference AVC stream,
peaking at 13,390,692 tracked decoder bytes. Under an emulated 8 MiB
budget it rejected that stream at the first access unit. Two 320×240
one-reference conversions each decoded 100 pictures under a 6 MiB
budget and ended with zero tracked decoder bytes. These host counts
exclude the rest of the application and do not predict MCU throughput.

## SD video and reusable MP4 playback on codex_dev

[card-video](../../examples/card-video/README.md) mounts `sd`, iterates
`/sd/video` once, skips unsupported files and closes its handles. The
new [file playback API](../video-guide.md#playing-video-from-an-sd-card)
opens MP4 and raw MJPEG files. The seekable MP4 reader uses bounded sample
table windows, skips audio and submits one picture at a time. ESP32-S3
firmware can select the pinned single-task esp_h264 1.1.3 software decoder.
The worker retains reference pictures and converts I420 directly to the
existing RGB565 surface slots. JPEG-only apps omit the H.264 dependency.

The strict type check and 14 focused video tests passed. The compiled
SD test used a simulated drive and a test surface. Synthetic FFmpeg clips
exercised 553 samples across AVC, MJPEG and interleaved audio/video tracks.
The preparation helper split a 2,100-frame synthetic clip into two MJPEG
parts within the filesystem limit. Native tests exercised the C worker,
decoder lifecycle and color conversion using substitute vendor calls.

`npm run build:card-video` and firmware verification passed for ES3C28P.
The application used 1,517,168 B of flash, 756,072 B of external assets
and 106,283 B of static internal RAM. These checks do not measure physical
SD throughput, vendor decoder behavior, peak heap or display frame rate.

## Streaming directories and paged Music library on codex_dev

The SDK now exposes `opendir`, `Dirent`, `read`, `readBatch` and async
iteration. The ESP32 worker and simulator keep live directory handles.
The simulator validates entries on access and checks volume quotas on
mutations. Opening a drive for reading no longer walks its contents.
The existing one-shot `readdir` limit remains in place.

Music reuses eight drive rows and one lookahead, plus a bundled track
and radio. Forward pages resume the cursor. Backward navigation reopens
the directory and reads the prefix. Playback selection is independent of
the page on screen. See the [filesystem guide](../filesystem-guide.md#reading-large-directories).

The strict type check, 14 Rust filesystem tests, native worker fixtures,
operation selection, simulator integration and focused Music checks passed.
A generated 100,000-entry directory required nine entries for the first page
and eight more for the second. The native worker fixture used 1,001 entries.
A compiled Music fixture reached all 73 placeholder tracks, went back a page
and advanced playback outside the visible window without starting a decoder.

The verified ES3C28P image used 2,661,488 B of application flash, 64,752 B
less than the prior 64-row build below. External assets (1,810,920 B) and
static internal RAM (156,547 B) were unchanged. Runtime heap, physical SD
latency and audio playback were not measured. The board was not flashed.

## Scrollable Music drive library on codex_dev

The Music example discovers files on the first visit to All tracks or first
play request. Browsing alone starts neither playback nor Wi-Fi. The scan
accepts all supported files returned by `readdir`. Its 64-entry limit and
the ESP32-S3 16 KiB directory reply budget still apply. The scroll view
has room for those files plus the bundled track and radio. After initial
population, track changes update only the old and new markers.

The strict type check, seven Music volume and playlist checks and both
silent fixture checks passed. The simulated SD test uses 64 empty files
and checks the selected path before decoding. It does not play audio.
The verified ES3C28P build used 2,726,240 B of application flash, 1,810,920 B
of external assets and 156,547 B of static internal RAM. The previous local
application image was 2,584,320 B. The larger retained list compiles a button
for each possible row. This comparison uses existing local artifacts, not
a controlled benchmark. No board was flashed.

## Plain C/C++ callback pointers on codex_dev

- The [example](../../examples/native-callback/README.md) now uses ordinary
  unary function pointers for both transforms and visitors. The generated
  ABI2 binding supplies captures internally for the duration of a synchronous
  call. The existing explicit-context convention remains available.
  Both forms require `--sync-callback` and keep the owner-thread lifetime rules.
- The fixed firmware emitter checks every use of a plain transform before
  selecting one native `i32` function. The verifier repeats the proof and
  checks the linked symbols. Captures, side effects, ambiguous targets and
  unbounded call depth retain the normal callback path. The example's
  `value + 3` entry in the ES3C28P ELF consists of `entry`, `addi.n` and
  `retw.n`. This describes the callback body alone. The outer native call
  still validates and borrows its arguments.
- The strict type check and 12 focused tests passed with LLVM required.
  Tests include generated C++ with exceptions enabled and disabled,
  thread isolation, failure restoration, signed wrapping, invalid descriptors,
  proof rejection and interpreter/AOT parity. The simulator printed
  `Result: 16` and `Sample total: 5`.
- With release LTO off, the verified example used 507,008 B of application
  flash and 76,279 B of static internal RAM. The same example before direct
  specialization used 507,168 B and 76,279 B. A verified scalar-only control
  from a mixed library stayed at 441,008 B and 75,839 B. Its linked code,
  data and read-only data matched the previous build byte for byte. Only
  the application descriptor differed among loaded sections. Neither image
  was flashed and no on-device timing was measured.

## Synchronous FFI callback example on codex_dev

The [native callback example](../../examples/native-callback/README.md) binds
two C++ functions for the host and ESP32-S3. The headless simulator ran the
real C++ library. The transform received 10 and 13 and returned 16 to the
caller. The visitor added signed samples to a captured local for a total of 5.

Strict type checking and five focused callback tests passed. With release
LTO off, the ES3C28P firmware verifier found both native functions and
validated the image checksum and hash. The application used 510,688 bytes
of flash and 76,279 bytes of static internal RAM. No board was flashed.

## Integrated test results on codex_dev

- The full `npm test` run used `UVM_REQUIRE_LLVM=1` and
  `CARGO_PROFILE_RELEASE_LTO=off`. Strict type checking passed. Rust passed
  1,940 tests and ignored five by default (three system audio checks, the
  exhaustive sine comparison and a loop dump).
- Node reported 4,711 passed, seven failed and one skipped out of 4,719.
  The command exited with status 1. The seven entries cover six cases
  because Node also counted the parent of a failed native call test.
- All six cases asserted older LLVM output. The updated tests check that
  alternative loops use the same record cache, borrowed slots use the
  correct class layouts, matching layouts avoid calls, and direct calls
  preserve the stack limit and fault location. Array access tests now
  cover direct recursion and verify that a possible resize invalidates
  cached access. The execution comparisons remain in place.
- All 19 focused checks passed after the assertion updates. The skipped
  64-bit display preview also passed separately with `SILICTS_MACHINE_RUNTIME`
  set to the release desktop runtime. These were focused reruns. The full
  suite ran once and began before the driver selection changes were complete.

## Driver and operation selection on codex_dev

- Select application bridges using the verified package and declarations
  from all linked native libraries. Undeclared libraries remain conservative.
  Generate registry rows only for imported exports. Resolve class cleanup
  names from the complete manifest, even when a public method is unused.
- Select LVGL Button and Image as optional components. TabView requires
  Button, Video requires Image and Canvas2D can draw without the Image
  widget. Remove private control state and event storage when unused.
  Check constructors and class descriptors in the linked ELF.
- Select filesystem and audio worker operations at build time. Keep cleanup
  and shared clocks. The ES8311 driver can omit capture and gain independently.
  Its source fingerprint changed. Rebuild audio packages from TypeScript.
- ES3C28P link checks used release LTO off. An arithmetic-only native library
  declared `--platform-needs none`. The simple app went from 514,192 to
  441,008 application bytes. A second app using two callbacks went from
  581,136 to 508,432. Both used 11,204 fewer static internal bytes. These
  savings compare the previous conservative selection with the explicit
  declaration and the new builder together.
- Two text-field probes with the same native library verified the GUI
  selection. With automatic keyboard support the application was 1,550,704
  bytes. With `keyboard={false}` it was 1,543,872 bytes and the keyboard
  and button matrix were absent. Both kept the text area, ILI9341 and
  FT6336G and omitted the Button and Image widgets.
- In a stream-write and filesystem-stat probe, the ELF kept `audio_write`
  and `i2s_channel_write` and omitted `audio_read`, `audio_start_capture`,
  `i2s_channel_read` and `audio_gain`. The filesystem selected mount, stat
  and unmount. ESP-IDF's shared FatFs implementation still included `f_write`,
  `f_rename` and `f_mkdir`. This does not imply the app imported those APIs.
- These are static build checks. No firmware was flashed, and they do not
  measure playback, device latency or runtime heap usage.

## Synchronous native callbacks on codex_dev

- ABI2 free functions opt in per export with `--sync-callback NAME`. A trailing
  function and context become one immutable synchronous TypeScript function
  taking i32 and returning i32 or void. Compiler checks include const aliases
  and Promise-returning functions hidden behind void signatures.
- The caller roots the closure across the native call. All scalar inputs are
  copied first. Callbacks run inline on the owner and follow ordinary call
  depth, scalar specialization and instruction accounting. A failed callback
  suppresses further calls through that descriptor. Uncaught throws become
  terminal native errors. Native code must never save the callback or its
  context. Workers, interrupts and nested callback registration are excluded.
- If neither contiguous nor separate frame storage is available, the separate
  call path now uses a fallible reservation. A new independent Promise can
  reject. A private call releases its link without settling the parent.
- Mixed libraries generate per-image wrappers and registry rows for selected
  exports only. The Rust feature excludes callback types, state, validation,
  dispatch and the bridge on firmware without such imports. The verifier
  independently checks the registry, manifest and linked symbols.
- The same scalar app built with and without callback exports produced
  byte-identical UVM40 and C++ adapter output. For the existing native-library
  and native-numbers examples, all 16 ABI1/ABI2 exports checked against
  `280ad9b1a` had identical signatures, declarations and generated C++.
  The parity test also checks a direct native scalar call inside a callback.
- Two ES3C28P images from the same test library passed `verify-firmware`
  with release LTO off. Only `plain` appeared in the no-callback registry.
  The final ELF had no bridge, signature checker, adapter or callback exports.
  The application and merged images contained none of the callback error
  strings. The second image used `twice` and `visit` and contained their
  wrappers, the bridge and no `plain` export. These are link checks.
  Neither image was flashed or timed on a board.

## Memory admission, waiting senders and eager initialization on codex_dev

- The firmware builder and verifier now derive the same async storage report
  from verified instructions, suspension masks, target layout and memory
  regions. A direct, acyclic sequence of calls and awaits has a dense slot
  estimate. Input-dependent work, captures with unknown contents, driver
  allocations and the total heap peak remain dynamic.
- The scheduler provisions one shared error on first Promise registry growth.
  Failed reservations with an independent completion can reject it without
  allocating an error or losing older jobs. Partial Promise groups detach
  their registrations and observe all inputs. A private or protected frame
  without storage for its continuation still stops safely.
- Pending thread sends now own their storage charge. Delivery transfers it,
  and cancellation refunds it. The separate 256 wait and join limits are
  gone. Waiting joins reuse their storage.
- The compiler diagnoses direct eager construction that reads a later static
  field into a required value via a constructor default, field initializer or
  leading assignment. Indirect calls remain outside this diagnostic.
- The focused host run passed 110 scheduler, Promise and threading tests,
  including injected failures. The six static initialization tests passed
  with LLVM required, and 16 firmware planning and size tests passed. These
  results do not measure device latency or total heap use.

## Queue allocation and mixed text assignment review

The scheduler used to represent a failed waiter reservation as an adoption
job. A real ready waiter could then be consumed, and an already selected run
could advance. An allocation failure now invalidates the idle proof and
reports a dedicated fault before dispatch. The common ready-await shortcuts
already require an empty side queue. Queue limits and the allocator are
unchanged. Fault injection covers a waiting adopter, a cached run and idle
dispatch. This preserves the existing fatal allocation error contract.

When a native read from a list or record copies text into a register that
owns a different managed value, the checked operation now keeps that owner
alive through the quota decision. Exact text destinations keep their direct
copy. The regression checks cover the generated branches and charging order.

Targeted host checks passed for 67 runtime cases, 12 code generation cases
and the native list and record text example. The failure tests simulate a
failed reservation without exhausting the process heap.

## Numeric map construction and firmware reporting on codex_dev

For primitive lists, verified native code passes the constructor its input
registers directly. A proven dense map opens both windows before the first
iteration. Other loops retain checked reads and stores. The constructor and
the general operation share length, storage and element checks. Tests compare
success and failure at quota boundaries, overlapping destination registers
and the storage charge before and after releasing the final alias. See the
[native contract](../spec/aot-abi-v10.md#primitive-list-construction-and-numeric-maps).

The firmware command prints the RAM and flash report after the function,
driver and thread details. The report calculations are unchanged.

On the ES3C28P, the paired main benchmark compared `2920178b7` and
`01e333862` in control, candidate, candidate, control order. The local
session is `out/waves/codex-92/final`. Each timing uses rounds 2 through 26.
Display was restored. The safety changes above came after this session.

| Measurement | Control | Updated |
|---|---:|---:|
| Array.map including allocation, µs per element | 1.098 | 0.582 |
| Whole round, ms | 970.172 | 970.928 |
| Static internal RAM, bytes | 76,271 | 76,271 |
| Application flash, bytes | 740,288 | 741,440 |

The 256-element map took 47% less time. Its 139.68 cycles per element
still exceed the old 94-cycle goal and the current acceptance threshold
for this case. The geometric mean ratio was 0.975 and rounded to 1.000
without this map. The tiny change in PCM level calculation was from
16.351 to 16.352 µs. The main suite raised no regression flags. No claim
is made about dynamic memory or changes in async performance from this run.

## Integration on codex_dev

The baseline is `663eaafea`. The four topic branches are ancestors of this local
branch. No measurements below replace the published baseline in the README.

| Commit | Change |
|---|---|
| `3bf89a944` | Allow inherited optional fields without initializers, preserve iterator exhaustion during destructuring and handle signed byte arrays in generator programs. Tighten native local and benchmark result checks. |
| `379d9890e` | Borrow list elements, identify the receiver of a field store correctly and release previous owners when overwriting mixed text slots. |
| `3e435330d` | Combine native text operations with borrowed elements. Test timer resumes by comparing complete logs and instruction totals after all timers finish. |
| `aa6f60a32` | Combine split class views, callback lists, direct recursion and record reuse. Reserve each borrowed slot for one optimization. Require compatible kernel arguments and verified callback tests. |
| `a2de76a58` | Grow async registries with demand. Detach outstanding internal waiters of settled Promise groups while leaving ready jobs in order. |
| `ca3d1a11d`, `f33ae6f53` | Check setter publication from constructors and parameter defaults. Exercise both recursive call paths and both kinds of borrowed lists in one program. Check switch ordinals independently of hash slots. |
| `ea6286f03`, `ce5af0ddf` | Pass exact bits to numeric list pushes. Compute the cycle detector's limits once per graph to avoid an Xtensa code generation failure in `Graph::intern`. |

The old timer comparison could reset or quit while continuations were still
pending. Both text revisions produced the same logs and 949 total instructions
when allowed to finish. Keep the timer tests in `tests/await-owners-aot.test.mjs`.

The first integrated release run covered the AOT and runtime library tests.
After correcting the switch fixture and rerunning the Windows hard-link test
with permission to create its fixture, 461 AOT and 1,244 runtime tests passed.
Each library had one ignored test. The later list and graph changes passed 21
focused Rust tests. The host checks include the combined callback and record
loop, the timer reproducers, numeric destructuring, more than 256 pending waits,
and all three previously crashing row programs. The checked benchmark reader
accepted 24 saved captures and rejected altered check counts for each one.
The final run of `list-flow-aot` and `async-many` passed all 28 cases. The
numeric push test compares the returned bits for each lane, including NaN
payloads, and rejects invalid ABI kinds before changing the list.

For the original row corpus, 76 programs matched directly and eight were
rejected by the source checker. Two more deliberately trap. The first harness
treated a nonzero exit from either executor as a mismatch. On the integrated
revision the two traps and three earlier crashes matched when comparing exit
status, logs and failure details. Keep expected traps separate from programs
that must run to completion.

The host test builds used LLVM 20 with matching Cargo and host-link LTO settings.
The first pass in the isolated checkout lacked generated native bindings.
The affected suites passed after restoring those files and building the debug
interpreter. The recursive-call fixture now covers both the frame-free recursive
function and one with a throw that still needs a frame.

### ES3C28P build verification

At `ce5af0ddf` the baseline USB builds of these programs linked successfully
and passed `tools/verify-firmware.mjs` together. The local report is
`out/codex-firmware-verification.json`. The figures cover application images.

| Program in `examples/benchmark/` | Bytes |
|---|---:|
| `async-parity.ts` | 670,320 |
| `calls.ts` | 638,576 |
| `functions.ts` | 729,264 |

The generated Xtensa IR for `calls.ts` includes frame-free recursion and a
borrowed callback lookup. All three images contain borrowed list reads.
These checks establish code selection and linking. Timing, stack headroom
and the async-only size delta require a matched control and a board session.

## Completion of the NG stages on dev_claude (from 2026-12-22 UTC)

`dev_claude` starts at `a4177d444`, the last commit on `dev_pending`.

**Baseline.** One sealed ES3C28P session on COM46 compared `5d2f11549`
with `a4177d444` in control/candidate/candidate/control order, with
historical and repeat checks passed. The candidate meets 32 of the 60 fixed cycle limits:
NG1 12/14, NG2 6/6, NG3 6/6, NG4 0/4, NG5 2/2, NG6 0/2, NG7 4/15, NG8 0/5,
NG9 2/5, NG10 0/1. Geometric means are 0.9045 for main (0.99 without
byte-scan), 0.9728 for extended and 0.9937 for async. Memory minima
of Timers, Widgets and Smart Hub are identical. Regressions against the
control: `set-add-8` 8.063 to 11.500 us, `set-for-of-256` 0.285 to
0.322 us, `map-has-8` 0.203 to 0.221 us. An earlier session lost the
first async rounds because parallel builds delayed the port open on
the host. Keep the host responsive while a session runs.

**Landed**
- NG5. Owned strings request the alignment of their header, 4 bytes on
  the MCU, instead of 8. ESP-IDF then uses plain `malloc` and `realloc`.
  Host kernel tests passed. No board timing yet.
- NG10 collector. One whole-program points-to proof (`points-to-v1`)
  replaces the five acyclic proofs. It omits the collector unless a store
  can close a reference cycle repeatedly. A cycle made once is accepted
  only if everything it owns has a small fixed size: at most 16 objects
  from repeated sites and 4 texts or buffers of 64 KiB. Of 59 surveyed
  packages, 53 omit it. `benchmark-records` keeps it because of a table
  of about 1,000 rows. Programs with promises report
  `omitted-acyclic-promises-v1` and also release settled promises under
  pressure. An independent review found that the first version accepted a
  once-only cycle that owned unlimited storage, and three value
  operations with a wrong rule. Both are fixed. About 890 random programs
  compared with the real collector showed no unsound omission. With
  `--no-prune`, any import of `@silicts/fs` also links its read, write,
  sync and close operations. No firmware size or board time has been
  measured. See [memory](../memory-stability.md#proving-that-a-collector-can-be-omitted).
- NG10. The linked audit follows helper addresses through their spill
  slots. Unresolved transfers fell from 819 to 0 in main and from 309 to
  0 in extended. A body that stores a function address is now an error.
- NG5. The native join helper declines two numeric operands. The
  emitter never produced that form.
- Old formats. The build tools accept only the current firmware
  manifest. The verifier requires every record the builder writes and
  runs each check unconditionally, so a missing record is an error
  instead of a skipped check. Removed: version 1 and 2 network and
  widget plans, partial feature records, touch inferred from the board,
  the `legacy-fonts` feature and the unused numeric comparison tool.
  Tests that accepted old manifests now expect a rejection.
  The uploader also requires the hardware, flash size and storage
  records.
- NG10 comparisons. The pinned suites and the board controls have C and
  C++ ports in `examples/benchmark/floors`, built as minimal ESP-IDF
  images by `tools/reference-firmware.mjs`. The board kit runs them in
  the same session and fills the reference columns. The notes in
  `suites.md` list the rows where SilicTS folds the work; there the
  plain port folds it too and a forced row shows the full cost. New
  controls cover JSON rows, records, typed memory and JSON output.
  Buffer and a silent Music player are accepted workloads. A Wi-Fi
  Server fixture would need an SDK change. Not yet run on the board.
- The `--legacy-lowering` option and its emitter path are removed.
  Emitter output for the pinned suites is byte-identical.
- NG1 and NG7 loops. A view, buffer or list keeps one native window for
  the life of its value, also across calls and later loops. A counted
  loop without runtime calls runs in strips that charge several
  iterations at once. Checked integer conversions are done in place and
  checkpoints poll the control word inline. An element takes 5 to 8
  instructions instead of 14 to 21. A call at the kernel depth limit now
  reports its own PC. See [ABI v10](../spec/aot-abi-v10.md#loop-strips).
- NG9 JSON. Compiled text is encoded in one allocation. Parsing scans a
  string once, remembers four shapes and stores the result directly in
  its variable. The default build keeps one released record. Desktop
  estimates are 23 us instead of 34 us to encode 32 bytes and 37 us
  instead of 55 us to decode them. Writing is still 1.6 to 4.5 times the
  C reference, so that goal is open.
- NG4 and NG8 async. A joined async child continues in its caller's turn
  and the first ready await is shorter. The hot path is one linked group,
  in flash by default and in IRAM with `--async-hot-path iram` (2,364
  bytes). Simulated cost of the first ready await is about 4,300 cycles
  instead of 5,900.
- NG2, NG5 and NG6 properties and calls. Properties without a possible
  accessor are read and written directly. Checked parameters load into
  typed locals and managed operands are no longer copied first. Private
  functions with captures are called directly. A replaced captured string
  is accounted by its size difference. SSR joins static markup with short
  values.
- NG2 and NG6 records. One checked view serves all direct loads and
  stores of a sealed scalar record. Records keep one owner count, take
  open page slots without the full admission and fill whole pages from
  loops with any scalar field value. A load that a later store without a
  view reads is now written to the frame first. Earlier code could store
  an old value there.
- Merging these branches found one defect. Two register sharing classes
  had the same number, so unread store results could share slots with
  call arguments. Each class has its own number now.
- NG7 Map and Set. Lookups with a changing `i32` or string key take one
  flat path and leave the generated code only for a slow case. Inserts
  of an `i32` key share one path. `for-of` over a Map or Set runs without
  an iterator object and each row costs one call. Simulated cycles:
  `set-add-8` 2,430 to 1,230, `map-get-256` 70 to 35, `map-has-256` 47 to
  23, `map-for-of-256` 91 to 34, `set-for-of-256` 65 to about 27. The
  image grows by about 5 KB. `growth.ts` and `growth-memory.ts` isolate
  the cost and the peak memory of growth.
- Old formats in the runtime. Packages, fixed images and driver records
  other than the current ones are rejected. The verifier knows only the
  current instruction set and the unstripped fixed loader is gone. The
  driver identities of ILI9341, FT6336G and CST816S changed, so packages
  must be rebuilt. The manifest field `legacyLowering` was always false
  and is removed with the checks that depended on it.
- Old formats in the compiler and SDK. The compiler no longer records the
  oldest package version that could carry a feature, and the SDK bindings
  no longer state one. The unused entry form with an exported `App`
  function is gone. The runtime lost a per-function flag that every
  current package set. All 63 example programs give the same packages as
  before, except the thread example (next entry).
- N1. A literal behind `as const`, `as T` or `satisfies` keeps its number
  type. Before, `0 as const` became a 64-bit value, so
  `Thread.Priority.low` failed a runtime check and the thread example
  stopped with a panic.
- N1. Every step of an optional chain now uses the lowering of the same
  step without `?.`. Before, `text?.length === 5` was silently false and
  arithmetic on such a length stopped the program: 202 of 322 compared
  steps differed. Three programs behave differently on purpose.
  `const v: int = xs?.[9]` is a compile error if `xs` is never absent,
  number methods in a chain are a compile error as without it, and
  `obj?.run!?.()` stops if `obj` is absent.
- N1. Tuple slots, fields with a constant key and `case` labels use the
  declared width, so `pair[1] === 0.1` works for an `f64` slot. A
  comparison that an unknown width would make impossible is an error. So
  is a built-in method on a union of string and array.
- NG2 and NG6. Replacing eight records in a list builds no temporary
  tables of pointers.
- Repairs after these merges. Three proofs no longer recognized code that
  another branch had changed: a balanced push and pop, native list loops
  with checked element reads, and combined checks at a function entry.
  The first comparison of the generated code before and after the merges
  missed a fourth loss, which the board then showed (next section).
- NG10 Booleans. A comparison, `!`, truthiness or type test with an unproven
  operand made its result managed, and with it every `&&`, `||`, copy and
  branch behind it. The verifier already proves the Boolean, so the generated
  code now reads it back once. Comparisons with `null` or `undefined` and type
  tests read the slot tag without a call. In the main benchmark managed
  comparisons fall from 26 to 2 and condition calls from 27 to 0. The link
  audit found this gap. `tests/native-booleans-aot.test.mjs` compares the
  interpreter, three native builds and Node.
- Firmware feature lists. The builder leaves runtime code out by about 100
  Cargo features, and a host build sees none of these conditions. Two kinds
  of programs could not be built for the board. A program that writes record
  fields but uses no class ID missed `Mixed::accepts`. Every program with a
  thread failed since 2026-12-20: the state of a worker was built with
  vectors, and fixed firmware has borrowed tables there. Both are fixed.
  `firmwareCargoSelection` now returns the complete feature list of a
  package. 340 distinct selections passed a type check with the ESP
  compiler. They come from the examples, the benchmarks, sources in the
  tests and about 250 generated programs, some with other builder options.
  Every runtime feature that the builder selects was on in some, off in others.
  `tests/runtime-conditions.test.mjs` compares the condition of every
  definition with those of its uses for all combinations of features. It
  needs no toolchain and fails without the first fix. The runtime check
  covers both programs and also works without the ESP tools. Programs with
  audio and the link with the C sources were not checked. See
  [omitted code](../firmware-features.md#conditions-of-omitted-code).
- NG5 search. `indexOf`, `includes`, `split` and `replace` scan for a short
  text directly. Positions and number conversions no longer use 128-bit
  arithmetic, which the board does in software.
- NG2 and NG6 across functions. A list keeps its element type as a parameter,
  a result, a class field and a shared variable. Class fields and shared
  variables of one scalar type are read and written inline. Callbacks of
  `map`, `filter`, `reduce`, `find`, `some` and `forEach` run in the loop.
- Shared variables. The first native write to a variable without a value left
  its type unset, and a later general read stopped the program. The variable
  now starts with its verified type.
- Values that can be absent. After `x !== undefined` a number stayed untyped
  and its arithmetic ran in the runtime at about 1,000 cycles per operation.
  `compiler/checked-operands.mjs` now checks such an operand once, in an
  instruction of its own, and native code compares the tag in place. See
  [checked values](../spec/aot-abi-v10.md#checked-values).
- NG2, NG7. Loops over lists of records do less work in the runtime. The length of
  a list stays in a native local across comparisons, conversions to text and
  property reads. Before, one string comparison in the body made
  `for (const p of items)` ask for the length on every turn. An element read checks
  its two registers once and changes nothing if the register already owns that
  element, as in the inner loop of `grid[y][x]`. A text field replaces the text of
  its register in place.
- NG2. Storage accounting walks the heap once in 8,192 growths instead of 512. The
  walk took a third of the time of `list.push` and stopped the program for about a
  millisecond per thousand records. The quota rules are the same: the bound never
  understates, and it is refreshed before it reaches the pressure threshold.
- NG4. A program with threads called an atomic library function in every
  steady `await`, to read the shared payload counter of its thread group.
  `verify-firmware` rejected such firmware. The counter is one 32-bit word now
  and is read inline, like the other control words.
- NG3, N1. A variable declared without a value, for example `let z: i32;`, has
  the type of its later assignments. Its first `undefined` made it untyped, so
  every read had a check. `compiler/unread-starts.mjs` separates that store if
  no path reads it. An exhaustive `switch` keeps its extra path and the check.
- NG3. The results of `Number(x)`, `Math` functions, `parseInt` and
  `parseFloat` are proven Numbers ([table](../spec/package-v40.md)). Native code
  reads such a result once from its register. Before, `sum += parseInt(x)` called
  the runtime for the addition as well. The check
  pass no longer tests a list element twice. Both gaps came from the merge of
  the check pass and removed some native callees and one loop strip.
- N1. An independent review of these passes found no wrong value. It found two edge
  cases, both fixed: a check could move in front of a division that fails first, and a
  function within one register of the limit no longer compiled. A number that a closure
  reads before its first assignment stops the program with `typed violation`. It said
  `primitive numeric kind mismatch` before.
- NG2. A list that can be the same value as a tuple or an array pattern's literal, such
  as `const [row] = on ? list : [{ name: 'none' }]`, claimed one record layout for
  both and stopped the program. It keeps general records now. `list.concat([{ ... }])`
  with a new record compiles.
- `list.splice(start)` removed nothing. It now removes every element from `start`
  on, like in JavaScript. An explicit `undefined` count still removes none.
- N1. A number written through a setter without a getter kept the type of the
  value, so `gauge.level = 0.1` stored an `f32` in an `f64` field and stopped the
  program. Every write now converts to the parameter type of the setter. A
  getter and a setter with different numeric types are a compile error, because an
  interface can name only the type of the getter.
- N1. A review of the number rules found 19 defects in the first version. All
  confirmed ones are fixed (`b1793b86c` to `05d9a6471`). JavaScript modules keep
  the exact value of keys, copied containers, folds and defaults. A new literal
  takes the type of the container beside it (`compiler/literal-types.mjs`), and a
  written `Map` or `Set` type also types the containers inside it. Three rules of
  JavaScript modules differ from Node on purpose: an index past the end, a missing
  record key and a new key that an integer `Map` or `Set` cannot store stop the
  program. Two forms are compile errors now: a JavaScript `[ints, [0.5]]` beside
  an `int[]`, and an inferred conditional tuple as an `f64` rest argument.
- N1. Two of these rules disagreed after the merge. A written type of a new `Map`
  or `Set` could lose against the types of its values, and a JavaScript copy of an
  integer `Map` stayed an integer `Map`. The written type and the copy decide now.
- Merging these branches found one more defect. A field read that writes its
  result back on its direct and on its general path gave both the same name,
  and LLVM rejected the function.

**NG10: scalar copies in the frame.** A copy between two slots that only ever hold
one scalar kind is now a few inline loads and stores, and a branch reads such a
Boolean from the frame. Joined conditions (`a || b < 1`) and the null fields of a
class definition used a runtime call. The thread example loses 17 copies and 7
branch calls. Arguments keep the checked call.

**NG10: every remaining call has a reason.** The emitter now also tells the audit
which registers stay in native locals. New reasons cover the storage lookup before
inline field reads (`resolves`), the checked path behind them (`checked-access`), and
checked conversions and divisions (`checked-number`). The emitted main, extended and
async benchmark programs have no unexplained call. The first board image of the
merged tree had 244 of 1,728.

**NG10: D7 stays off.** The merged tree leaves almost nothing for it to remove.
`uvm-aot --describe-lifetimes` lists the copies that a loan could replace. The
whole main suite has 7 of them and each runs once, before a loop. The controls in
`functions.ts` have 2. The extended, async and record programs, Smart Hub, Widgets
and the thread example have none. In the board simulator, reference counts and
releases take 0.59% of the main suite. The gate of the analysis allows 2% in
three cases:

| Case | Share |
|---|---|
| `map-set-256` | 0.0% |
| `class-escaping-store` | 1.5% |
| `json-parse-1024B` | 3.8% |

The JSON case frees records that die in every round. A loan cannot remove that
work. The safety checks still pass (5 loans, shadow counts and AddressSanitizer in
11 starts per executable), so a later program with more candidates can try it.

### First ES3C28P session of the merged tree (2026-12-22)

The control is `a4177d444`, the candidate `bb2673c20`. All images ran on
COM46 in control/candidate/candidate/control order and passed their value
checks. The candidate meets 39 of the 60 fixed cycle limits instead of 32.

| Suite | Candidate/control | Examples (us) |
|---|---:|---|
| main | 0.361 | byte scan 0.368 to 0.107, method call 0.049 to 0.008 |
| extended | 0.801 | set-for-of-8 2.32 to 0.47, typed JSON 128 bytes 15.6 to 12.9 |
| async | 0.625 | steady await 1.63 to 0.66, first await 70 to 58 |

- Image size changes by -2,448 bytes (main) and +96 bytes (extended).
- One regression: `for (const [key, value] of map)` rose from 0.46 to 7.5
  us per row. The register allocator had begun to put the exhausted flag
  and the entry's value in one slot. The proof of native rows required two
  slots, so the loop fell back to about seven runtime calls per row. The
  proof now accepts a consumed value whose slot is reused. A test compiles
  the board benchmark itself and requires both native loops.
- A second loss of the same kind did not show on the board, because no
  measured case covers it. In `map.get(ids[i])` the read of the element
  needs a slot that nothing else writes. After the removal of extra copies
  the allocator shared that slot, and the lookup fell back to the general
  helpers. The allocator now reserves it. The comparison of generated code
  had missed this loss because it did not count these helpers. With them it
  shows no other lost path in the benchmark programs.
- A list element that is only a Map or Set key also gets its kind check if
  the list is a parameter. The flat lookup then applies there as well.
- Lookups with keys that are not consecutive became cheaper in four steps:
  the list read stays one native load, because Map, Set, cell and record
  operations no longer close a list window; the helper reads the table
  before it borrows the destination, without a check of two borrows; an
  integer key hashes as its own 32-bit word, and a binary64 key that holds
  such an integer reduces to the same word; and a binary64 key uses the flat
  lookup too. LLVM has no single instruction for counting leading zeros on
  this target, which the previous hash needed. In the board simulator, without
  cache misses, `map.get(ids[i])` fell from 1,400 to 313 cycles, `set.has`
  from 1,351 to 267, counting with get and set from 2,237 to 658 and a
  growing insert from 3,060 to 1,380. Text keys gained 7 percent; most of
  their time is reference-counted copies of the key. Not measured on a board.
- An independent review of this work found that one mixing round leaves
  keys such as `y * 320 + x` in long runs: 20 to 27 probes per lookup for
  small rectangles, against 1.4 before. Results stayed correct. The bucket
  now mixes twice, which costs one more multiply. A test covers rectangles
  on four widths and every stride up to 5,000.
- A store into a typed list outside its fast window, an append by index, and
  the creation of a list, array or object counted the storage of every live
  closure, cell and promise again. A store that replaces an element now needs
  no budget. The others use the cached upper bound while the total stays
  below collection pressure, as Map operations do. In `Array.map` over 64
  elements this count was a quarter of all executed instructions.
- UI state. Fixed code reads and writes states of numbers and Booleans
  inline, including 64-bit integers. The invocation record publishes the
  state array and the read and change masks, 12 bytes more on the MCU.
  Strings, nullable states, arguments of unproven kind and code that a
  worker can enter keep the helpers. Short functions return a native
  result without a register, and a join links only the number formatters
  it uses. Smart Hub calls the state helpers 0 times instead of 169 and
  runs 130,100 instead of 177,142 instructions after startup. Its image
  shrank from 881,520 to 871,232 bytes, Widgets by 720, Display by 848
  and Timers by 992. The instruction counts are from an x86-64 host. An
  independent review found no fault in the code. It found three gaps in
  the tests and the ABI document, which are closed.
- Smaller NG items. Generated code takes its byte order from the target
  and rejects targets that are not known to be little-endian. Property
  names use one small sort instead of several standard sorts of about
  4 KB. Firmware that only joins a Wi-Fi network leaves out SoftAP and
  the DHCP server (`networkSelection` version 4). A station connection
  with the reduced configuration has not run on the board.
- NG10 audit. Every remaining helper call has a reason derived from the
  verified register facts, or is listed as unexplained (report version
  3). Main image: 1,308 calls in the IR, 54 of them without a reason,
  and 1,234 linked calls, 166 without a reason. The IR reasons are
  unproven kind 483, frame 458, ownership 131, allocation 92, unproven
  layout 50, shared state 28 and 12 others.
- Constant numeric lists can stay in flash with `--flash-lists on`. The
  default is off, and a program needs at least 64 eligible elements.
  Without that minimum two lists of 24 elements made an image 1,456
  bytes larger. Break-even is near 55 elements in two lists. The speed
  of reads from flash has not been measured. An independent review found
  that values computed before such a list were lost when an async
  function suspended. That is fixed and has a parity test.
- Known limit: a typed list that is passed to another function uses general
  storage with 16 bytes per element. The storage proof covers one function.
- A Map with text keys or object values took that slow path before and
  after this work. Its loop now advances with one call per row as well: the
  helper writes text and objects to the slots that the body reads. From
  three quarters of the storage limit the separate operations decide,
  because they request the cycle collection. An independent review found
  that the first version skipped this request and also dropped an unread
  key that the interpreter keeps until the next row. Both are fixed, with
  tests at the limit.
- `--hardware-loops on` no longer slows down the native lookups. LLVM had left
  the bodies of the native `map.has` and `set.has` loops outside the range of
  the loop instruction, which cost 4 cycles per call. The builder moves such
  a body into the range and proves that the function kept its control flow. In
  the board simulator, without cache misses, `map-has-256` now takes 13.3 cycles
  (19.4 before, 15.6 without the option). The number formatters lost up to 9
  cycles on 3 to 8 digits, because the count of so short a loop costs more
  than it saves. They keep ordinary loops now, and a loop gets at most one
  instruction of padding. The apparent loss of `map-set-8` was one step of the
  1 us clock; its cycles are the same. The largest loss left is `map-set-64`
  with 4,854 cycles against 4,837 (0.4 percent), all of it in the allocator. The
  image grows by 0 to 16 bytes. The option stays off by default. Not measured on
  a board.
- An independent review of that option found wrong results from the pinned LLVM.
  A loop whose early exit is far away ended with a branch to the loop end. The
  processor then leaves the loop after one pass. This hit 66 of 1,421 loops in
  generated TypeScript programs, but none in the two benchmark images. The
  builder now puts a `nop` before such an end, and rejects any loop that never
  falls into its end. With many live values LLVM can also load a loop count over a
  value in use. That was seen only in C test programs. Such a function now keeps
  ordinary loops. The layout step also works in builds without a source map.
  An async function with many `await` expressions stopped the build with the
  option, because of its jump table. It builds now, also with ordinary loops.
- Limits still missed: the first and the short async wait, `for await`,
  small JSON texts, eight-entry Map and Set inserts, `Array.map`, and an
  object that escapes its function. Indexed reads and writes miss by one
  and two cycles, a local field read by three.
- List callbacks with a branch, for example `v.filter(x => x > limit && x !== 0)`,
  stopped the firmware with "invalid native scalar kernel result". Firmware
  without an instruction counter keeps one countdown per call, and the
  adapter between the runtime and the callback reported this countdown as a
  negative charge. The fault is older than `dev_claude`. No test had compared
  this counting mode. `compareTyped` now runs it for every program, in 60
  suites, and `tests/branching-callbacks-aot.test.mjs` covers the callbacks.

- Ordinary code. The pinned suites keep their lists, texts and objects inside
  one function. The new control `examples/benchmark/functions.ts` measures 33
  loops that pass them to functions, keep state in class fields and share module
  variables. The board kit computes each result itself, and a C++17 port prints
  the same values. In the board simulator most of these loops cost 50 to 500
  times more than the pinned cases before this change.
- NG5. A fixed body reads one character of a text without a runtime call. This
  covers an index, `charAt`, `charCodeAt` and `String.fromCharCode` for ASCII
  texts, and `for (const c of text)` for every text. The type of the text must
  be proven, also for a shared variable. The loop keeps a byte offset
  instead of an iterator (selectors 236 and 237, firmware feature
  `text-cursor`). Text predicates and lookups return proven kinds. A scalar with a
  permanent frame slot is stored there directly before a helper that needs the
  frame. The review found that a character read could use an index that was
  written only to the frame. `tests/native-locals.mjs` now checks every compared
  program for a native value that no path wrote. Static runtime calls fall from 1,366 to 1,195 in main, from 526 to 465
  in extended and from 152 to 126 in async.
- NG3. `Math.sin` and `Math.cos` on `f32` use 32-bit integer arithmetic. The
  ESP32-S3 has no binary64 unit, so the library functions computed in software.
  All 2^32 inputs were compared for both functions. The bits are equal, and
  0.8 percent of the inputs next to a rounding boundary still use the library.
- NG2. A loop over a list of optional values, such as `(i32 | undefined)[]`,
  reads each element and the length without the general path. The read uses the
  helper for opened elements (`OPEN_OPTIONAL`), the length stays in a native
  local, and a store of `undefined` or `null` is one inline write. The loop
  now makes one runtime call per element instead of three. A new text replaces a text in
  the same register without the general assignment, and a copy compares
  references instead of characters.
- N1. A loop or an inlined callback over a new list used the element type that
  TypeScript shows. In `[a, b] satisfies f32[]` with two bytes the list holds
  `f32`, so the compiler rejected the program. The fault appeared only
  after the list and pattern branches were merged. Every receiver form is now
  tried with every number type.
- NG6. State in class fields. Small methods of a proven class run inside their
  caller and read and write fields directly. A return used to drop what a method
  held. The expanded body left it in registers of the caller, so replaced buffers
  counted toward the 4 MiB limit and programs near it stopped. Bit 3 of the
  signature flags now marks such functions, and the host plans early releases.
  Packages must be rebuilt. Setter calls in a constructor were lost when the
  field looked unused. They stay now.
- NG2. A callback that returned out of `finally`, `while (true)` or a generator
  loop produced a package that the loader rejected. Callback loops stopped at the
  hole that an `Array.map` can leave, and now skip it. Both only affected callbacks
  that run inside their caller.
- NG2. A list that can also be a tuple stopped with a layout trap when it held new
  records. Such records keep the general form. The review of the number rules
  found this fault and `concat` with a new record.
- NG10. `MOVE` between two scalar slots and a branch on a Boolean in the frame are
  inline. The exact result of a runtime call is read from its register instead of
  going through the general arithmetic. The audit has a reason for every call.
- NG3. Integer division and modulo by a variable, and checked conversions, run in
  place. Division by a variable always called the runtime. Conversions had an
  inline form only in some loops. The native code tests the operand first. Only a
  zero divisor, an overflowing `MIN / -1` or a value outside the target type
  reaches the call, so messages and trap positions stay the same.
- NG10. The audit gives the text operations a reason (`text`, or `allocates` for
  new text) and marks a move from an untyped argument as a frame copy. Before,
  functions and strings had 17 and 4 calls without a reason.
- NG4. A class keeps direct fields when a list field starts with elements, in an
  initializer (`levels: i32[] = [1, 2]`) or in the constructor
  (`this.items = [a, b]`). Before, only an empty list kept them and every other
  such class used property lookups.
- NG4. Class instances keep direct fields wherever the program holds them: in
  variables, lists, records, Maps, Sets, results and fields of each other. Before,
  an instance lost them as soon as it left the function that made it, and every
  access was a property lookup. The proof (`compiler/instance-fields.mjs`) looks at
  all values that can meet in one place. Each needs a class whose constructor only
  sets its fields, from its parameters or with new instances and containers. Base
  classes may compute their arguments. Every store has to keep the kind of its
  field, and a method may only be called. A place that is enumerated, matched by a
  pattern or read with a computed key keeps property access. 240 random class
  programs match Node.
- NG3. A `switch` on a number compares in native code. Each `case` label called
  the runtime, while the same test written as `if (k === 1)` did not. A literal
  label takes the type of the switch value when it keeps its exact value. Labels
  of another number type use the exact mixed comparison.
- Review of the late commits. Four findings, all fixed:
  - A function with an expanded method lost the fast loops over a Map or Set and
    the direct lookups, because the release plan put a release row into each step.
    Such a loop took up to 130 times as long as without the method. The plan now
    knows the steps of these loops, more pure reads and pure lookups.
  - A JavaScript module read from disk stopped the compiler. The tests had passed
    such modules as text.
  - A guard on a number or Boolean, such as `value ?? 7` or `value === 1`, used a
    narrowing that a call had made invalid. The result was wrong or the program
    stopped. It is a source error now, as for other uses.
  - A `switch` clause could assign a variable that an earlier clause declares,
    although that clause may not have run. It is a source error now.
- NG7. The two lookups of `map.get(prefix + key)` share their work again when the
  prefix is a checked copy. This was lost when checked copies got their own
  instruction, and `collection-registers` failed since then.

### Ordinary code in the board simulator (2026-12-22)

The simulator runs the real firmware instructions with a model of the pipeline
and both caches. The values are cycles per element after the first round. They
are not board measurements. The first tree is `82ac98c3a`.

| Loop | Before | After |
|---|---:|---:|
| `for (const x of list)`, list is a parameter | 4,535 | 39 |
| `list.forEach(x => ...)` | 7,884 | 40 |
| `list.filter(...)` | 8,641 | 285 |
| loop over records with two number fields | 5,894 | 305 |
| loop over records with a text field | 5,808 | 604 |
| a step of a controller class with number fields | 7,978 | 142 |
| ring buffer class | 11,796 | 97 |
| add to a module variable | 1,295 | 29 |
| read each character of a text parameter | 4,428 | 114 |
| `list.push(i)` | 1,197 | 411 |
| list of numbers with missing values | 5,066 | 560 |
| `map.get(text)` | 4,968 | 1,430 |
| `split` and `parseInt` | 9,064 | 3,662 |
| template text with two numbers | 1,789 | 1,649 |
| `list.join` | 1,479 | 1,401 |

Over all 33 loops the geometric mean is 0.092 of the first tree. No loop is
slower. Loops that create or look up texts improved least. They still cost
1,400 to 4,000 cycles per element.

### Second ES3C28P session of the merged tree (2026-12-22)

The control is `a4177d444`, the candidate `d2f01e5a4`. The candidate meets 40
of the 60 fixed cycle limits.

| Suite | Candidate/control | Examples (us) |
|---|---:|---|
| main | 0.359 | string comparison 32.9 cycles, `array.push` and `pop` 27.6 |
| extended | 0.559 | `for (const [key, value] of map)` 0.46 to 0.16 |
| async | 0.610 | steady await 1.63 to 0.66, first await 70 to 55 |

Most missed limits are first uses. The board simulator separates executed
instructions from cache misses. The first `await` runs 342 instructions, but
they lie on 42 cache lines, and each line costs about 290 cycles from flash.
`Array.map` needs 10 cycles per element in its loop. Its 208 cold lines cost
more than the loop over 256 elements. The eight-entry Map insert has 81 lines.

### Map and Set growth on its own (2026-12-23)

NG2 asked for a control that differs only in table growth. Two ES3C28P sessions
compared the merged tree with the same tree without the growth change, once in
each order. The extended suite takes 0.894 of the time in both. Without the Map
and Set inserts its geometric mean is 1.007.

| Case (µs per entry) | Without growth | With growth |
|---|---:|---:|
| `map-set-8`, empty table | 18.69 | 14.06 |
| `map-set-64` | 4.24 | 2.48 |
| `map-set-256` | 2.24 | 0.73 |
| `set-add-64` | 0.88 | 0.80 |
| `set-add-256` | 1.95 | 0.32 |
| 1,024 new text keys | 96.3 | 13.7 |
| 4,096 new text keys | 463.3 | 18.8 |
| 4,096 new `f64` keys | 8.65 | 8.03 |

A table of 64 keys that is cleared and filled again takes 2 to 6% longer, and
larger ones the same. Two loops are slower in both orders: `set-for-of-64` by 2
cycles per entry (6%) and `map-keys-next-8` by 0.4 µs (8%). Growth does not run
in them, so this is probably code placement. All other cases stay within 4% or
gain.
Peak internal RAM falls for text keys (36.8 to 18.5 KB with 4,096 keys) and
rises by at most 1 KB for 256 numbers. A table of 4,096 entries holds 11 to 18%
more PSRAM. The accounting, control and ten-minute async probes passed. Growth
stays, and NG2 is complete.

The first run of this session stopped because the kit expected six instructions
more from the PSRAM control probe. The interpreter agrees with the board.

### Workers that name a priority (2026-12-23)

`examples/thread` stopped on the board and in the interpreter with "thread data
must be a scalar". `Thread.Priority` had become a record with direct fields. A
worker that calls `Thread.sleep` or `Thread.yield` gets a copy of the class, and
that copy holds ordinary objects only. Static fields of the thread classes now
stay ordinary. No test had used a priority and `Thread` in one worker program.

### Review of the class fields (2026-12-23)

An independent review of the class work found five faults, all fixed:

- A computed argument of `super()` stopped the compiler.
- An assertion, a list element that changed after its test, or a JavaScript
  result could select the method of another class. Only `this` and variables
  that are never assigned now prove a class.
- `super.member` ran the override of the object's class in programs with
  computed keys.
- A class tree with more than about 31 classes did not compile. A function
  without room for the captured classes now runs the constructors.
- A class that creates itself overflowed the compiler's stack.

The review of these fixes showed an older fault. A field initializer that
creates a class declared later in the file gave a package that did not load.

A planned `new` still repeats the whole object graph at each site, up to 64
fields, so a program with many sites grows by about 1 KB per site. Speed comes
first here. The 58 example and benchmark packages did not change, and 932
random class programs match Node.

### Review of the late corrections (2026-12-23)

The review of the four late corrections found eight points. All are fixed:

- Tests of a value after a call used the narrowed TypeScript type. `best ?? -1`
  gave -1 although a callback had set `best`, and `this.ready && n > 2` stopped
  the program. The first correction rejected some of these forms and missed
  others. `compiler/narrowing.mjs` now finds every read whose narrowing can be
  out of date and gives the code generator the declared type of a test.
- The same check follows the back edge of a loop, and it covers elements,
  tuples, record keys and unions without `undefined`.
- A test after an assignment to the same field is accepted again. A narrowed
  field also keeps its type across `console.log(text)`, `list.push(1)` and other
  built-in calls that run no application code.
- The rule for names of another `switch` clause covers classes, enumerations,
  patterns and closures.
- A loop over a Map or Set kept the values of an expanded method until the next
  key was read. They now go before the jump back. Near the 4 MiB limit the
  expanded and the ordinary form leave the same free storage in four programs.
  Before, the expanded form had 120 to 180 KB less in three of them.

Two older faults came up on the way. `typeof this.v === 'string'` did not narrow
a field of type `i32 | string`. A program with `list.join()` lost the fast form
of `map` over that list, because the call hid the list from the whole-program
proof (14 strips instead of 13 in `loop-strips-aot`).

956 random programs with expanded methods match Node. Of 400 combinations of
tests, types and places, 352 match Node and 48 with `value && other` are source
errors. The 33 example and benchmark packages that compile for the ES3C28P are
unchanged.

A second review tried 312 small programs against the narrowing check and about
4,000 random ones against the releases. It found 17 faults in the check. Most
gave a wrong value or stopped the program, and seven were new:

- The check looked for calls between a test and a use in the source text. It
  accepted a test that another condition could skip, the branch where the test
  had failed, a change before a `break`, and a call that changes a value and then
  throws into a `catch`. It also missed code without a visible call: getters
  behind an interface, iterators, patterns, constructors and decorators.
- `compiler/narrowing.mjs` now follows each value through the control flow of its
  function. The state is the set of types that TypeScript does not expect.
  `compiler/effects.mjs` finds what a call can write. The new form also accepts
  valid programs that were errors, such as a lazy `if (cache === null) cache = []`,
  a store in every branch, `if (!this.reply.ok) return` and names of a pattern.
- `String(value)`, a template, `+` and `join()` ignored the `toString` method of a
  class and gave `[object Object]`. This is a source error now.
- A loop over a new Map or Set, and a loop that does not read the value of a Map,
  lost its direct traversal in a function with expanded methods. On the desktop a
  step took 50 to 100 ns instead of 2 ns. The planner in `expansion.rs` now knows
  that the iterator keeps its table, and it counts both registers of a step.

2,200 random programs with changing values in branches, loops, handlers and
hidden calls match Node, with 32,000 accepted uses. The programs of the review
are in `tests/narrowing-flow.test.mjs`. Compile time and the 33 packages are
unchanged.

### Third review of the narrowing check (2026-12-23)

Random programs that use each value where only its narrowed type fits found more
faults. Each one gave a wrong value or stopped the program, unless noted:

- A variable that takes its value from another one in a loop could keep the answer
  from before the loop was finished. Flows and variables now ask each other
  through one worklist, and every answer that grows runs its readers again.
- `stale ?? other`, `stale || other` and `stale && other` lost the type of the
  right side. A closure could read an outdated copy without a check. A literal
  type from an outdated value selected a field, a result or a `case`.
- A comparison with an outdated value, a `switch` without `default` over one, a
  store before an error in a nested `try`, and a `break` or `continue` through a
  `finally` that stores proved a type that was wrong.
- `n && text` with a machine number has the type of the text in TypeScript. It can
  be 0 or NaN. This is a source error now unless the use accepts the number.
- `if (n && x)` and `if (!value && x)` with operands of different types stopped the
  program. Each operand of a condition is now tested by its own type.
- `NaN || 5` and `NaN && text` took NaN as true.
- `[b, a] = [a, b]` with a value narrowed to `undefined` stopped the program.
- Valid programs that were errors now compile: variables that read each other
  through `??`, optional chains on an outdated receiver, an outdated value in a
  place that accepts all its types, stores through a list pattern, and a test
  that a constant keeps (`const known = x !== undefined`).

The compile time grew with about the fourth power of the number of such stores. 24
stores of four variables in three loops took 65 s and take 2 s now. Other programs
compile as fast as before. All example and benchmark packages are unchanged.
The programs are in `tests/narrowing-flow.test.mjs`.

### Second review of the number rules (2026-12-23)

Two more reviews of the merged number rules found 17 points. All are fixed. No
package of an example or a benchmark changed. The larger ones:

- Containers with different number types could join in lists, spreads, function
  results, pattern defaults and calls through a union. The program then stopped
  at run time. The compiler now reports the value or the call, once.
- JavaScript modules: a new record beside a record made from a machine number,
  and `new Map([...map, [key, list]])`, stopped the program. The plan of a script
  now settles every read before it types a new literal.
- `filter()` with a named function gave a list that stopped at the next `push`.
- Valid programs that were errors now compile: assignment to a setter without a
  getter, results of generic calls with tuples, a new list beside an element of a
  declared list, and long chains of values.

Accepted changes in behaviour: a script cannot join two containers that were
declared with different number types, and `new Box(new Set([5]))` holds `int`.

On the merged tree, 2,030 random programs that join containers in lists, spreads,
calls and choices either match Node or have a warning that names the lost
fraction or sign. A generic class whose method returns its own class with another
type argument (`map<U>(): Box<U>`) no longer overflows the stack of the compiler.
Commit fce1f8dca does not parse on its own. Skip it in a bisect.

Three forms still need a written type: a parameter pattern whose default holds a
spread, a loop over `[n, ...list] as const`, and `f64` places of an `as const`
tuple in a class, list or interface of `T`.

### Final ES3C28P session (2026-12-23)

The control is `a4177d444`, the last commit of `dev_pending`. The candidate is
`50c33b56e`. Later commits change source checks, tests and documents only. All
13 benchmark packages and 33 examples are byte-identical to that commit. The
C and C++ references ran in the same session on the same board.

| Suite | Candidate/control | Candidate/`4908aadab` | Candidate/C |
|---|---:|---:|---:|
| main, 26 cases | 0.324 | 0.038 | 0.68 |
| extended, 35 cases | 0.533 | 0.153 | 2.67 |
| async, 3 cases | 0.599 | 0.461 | 17.4 |
| all 64 cases | 0.439 | 0.096 | 1.76 |

The gate allows 3.0 times C over all cases and 2.5 with the workload weights.
The weighted value is 1.10. No case is slower than the control, with the loop
included. The async references have no Promise objects, no owner wake and no
timer, so their ratio is report only. Seven cases stay slower than the C++ port
with integers: `Array.map`, `map.set` and `for...of` over a set with 8 entries,
`map.keys().next()` with 8 and 64, `for await` and the first `await`.

41 of the 60 fixed cycle limits are met, 32 before. The user accepts a missed
limit when the case is faster than before.

| Stage | Met | Missed (cycles / limit) |
|---|---:|---|
| NG1, NG2, NG3, NG5 | 28 of 28 | |
| NG4 | 1 of 4 | first `await` 11640 / 5000, short 893 / 500, `for await` 2475 / 2000 |
| NG6 | 1 of 2 | `class-local-read` 11.3 / 10 |
| NG7 | 8 of 15 | array read 9.84 / 9 and write 10.6 / 8.4, `Array.map` 269 / 94, `map.set` with 8 keys 3420 / 1620, `set.add` with 8 1380 / 1340, `for...of` over 256 map entries 35.8 / 25 and set entries 22.1 / 15 |
| NG8 | 1 of 5 | the NG4 cases with stricter limits, steady `await` 158 / 130 |
| NG9 | 2 of 5 | 32 bytes parsed 3774 / 2800 and typed 2826 / 1300, 128 bytes typed 2959 / 2800 |
| NG10 | 0 of 1 | `class-escaping-store` 372 / 150 |

Most missed cases run once or on a few elements. Their time is flash reads
into a cold cache. The board simulator without misses meets most of these
limits. `class-escaping-store` (230 cycles), the 32-byte typed parse (2,580) and
the steady `await` (142) stay over them.

| Workload | Application bytes | Lowest free internal RAM |
|---|---:|---:|
| timers | 602,176 to 570,048 | 286,119 to 286,027 |
| widgets | 1,001,520 to 971,424 | 80,515 to 80,987 |
| smart-hub | 1,019,136 to 966,112 | 48,871 to 48,871 |
| buffer | 639,504 to 639,920 | 284,803 to 284,711 |

The link audit names a reason for every remaining helper call in these images.
`Buffer.byteLength(text)` had none, because the audit expected a buffer. It now
counts as a read of proven text.

### The ready await path in internal RAM (2026-12-23)

The session also built the async suite twice from the same package, with the
await path in flash and in internal RAM.

| Case (us) | Flash | Internal RAM |
|---|---:|---:|
| first `await` | 49 | 18 |
| short `await` | 3.75 | 1.50 |
| steady `await` | 0.66 | 0.655 |

The group takes 2,308 bytes. The earlier decision made this placement depend on a
measured gain and on free memory. Both are now known, so the builder links the
group into internal RAM by default. It links again with the group in flash when
the group is larger than 4 KiB or when the image leaves too little internal RAM.
Applications with networking or threads start in flash.
`--async-hot-path flash|iram` fixes the place.

A second session measured the extended and async suites with this default. The
candidate is `5c400d66a`, the control again `a4177d444`. No case is slower.

| | Path in flash | Internal RAM |
|---|---:|---:|
| extended, candidate/control | 0.533 | 0.521 |
| async, candidate/control | 0.599 | 0.316 |
| all 64 cases, candidate/control | 0.439 | 0.420 |
| all 64 cases, candidate/C | 1.76 | 1.68 |
| all cases with the workload weights, candidate/C | 1.10 | 1.01 |
| fixed cycle limits met | 41 of 60 | 44 of 60 |

The rows for all cases take the main suite from the first session. NG4 now meets
its four limits: the first `await` costs 4,320 cycles, a short one 360, `for await`
1,523. The stricter limits of NG8 stay open: 1,900, 210 and 500.

A build of the timers example with `--profile` needs 4,412 bytes and shows the way
back: the builder prints the reason and links the group in flash.

A third session ran the silent Music player for 60 seconds. Its control is
`ed62c960e`, the first revision after the baseline that can build this player. The
main suite gives 0.325 again.

| Music without sound | Control | Candidate |
|---|---:|---:|
| Application bytes | 1,543,952 | 1,529,376 |
| Lowest free internal RAM | 52,723 | 58,479 |
| Lowest free main stack | 34,056 | 33,992 |

### Full test runs (2026-12-23)

`cargo test --workspace` passes with 1,795 tests, 5 ignored. All 375 JavaScript
test files ran on `f159a62fd`. Ten failed:

- Six expected an older message or an older count of slow accesses. Each count
  was checked against the generated code before the test changed.
- `differential` found a missing declaration. `uvm-aot` without a target layout
  emitted a call to a reload helper that it never declared. Firmware always passes
  the layout and was not affected.
- `fonts` found a message that named an internal member.
- `numeric-editor` passes only in the main checkout, because it opens the workspace
  of the editor.
- `numeric-state-bindings` found a lost check. The change for numbers between tags
  accepted a forged conditional type. The rule now reads the type of the expression
  itself, and a new test covers numbers of every type as text.

The final revision passes these files, all suites that the fixes touch and the
`uvm-aot` tests.

### Functions near the register limit (2026-12-23)

A function that needs about 256 registers could stop compiling when awaits received
types, when a record moved back to the heap or when the records belonged to a module.

- The allocator has another attempt before it gives up. It places the argument windows
  first and the other values in the gaps. Before, long values split free windows, so
  each later call needed a new one.
- Values of different proof rounds share a slot only if the whole program still has a
  proof. Before, a failed proof ended the compilation with a message about a numeric
  type and hid the count.
- `Crowding` in `compiler/crowded-records.mjs` selects what a function gives up. A
  choice remains only if it lowers the count. Module records and receivers of pure
  methods are offered too. The last attempt gives up everything.
- The error names the function and the smallest count of all attempts.

A set of 781 generated programs near the limit has 273 that compiled before and 492
that compile now. None is lost, and all 492 give the result of Node. The packages of
all 63 examples that build without private settings are identical.

### New objects without memory (2026-12-28)

A small object that a function creates only to hand on its fields costs nothing in
the caller any more. In the test loops, `point(i).y`, `const { x, y } = point(i)`,
`const [a, b] = two(i)`, `p = step(p, i)` and `v.plus(a).len()` have no allocation
and call the runtime only for the checkpoint. `const { x } = await p(i)` has no
allocation either. Its calls belong to the `await`.

- A managed result goes directly into the variable that takes it
  (`compiler/aimed-results.mjs`). Before, a copy retained and released one reference.
  An expanded body with one `return` at its end leaves no copy of its result.
- `compiler/register-records.mjs` keeps the fields of new records, class instances,
  tuples and lists of up to eight elements in registers. It runs after the expansion
  of calls and reads bytecode. It follows values, not registers
  (`compiler/value-webs.mjs`), and what each name can hold on every path. A value that
  can be null or undefined gets one more register that says whether it is there.
  [The guide](../object-layout-guide.md#new-objects-that-need-no-memory) lists the uses
  that keep an object in memory.
- A function above 256 registers gives up these fields before anything else. A
  function that returns a record to the heap gives them up too.
- `[a, b] = [b, a]` still creates its list, because the pattern of an assignment uses
  an iterator. An instance stays in memory if one of its methods keeps its own call.
- A record that stays in memory costs less. The native construction finds its layout
  by the number of the constant and tests all limits at once. Near a limit it runs the
  old path, so a quota stops the same record as before.
- `last = point(i)` and `this.pos = this.pos.plus(v)` write the new record into the
  memory of the old one, if no other name has it
  ([rules](../spec/aot-abi-v10.md#memory-of-a-replaced-record)). Such a loop needs
  no allocation. For an instance this saves two blocks and a scan of the registry.
  A dead register that still holds the old record is released first
  (`runtime/src/typed/replaced.rs`).

No board or simulator timing exists yet for this change.

### Async functions at the speed of ordinary functions (2026-12-23)

The rule of this change: the word `async` costs nothing. Only an `await` may take
time, and the code between two awaits runs like the code of an ordinary function.
Before, many passes refused a whole function because of the keyword.

**What changed.**

- `Function::pauses` replaces the keyword as the question of the native compiler. A
  function without an `await` takes every path of an ordinary one. A function that
  waits keeps its native loops, integer versions, records and locals. The `await`
  itself writes back what later code reads and closes the native windows
  ([rules](../spec/aot-abi-v10.md#code-between-two-awaits)).
- A list, record or instance keeps its compact form when a Promise delivers it.
  Before, one async loader made its list general in the whole program.
- The call of an async function is a direct call. It passes captured variables,
  constant defaults and private callbacks as arguments, without a closure. A body
  without an `await` runs in an ordinary frame, and a Promise object exists only when
  the caller can see one.
- The `await` of a direct call delivers the verified type of the result. The number
  type of an inferred result reaches the `await` through variables, conditions,
  functions that pass the Promise on, generic helpers and `then` as well. If no
  declaration names the number type of a value that is stored or joined with another
  number, the compiler reports it (98019) and asks for a type. The same error covers
  Promises with different number types that can take the place of each other. Before,
  such programs could stop with "typed violation".
- An async call without an `await` in its body takes its Promise slot before the body
  runs. An earlier state of this branch took it at the end. With 254 other Promises
  open, native code then ran the body, or even finished, where the simulator stops.
- A warning, `SILICTS_PROMISE`, names a function of `new Promise` that never uses its
  `resolve` or can end before it has used it. An `await` on such a Promise waits forever.
- Small async methods, helpers and local arrows are expanded at an awaited call.
  An error in an expanded body becomes the `await` of a rejected Promise, so every
  handler runs after the same turn as in Node.
- Every form of a ready `await` releases only the values that the compiler lists for
  it. Before, it walked all registers of the function. It still reads the kind of
  each register once if the function holds a text, in 5 instead of 6 to 15
  instructions for each register.
- The planner of early releases plans fewer of them in functions with expanded
  methods. It knows that an `await` empties the registers that no later code reads,
  and it follows copies of values that stay. It plans no release for a number, for an
  empty register or, in a loop without an `await`, for a value that the next store
  replaces anyway. 1,460 test programs execute 3.5 instead of 4.6 million releases
  without a higher memory peak.
- Values that the code before a loop left behind are released once before the loop if
  the loop contains an `await`. Before, each `await` cleared them in every pass.
- Two or more awaits in one loop continue each other. Before, each of them made the
  full admission in every pass if the frame held a list, a text or an object. The
  same holds for an `await` in an inner loop whose outer loop does other work, and
  for a loop that runs while another async function waits.

**Code in `try` blocks.** An `await` and the code around it now cost the same inside
and outside of a `try` block
([rules](../spec/aot-abi-v10.md#code-in-try-blocks)):

- Only an instruction that can raise an error has an edge to the handler. All other
  code takes the paths of code outside of the block. This covers integer loops, native
  locals, lists, tables, records and expanded methods.
- A handler that no error can reach is removed with its code.
- A small `finally` block has a copy for each way out, and a larger one has a copy for
  the normal end. Before, one shared block needed a number for the way out, two tests
  in each pass of a loop and a general register for a returned value. Each copy has
  its own registers. Only the copy for an error shares slots, so the numbers of all
  other copies stay native. If the copies reach a limit, the program compiles again
  without them.
- A reference that only an error leaves in a register, for example the caught error,
  is released where the handler joins the normal code. Every way out of a handler has
  a jump of its own for this. An `await` in a `try` block then releases the same
  registers as one outside of it.
- A variable that only a removed handler could set no longer refuses the program.
- A result of `JSON.parse` goes directly into its variable, and the test of a nullable
  record reads the variable itself.
- Loops that only an error can enter come last when the integer versions of a
  function reach their size limit.
- A function ends after its last statement. Before, an unreachable `return` hid the
  type of the result from the callers.

**Functions near the register limit.** A function that needs more than 256 registers
gives some records back to the heap. The choice now counts the arguments that their
constructions share. Of 63 generated programs above the limit, 59 compile. Before,
55 did, and 39 before this whole change.

**One loop, three forms.** Cycles for each element in the board simulator:

| Loop | Ordinary | Async | Async before | After an `await` |
|---|---:|---:|---:|---:|
| Bytes | 12.8 | 12.8 | | 12.8 |
| Controller with fields | 130 | 130 | 6,352 | 135 |
| List of records | 290 | 290 | | 289 |

**Calls.** Cycles for each call in the board simulator. `await` includes the call:

| Called function | Ordinary | Async, no `await` | `await` | `await` before |
|---|---:|---:|---:|---:|
| `await` of a number, no call | | | 131 | 1,024 |
| Pure, `value + 1` | | | 136 | 1,808 |
| Changes a module variable | 1,522 | 1,523 | 2,830 | 7,382 |
| Returns a record | 4,113 | 4,125 | 5,476 | 6,636 |
| Method that changes a field | 256 | 258 | 944 | 4,904 |
| Returns nothing | 1,374 | 1,383 | 2,999 | 5,072 |

**`await` and `try`.** The same loop in four forms, in cycles for each `await`. One
program runs the forms in both orders, because the first loops of a program run while
fewer other registers are in use. The range covers both orders:

| Awaited value | No `try` | `try` in the loop | Loop in `try` | `try`/`finally` in the loop |
|---|---:|---:|---:|---:|
| Number | 134–187 | 138–182 | 134–187 | 140–191 |
| Method that changes a field | 929–979 | 939–983 | 938–986 | 932–977 |
| Changes a module variable | 3,184–3,246 | 3,176–3,231 | 3,208–3,271 | 3,200–3,265 |

Before, the `await` of a number took 2,017 cycles with a `try` block in the loop.

**Several awaits in one loop.** The function also holds a text. Cycles for each
`await`. The first column is an earlier state of this change:

| Loop | Without the last step | Now |
|---|---:|---:|
| One `await` | 182 | 185 |
| Two awaits | 510 | 165 |
| An `await` in each branch of an `if` | 533 | 197 |
| The same in `try` | 536 | 193 |
| A loop in a handler, after an error with a text | 940 | 212 |

**On the ES3C28P board (2026-12-27).** Two sessions, both with the image order control,
candidate, candidate, control and medians of rounds 2 to 26. The control is the version
published on 2026-12-23 (`8d2c3ce01`). The first session measured the pinned suites with
`03729059f`. Every measured package is byte-identical with the final compiler, except
for the driver checksums of two GUI packages, which depend on line ends. The second
session ran `examples/benchmark/async-parity.ts` in both versions. In cycles for each
element or call:

| Loop | Ordinary | Async, before | Async, now | After an `await`, before | After an `await`, now |
|---|---:|---:|---:|---:|---:|
| Bytes | 39 | 945 | 39 | 929 | 43 |
| Controller with fields | 604 | 7,093 | 605 | 7,114 | 619 |
| List of records | 392 | 742 | 390 | 776 | 412 |
| Text of each record | 836 | 1,236 | 833 | 1,273 | 876 |
| Call that changes a module variable | 1,357 | 1,500 | 1,365 | | |
| Call that returns a record | 4,109 | 4,121 | 4,108 | | |
| Method that changes a field | 65 | 3,413 | 62 | | |

| Awaited value | No `try`, before | No `try`, now | In `try`, before | In `try`, now |
|---|---:|---:|---:|---:|
| Number | 486 | 493 | 2,094 | 527 |
| Number, `try`/`finally` | | | 2,350 | 557 |
| Call that changes a module variable | 5,850 | 3,346 | 5,919 | 3,345 |
| Call that returns a record | 38,623 | 5,985 | 26,488 | 5,903 |
| Method that changes a field | 23,624 | 1,216 | 21,936 | 1,218 |

The pinned suites give these ratios:

| Suite | Candidate/control | Candidate/C |
|---|---:|---:|
| main, 26 cases | 0.999 | 0.68 |
| extended, 35 cases | 1.029 | 2.69 |
| async, 3 cases | 0.876 | 8.08 |
| all 64 cases | 1.009 | 1.70 |
| all cases with the workload weights | | 1.01 |

The first `await` fell from 18 to 14 µs and a short one from 1.5 to 1.25 µs. Both
sessions ended with the verdict "needs review", because the kit marked two cases with a
small steady loss: `pcm-level` (+0.4 %) and `record-sync` (+0.8 %). The reasons for these
and all other losses:

- **Position in flash.** All functions of the main suite, and those of the Map, Set,
  class and JSON cases of the extended suite, have the same instructions in both
  images. Only their addresses changed. This moved some small cases by up to 3 cycles for
  an element (`map-has-64` 22 to 25) and cases that run once by a few flash reads
  (`map-keys-next-64`). The same holds for `method-sync` (55 to 65) and all other
  ordinary functions of the second session.
- **One real loss.** The steady `for await` costs 164 instead of 158 cycles. The loop
  now keeps one more flag, and LLVM moves two values to the stack
  ([next step](NEXT.md#known-gaps)).
- **One limit.** 43 of the 60 fixed cycle limits are met, 44 before. The loop over a
  generator reads 16.8 cycles with a limit of 16. The whole loop of 128 values takes 8
  or 9 µs, and the clock counts whole microseconds.

| Workload | Application bytes | Lowest free internal RAM |
|---|---:|---:|
| timers | 570,048 to 574,672 | 286,027 to 285,983 |
| widgets | 967,488 to 967,824 | 80,987 to 80,987 |
| smart-hub | 966,112 to 967,152 | 48,871 to 48,871 |
| buffer | 639,920 to 640,032 | 284,711 to 284,711 |

The first version of the measuring program printed its results while later loops ran.
The console then took part of the time of the awaited rows. The program now waits after
each result.

**Reviews.** Forty review rounds checked the code, most of them with their own
random programs. Each of the last rounds reported between 5 and 63 points, and an outside
review the five below. About half of the points in the largest rounds were older than this
change. All points are fixed or are now a clear source error,
except for the forms in the [list of known gaps](NEXT.md#known-gaps). The serious findings
were a lost default value in a function that captures a variable, which ordinary functions
had as well, a crash of the compiler for a class in a module list, and functions that
needed more than 256 registers after the change.

The random programs of these reviews also found faults that have nothing to do with
`async`:

- `let next = a + b; a = b; b = next;` was an error when `a` and `b` had no declared
  types. The inference followed only constants, `const` and results of calls. A
  variable that starts with an expression now has the type of that expression.
- `60 * 60 * HOURS` with `const HOURS = 24` was an error.
- A copied string switch read the table of the switch before it.
- A spread of a compact list stopped a program that also contains a generator.
- A static method with the name `apply`, `call` or `bind` was removed as unused code.
- One field that nothing reads returned all instances of its class to the general
  form when a method wrote it.
- `x * x` stopped the program when `x` is declared as `i32 | bigint` and a test left
  only `bigint`.
- `~x`, `x & y` and `x << y` on such values were errors at line 1 of the file.
- A field without a written type takes the type that the constructor stores, and it
  follows the rules of a variable. Before, a second number type stopped the program
  with "typed violation". After `this.v = 1`, a later `v = 2.5` is now an error that
  asks for a type.
- A number beside a Promise takes the type of its place. This covers
  `ready ? load(id) : 5`, `load(id).catch(() => 5)` and
  `for await (const x of [load(id), 5])`. A value that this type cannot store is an
  error. A division by a whole number now follows from the declared types there too:
  with `x: bigint | 1`, the 1 is an integer after the test, so `x / 2` is an integer
  division (warning 98113).
- A function with expanded methods released a value too late if it copied a parameter
  and an `await` then dropped the parameter. The planner of early releases
  (`runtime/src/typed/expansion.rs`) now follows such copies. Functions without an
  `await` release the same values as before.
- `const f = async (b) => b ? 3 : 4` and `sum += await f(b)` were errors when the
  function has no written result type.
- `() => list.map(x => x * 0.5)` without a written result type had the number type of
  the list, not of the calculation. A list that starts as `[]` takes the type of all
  values that it receives, also through several functions.
- `ready ? load(id) : low ? 0.1 : 5` beside an `f64` stored the inner `0.1` as an
  `f32`, and so did `() => n * 0.1` in a handler. Every part of such a value now takes
  the type of the place.
- `list.find(x => x === 3)` on a list of `f64` gave an integer in some places, so
  `/ 2` was an integer division. The result now has the number type of the list.
- `() => 5` for a written `() => 0.5 | 5` stored an integer, and the program stopped
  at the call. A callback or method now returns the type of the written list of
  numbers.
- A Map made from the entries of `[5, 0.5] as const` holds two number types. It can be
  read, but a written type such as `Map<i32, 0.5 | 5>` no longer accepts it.
- A union of numeric literals such as `0.5 | 5` lost its number type behind `??`, in a
  Map, a tuple, a generator, a pattern or a handler. The compiler then refused the
  program, or it stopped with "typed violation". The union now has one type in all of
  these places. The same is true of an enum in a handler.
- `Promise.race`, `Promise.any` and generic functions such as `keep(load(3))` keep the
  number type of their Promises.
- `yes ? 200 : 1` in the handler of a `Promise<u8>` is accepted, because both numbers fit.
- `more ? list.map(x => x + n) : list` was an error although both lists hold `i32`. A
  list made by `map` now has the type of its callback beside another list.
- `NaN` and `Infinity` are accepted in the handler of a `Promise<f64>`.
- If a Promise beside a number has no known number type, or if the classes of `A | B`
  store a field in different number types, the compiler reports it. Before, the
  result could be wrong.
- `Mode[] | f64[]` with `type Mode = 1 | 3` shows one element type in TypeScript, but
  the lists store different numbers. The same holds for records, Maps, Sets and
  Promises. A read of such a value stopped the program or gave a wrong number. It is
  now a source error that asks for a test first.
- A value `{ v: 5 }` given to a place with `v: 0.5 | 5` stopped the program, because it
  holds an integer. The compiler now reports the two types.
- `const p = load(3).then(x => x + 1)` lost the number type when `p` or the Promise went
  into a list, a field or a result. Such programs stopped or were refused. A named
  handler (`then(next)`) and `then(null, handler)` keep their number types as well.
- A test such as `level === 5` on a value of `0.5 | 5` left an `f32`, but `{ level }`,
  `keep(level)`, a `filter` or an async result took it for an `i32`. Such programs
  stopped with "typed violation". One rule now covers a new list, record, tuple, Map,
  Set, Promise, function result and generic argument: if the type that TypeScript shows
  has another storage than the value, the compiler writes the declared type into the
  program. Such a container has the same type as without the test. This includes
  `[level] as const`. It replaced several rules for single forms, and the source check
  became shorter.
- `then(x => x + 1, () => yes ? 7 : 1)` in a field, a handler that returns a number or
  text, and an enum in a `catch` handler lost their number type in the same way.
- A new tuple for `[true, Mode] | [false, Level]` takes the types of the member that its
  other slots select. Code that reads no number from a mixed value stays valid.
- `(r['a'] ?? 1) * 2` with `Record<string, u8 | null>` stopped the program. A number
  beside `null` now keeps its type in records, iterators and patterns too.
- A new list for an `Iterable<f64>` or a `Set<0.5 | 5>` takes the element type of that
  place. `for (p of levels())` and `[p = 5] = pair` can store into a union of literals.
- `Promise<f64> | Promise<i64>` delivers the number that each Promise holds. Such a
  value can be printed, compared or converted. A calculation that needs one type is an
  error.
- `list.at(-1)`, `list.pop()`, `first(box)` with a generic `first`, and the methods of an
  object literal return the stored type of `0.5 | 5`. Before, their result was the
  integer that TypeScript shows after a test. The same holds for a list with text or
  `null` beside the numbers.
- `x === 5 ? [x, 5] : []` holds an `f32` when `x` is `0.5 | 5`.
- A generic function keeps the `1 | 2` of a list, record, class or Map that it receives.
  `const next: Mode[] = tail(modes)`, `put(byName, 'a', 2)`, `group(modes, v => v > 1)`
  and `read(store) === 2` for a `Store<Mode>` were errors in one form or another.
- `some ? modes.slice(1) : [9]` makes an `i32[]`. Before, it was an error, because
  TypeScript shows no number type for the `[9]`.
- A place that only reads an `i32` or `f32` accepts a list, record, Map or Set of
  `1 | 2` or `0.5 | 5`. A place that can also store other numbers accepts only a value
  that the expression itself creates, such as `grow([mode])` or `grow([...modes])`.
  The result of a function counts as created if each call of it makes a new value. For a
  value with a name, the error says how to declare it.
- `state(0)` for a prop of type `State<i32>` and `new Cell(0)` of a class with
  `T extends i32 | string` store any `i32`. The first version of these rules took the 0
  for the only value and refused the program. The same held for new records with a text,
  a boolean or an optional field in a generic function such as `add(rows, { id: 1 })`,
  and in `reduce`.
- `rows.push({ mode: 2 })` and `events.push({ type: 'key', code: 3 })` were errors for a
  list of records with literal types and for a list of a union. A rest argument now
  selects the member of the union that fits.
- `list.map(x => x > 10 ? 1.0 : 0.0)` holds `f32`. TypeScript shows `0 | 1`, so a loop over
  the result of a function stopped the program and `map` on it was an error.
- `list.map(x => x > 10 ? 1 : 0)` in a JavaScript module stopped the program when
  JavaScript read the list. A JavaScript function that goes into a call such as `map`,
  and an async one, now returns `number` for its constants. The constants of any other
  function can still be the key of a table or a value of `0 | 1`.
- A JavaScript generator with `@returns {Generator<1 | 5 | null, void, undefined>}` stores
  its numbers as a list of that type does. Before, the reader of a TypeScript file stopped.
- `i32 | 0.5` cannot store the 0.5 as an `i32`. The type now keeps both numbers.
- A subclass can inherit a method that returns `this`. Every such class was an error
  ("a generic type parameter needs an explicit sound constraint"). `all().map(...)` on a
  list that a generic base class returns works in the subclass as well.
- `let doubled = list.map(x => x * 2)` with an `i32[]` was described as a list of `f64`,
  also in a field, in a default parameter and behind `slice` or `concat`. The same held
  for `(await Promise.all(...)).map(...)`. These forms keep the type of the list now.
- `new Set([5])` and `new Map([['a', 5]])` for a written `Set<0.5 | 5>` or
  `Map<string, 0.5 | 5>` store the written type, also for a `ReadonlySet` or
  `ReadonlyMap`. With `Set<A> | Set<B>` the values select the part that fits.
- `Promise.race([load(1), 5])` stores the 5 in the type that `load` delivers. Before,
  the program stopped when the 5 won.
- `[5, null] as const` or a spread of `{ v: 5 } as const` holds an integer. A place for
  `0.5 | 5` now reports this. No version of the program could run.
- A function that calls itself, `total += item.rating ?? 0` with an optional `1 | 2`, a
  changed variable of `for (let v of ...)` and an inherited method without a written
  result have a number type now. They were errors before.
- `const l = [5, null] satisfies (0.5 | 5 | null)[]` stores the numbers of the written
  type, also behind a call, a callback, `Promise.resolve`, a Map or a function. Before,
  such a program stopped or gave a wrong number. A parameter such as `(5 | null)[]`
  cannot take this list, and the compiler reports it.
- `4000000000 as const` has the type of its declaration, and a store through `<T>v`
  counts as a change of `v`.
- `list.map(x => x / 2)` in a JavaScript module stopped the program if the list has a
  JSDoc type such as `(1 | 3)[]`.
- A callback can return the record that it received or a new one, as in
  `list.map(t => t.id === id ? { id, done: true } : t)`. The new record can store all
  values and optional fields of the written type. The same holds for a default in a
  pattern, `find(...) ?? { ... }`, a `reduce` start value and a loop over new records.
- `Promise<f32>` and `Promise<i32>` can stand in one list, `?:` or result, and the two
  handlers of a `then` can return different types. Each Promise delivers its own number.
- A stored Promise of an async function without a written result keeps its number type in
  `sum += await job`, in a list, a field, a loop and `Promise.all`.
- A dictionary of `f64 | string`, a tuple with `0.5 | 1 | 'fit'` and a field that two
  record types share keep their number type when a loop, a pattern or `keyof` reads them.
- `slots.indexOf(4)` and `includes` work on a list that also holds text or null, and
  `reduce` can start with `null as f64 | null`.
- `export default count` exported the variable, not its value at that moment. An import
  saw later changes, and a changed `let` could stop the program.
- A new list, record, Map or Set can go to a place that stores more than it holds, such
  as `(i32 | null)[]` or a type with more optional fields, if no other name still reads
  it. One proof decides this for expressions, loops, calls, searches and callbacks
  (`compiler/new-values.mjs`). It replaced several rules for single forms. Another name
  can still read the value if the type that TypeScript shows at the read covers all that
  the place can store, or behind a new test of the field, such as
  `show(row); if (row.note !== null) ...`. It can also read a field into which no part of
  the program stores such a value (`compiler/field-stores.mjs`). Most programs that keep a
  record in a list and also use its own name need no written type for this reason.
  `rows.push(row); return row;`, `last = row; show(row);`, a record with methods and a
  loop over new records with several shapes work this way.
  Before, many of these programs compiled and then stopped, because the place stored a
  null or a text that the other name did not expect. They are now a clear error. A
  function counts only if no other function can stand in its place. A Map of functions
  accepted such a replacement before, and the program stopped.
- `{ get level() { return 5; } }` for a written `{ readonly level: 0.5 | 5 }` or `f32`
  returns the number in the written type, as a method does.
- `list.map(mode)` with a named JavaScript function, `await Promise.all([mode(), mode()])`
  and `Promise.allSettled` hold the storage that their readers expect. Before, a function
  with `@returns {Promise<1 | 2>}` or a typed async function in a script could stop the
  program. `new Set([1, null])`, `new Map(...)` and `values.add(5)` in a script follow the
  JSDoc type of the container in the same way.
- A record that a JavaScript module makes stores `f64`, also for a field with a JSDoc
  type such as `1 | 5`, and a typed module stores an `i32`. Both sides can now use, change
  and return the records, lists and functions of each other. In a program where a script
  names fixed numbers, each reader converts a number of the other storage, so the two
  types count as one. Before, such programs stopped or were errors.
- A script and a typed module can exchange a function whose parameter takes more numbers
  than its caller gives, such as `(m: f64) => void` for a JSDoc `(m: 1 | 5) => void`. The
  function converts the parameter and stays the same function.
- A program that shares a type such as `0.1 | 0.25` between a script and a typed module
  stores all its fixed fractions as `f64` (`sharesDecimals`). An `f32` cannot hold 0.1, so
  comparisons, searches and Map keys of the two languages gave different results. A first
  repair changed the number back at each read, and a review found ten forms that it
  missed. A program that does not share such a number keeps `f32`.
- A function, getter, field, constant or generator of a script with a type such as
  `1 | 5` gives TypeScript code an `f64`. Before, a generic call, a tuple, a pattern, a
  text or a callback such as `names.map(level)`, `load().then(level)`, `.catch(level)`
  or `levels.forEach(show)` could stop the program with "typed violation". The number
  now converts to the type of its place (`inferredSlots`, `scriptResult`).
- `yield*` converts fixed numbers such as `1 | 2` on their way into a generator of
  `0.5 | 1 | 2`, also in a script. Before, the reader of the generator stopped.
- An `i32` beside a value of `0.5 | 2.5 | 'a'`, in a list, a record, a result or a Map,
  was stored with the fraction lost or stopped the program. Both now use a type that
  holds all numbers.
- `list.filter(x => x === 5)` and `find` on a list of `f64 | null` keep the storage of
  the list.
- `{ ...row }` with a field of `1 | 3` cannot go to a place that stores an `f64`. The
  error says to write the field, for example `v: row.v`. Before, a read stopped the
  program.
- A second name for a value can stand in a field read, `satisfies`, an assignment, a
  parameter or a pattern. The proof of new values now finds all of them.
- `[...levels, 9]` with a `levels` of `(0.5 | 2.5)[]` lost the fractions, because the new
  list stored an `i32`. It now stores a type for all its elements.
- `f(...pair, 9)` with a tuple `pair` compared and converted the 9 for the wrong
  parameter, and the program stopped.
- `list.reduce(add, 0)` with a function `add` that returns an `f64` gave 0, and
  `list.reduce((sum: i64, x) => sum + x, 0)` added in 32 bits, also in the version of
  2026-12-23. The fold now starts with the type that the callback names, for a function in
  a variable, record, class or parameter as well.
- `const area = size.w * size.h, { w } = size` at the start of a module never finished
  compiling, also in the version of 2026-12-23. The question whether `size` is a constant
  asked itself again for every use (`staticConfiguration`).
- Two uses of one JavaScript callback, one with null and one without, shared one adapter.
  The program could stop.
- A loop over an object of a class with its own `[Symbol.iterator]` knows the type of the
  numbers. Such a loop was an error before.
- `then(size)` in a script delivers its `1 | 5` in the storage of an async function, so
  `Promise.all([load(), word().then(size)])` makes one list. `new Set(levels)` and
  `new Map([...levels, ['a', 5]])` in a script make a copy that holds an `f64` for each
  number. Before, both were errors or stopped the program.
- A script that calls a TypeScript callback, as in `led.watch(state => ...)` or
  `start({ onLevel: v => ... })` with a JSDoc type of `0 | 1` or `1 | 5`, stopped the
  program when the callback used the number. The first repair put an adapter around the
  callback. A review of 1,950 programs showed that `list.includes(callback)` and
  `off(callback)` then compared two different functions. Now each function converts such a
  parameter at its entry, and the caller converts the result, so the callback stays the
  same function in a list, a field, a record or another call (`either`, `accept`). A program
  without a JavaScript module has the same code as before. The list, Set or Map that a
  generic helper such as `listOf(level())` makes for a script also has the right storage,
  and so has `field = await promise` with a Promise that the script received.
- A function of a script with a `number[]` parameter can add 2.5 to `rows.map(r => r.id)`,
  although the ids are `1 | 5`. A typed place that reads it stops the program. It does not
  lose the fraction.
- `rows.map(row => row.id).forEach(show)` in a script is valid if the comments of `rows`
  and `show` allow it.
- `indexOf` and `includes` in a tuple compare an `f64` constant with all its digits.
- `new Sensor(() => 1, 0.5)` with two arguments of the type `T` stores an `f32` for both.
  A callback alone no longer decides the type.
- `[...levels, level()]` stores the numbers of both types also beside a text, false or
  null. Before, the list could lose a fraction or was refused.
- `run({ load: () => on ? 1.0 : 0.0 })`, `new Lazy(() => on ? 1.0 : 0.0)` and a Map or Set
  of such callbacks store the two fractions. TypeScript shows `0 | 1`, so the result was
  an integer or the program was refused. `new Lazy<f64>(() => 3)` in a written variable,
  field or parameter converts the 3.
- A tuple parameter takes its types from the written function type, as in
  `run(([a, b]) => a * b)`. A `reduce` with a tuple as its sum works in the same way.
- A constant such as `RATE = 0.1`, a constant table, an enum, a `static readonly` field or
  a conditional value of a typed module gives a script and typed code the same decimal.
  A table that mixes fractions and whole numbers, such as `{ low: 0.1, none: 0 }[name]`,
  converts the value at the read.
- A script can take a `Promise<1 | 5>`, a function, a callback record or a subclass of its
  own class from a typed module. Before, such a program was refused or stopped. A sum
  over a list of fixed numbers, `for (const v of steps) sum += v`, has the storage of the
  list in a script, and `/** @type {const} */` works around a table.
- `[a, b] = [b, a]` works with values of an enumeration, also for elements and fields, so
  a program can sort such a list. Before, it was an error.
- `new Signal(saved ?? 50)` for a `saved` of `i32 | null`, and a constructor call with any
  other union of numbers, holds the common type. Before, it was an error.
- A callback of a self-written generic function needs no types:
  `fold(list, (sum, v) => sum + v, 0)` and `pipe(5, x => x + 1, x => x * 2)` were errors,
  because TypeScript shows only `number` for `sum` and `x`. The compiler now writes the
  exact type arguments of the call into the program (`isHandedOn`).
- `list.filter(x => x !== null).map(...)` has the type without the null.
- A callback for a constructor, `new Store(1, (sum, v) => sum + v)`, gets its types in the
  same way. `const s: Stack<f32> = new Stack([1, 2])` makes a list of the written type.
- `retry(load)`, `guard(load, other)`, `mapAsync(list, load)` and other generic async
  functions compile. The `Awaited` type of the SDK did not let the result of
  `await promise` be a `T`, so each of them was an error.
- A generic function value, such as `P<i32 | null>` for `type P<A> = (a: A[]) => void`,
  accepted an `i32[]` and could store a null in it. This is an error now.
- `const u = last = { v: 5 }`, an imported record, a `let` with several new values, a
  default of a pattern, `then`, `catch` and `reduce` follow the proof of new values. A
  second name behind one of them was not found before.
- After `rows.push(row)`, a read such as `row.size.w` is valid directly behind a test of
  `row.size`, also if the program stores a null through `rows`. Each test on the way to
  a nested field counts for itself.
- `['a', 1] as const` in a `map` for `new Map(...)` and the cast of a new table store the
  numbers that the place names.
- In a program that shares a decimal such as 0.1 with a script, sums, folds, `Math` calls
  and comparisons use `f32` like in all other programs, so they print the same digits.
- `const s: Stack<i32> = new Stack([])` takes the type of its place, and `() => 5` fits a
  `() => i32 | null`. Both were errors. The result of a generic helper that returns a
  function, such as `memo(load)`, has a type in the same way.
- A store through a union, such as `r.v = null` for `{ v: i32 } | { v: null }`, could
  change a record that another name knows as only one of the types. A list that went
  through `f.call(...)`, `f.apply(...)` or a function that a generic function returned
  could receive a null in the same way, and so could a `T` that is a Promise itself. All
  of these are errors now. A list of record literals without a written type still accepts
  every value that one of its literals shows (`compiler/inferred-unions.mjs`), except
  when a test in the program would then promise a wrong type for another field.
- `Promise.all`, `race`, `any` and `allSettled` work in a generic function with `T`.
- `class Fault extends Error` gets a message that says how to write an own error class.
- A chain such as `p1 = a ? p0 : p0`, `p2 = b ? p1 : p1` doubled the time of the
  compiler at every step. Callbacks of `map` inside of each other multiplied it as well:
  12 levels took 69 s and now take 0.5 s.
- The compiler did not end for two record types that both hold a link to the same type,
  as in a list of two kinds of nodes with a `next`. A limit of the depth was not enough,
  because the work doubled at each level. The walk now stops at a type that is already
  open (`projectedArgument`).
- In `[{ step: 1, run }, { step: 0.5, run }]` each field `step` kept the type of its own
  number, because the compiler cannot write out the type of a record with a function. The
  program stopped, and some forms such as `(on ? { n: 1, f } : { n: 0.5, f }).n / 4`
  printed a wrong number. The version of 2026-12-23 has the same fault. Each new number
  now gets the type of its field (`declareNumbers`), also beside methods, getters and
  class values, and `twice() { return this.n * 2; }` in such a record has the right result
  type. `rows.at(3) ?? { n: 1, run }` and the arguments of a default parameter such as
  `draw(o = { size: 1, color })` follow the same rule. A number of an existing record
  keeps its type.
- A function that reads `this` can move to another record, as in
  `{ v: 5, show: a.show }`. The first check of this change compared only the first type
  of the new record. A second name with a `null` in the field was then accepted, and the
  function read the null as a number. The compiler now follows each function through the
  program (`compiler/shared-functions.mjs`). It compares each field that the function
  reads with the new record and with every place that the record passes. The error names
  the field.
- The check also follows a function out of a list pattern, a private field, a parameter
  property, a method of a literal or a default export. It covers records without a written
  type, `f.call(record)` and `f.apply(record, list)`. A record is refused only with proof:
  every function that surely reaches it reads a field that has another storage or is
  missing. A field that the function only reads may hold fewer values, such as an `i32` for
  an `i32 | null`. Two records of different parts of a program can use the same names.
- A record can hold such a function without a use for it, as in
  `const traits = { text: lamp.text }`. It is refused only if the program calls or copies
  the function there. The check follows records through lists, callbacks, rest parameters,
  iterables and results with an inferred type.
- `{ ...lamp, level: 4 }` stores the 4 as the `f32` that the functions of `lamp` read. The
  same holds for the copy in `box({ ...lamp, level: 4 })`, `Promise.resolve({ ...lamp, level: 4 })`
  and `new Set([{ ...lamp, level: 4 }])`.
- A fallback such as `rows.find(isHot) ?? { temp: 7.5, hum: 0.5 }` after a `map` and
  `sum += app(count, x => x * 2)` were errors, because their number types stayed open. A
  call such as `job.next() * 2` stopped the program if `job` can be one of two record types.
  A function that returns `on ? a : b` for records with an `f32` and an `f64` stopped it as
  well. That is an error now.
- A new number could take its type before the record beside it had its own. In
  `const now = { level: list[1].level }` with `list = [{ level: 1 }, { level: 0.5 }]`, the
  copy then stored an `i32` and lost the fraction without a message. Many forms of this
  fault are also in the version of 2026-12-23: a list made from a mixed list with `map`,
  `filter` or a spread, a function result, and a record in a Map. Every reader of a shared
  slot now asks for the type of the slot (`joinedSlot`). An inferred type also remembers
  the numbers that it has read, and the compiler finds it again if one of them gets
  another type later (`outdatedValues`). A generic call does this only for the numbers that
  it reads. In 172 test programs the inference needs 218 rounds instead of 454, and a chain
  of 40 calls of `map` compiles.
- `const { o = { x: 7 } } = on ? { o: { x: w } } : {}` stopped the program for a `w` of the
  type `f32`, `i64` or `u8`, also for `{ o: { x } }` and `{ o: { x: w * 2 } }`. The new field
  and its readers now ask the same function for the number type (`placedSlot`). In 2,400
  random programs of this form none stops any more. 177 of them stopped with the version of
  2026-12-23.
- A fraction in the default of a pattern could get lost without a message, as in
  `function f({ x = 0.5 }: { x?: i32 })`. It now gives the usual warning. The warnings also
  know the facts at the pattern: `const { x = w } = r` behind `w >= 0 && w < 100` gives none
  for a `u8`.
- A pattern can read two records of which one lacks a field, as in
  `const { m = 5 } = on ? row : {}` or `const { m = 5 } = list.find(test) ?? {}`. The default,
  the new record and the existing one now share one stored type. Before, `row.m` with a 0.5
  could become 0, some of these programs stopped, and others were an error. An interface, a
  class or a type such as `{ m: 0.5 | 5 }` names the number (`givenField` in
  `compiler/numeric-constructors.mjs`). Two new records take a type that holds both numbers.
- The inferred result of a function such as `n => m / 2` did not follow a later change of the
  type of `m` and could cut its fraction. It now records the numbers that it reads
  (`settledNumbers`).
- The numbers in the lists of such a pattern get one type as well when a record also holds a
  function, as in `const { steps = [1, 2], run } = on ? { steps: [0.5], run } : { run }`. No
  type can be written for that record, so each number gets its type alone (`declareRead`).
- A loop over new records takes a default for a field that only some of them have, as in
  `for (const { step = 1 } of [{ step: 0.5 }, {}])`. Before, this was an error about `any`, or
  the program stopped.
- The default in `const [{ a } = { a: 9 }]: Row[] = rows` takes the types of `Row`. A default
  beside a `null` in a callback parameter is valid. A key such as `['a']` or `[KEY]` reads the
  same slot as `a`. With a `new Map` as the default it was an internal error.
- The same rules hold for a list pattern such as `const [a = 0.5] = on ? [] : [n * 2]` and
  for the numbers beside a function in a default record, as in
  `const { r = { x: 7, run } } = on ? { r: { x: 0.5, run } } : {}`. The first one stopped
  the program or stored a 0 with a warning. Many forms of the second one stopped it.
- A list pattern can find fewer elements than it names. TypeScript shows an `f32` for the `a`
  of `const [a] = list`, so `a ?? 0.75`, `row?.v` and `a || 4` gave `undefined` or stopped
  the program for numbers. Every version had this fault. `compiler/missing-reads.mjs` now
  follows these names, also through `const b = a`. Other uses of `a` stay as fast as before.
- A new record beside a dictionary takes the type of its values, as in
  `on ? table : { m: 3 }` with `table: Record<string, f32>`. Every version stored an `i32`
  there, so `r.m / 2` lost the fraction or stopped the program.
- `({ row = { x: 7 } } = options)` stopped the program when it used the default, because
  the new record had direct fields and the variable did not (`compiler/container-flow.mjs`).
- An existing record and a new one with a fraction, such as `[row, { x: 0.5, run }]` with
  `row = { x: 9, run }`, and two existing records with an `i32` and an `f32` behind a
  default are errors now if the program calculates with the number. These programs stopped
  before. A program that only prints or tests such a number stays valid.
- `on ? { go: () => 0 } : { go: () => level }` with `level: f64` is an error now, like the
  same two records in a list or behind two `return` statements. So is
  `on ? o.a : o.b` for two records or lists with different number types inside of one new
  record `o`. Before, a program that calculated with the result stopped.
- A default such as `const { v = 6 } = map.get(id) ?? { v: 3, run }` takes the type of `v` in
  the existing record, also in the parameter of a callback and in a loop. The version of
  2026-12-23 accepted some of these programs and refused others.
- A whole number beside a function in the result of a callback, as in
  `rows.map(r => ({ n: 1, run: () => r }))`, is an `i32` like everywhere else, so `n / 2`
  is an integer division. The version of 2026-12-23 stored an `f64` only in this form.
- All new records in the arguments of one call share the type of their numbers, as in
  `new Map([['a', { n: 1, run }], ['b', { n: 0.5, run }]])`.
- A record with a function can hold a list, as in `{ items: [1], add }`. A later
  `this.items = [...this.items, 5]`, `s.items = [1, 2]` or `rows.push({ items: [4], add })`
  was an error, because the first list had no written element type. It gets one now.
- `for (const [a] of ids.map(get))` and `for (const [a] of await Promise.all(...))` know the
  number type of their rows, so `a ?? 5` stores the 5 like the other elements. Two of these
  forms printed a wrong number in every version.
- `const [first, ...rest] = list` gives a new list. Before, `rest` had the type of one
  element.
- An element that a list pattern does not find can be stored in a field, pushed, returned or
  handed to a parameter that accepts `undefined`.
- `[row, { v: 3, get: () => 3 }]` takes the types of `row`, also for the result of the
  function and for a `null` in a field such as `v: f64 | null`.
- `load() ?? { m: 0.7 }` stores the 0.7 like the `0.1 | 0.7` of a JavaScript function `load`.
  A JavaScript module can also run a typed function with `call()` and `apply()` for a
  record of its own.
- `m.get('x') ?? { n: 5000000000, run }` is an error now if the records of `m` hold an
  `i32` in `n`. The version of 2026-12-23 accepted it and kept two number types in one
  place.

- A function in a record that reads a nested record or list through `this`, such as
  `{ pos: { x: 0 }, go: function () { this.pos.x++; } }`, stopped the program ("property
  read requires an ordinary object"). Every version had this fault. The analysis of the
  containers gave the `this` of the function a site of its own, so the function and the
  record used two layouts. Both share one site now (`compiler/container-flow.mjs`).

The last review rounds also stopped four faults before they reached `dev_claude`. A chain
of 65 records was refused, because each link needed one round of the inference. A large
number behind `??` was cut to 32 bits. One use of `import * as lib` switched off the compact
lists of the whole program. The first check of copied functions refused 33 of 59 correct
programs.

**`break` and `continue` with a label.** They worked before this change, but a label
had a price in some places. Now a loop with a label compiles to the same code as
without one. `tests/loop-labels.test.mjs` compares the packages.

- A label name that a caller also uses is no longer an error in an expanded callback
  or method ("Duplicate label").
- The range analysis follows labelled jumps. Before, one of them removed all ranges of
  its function, which gave false warnings (98101).
- A small `finally` block that a `break`, `continue` or `return` leaves itself has a
  copy for each way out like any other. A loop in it keeps its fast form.
- Simple generator loops, private iterators and small factory methods are recognized
  with a label around them.
- A labelled `switch` keeps its fast form in a loop, and `break` and `break label` in
  it are one way out of a `finally` block.

A tool gave a label to every loop of 673 collected programs and compared the
packages: all are identical. 900 random programs with nested labels, `switch`, `try`,
`finally` and `await` print the same as Node in the interpreter and as native code.

**Type names in variables.** `typeof v === 'string'` reads one byte. The same test with
`const t = 'string'`, with `const kind = typeof v` or in a `switch (typeof v)` compared
two texts through several calls. It now reads the byte too, if nothing changes the
variables after their declaration (`compiler/type-tests.mjs`). A variable that only
such tests read has no code. A name that changes at run time, a name that comes in as a
parameter and the names `'object'`, `'function'`, `'bigint'` and `'symbol'` still
compare texts. A `switch` with one of these labels keeps its table of names, because a
text compared once is faster than several tests. In the board simulator, a loop step
that reads a list element and tests its type took 1,628 cycles with a constant name,
1,991 with a constant `kind` and 1,907 with a `switch`. It now takes 487, 732 and 751.
The direct form takes 488 and a name that changes 1,631, both as before.

**Comparisons of optional numbers.** `value !== last` with two values of `i32 | null`
tested both for null, unpacked them and compared the numbers. One instruction compares
the type and the bits together, so the compiler uses it now if both sides have the same
type (`equality` in `compiler/numeric-emission.mjs`). An `f64` keeps the old code. In the
board simulator, one step of a loop took these cycles:

| Comparison | Before | Now |
|---|---:|---:|
| `i32 \| null` with the last value | 1,244 | 951 |
| `f32 \| null` with the last value | 1,249 | 1,015 |
| `i32 \| null` with a constant | 1,121 | 525 |
| compare, test for null and use | 952 | 709 |

**Five points of an outside review.** One review looked at the whole branch. All
five points were correct. The first three were already in the version of 2026-12-23.

- A getter with a number name (`get 0()`) can change a narrowed variable. The analysis
  of effects did not see it, and the program stopped with "typed violation". Such a
  use is now a source error (`#hasElements` in `compiler/effects.mjs`). Strings, lists
  and buffers have no such getters and keep their short check. The analysis now also
  finds a getter behind a class expression, a generic interface, a static member,
  `this`, a type parameter or a nested pattern, a method behind a key with several
  names, a method with a constant computed name, a function that replaced a method in a
  field or list, and the function that `call` and `apply` run. It also knows that a
  labelled jump out of a loop over a generator runs the `finally` block of the
  generator, and that a call can change a variable of `import * as name`.
- The proof that a program needs no collector allows a cycle made once to keep 4 texts
  of 64 KiB. It did not count literals. One object with eight references to a literal
  of 48 KiB could use 384 KiB of the storage limit until reset. A literal of more than
  512 bytes now counts for each field that can hold it (`runtime/src/gc_proof.rs`).
  Such cycles also keep at most 256 objects of sites that run once and 256 KiB of
  fields and entries with their names and shorter literals. At most 64 of these objects
  are callbacks, 64 captured variables and 64 promises, because the runtime limits their
  number as well.
- `compiler/script-numbers.mjs` gives a pattern variable of a JavaScript module a new
  name such as `n$0`. If the module already used that name, the result was wrong. The
  new name is now unique in all modules, because `export *` can pass it on.
- If internal RAM was full, the linker stopped the firmware build before the builder
  could move the await path to flash. `linkAsyncHot` now reads the report of the
  linker and links again. A test image that fits only without the group was built
  this way.
- `verify-firmware` checked the internal RAM with the figures in `firmware.json`. It
  now measures the linker map and compares the figures. It also compares the end of
  static data, all internal RAM sections of the map and their measured sum with the ELF.
- An async body that can fail in a call or a callback was called where the ordinary
  form was expanded. It is expanded as well now. A handler of its own rejects and waits,
  in front of the handler around the call or behind the function. So a loop holds the
  same operations as in the ordinary form, also for a body with a `throw`.
- The result of an expanded `try` block passed one more managed copy than outside of
  the block, and a new record passed one more than a text. `forwardOperands` in
  `compiler/scalar-copies.mjs` follows the jump over the handlers and knows records.

**Checks.** The full run of 2026-12-27 at `988c55fc9` passed 527 of 528 parts. The other
one, `numeric-editor`, works only in the main checkout. The later corrections passed
117 suites for the compiler, numbers, async functions and loops on 2026-12-28, in 173
parts without a failure. The next full run covers them together with the direct calls.

The diagram in the main README now shows how a C or C++ library reaches the firmware and
the simulator.

**Limits.** A called function that contains an `await` always gets a frame of its own,
also on a path that does not reach it. A method whose result has no proven type is
called, not expanded. Containers that pass through `Promise.all` or `.then` keep the
general form.

### Calls of ordinary functions (2026-12-28)

A call that writes a variable of its module or a field of an object without direct
fields made a managed frame. It cost 1,250 to 1,520 cycles in the board simulator, and
most calls of methods used the general lookup. Four changes remove most of this.

**Direct calls.** A function or arrow constant that the program only calls needs no
object. Its captured variables go in front of the arguments of the call
(`compiler/direct-calls.mjs`). A method or accessor of an object literal that nothing
replaces is called the same way (`compiler/object-calls.mjs`), and so is a method of a
class if every class that the receiver can have shares it (`compiler/class-calls.mjs`).
A function that also has other uses keeps its object, and only its plain calls are
direct. A call has 32 slots for captured variables, `this` and arguments. If they are
not enough, the widest call uses the object again.

**Expansion.** A small function is copied into its caller
(`compiler/method-inlining.mjs`). A call in a loop may bring at most 80 instructions
and all copies together at most 600. Outside of loops the limits are 24 and 300, and a
function with a loop keeps its call there, because the loop costs more than the call.
An expanded function has no name of its own in an error report: `failure.function`
names the caller, and the source position is still that of the function.

**Native calls.** Each function has a private native body that takes numbers and
booleans in CPU registers and borrows its managed arguments from the caller. A call
opens a small frame record, runs the body and closes the record. It does not touch the
reference counts of borrowed arguments. The rules are in the
[ABI](../spec/aot-abi-v10.md#direct-native-calls).

**Registers.** An expansion shares the registers of its caller. Copies that are never
live at the same time need no more registers than the widest of them, so the limit now
counts the registers that are live together (`registerPeak` in
`compiler/registers.mjs`), not all that the copies name. If a function still needs more
than 256, the program compiles again without the copies in that function
(`compiler/crowded-records.mjs`).

Cycles for one call in the board simulator, with the loop around it:

| The function | Before | Now |
|---|---:|---:|
| adds to a module variable, small | 1,414 | 19 |
| the same without a result, small | 1,169 | 7 |
| adds to a module variable, too large to copy | 1,620 | 451 |
| the same without a result, too large to copy | 1,336 | 411 |
| works with a float | 1,959 | 649 |
| reads fields of a record argument | 2,206 | 1,012 |
| reads the length of a text argument | 2,311 | 1,097 |
| returns a new record, small | 2,175 | 18 |
| returns a new record, too large to copy | 2,334 | 1,080 |
| returns the record that it was given | 2,566 | 1,546 |
| calls itself (`fib`) | 1,461 | 345 |
| calls itself and counts the calls | 1,873 | 728 |
| method of an object, small | 5,152 | 28 |
| method of an object, too large to copy | 5,451 | 46 |
| async function that does not wait | 2,837 | 248 |

One function with ten loops and small helpers shows what this means for a program. The
figures are cycles for one step of each loop:

| One step of the loop | Before | Now |
|---|---:|---:|
| reads a typed array | 67 | 37 |
| two calls that change module variables | 1,843 | 41 |
| a clamp, a method that writes a view field, a mix | 4,788 | 99 |
| a method, a getter and a function | 4,321 | 106 |
| three calls and one more | 3,203 | 88 |
| compares a text of a list, then calls | 971 | 523 |
| calls as arguments of calls | 4,808 | 644 |
| an inner loop with two calls | 7,207 | 199 |
| two typed arrays in fields | 4,405 | 569 |
| writes a typed array and a float | 1,238 | 52 |

**Callbacks with known functions.** A call through a list, a field, a Map, a parameter or
a returned function was always a general `INVOKE`, with a frame and a machine of its own.
Now the compiler asks its flows which functions the callback can be. In a loop it compares
up to four of them, outside of a loop a single one, and calls the right one directly
(`compiler/callback-targets.mjs`). Small callbacks then run in place. The new operations
are `FUNCTION_TEST` (85) and `CLOSURE_CAPTURE` (86), which reads a captured variable from
the object of the function. The flows are only hints, and the `INVOKE` stays as the last
choice. Rebuild all packages and native artifacts. See
[package v40](../spec/package-v40.md#known-functions-of-a-callback). Checks: every form
in `tests/callback-targets.test.mjs` with the interpreter and native code, the same
programs with wrong hints, and random programs against Node. On a busy desktop, native
loops over callbacks took between a seventh (texts, called from a list) and a half (Map
values, fields) of their earlier time. No board timing yet. Native code still asks the runtime for the function
of an object. An inline test would need the layout of the three kinds of closures.

**Long functions keep their fast loops.** The native compiler limits the code that it
adds to one function: the text of loop strips, the windows, the borrowed traversals and
the integer versions. Many small functions can now stand in the loop that calls them, and
together they used up these limits. Each limit is now a number of shares
(`Function::share` in `aot/src/ir.rs`): one for each function and one more for each full
32 of its instructions. A loop with two windows has about 30 instructions, so each body
brings the room for its own loops. At most 64 shares keep a firm bound for very long
functions. The private windows and the runs of record constructors had fixed limits and
now follow the same rule. In 32 examples only the benchmark program has other loop forms
than before. It has 24 strips instead of 22, and its code grows from 55,564 to 56,062
bytes. A generated program with 80 KB of code, with loops of many kinds in long
functions, is 1 to 2 percent larger than without shares.

Registers were a second reason. A function with more than 256 values shares its
registers, and three things then took strips away:

- A value that waits for its writeback, or that the runtime reads later, blocked each
  loop between. The gate of a strip now tests that such a register is written back. The
  first ordinary iteration does it. This holds only for registers that the loop itself
  does not use (`idle` in `aot/src/scalar/strips.rs`).
- A register held a short copy in one loop and the owner of a window in a later one. The
  copy closed that window, and no strip may contain a group that closes one. Now only the
  last change before an access closes a window (`needed` in `aot/src/seq/shared.rs`). The
  expanded benchmark program had lost the strip of a loop in this way.
- The registers of the loop itself were shared. The allocation now takes them last. If
  they would not suffice, the compiler keeps the calls (`LOOPED_LIMIT` in
  `compiler/method-inlining.mjs`). Only loops that can have a fast form count, and only
  those that run more often than the call. Otherwise a small helper in the hottest loop
  would stay a call because of other loops in the same function.

In 129 generated programs no expanded form had fewer strips than the form with calls. In the
combined version one of 49 has one strip less.
These desktop times are for functions with one short loop each and one caller. The third
column has the same bytecode, but the native compiler from before this change:

| Functions | With calls | Expanded, before | Expanded, now |
| --- | ---: | ---: | ---: |
| 5, typed arrays | 420 ms | 3,219 ms | 372 ms |
| 9, typed arrays | 353 ms | 5,842 ms | 361 ms |
| 12, typed arrays | 465 ms | 5,968 ms | 542 ms |
| 5, lists | 565 ms | 3,445 ms | 496 ms |
| 12, lists | 711 ms | 5,058 ms | 653 ms |

An `f64` loop also lost its integer version when the code that leaves it calculated with
the counter or the sum, as in `return i * 0.5` or a `throw` in a `try` block whose handler
reads the sum. Expanded functions bring such code into many loops. Only the instructions
on a cycle inside the loop count now (`repeated` in `aot/src/intloop.rs`), and
`verify-firmware` counts in the same way (`loopBinary64` in `tools/aot-integer-loops.mjs`).

**A text from a copied loop.** Firmware without an instruction count did not build if a
function returned a text, a list or a record from inside an integer version of a loop,
such as `if (i === 3) return 'at ' + i`. The copy adds `.i` to each name, and
`aot/src/countdown.rs` did not know the name of the returned status. The audit of the
native code had the same gap for the checked labels in such a copy
(`tools/firmware-gap-reasons.mjs`).

### Worker stacks with direct calls (2026-12-28)

A direct call enters the private body `uvm_aot_fn_N_body`. The planner in
`tools/firmware-thread-stacks.mjs` charged the entry `uvm_aot_fn_N` as well, at every
level of the call.

- The stack graph has one node for each entry and one for each body, and its edges are
  the symbols that the IR calls. Callbacks reach entries only. In the recursion of the
  test, 32 levels need 6,448 B instead of 7,936 B.
- LLVM names a copy of a function `uvm_aot_fn_7_body.specialized.1`. The planner left
  the copy of a scalar kernel out, so a stack could be too small. The linked audit
  counted a copy as a runtime helper, the reachability check ignored it, and a build
  with hardware loops stopped if the copy needed ordinary loops. All four now ask
  `emittedFunction` in `tools/aot-lowering.mjs`. The audit of two finished images is
  unchanged.
- The build stops for a surviving function without a frame size, an unknown generated
  symbol, or a use of a generated function that is not a call.
- `callPaths` includes `grow` below `enter_window` and `admit_strings` below
  `checked_roots`. Both are functions of their own since the direct calls.
- LLVM names the section of a frame and not its function. The planner took the name
  of the section for that of the function, so it lost every function that LLVM treats
  as cold (`.text.unlikely.uvm_aot_scale_slow_mul`), the await path of the runtime
  (`.uvm_async_hot.await`) and all but one of the functions that share one body. In
  the runtime archive these were 3,133 of 10,419 names. A cold body of the application
  stopped the build. The planner now asks the symbol table. The await path of the
  Thread example costs 1,024 B instead of 848 B. Each level of a callback costs 64 B
  more, because the name of an iterator inside of `perform` now counts for `perform`
  as well.

**Figures.** Bytes per thread with frames of the Xtensa compiler and an older runtime
archive, before and after: Thread example 101,888 and 104,192, the program of
`tests/threads-aot.test.mjs` 107,264 and 109,568, a worker with recursive direct calls
97,792 and 100,096. The difference comes from the frames of the runtime that were
missing. In each of them the longest path is a chain of callbacks through entries,
which costs the same as before the direct calls.

**Startup.** The planner counted startup as a possible callback of a worker. A worker
cannot run it:

- Only a mount of the application enters startup by its number. The package of a worker
  has no startup, events, bindings or hardware (`run_worker`).
- Every other call needs an instruction with the number of the function (33, 36, 41 or
  61) or a value that such an instruction made. The loader accepts only callable
  functions there and refuses startup as one.
- The suspended frame of startup stays in the scheduler of its owner. No Promise and no
  frame crosses to another thread.

`uvm-aot --describe` now gives the number of startup, and the planner leaves this
function out of the callbacks of a worker. It stops without a valid number. If the
generated code names startup or has an operand that the planner cannot read, startup
counts again. The worker with recursive direct calls falls from 100,096 to 47,104 B and
the program of `tests/threads-aot.test.mjs` from 109,568 to 106,496 B. The Thread example
stays at 104,192 B, because another function has the longest chain there.

**Release of long lists.** The drop glue of Rust calls itself for every container that
only its parent owns. A list of 500 records needed 144 B per record on the ESP32-S3,
72,000 B in total. No planner counted this. A worker had room for about 600 records only
because startup was in its figure, and the owner thread with 65,536 B had the same limit.

- `runtime/src/release.rs` releases four containers on the stack and keeps the values
  below them in a work list. It covers objects, arrays, Map, Set, iterators, generators,
  closures, captured variables and Errors. The release of a Promise was never nested,
  because the scheduler owns each one.
- The planner adds five levels of `release_container` and the largest `hand_over` to the
  reserve of every thread (`releasePathBytes`, 800 B, or 880 B with generators). It
  stops if the runtime has no such frame, and a test compares its number of levels with
  that of the runtime.
- On the desktop the lists of 900 and 1,000 containers in `tests/long-lists.test.mjs`
  overflowed a stack of 320 KB. They now run with 64 KB in the interpreter. The test uses
  128 KB for the interpreter and for native code.
- Bytes per thread before and after, with a runtime of this version and without
  generators: a worker that builds a list 40,192 and 40,960, recursive direct calls 47,104
  and 47,872, the Thread example 104,704 and 105,472, `tests/threads-aot.test.mjs`
  107,008 and 108,032.
- The machine code of the runtime grows by 2.8 KB. Native desktop loops that only create
  and drop small records take up to 5 % longer (four runs), and loops with closures 4 to
  13 %. Long lists and arrays of texts take the same time. The board was not measured.

**Open.** Functions that only the host calls, such as UI events, still count as callbacks
of a worker. The planner matches the frames of the runtime by a part of their name, so
the chain of a callback also contains iterators that have `perform` in their type. No
firmware image was built and no board was measured.

### Limits of expanded calls and results of threads (2026-12-28)

- Calls that run in place could make a function longer than the package allows
  (65,536 instructions). The compiler now stops before that. A function that is still too
  long, or that needs too many registers, compiles again with calls, once for the whole
  program and not step by step. The rule for registers counts each type on its own.
- `fuseStringJoins` and the pass that drops the checks of expanded arguments removed a
  conversion or check that gave a value its type in another function. The program then
  stopped at the load. Both passes now keep it (`sharedTypes` in `compiler/string-joins.mjs`).
- The check of what a thread captures did not look through `import * as name`, at the
  defaults of parameters, at the constructor of a class behind such a name or at the body of
  a function with overloads. It now refuses mutable module variables there as well.
- A number exactly between two shortest texts takes the even last digit, as in Node.
  A comparison of 3,743,568 `f64` values with Node and of 2,304,432 `f32` values with an
  exact reference found no difference.
- A recursive call may come before a captured variable of the same function. The call has
  variables of its own.
- `await Thread.spawn(() => size(1) + size(2)).join()` stopped the program. The thread
  delivered an `f64`, because TypeScript shows `number`, and the reader expected the `i32` of
  the sum. The thread now delivers the `i32`, as with a written result type. A list, a
  variable or a choice can hold such threads with different number types. Then the check runs
  a second time and they deliver an `f64` (`exactThreads`). A 64-bit integer never does.
- `list.map(() => Thread.spawn(...).join())` was an error for a text or a number type such
  as `i32`.

### Calls of function values (2026-12-28)

**Fields of the class.** A class lost its direct fields if the field and the parameter
of the constructor both wrote out the same function or record type, because TypeScript
makes one type object for each place. `constructorPlans` in `compiler/class-layouts.mjs`
now asks whether the one type fits the other. A called field such as `this.onChange(v)` is
read directly as well (`isCallee` in `compiler/typed-heap.mjs`) if the flow of the
containers proves the record. The call still gets the record as `this`.

**The call.** Fixed code entered a function value through a child Machine with a frame
of its own. It now opens a frame in the arena of the caller and enters the native body
directly ([rules](../spec/aot-abi-v10.md#calls-of-function-values)). A table in flash
holds the shape and the body of each function that a `CLOSURE` names. The function only
borrows an argument that it does not write, so the count of an object or text stays as it
is. Its captured variables always get owners of their own, because the function value can
be released during the call. The call keeps the general way for async functions,
generators, rest parameters, scalar kernels, explicit budgets and every limit. The
runtime decides that before it changes anything, so each error keeps its position. The
interpreter, budgeted code and callbacks of the scheduler are unchanged.

**The variable of a loop.** `for (const x of list)` read each element into a register and
copied it into `x`. A constant that no function captures is now the register of the step
(`enumerate` in `compiler/control-flow.mjs`). This also holds for texts, Map, Set,
`entries()` and the names of a `[key, value]` pair. A `let` variable keeps the copy.

On a loaded PC, one call took this time in release code. No board has measured it yet:

| Call from a loop | Before | Now |
|---|---:|---:|
| two functions of a list, no result | 1.1 µs | 0.6 µs |
| the same with an object as result | 1.1 µs | 0.7 µs |
| the same with a text as result | 1.6 µs | 1.2 µs |
| functions with three captured variables | 1.5 µs | 1.0 µs |
| `button.press(v)`, which calls `this.onChange(v)` | 2.0 µs | 0.8 µs |

**Size.** Each function that a `CLOSURE` names now has a body and an exported function
for the general way. The native code of three examples grew by 2.6 to 4.6 percent, and the
table takes 16 bytes for each of these functions on the ESP32-S3. A program without
function values stays as it was.

**Checks.** Node, the interpreter and native code agree on 83 written programs, 580
random programs (88 of them in native code) and the limits of depth and text storage
(`tests/closure-calls-aot.test.mjs`, `tests/called-fields.test.mjs`,
`tests/loop-variables.test.mjs`). The first of these tests and 26 of the programs also ran
with a debug-assertion runtime. Rust tests compare the general and the native call, the
owner counts of lent arguments and each reason to decline
(`runtime/src/closure_calls_tests.rs`), also under AddressSanitizer. `verify-firmware`
compares the table with the bodies and the registration, and the stack planner counts
the new helpers.

**Limits.** A function with a written `this` parameter keeps the slow read of its field.
No firmware image was built with this change.

### Methods of several classes (2026-12-28)

- A method, getter or setter of a receiver in a parameter, field, list, collection or
  `this` is a direct call for each class that can arrive there (`compiler/class-sets.mjs`).
  The methods can use captured variables and leave out optional parameters, and `x?.run()`
  works as well. A receiver in a local needs no copy. A function or program without room
  for these calls keeps the general ones.
- A program did not compile if a class had a setter with a captured variable that nothing used.
- A caught error in a field or list of an interface type stopped the program, and so did a
  class value beside an instance. Neither of them has direct fields now.
- A constructor that uses an accessor of its class is an error if a subclass overrides that
  accessor and reads one of its own fields there (`compiler/constructor-overrides.mjs`).
  Before, the program read a field that had no value.

### Direct reads in patterns, optional chains and assertions (2026-12-29)

`o.x` read a direct field, but other ways to write the same read did not.

- `const { q, r } = row`, a loop, parameter or callback with such a pattern and
  `({ q, r } = row)` read the direct fields of records and class instances. The test for a
  missing record goes only if every value of that place is a record. Before, one assignment
  pattern took the layout from all records that it could meet. So did a swap such as
  `[list[i], list[j]] = [list[j], list[i]]`, which now follows each value to its place.
- Each step of `a.next?.v`, `this.n?.v`, `list[0].next?.v` and `a.next?.f()` is a direct read,
  and so is the read before `!` in `this.next!.v`. Only the proof over all values of the
  program does this. The proofs for single variables still refuse a chain.
- `list[i]!` has no check of its own if the read already stops for a missing element. So a
  loop over numbers keeps its window, and `list[i]!.v` opens the record together with the
  element. `map.get(k)!`, a nullable field, a list with `undefined` and an element that got
  into the list before its variable had a value keep the check.
- The `m` of `({ m }) => m / 2` in a script is an `f64`, although a typed module stores the
  `1 | 5` of its record as an `i32`. The slot now converts the number once, like `r.m`. Before,
  a new record, a list or a result took the `i32`, and the program stopped with
  `typed violation`.
- `({ w } = row)` gives undefined for a missing optional number `w?: i32`. Before, the program
  stopped there with `typed violation`.
- A class with static members or a text can have the type of a record. A pattern reads it by
  name, like `row.size`.

A pattern with a rest element or a computed key and a pattern that stores into a field or
into an element of a list still make the reads general.

### Lists, views and fields in loops (2026-12-28)

A loop with a call, a captured variable or a typed array in an object often lost its
direct reads.

- A typed array opens its window together with the read of the field or element that holds
  it, with one call instead of three.
- A repeated load of a captured variable, field or element is skipped while nothing can have
  changed its place ([rules](../spec/aot-abi-v10.md#repeated-loads)). At most 8 of these
  loads get a register of their own (`compiler/held-loads.mjs`).
- Numbers of 8 and 16 bits, scalar fields and results of direct calls are native indexes.
- The native compiler knows for each function which lists, objects, variables and fields it
  leaves alone ([rules](../spec/aot-abi-v10.md#effects-of-direct-calls)). Such a call closes
  no window. A push or a call of an unknown function still closes them.

`this.seen[n & 15] = n` in a loop has no slow operation left. A generated program of 80 KB
needs the same time in the native compiler as before.

### Records that the program lists, mixes or stores (2026-12-29)

One use anywhere in a program made every access to the records of the same place general.
Points 5, 7 and 9 of [the list](design/compiler-first.md) remove the common cases. The
numbers below count instructions and package bytes of small programs. No board has
measured them.

- **Listed keys.** `JSON.stringify`, `Object.keys`, `Object.hasOwn`, `for...in` and
  `'x' in o` only read their object, and `console.log` prints `[object Object]`. The flow of
  the containers marks such a place as `visible` and leaves it closed. The records keep the
  order of their keys and all fields of a class.
- **Literals that differ.** `{ last: null }` beside `{ last: 5 }`, another order of the
  properties and up to four missing optional fields share one layout
  (`compiler/literal-records.mjs`). If the program lists the keys, each record keeps its own
  ones. A loop with 5 reads, 1 write and 3 checks of such a field has no general operation
  left (1,358 to 1,231 bytes). An empty literal lacks every field. A function with
  `(o: Options = {})` and three optional fields goes from 12 general reads and 1 write to
  none (2,327 to 1,995 bytes).
- **Other values behind the type of a record.** A class with static members fits
  `interface Shape { size: i32 }`, and a text fits an `interface Empty {}`. A direct read of
  such a value stopped the program. An access whose type fits a class object, a tuple or a
  text of the same place now stays general.
- **Optional chains.** `find(id)?.pin` gives undefined for a record without the optional
  `pin`, as it does for a missing record.
- **Map and Set.** Records keep their direct fields as values and as keys. A loop over a
  `Map` with 7 reads and 1 write has none left (1,986 to 1,796 bytes).
- **Tuples and cursors.** Each slot of a tuple is a member of its own. `new Map(pairs)`,
  `map.entries()` in a loop and `[...map.values()]` hand on their records. A cursor in a
  variable still opens them, and so does a tuple that is also a list, as in
  `const l: i32[] = pair`.
- **Dictionaries.** A computed key joins all members of its object, because it can name each
  of them. The table still finds a member by name. Its records are direct.
- **Promises.** `then`, `catch`, `finally`, `Promise.resolve`, `all`, `race`, `any` and the
  function of `new Promise` hand on a record like `await` does.

These uses still open the records: a spread or `Object.assign` of a record, the result of
`JSON.parse`, `Promise.allSettled`, a `Promise.all` of numbers and an object that a text
join converts.

### Corrections of the combined version (2026-12-29)

Fourteen lines of work were merged. A review with about 1,000 programs and the full test run
then found these points:

- A run of record stores released an element load of the same loop but left its flag set. The
  native code could then read the record that a store had replaced. Only this version had the
  fault. The reset now stands behind the run as well, and a check of the native code runs in
  every comparison of the test suite.
- The result of a call in a `try` block passed one more copy than outside of it. Now the
  operation writes the variable directly (`LEAVES` in `compiler/aimed-results.mjs`).
- `for (const x of bytes)` over a typed array used an iterator with two calls for each
  element. It now reads by index like a loop with a counter. The loop still sees a later
  store into the array, and it keeps the array if the variable gets another one.
- One generator anywhere in a program changed every loop, spread, list pattern and
  `new Map(list)` to the general iterator. The compiler refuses each way to give a list
  another iterator, so these forms now stay direct. In two test programs the general
  operations fell from 51 to 3 and from 132 to 8.
- A copied receiver kept a loop from its block operation (`uvm_aot_packed_mix`). The copy now
  stays beside its use.
- `x.length` gets the number conversion of a list only if the type of `x` has no other
  member. A match result behind a record type keeps the conversion.

**Checks.** The full run of 2026-12-29 at `7bcf0aa69` passed 586 of 589 parts at first. A
thread test and the unpacking test of the USB DFU source failed on the loaded PC and passed
alone. `numeric-editor` passes in the main checkout, the only place where it works. All
tests of `cargo test --workspace --release` passed.

**First board session (claude-88).** Calls take 5.5 % of the time before (`calls.ts`, geometric
mean), but some other rows got slower. The cycle simulator (`out/claude/xsim`, not in the
repository) shows the causes:

- `map-set-256` took 285 instead of 75 cycles. The runtime read the limit of the loop from the
  frame to reserve the table, and a direct call no longer writes it there. Native code now
  passes the value itself (`capacity` in `aot/src/scalar/lookup.rs`). This also works for a
  limit in a local variable. Now 65 cycles.
- `class-escaping-store` took 638 instead of 266 cycles. `release_replaced` put the release of
  a dead copy into the loop, and the native code then stored one record at a time. If the
  loop never fills the register again, the release now stands before the loop. Now 271 cycles.
- `string-equals` took 6 cycles more, because the loop loaded a text that another register
  already held. The comparison now reads that register (`held` in `compiler/scalar-copies.mjs`).
- `JSON.parse` takes about 60 cycles more (1.5 to 2 %). This is the price of the bounded
  release of nested values and stays.

**Second board session (claude-89).** The control is the version with the finished async
work (`b4c89212e` and the new benchmark `calls.ts`), the candidate `48627c3a2`. The geometric
means of the times, new to old:

| Suite | First session | Second session | Candidate/C++ (`int`) |
|---|---:|---:|---:|
| calls, 18 cases | 0.055 | 0.056 | 5.40 (97.1 before) |
| functions, 33 cases | 0.631 | 0.626 | 7.00 (11.2 before) |
| async-parity, 28 cases | 0.261 | 0.260 | |
| main, 25 cases | 0.972 | 0.918 | 0.92 |
| extended, 34 cases | 1.124 | 0.981 | 1.13 |
| async, 3 cases | 1.085 | 1.093 | |

- The repaired cases: `map-set-256` 164 cycles before the calls, 385 in the first session and
  143 now. `set-add-256` 76, 423 and 79. `class-escaping-store` 376, 729 and 362. `string-equals`
  33, 39 and 9. Its word is the same constant as the literal, so the comparison ends at the
  address now.
- 45 of the 60 fixed limits are met. `class-local-read` joined them, which completes NG6.
- Slower than before: `JSON.parse` by 2.2 to 5.1 % (110 to 180 cycles), `text-sync` by 3.9 %,
  the first `await` by 14 % (3,360 to 3,840 cycles) and 16 awaits by 12 % (300 to 338 cycles
  for each). The board simulator shows no difference for the last two. They run once after a
  pause, so their time depends on the position of the code in flash. `set-add-64` takes
  180 instead of 161 cycles and `map-keys-next-8` 1,320 instead of 1,170. Both cases run only
  a few times after a new table, and the second one had its old value in the first session.
- The four workloads use the same memory: at most 72 bytes less free internal RAM and 112
  bytes more of the main stack. Their application code grows by 1.6 to 3.6 KB (0.2 to 0.6 %).

**A build error found by the full run.** The new release in front of a loop
(`runtime/src/typed/replaced.rs`) asked for the writes of an error edge that does not exist.
A loop that replaces an object of numbers in a variable or field and calls a function without
a handler stopped the native compiler and the simulator while they read the package. No
program ran with it, and the fault was never pushed. The new test is in
`tests/reused-records-aot.test.mjs`. The IR of the measured suites did not change.

**Checks of this version.** The full run of 2026-12-29 at `645b3e5be` passed 580 of 590 parts
at first. Seven failed on the loaded PC (`clang` without memory, time limits, a 1 ms timer)
and passed alone. Two named instruction counts that are lower now, because the compiler no
longer loads the same text twice: `main` needs 98,503 instead of 98,593 instructions.
`numeric-editor` passes in the main checkout. All tests of
`cargo test --workspace --release` passed.

**Texts of a loop.** `state === 'idle'`, `c === 'x'`, `text[i]`, `charCodeAt` and `length`
copied each text into the frame and called the runtime several times. `aot/src/scalar/texts.rs`
now compares a literal with constants of its length and first bytes, reads ASCII characters
through a window on the text and keeps the character in a native local. A literal that nothing
else reads is not stored. The frame still accounts for its length, so the storage limit stops
a program at the same instruction. A variable that only gets literals is read and assigned in
its cell. `slice`, `substring`, `indexOf`, `includes`, `startsWith`, `endsWith` and `parseInt`
read the bytes of the text themselves. A `switch` over characters or over a module variable
copies no text. Text operations and `Math` functions no longer close
the windows on lists. The rules are in the [ABI](../spec/aot-abi-v10.md#texts-of-a-loop).

**JSON after the sessions.** `recycle_json` keeps the object of a finished `JSON.parse` for
the next one. It took the whole object apart, so an empty one went through the bounded release
each time. Now it takes only the properties. This should make up for the slower `JSON.parse`
above. No session has measured it yet.

**Ownership audit.** `node tools/check-ownership-asan.mjs` stopped, because the compiler now
removes the copies that D7 lends. The compiler option `keepCopies` keeps them for this tool
only. With it the tool passes again, and normal packages do not change.

### Statements in constructors (2026-12-29)

One more statement in a constructor, such as a test of an argument, a local, a loop or the
call of a private helper, took the direct fields from all instances of the class.

- The `new` now creates the object with all fields. The rest of the constructor is a function
  that gets this object, like a method (`compiler/constructor-runs.mjs`). `super()` calls the
  function of the base class.
- No code can read the first content of a field. The compiler walks through the constructor and
  its helpers in the order of the execution. A field that something can read too early, or that
  one way never sets, starts as undefined in a managed slot.
- A constructor can read its own fields, call accessors, store functions that use `this`, and
  end early with `return` or an error. This also holds for generic classes and subclasses.
- These classes keep the ordinary form: classes in a function, classes with decorators or hidden
  slots, constructors that return a value, a spread argument, and objects whose keys the program
  lists. A constructor with more than 32 parameters and captured variables keeps it as well.
- These constructors have no function object any more. 50 random programs have 126 general
  accesses instead of 1,106 and shrink from 217 to 195 KB. Their functions use a third more
  registers. In three programs at the register limit the largest function that still compiles
  is the same.
- A setter counts for each form of a store: `=`, `+=`, `??=`, `++`, a pattern and a loop
  variable. A setter that reads a field of a subclass finds undefined there, as in Node.
- `this.onTick = this.onStop = () => ...` stores one function in two fields. A call through
  either field before the constructor has set the other fields finds undefined there. So does a
  setter that gets the function of the inner store.
- A function that computes the fields of a new object does not capture the parameters of its
  constructor. Otherwise a method with such a `new` would lose its direct calls, and a class
  that creates one in its constructor would lose its direct fields.

Native times on a busy desktop, with the start of the program. "Before" is the version
without this change and the next one:

| Program | Before | Now |
| --- | ---: | ---: |
| 2,000,000 pushes into a ring buffer that tests its size | 3,353 ms | 186 ms |
| The same class without the test | 132 ms | 140 ms |
| 200,000 new points with a test in the constructor, then one read of each | 1,498 ms | 611 ms |
| Points with a text and a test | 2,524 ms | 783 ms |
| A loop in the constructor, then updates | 380 ms | 21 ms |
| A private helper that builds a text | 395 ms | 96 ms |
| A subclass and a base class with statements | 3,972 ms | 955 ms |

No board has run this version yet.

### Ordinary values in constructors (2026-12-29)

A class got direct fields only if its constructor copied parameters, numbers and new
containers. One enum member or one `i32 | null` made each field access of the class general
in the whole program.

- The plan of a construction accepts any expression that does not read the new object and
  creates no function. Examples are module constants, enum members, calls, texts,
  templates, `a ?? b`, records, seeded maps and `next++`. The `new` evaluates them in the
  order of the constructor, together with default parameters and `super()` arguments.
- A field of a type such as `i32 | null`, `boolean | undefined` or the `T` of a generic class
  has a managed slot. An optional field without a value starts there as undefined.
- A constructor can store a field twice, and a subclass can declare a field again. The effects
  of the replaced value stay.
- The package leaves out constructors that no `new` runs any more. A program with nested
  constructions shrinks from 10,590 to 6,663 bytes and one with many fields from calls from
  14,764 to 9,505.
- Each `new` gets a copy of the expressions. A class with large ones and several `new` keeps
  its constructor.
- The SDK classes for threads keep ordinary properties, because a worker gets copies of their
  objects. `ThreadResult` had direct fields before, so a worker that stopped another thread
  ended the program.

### Elements of a list without a call (2026-12-29)

`for (const item of list) if (item.on) sum += item.id` took about 320 cycles for each element.
The fields were read in place, but `uvm_aot_seq_get_open` ran each time, counted a reference and
stored it in the register.

- Native code now reads the slot of the list in place (`aot/src/scalar/borrows.rs`). The frame
  slot of the register stays empty, and a native local has the address of the element. The
  loan ends before each operation that can change a list, and before each one that reads the
  register from the frame. If something still needs the element there, the register gets its
  own reference first.
- Fields, tests for null, checks of a number and copies read the element in place. A loop
  without any other call runs in strips.
- A text has a charge in the frame, so nothing lends it. The new form copies it straight from
  the list. A `FIELD_GET` of a text does the same, because the references of a record now
  follow its scalar words at a fixed distance (`RECORD_VIEW_ROOTS`).
- `m[x][y]`, where each step reads another row, opens the window on the row in the outer list.
- The class test in front of `shape.area()` reads the element in place as well.
- Searches and other text operations, `join`, `slice` and `concat` no longer close a window on
  a list. They only read their operands.
- The first read of a list still uses `uvm_aot_seq_get_open`. So do a frozen list, a hole, a
  Buffer, a generator and a function with more than 256 registers.
- A loop that replaces a record and makes a call was refused ("verified exception edge"). The
  release of the old record stood behind an edge to a handler (`replaced.rs`).

Not taken: a text without a charge would reach the quota later than in the interpreter. A
field such as `p.next` is not borrowed, because each store into any record can replace it.

`tests/borrowed-elements-aot.test.mjs` compares more than 50 functions in Node, the interpreter and native
code. Most of them change the list, the element or the register while the element is in use.

### Calls chosen at run time (2026-12-29)

Four rows of the call benchmark were still slow: a method of three classes, a function from a
list, a deep recursion, and a record that a loop replaces. Each of them ran several runtime
helpers per turn.

- **Class tests.** Code that reads a field behind a class test expected one layout for all
  classes. No such layout exists, so every read went through the runtime. Each arm now has a
  view of its own (`Split` in `aot/src/scalar/views.rs`).
- **Known functions of a callback.** All tests of one value ask the runtime once. The general
  call gets its references only where it runs (`delayArguments` in
  `compiler/callback-targets.mjs`), so the direct calls copy nothing.
- **Functions in a list.** `steps[i](x)` took the function out of the list and gave it back
  later. The tests and the captured variables now come from the list itself
  ([rules](../spec/aot-abi-v10.md#known-functions-of-a-callback)).
- **Calls without a frame.** A function without a loop that only works on scalars and
  captured scalar variables opens no frame
  ([rules](../spec/aot-abi-v10.md#calls-without-a-frame)). The recursion of the benchmark
  calls no helper. The depth limit, a stop request and the count of instructions stay exact.
- **Replaced records.** A loop that gives a captured variable a new record in each turn keeps
  the address of the old one, if no other owner exists, and writes the fields there. Reads of
  such a record need no owner of their own
  ([rules](../spec/aot-abi-v10.md#records-of-captured-variables)).
- **Loader.** A loop that can throw and replaces the record of a variable could stop
  the loader. The plan followed an error edge that the code does not have.

The four rows took 690 to 1,490 cycles on the board. The new object code has these hot paths,
counted by hand and not measured on a device yet:

| Row | Cycles before | Instructions now | Helpers in the loop now |
| --- | ---: | ---: | --- |
| recursive | 690 | about 25 | none |
| record-kept | 1,151 | about 60 | none |
| callback-list | 878 | about 115 | `list_function`, `list_capture` for one of four functions |
| three-classes | 1,490 | about 250 | `seq_get_open`, `class_id`, `record_view` |

The object code of the call benchmark has 46,700 bytes (46,735 before) and that of the
function benchmark 63,780 (63,849 before).

One idea gave no gain and is not in the code: one helper that returns the class of a record
and its view together. The class of an ordinary object lies in its prototype and the layout
in the object, so the helper saves about 20 of 290 instructions.

### Captured variables of direct calls (2026-12-28)

A direct call of a function, method or accessor passes the captured variables of its
callee as leading arguments. The caller therefore captures them too. Several walks through
the source found these variables, and they did not agree. Programs were refused, stopped or,
in one case, printed a wrong number.

- `compiler/captured-variables.mjs` now finds the variables of all functions, classes and
  constructors together, before any code is emitted. The caller, the callee and the function
  that creates the closure ask the same table.
- A method that calls the function around it again no longer takes the variables of that
  function. In `const f = (n: i32): i32 => { let c = 0; do { c++; const o = { go() { return f(n - 1); } }; ... } }`
  the writes after the first round got lost.
- Functions, members and classes that nothing uses have no captured variables.
- A constant that is passed as a plain value (`copiedScalarCaptures`, `moduleOwner`) gets a
  cell if a method or class reads it through a direct call.
- Inside of a class its name is another variable than outside. Calls in both directions now
  use the right one.
- A call that cannot name a variable of its callee, such as one of a class in a block, uses
  the object of the function.
- The defaults of parameters and patterns belong to the function, also for `this`, for click
  handlers and for the entry function of a thread.
- The base class and the decorators of a class in a branch stopped the program with
  "uninitialized register" when the branch did not run. Every version had this fault.
- One pass finds all calls that have no room for their variables. Before, each of them
  started the compiler again. A chain of 8 classes with 20 counters each compiled seven more
  times. It now compiles once, like the programs of 16 functions that each call two methods.
  Compared with the compiler before direct calls, eight such programs take 0.8 to 1.2
  times the CPU time.
- Startup of a program with many classes keeps the variables that its classes only pass on.
  If they do not fit, these classes call each other through the object. In a chain of classes
  with four counters each, 56 compile and 62 need too many registers, as before direct calls.
- `lib.read(n)` after `import * as lib` can use the object of the function. This form also calls
  a `let` with a function, the result of another call and a function with a spread argument.
  All these calls were refused.
- `this.n` of a parameter property (`constructor(private n: i32)`) is a field and no captured
  variable. Methods that read one are called directly.
- The code of a component, and of a callback that an array method runs in place, has no slots
  of its own. A page with many buttons keeps the direct calls of its handlers.
- The startup of a large program gives up direct calls only if that saves enough registers. The
  cells of the function objects count too. In a row of 13 classes with 10 variables each, 6 of 12
  calls now use the object of their method instead of all 12.
- The entry of a thread cannot use a mutable variable of a module as `lib.count` or through
  `lib.add(1)`. The imported names `count` and `add` were refused before.

`tests/captured-calls.test.mjs` compares 87 programs in the interpreter and native code. The
expected values come from Node. In about 1,100 random programs with classes, objects, blocks,
modules, defaults and calls back into the function around them, the interpreter printed the
same as Node, except where an `i32` wraps. The compiler refuses about 50 of them as before,
and about 20 reach the limit of 32 calls.
**Classes with the same members.** TypeScript compares classes by shape and drops one
where it joins types. `[{ u: new A() }, { u: new B() }]` is a list of `{ u: A }` for it.
The direct calls of a method trusted this type and ran the method of `A` for both
records. A test drops types in the same way, for example `instanceof`, `===`, `case` and
the predicate that TypeScript infers for `filter`.
`compiler/joined-classes.mjs` now compares each part of such a join with the joined type
and records which classes, records and texts can stand behind a class. The type flow then
tells which of them can arrive at a call. Only such a call keeps the general form or
chooses between the classes by a test. All other calls stay direct. A literal in a place
with a written type hides nothing, and neither does `switch (true)`.

**Bases behind another name.** `class D extends K` with `const K = A` or a base from
`import * as shapes` counted as a class without a known base, so a call for `A` never
reached the method of `D`. `compiler/class-families.mjs` resolves these names. If a base can be
any class, no call relies on the classes below its receiver.

**Effects of hidden members.** The rule that decides what a call can store also counts
the members of values that stand behind a class. A program is refused if such a member can
change a tested value before its next read. A read directly behind its test stays valid.

**Tests of a class.** `job.result instanceof Fail` for a field of the type `Fail | Ok` was an
internal error if `Ok` is a named record or mapped type with all members of the class. For a
class without members, a scalar, function or enumeration beside it had the same effect.
These programs are valid now (`extendsClass` in `compiler/narrowing.mjs`).

### Private names as ordinary members (2026-12-28)

A loop that called `this.#add(i)` read the brand of the method, checked it, called the
method through the general path and checked another brand for each private field. The
same loop with `private add` was much faster. Now both forms compile to the same
operations, if no code can tell the difference.

- `compiler/private-names.mjs` gives the `#` members of a class a property key that no
  program can name, such as `#add@3`. The class then has direct fields and direct or
  expanded calls like any other class, also for accessors, `async` methods and static
  members. It adds no brand to a new object.
- This needs proof that nobody can list the keys of an object, that each receiver is an
  object of the class, and that no constructor of a base class runs code that uses a
  private member of a derived class. The [class guide](../classes-guide.md#classes) lists the uses that
  keep the brands. The members of the instances and the static members are decided
  separately.
- A private method or accessor with a brand is now a direct call too. The brand check
  stays in front of it, with the same error at the same place.
- Equal private names of a base and a derived class are different members in the type
  flow. Before, it took the method of the derived class for the one that the base class
  calls. The method of the base class then seemed unused, and the program stopped with
  "typed violation".

- A class with direct fields needs one register for each field at its construction, and
  each class has a type of its own. A function near the limit of 256 registers now
  shares slots between records of different layouts. If that is not enough, the
  classes with the most fields run their constructors again, and their fields are
  ordinary properties. This also helps classes with public names, which were refused.

105 random programs with up to three related classes and all kinds of private members
print the same as Node in the interpreter. 30 of them also ran as native code. Of 80
random programs with up to 45 classes near the register limit, all 65 that compiled
before still compile and print the same as Node.

**Limits.** An object that `Promise.all`, `Promise.resolve`, `.then` or a generator
hands on keeps its brands, because the container flow does not follow it there. So
does a class inside of a function and every class of a program with a script. Public
methods of a class with brands keep the general call if they read a private field.

### Stores that resize a list (2026-12-28)

- `function resize(data: i32[], key: 0 | 'length') { data[key] = 20000; }` made a list
  longer without elements, although `list.length = 20000` was an error. The proof that omits
  the cycle collector counted this store as one entry. Twelve such functions, each called
  once with the list of a cycle, passed the proof and stopped at the limit of 4 MiB.
- The rule "an array length may only shrink" now covers every form of a store
  (`checkLengthStore` in `compiler/sound.mjs`): `list['length']`, constant, enumeration and
  union keys, `++` and compound assignments, patterns, loop targets, lists behind `null`, `!`,
  a union or a type parameter, `Object.assign` and scripts. Many of these stopped the program
  before. `list.length -= 2` is new and valid. `list.length = list.length - 0.5` is an error
  now.
- Correct programs that read or decremented an element through such a key stopped with "typed
  violation", for example `data[key] + 1` and `data[key]--`. The key now selects between the
  two list operations (`mixedReference` in `compiler/sequence-at.mjs`). `x.length--` for a
  list or a record now gives the error of `x.length` instead of stopping the program.
- In `runtime/src/gc_proof.rs` an ordinary property store leaves an array without a fixed
  size (`Effect::Resize`). The same holds for a copy of all fields, a joined list, the keys of
  a `for-in` loop and the plan of a text replacement. The collector decision of the 29
  examples that were compared did not change.
- The rule did not know that the result of `match` or `exec` is an array, so
  `Object.assign(m, { length: 20000 })` made it longer without elements. Now `isList` in
  `compiler/length-keys.mjs` finds each type that extends an array.
- A read such as `list[key]` with a key of the type `0 | 'length'` has one number type now:
  the usual type of an element and an `i32`. TypeScript shows `u8 | i32` for a `u8[]` and
  `string | i32` for a `string[]`. The compiler read the element with its own type and the
  length as an `i32`, so `list[key] === 3` on a `u8[]` and a result of the type
  `string | f64` on a `string[]` stopped the program. For a `(u8 | null)[]` the comparison
  could give a wrong result. `const { [key]: v } = list` follows the same rule.
- `if (list[key] !== null)` now ends at a store that can change the list, also with such a
  key. The compiler no longer fails with an internal error for a test of a value that can be
  a number or a record of a class. Nothing can change a text, so a test of `text[key]` stays
  valid after a store into a list.
- The type of such a read counts every number that it can deliver. The default of
  `const { [key]: v = 0.5 } = list` became a 0 on an `i32[]`, and a read from a tuple
  `[i32, u32]` stopped the program. Both now take the type that holds all of them. If no type
  does, as for `[i64, u64]`, the compiler asks for a test of the key.
- `list[key] = 0` was an error for an `f64[]`, because TypeScript shows only the `i32` of the
  length for such a store. A store now compares with the elements (`mixedElement` in
  `compiler/sound.mjs`).
- A new function takes the number type that its place writes for the result (`writtenResult` in
  `compiler/numeric-expressions.mjs`). `v => v` for a `(v: string | i32) => string | f64`
  returned an `i32` and was an error. The rule covers fields, lists, dictionaries, arguments,
  places that can be `null` and async functions. The values of a new list in a call such as
  `f(...[count, 'x'])` take the types of their parameters.
- `f(...[a, b])` is the call `f(a, b)` now, also with `as const` and for `new`
  (`compiler/listed-arguments.mjs`). Many such calls were an error, for example a constructor
  with fixed parameters and `f(...[{ v: 1 }, { v: 0.5 }])` for a `T[]`. Each argument of a rest
  parameter such as `...v: [i32, f64]` takes the type of its slot. `f(3, 3)` stopped the
  program there.
- The place of a new function can be a union of two record or function types. All its
  signatures together name the result (`placeCalls` in `compiler/contextual-types.mjs`).
- `list[key]` with such a key works in a generic function for each `T[]`. The element and the
  length stay as they are, because the storage of a `T` is not known.
- Such a key also reads a constant tuple with whole numbers and fractions, such as
  `[8, 12.5, 16] as const`. The type of the read follows from the values.
- An error for a read without a common number type now names the key and the test.
- A match result fits a `{ length: i32 }`. The program could make it longer there and then
  stopped at `m[3]`. This is an error now. The length of a match result or a list behind a
  record type is stored as an `f64`, so `x.length + 1` stopped the program. Such a read
  now converts it (`acceptLength` in `compiler/numeric-expressions.mjs`).

### Constants of the source (2026-12-29)

**Enum members.** Only the members of a `const enum` were constants. A text member was a
read of a property at run time, and each enum was an object in a cell that every callback
captured. Now each member with a constant value is a constant, also through an import, a
re-export or `import * as lib`. The object remains only for another use: a computed key,
`Object.keys`, `for...in`, the enum as a value, a script or a member that is computed at
run time (`compiler/enums.mjs`). A `switch` over a text enum selects its label with one
table, and a template of members is one text. A read before the declaration has run gives
the value. For text members it stopped the program before, for numbers it did not. A
comparison of a constant expression of enum members, such as `C.A / C.B > 0.4`, uses the
integer division of the language. For a `const enum` it used the division of JavaScript.
A constant member always has the value that the program calculates. TypeScript shows a 7
for `7 / 2 * 2` where the program has a 6, and `162.5px` for `${325 / 2}px`, also through
`Default = Half`. A member such as `2 ** -1`, or an enum with only `7 / 2`, stopped the
compiler. The first is calculated at startup now, the second is a constant.

**Members in a layout.** `width: Size.Width / 2` was a binding that calculated 162 at run
time. Now it is a static 162, also through a constant, a prop, a record, an index of a state
group or together with `display.getWidth()`. The binding of a small view needed 24
instructions. The same constants and records can also stand in a text or a condition, where
some of them were refused. A layout without a member keeps the division of JavaScript. A
wrong number such as `width: Size.Huge` is a compile error now. It stopped the program at
mount before. A color can be a number in static styles too, as the types already said.

**Constants with a written type.** `const STEP: i32 = 50` was a variable that each function
received as an argument or captured in a cell. A class before such a constant did not
compile. Now it is a constant of its type at each place that already knew an untyped one:
arithmetic, conversions, comparisons, `switch` labels, shift counts, defaults, tables,
`state(START)` and the initializer of an enum member (`compiler/typed-constants.mjs`). The
constants of a function need no variable and no capture either. A parameter default that
names a constant gets the direct form of a literal. `const ON = true` and `const NONE = null`
need no variable either. A layout constant such as
`display.getWidth() - EDGE` accepts a name in place of the number, and a `u8` of 300 is 44
there as well. A callback that reads such a constant before its declaration has run gets
the value, as it does without the written type.

**Fields that start with a constant.** One field such as `step: i32 = STEP` or
`mode: Mode = Mode.Heat` made the whole class ordinary: each `new` ran the constructor, and
each method looked its fields up by name. A construction plan (`compiler/class-layouts.mjs`)
now accepts every constant (`isConstantRead`), also `on = ON`, a buffer size, a new list, `this.n = STEP`
and an argument of a planned construction. The program is the same as with the literal. A text,
boolean or null that is declared behind the first statement with an effect stays a variable
and keeps the constructor.

**Constant keys.** `POWER[Mode.Heat]`, `{ [Mode.Heat]: 80 }`, `const { [NAME]: n } = row` and
`class C { [NAME] = 3; }` made an ordinary object with a dictionary access at each use. Now
the compiler replaces such a key with its text before the first check
(`compiler/constant-keys.mjs`), so the program is the same as with `POWER.heat`. This also
accepts keys that the source check refused, for example a new number in a pushed row and
`super[Mode.Run]()`. A key keeps its form if its constant can still be without a value there.
A numeric enum gives the field `'0'`. An index such as `LIST[AT]` or `LIST[Pin.Clock]` of a
constant table is folded like `LIST[2]`. A member that the program stores with another value
than TypeScript shows keeps its written form, so `{ [E.A]: 1 }` and `row[E.A]` name one field.

**Static constants.** `Config.LIMIT` of `static readonly LIMIT: i32 = 100` read a property
of the class each time and checked its type. Now it is the constant itself, like an untyped
module constant (`compiler/static-constants.mjs`): in calculations, labels, defaults, field
initializers, other modules and derived classes. A class that only holds constants is no
longer part of the program. A read keeps the class if the program uses the class as a value,
if the code can run before the member has its value (`compiler/run-order.mjs`), or if the
initializer calls something. A worker can read static constants and enum members. Before, the
first was an error and the second stopped the program. A layout, a display configuration and
`state(Config.TITLE)` accept them as well.

**Constant conditions.** `if (DEBUG)`, `if (LEVEL > 2)`, `if (BOARD === 'es3c' && Build.REV >= 3)`
and `TLS ? a : b` with constants compile only the part that runs, also inside of functions.
Before, only a boolean constant in the same block did this. A small pump class with two static
limits needs 12 operations instead of 20 in its method, and a function with three such
conditions 3 instead of 32.

### Checks and board session of the four branches (2026-12-29)

**Merge.** `claude/more-consts`, `more-reads`, `more-plans` and `more-visible` met in the same files. The
checks after the merge found three faults that no branch had alone:

- A constructor that lists its keys early showed fields of a derived class before their time.
  Such a class keeps ordinary objects (`showsLate`).
- `({ w } = row)` and `find(id)?.pin` stopped the program for a record without the optional number.
  Both find undefined now.
- A class object, a tuple or a text behind the type of a record kept a direct read in a pattern.

**Tests.** The full run at `3ca4fca49` went through every test file. 587 of 600 parts passed. One
failure was the read of `find(id)?.pin`. Ten files named code that the compiler now removes, mostly
because a constant needs no variable. Their tests take the values from parameters or variables now.
One part met another build in the same folder, and `numeric-editor` needs the main checkout. After the
repairs the 27 test files of these topics passed at `5e541b5d6`. No Rust file changed in this milestone.
About 7,000 small programs ran against Node and the version before, and 74 in native code against
the interpreter. The remaining differences are rules of the language and programs that read a constant
before it exists.

**Board session (claude-90).** The control is the same as in session claude-89, the candidate
`5e541b5d6`. The suites hold few of the new forms, so their times barely move:

| Suite | Session claude-89 | Session claude-90 | Candidate/C++ (`int`) |
|---|---:|---:|---:|
| calls, 18 cases | 0.056 | 0.054 | 5.24 |
| functions, 33 cases | 0.626 | 0.618 | 6.91 |
| async-parity, 28 cases | 0.260 | 0.262 | |
| main, 25 cases | 0.918 | 0.916 | 0.92 |
| extended, 34 cases | 0.981 | 0.991 | 1.14 |
| async, 3 cases | 1.093 | 1.075 | |

- `record-kept` takes 770 instead of 1,152 cycles. 17 more cases are 3 to 10 % faster.
- 9 of 141 cases are more than 3 % slower, each by less than 0.12 µs. The largest are `value-await`
  (507 to 535 cycles) and `method-await` (533 to 551). `generator-for-of` takes 17 instead of 11 cycles,
  and `class-local-read` 10.8 instead of 9.4. That is above its limit of 10, so 44 of the 60 fixed
  limits are met. The cause was not examined.
- 81 of 113 cases meet the rule for C++, as before. The remaining 32 are in the
  [handover](handover.md#cases-above-the-limit).
- The four workloads use the same memory as in the session before.
- What the new forms gain is not measured on the board. On the PC 200,000 pushes into a ring buffer
  with statements in its constructor fell from 163 ms to less than 1 ms.

## Timing coverage and compiler follow-up (2026-12-21 UTC)

- See the [historical review](ng-measurement-review.md) and
  [new headless measurements](reference-board-ng.md#follow-up-measurements-after-reviewing-coverage).
  Reports list selected limits and all 60 original fixed cycle limits
  separately. They also show missing rows, estimated C comparisons,
  absolute and percentage changes and the contribution of Map/Set.
  The decision rules are unchanged.
- N1. Infer integer accumulators from unambiguous literal arrays and
  aliases. Preserve proven widths for nullable pop, shift and typed
  Map reads with a compatible default. Keep mixed writes diagnostic
  and the full result domain of parseInt.
- NG1 and NG7. Pin verified short-circuit reads on their first use
  and reset at the sole exit. Added negative control-flow tests and
  a native parity fixture that swaps buffers between passes.
  Public collection cursors check local aliases on demand and
  constrain relocation after deletion. NG2 host tests recorded 14
  physical reservations for 8,192 compact rows versus 1,027 with
  exact charged growth. This is a reservation count on the host.
  The ESP-IDF allocation profile and fragmentation checks remain open.
- NG4 and NG8. Release dead temporaries before accounting for a
  suspended dense frame. Charge surviving direct payloads including
  aliases. No scheduler ordering change.
- NG5 and NG9. Retain at most one validated immutable string body
  per owner turn, with independent accounting on each decoded result.
  Keep slow validation on misses. Recheck changing inputs separately.
- NG10. The host audit exercises both scalar page policies under
  AddressSanitizer. Policy v3 rejects stale receipts. Five verified
  loans passed shadow counting with instrumented Rust and LLVM on
  eleven starts per executable. D7 remains off in production.
- Passed strict type checking, 255 focused runtime tests, ten AOT
  loop checks and 42 combined compiler, reporting and ownership tests.
  The three native read-contract tests passed with the original
  timeout after two runs timed out during concurrent builds. The
  isolated longer-budget run also passed. The guide and reporting
  checks overlap these totals. Full suites remain for integration.
- [All measured cases](ng-com8-cases.md) include speed and default
  profiles, changing inputs and the three new numeric loops. Default
  32-byte typed JSON remains slower. Speed meets both 1 KiB NG9
  limits on repeated inputs. The final image on COM8 is the default
  headless extended control.

## ESP32-S3 reference board follow-up (2026-12-21 UTC)

- NG3, NG6 and NG10. Select scalar pages for default firmware with an
  emitted grouped write. Check all eight destinations before allocating,
  replace the bodies directly and preserve per-identity ownership. A
  first run can replace eight aliases. Default builds can switch layouts
  and do not cache freed scalar blocks. The stack calculation includes both
  first-time descriptor creation and allocation of an existing layout.
- NG4 and NG8. Split general Promise handling out of the immediate
  await path, allow small dense parent frames to reuse oversized
  arenas and restore private scalar results without rescanning strings.
  Keep rejection, cancellation, reaction ordering and pressure checks.
- NG5 and NG9. Intern the final shape once on a cold raw row of up to
  eight unique scalar keys and 2 KiB input. Keep the generated reader
  compact for short successor keys. Added a changing-payload diagnostic.
  Combine short string validation, hashing and copying into one pass.
  Keep general validation outside the generated reader’s stack frame.
- NG7. Delay scanning for extra public iterator aliases, validate
  windows before advancing, extend reserved Map rows in one operation
  and use 32-bit masks for small Set rank and lookup. Exact-width
  integer writes preserve their bits through Buffer and DataView.
- Focused verification passed. The tests covered 283 runtime cases
  with ownership auditing, five baseline page cases, 44 buffer cases,
  60 builder and stack cases, and 28 interpreter, AOT and emitter
  cases. Counts overlap. The 28-case comparison used the fast host test
  linker and preceded the integer-write change. The full host suites
  remain reserved for integration. The last focused run covered 192
  cases with the default page path and ownership auditing.
- See the [reference board measurements](reference-board-ng.md) for
  the separate profiles and open regressions. Default extended was
  4.05% lower by geometric mean of operation times, but typed parsing
  at 128 bytes and 1 KiB failed the repeated comparison. D7 remains
  disabled.

## Voice Assistant delivery and reply timing (2026-12-21 UTC)

- A live report showed 6728 ms of audio taking 10528 ms, 47 estimated
  underruns and 57 missed 64 ms hardware refills. Those counts overlap.
  The logs alone cannot identify a network, server or scheduling fault.
- The first muted ES3C28P replay used 64 synthetic 80 ms deltas, the face,
  ring, playback loop and ES8311 stream. With one packet every 80 ms it
  played continuously. With one every 125 ms (64% of real time) it logged
  56 estimated underruns and 40 missed refills. This reproduced the symptom
  without a socket. Direct Base64 writes were already in that first build.
- Buffer writes decode Base64 into the checked destination. Input copies
  avoid zeroing before overwriting. Byte searches use the validated slice.
  Long ASCII strings from buffers defer hashing until needed. Flat audio
  envelopes now accept JSON spacing and use the ring as the destination
  when contiguous. Typed control messages decode from the byte view.
- Mute goes ahead of silent uploads, which now cover 256 ms each. Startup
  measures new samples against the arrival clock. A stream below 80% can
  build a lead of up to 2.56 seconds in the existing ring with a four-second
  wait limit. A repeated empty-ring gap can re-arm this wait. See the
  [playback log guide](../../examples/voice-assistant/README.md#reading-the-playback-log).
- On the second muted replay both 80 ms schedules and both 125 ms schedules
  completed with zero estimated underruns and no missed-refill warnings.
  For spaced JSON, mean packet handling including a synthetic input copy
  fell from 23.818 to 8.654 ms on the 80 ms schedule. The 5120 ms slow case
  took 5141 ms after 3889 ms of buffering. The 6720 ms slow case took
  6744 ms after 3885 ms of buffering. This moves delay ahead of speech.
  It cannot make a sustained slow source deliver audio any sooner.
- A final regression reproduced an early start with 128 ms of quiet
  pre-roll and a 60 ms mute delay. The rate check now starts at the
  previous audio packet and counts only new PCM. The final COM46 replay
  played 6848 ms (6720 ms of synthetic speech) in 6865 ms after a 3702 ms
  lead. The on-time stream started after 248 ms. Both reported zero
  underruns and no missed refills. The test used a scheduled synthetic
  producer and muted output. It did not use Wi-Fi, call the service,
  record audio or measure acoustic quality. Display was restored and
  its controls were confirmed by the console.
- Passed 72 Rust buffer/text cases with fixed AOT and JSON Base64, 12
  Buffer API cases, 19 targeted voice, audio and Music checks and the
  Voice Assistant type-flow test. Both examples built and passed firmware
  verification for ES3C28P with public configuration templates.

## PCM streaming, voice replies and Music volume (2026-12-21 UTC)

- Added `@silicts/audio.openStream()` to the SDK, native bindings, simulator
  and firmware. The existing ESP32-S3 worker feeds DMA from a bounded 8192-byte
  queue. The selected ES8311 driver counts missed TX refills. Only stream
  builds enable the queue implementation and TX callback. The queue is
  allocated on open and released after successful close. Ordinary `open()`
  retains direct PCM writes. Recompile packages that pin the old driver.
- Voice Assistant advances only by accepted bytes, keeps quiet onsets,
  bounds startup buffering, resumes isolated gaps promptly and plays
  buffered speech across a remote close. Tap or deadline cancels playback.
  The offline partial-write fixture delivered 86,016 bytes. Its late block
  resumed after 10 ms. No live session or microphone capture was run.
- Music keeps one volume command outstanding during PCM writes, coalesces
  moves, stops hidden spectrum work and limits compressed status reads.
  Pausing PCM still resumes at the submitted byte offset and may skip
  unplayed samples. See the [audio guide](../audio-guide.md).
- COM46 used a muted, instrumented ES3C28P Music build with just the 24 s
  bundled WAV in the playlist. Test console changes to slider 39 selected
  12 levels while keeping the codec muted. From submission to completion
  the volume calls took 11.546–22.873 ms (median 18.566 ms). Playback
  drained with no missed-refill warning and Display was restored and
  checked. This excludes finger-to-event latency, actual sound quality
  and live network timing. This check preceded the short-block change
  below and used full-sized packets. Both example firmware images
  passed ES3C28P build and verification with their public configuration
  templates. Neither production image was flashed.
- An uneven stream exposed a second source of gaps. With 1000 bytes
  pending, the old 64 ms deadline could insert 1048 silent bytes
  (32.75 ms at 16 kHz) before the next packet, even while DMA still
  held earlier sound. The worker now sleeps until the next submission
  and only pads the final descriptor on drain or transition to capture.
  The 80 ms regression failed before the change. A second native fixture
  verified all 29,898 bytes across 12 uneven packets and multiple ring
  wraps, with padding only after the final sample. This fixes a reproducible
  defect without establishing the cause of every gap in a live recording.

## Integrated measurements and corrections (2026-12-21 UTC)

The [17-image comparison](native-integration-results.md#private-insertions-and-json-fields)
of `db25b0eb6` and `5ce9266bd` completed on COM46. The combined
performance check failed. The board ran the ownership control, but the
kit refused its production receipt. Leave reference-count elision off.

- `f6bffeb6c` corrects an outdated spill test. It checks that the proven
  scalar store precedes a real owner move and that an unproved physical
  slot still uses the setter. It also classifies the new insertion
  helper as NG7 guarded in host audit reports. Seven audit tests passed.
- The eight-key Map regression prompted a 32–256 entry admission range.
  Its lower bound is a heuristic. The first checked insert and all
  ordinary fallbacks remain. Test 31, 32, 256 and 257 with signed wrapping.
- Small JSON strings in short tails now use the bounded scanner before
  the previous row's weak reference. Larger inputs keep the direct
  comparison. Check non-ASCII text, escaped input, byte limits and offsets.
- ESP32 code generation now marks the extended mode check as uncommon.
  This targets the added literal loads in the linked await function.
  The same job and cancellation checks apply in either layout.
- All 174 focused Rust JSON and async checks passed. See the results
  below for the integration run and focused device recheck.

### Verification for sessions 78 to 81

The single `npm.cmd test` invocation passed strict checking and the
workspace build, then stopped on the stale spill assertion described
above. The correction was checked on an isolated copy of `5ce9266bd`
with just that test changed. The full Rust run passed 1,629 tests
and ignored four opt-in checks, a loop diagnostic and three desktop
audio endpoint tests. The corrected test file matches `f6bffeb6c`.

The remaining Node stage ran separately with LLVM required, using
two workers and the integration build. It reported 2,596 passed,
zero failed and one skipped. The skipped numeric state and click test
requires `SILICTS_MACHINE_RUNTIME`. Selecting the matching interpreter
explicitly passed all six representations in that test, including
the signed and unsigned 64-bit cases. Host release builds used a
separate target with LTO off and 16 code generation units. The MCU
profile stayed unchanged.

The subsequent checks targeted changed paths. There was no second
full run on the final commit.

- `c6e9928c7` passed 174 Rust checks and 27 LLVM integration tests
  for collections, suspension, job order and cancellation.
- `843506126` moved the full owner search off the ordinary cursor path.
  A first window at index zero no longer calls the position search.
  Empty and i32 output slots avoid a managed drop. Both paths retain
  the original alias, pressure and byte checks. The new test exercises
  an empty destination, a local alias, a second window and both initial
  and cached storage accounting. All 56 focused Rust and six native
  checks passed.
- The ownership cross-check and AddressSanitizer passed again on
  `843506126`, covering scalar pages, five loans, shadow counts and
  instrumented reads across 11 starts per executable. Only the isolated
  session 78 device trial ran on hardware. The later checks do not
  authorize a production emitter.
- `5d2f11549` combines the quote and control tests in the JSON
  scanner. XOR with two permutes controls within the same range
  and sends the quote to byte 32. The grouped comparison still
  checks backslashes and non-ASCII bytes. All 81 focused Rust tests
  passed, including every adjacent byte pair in each position, new
  borrow chains across all four positions, Unicode lengths, escape
  fallbacks and byte limits.

See [the measurements and outstanding limits](native-integration-results.md#private-insertions-and-json-fields).
Local logs are `out/ng78-{full,cargo,js,audittest}.log`,
`out/ng79-{fixes,click,asan}.log`, `out/ng80-{cursor,asan}.log` and `out/ng81-test.log`.

## Integrated native operations on dev_pending (2026-12-21 UTC)

- NG7 keeps the checked first insertion and generates a bounded run for
  private dense Map and Set rows. The host proves signed unit keys and
  wrapping linear values. The runtime verifies every owner, the reserved
  storage and the full charge before writing. Cursor admission tests the
  likely second slot before walking a whole frame. One initial fixture
  admitted only its Set. The corrected proof handles plain Map receiver
  copies as well as staged copies. See the [native ABI](../spec/aot-abi-v10.md).
- NG6 uses verified constructor operands for straight-line field reads
  across local aliases. A mutation, publication, call or new incoming
  edge ends the proof. The test ownership program dropped 12 of 16
  checked reads in generated code. The allocation, identity and charge
  still exist.
- NG10 verifies typed comparisons and binary64 setup independently for
  receiver loans. Production remains gated on the safety audit and device
  acceptance. No heap replacement or new ownership policy.
- NG4 and NG8 avoid repeated admission work for paired waits and move
  eligible suspended frames without repacking. An absent handler can
  forward a reaction directly. The jobs, their order, accounting and
  checkpoints remain. Updated the firmware thread-stack estimate.
- NG5 and NG9 share short decimal scanning, including correctly rounded
  binary32 and Xtensa binary64 conversion. Repeated plain JSON bodies
  can reuse a validated immutable allocation after exact byte, quote and
  budget checks. Both native and Rust writes invalidate that proof.
  The new v10 header flag changes the layout fingerprint. Rebuild the
  prelude, registration and runtime together. The package format is unchanged.
- NG3 selects array operations by their actual selectors. Push no longer
  requires unshift or splice. Search and reverse can omit recursive join
  unless another operation requires it. The verifier checks this dependency.
- Focused checks covered allocation, stale cursor hints, owner pressure,
  record mutations, reaction order, thread stacks, decimal conversion,
  string mutation and feature selection. Final integrated results follow
  separately. No benchmark thresholds were relaxed.

## First awaits and native continuation loads (2026-12-20 UTC)

- `1829d6689` separated lone ready owners from shared queues and
  preserved carry, saturation and timer release ordering. It also
  reduced verified scalar spills and loaded up to eight verified resume
  values directly after checking the entry and PC. The stack planner
  charges the largest live branch, including the outlined slow checks.
- Review found two legal register layouts in which a cached field
  access could leave a saved local stale. `a48c6ccea` keeps the frame
  write for live store sources, excludes native-only field reloads for
  live resume destinations and tracks native reads by later stores.
  The interpreter and fixed host executable both log `queued`, then
  `6`, for each case. Use `tests/typed-boundaries.test.mjs` to reproduce.
- Session 76b found an expensive second site. `a48c6ccea` shares the
  checkpoint, includes the no-release case in lone admission and also
  emits a verified single-slot write before a required MOVE.
- [Board evidence and remaining limits](native-integration-results.md#first-and-short-awaits).
  Production retains the ESP-IDF heap, flash placement and ordinary
  reference counting. No package or ABI version change.

## Adjacent records, PCM reads, ready waits and generated rows (2026-12-20 UTC)

- **NG6 and NG10.** The fixed compiler recognizes an ascending i32
  construction loop with an invariant destination, private field values
  and no intervening observable work. See the [native contract](../spec/aot-abi-v10.md#adjacent-scalar-stores).
  A warmed descriptor can publish eight occupied slots at once.
  Each identity has independent references. The ordinary path still
  handles first use, tails, holes, growth, pressure and checkpoint
  boundaries. The helper participates in linked-symbol and thread-stack
  checks. No change to the ESP-IDF allocator or production D7 policy.
- **NG7.** A forward branch after a checked byte-offset load may rejoin
  inside the loop. Both passes of the PCM example can use direct loads.
  This removes a known helper call. It does not establish the reason
  the previous pair differed with identical instruction sequences.
- **NG4 and NG8.** Settlements and registrations invalidate the owner's
  empty-queue proof through the shared clock. Private repeat waits can
  advance the low word on 32-bit targets. Carries, saturation, queued
  jobs, real suspension and observable reactions retain the full path.
- **NG5 and NG9.** Generated readers for complete required rows use
  constant slot indexes, a bounded match for each compact key and one
  combined key charge. The destination remains private until the row
  validates. Whitespace, alternate order, escapes, projection and
  diagnostics retain their checked paths.

### Session 75 verification

The first new code-selection assertion caught an extra i32 copy in the
loop predicate and step. The proof now handles both forms and budgets
the actual length of the final step. The benchmark and the host fixture
both select page initialization.

- 162 scheduler and async checks, 63 typed JSON checks, and 17 heap and
  quota checks passed in focused Rust runs.
- 24 record, buffer and thread-stack checks passed with the grouped
  allocation runtime. 15 more async and JSON integration checks passed.
- The ownership audit passed its instrumented heap tests and shadow
  comparison for five loans over eleven starts per executable. This
  trial does not enable production elision.
- The [ES3C28P report](native-integration-results.md#adjacent-records-and-checked-pcm-reads)
  includes both gains and regressions. The analyzer returned failure for
  performance. The isolated control finished and Display was restored.
- No new full-suite run. The previous full results belong to session 74.

## Native field and string follow-up (2026-12-20 UTC)

The [hardware report](native-integration-results.md#record-construction-and-numeric-joins)
covers all three suites, three application memory profiles and the
isolated ownership probe. Development stayed local on `dev_pending`.

- `a15acf33b` stores consecutive Set keys up to 64 without a backing vector.
- `55a33e7d4` reuses immutable field text after validation across adjacent
  JSON rows without changing charges, source lifetime or object identity.
- `a0811ce07` counts extra aliases and allows a verified array replacement
  to publish a freshly allocated scalar body without a second transfer.
- `f093acdde` folds straight-line field snapshots, refreshes the kernel
  analysis, formats bounded binary fractions and fuses numeric joins.
  Interpreter and fixed AOT instruction totals agreed for main (102459),
  extended (242644 and 259) and async (26 and 6541).
- `378aedab5`, `c69fa5778` and `4e56e0f5f` cover unary setup and the
  independent observer. The first audit failed because the observer
  did not trace unary operations during both discovery and execution.
  With those host checks corrected, the mutation, shadow-count,
  AddressSanitizer and isolated device checks passed. The performance
  gate failed. No production authorization was issued.

### Integrated test results for session 74

The single `npm.cmd test` run passed strict type checking, the workspace
build and 1,611 Rust tests. Four opt-in tests stayed ignored, comprising
a loop diagnostic and three desktop audio checks. The JavaScript run
reported 2,587 passes, four failures and one skip. The run exited with
a failure status. Host builds used a separate Cargo target, release LTO
off, 16 code generation units and required LLVM. The ESP32 speed profile
was unchanged.

`97cb1e7dc` checks the fused numeric log join and selects the matching
interpreter for the narrowed-record fixture. `b4a999df7` checks direct
integer addition and accepts an f32 next to proven text while preserving
the rejection of non-text arithmetic. The 21 numeric tests passed with
the machine runtime selected. A final focused run explicitly selected
the four failed cases and the skipped click case. All five passed.
These reruns complete JavaScript coverage for the 2,592 tests. There
was no second full suite run.

## Native layouts, ownership, strings and JSON on dev_pending (2026-12-20)

The [integrated measurements](native-integration-results.md#native-layouts-and-ownership) distinguish the version used on COM46 from any follow-up fixes. The SDK, UVM40, the target clock and the ESP-IDF allocator remain unchanged.

- **Records and calls.** `0f3f06d20` and `adca7a81e` extend compact layouts to reference-only classes, absent properties, mixed roots and eligible private-field consumers. An omitted optional member keeps its place in the enumeration order. The next constructor assignment is consumed only by the corresponding field. `6b35581ec` and `a6f276e93` prove private callback targets from their actual callers, forward captures, and specialize inherited methods and branches returning scalar values. An unreachable arm cannot supply a tag. A local's initial undefined value is disposable only if all paths overwrite it before any observation. Native calls preserve original instruction charges and fault positions.
- **Closures and ownership.** `c95307788` and `4b4d9490b` keep one or two mutable capture handles in the closure. Scheduled frames take one reference per live slot directly, including repeated references to the same cell. Suspension still transfers ownership to the scheduler. `5f438286b` and `cf227a021` extend the separately audited D7 proof across exact primitive operations. Mutation tests, an independent checker, reference counts at each read and instrumented host reads guard the new cases. The device trial is locked to the inspected package.
- **Reference cycles.** `071256a60` and `c4de8bb6d` let fixed images exclude proven leaf cells and tables inside mixed packages. Both keys and values count. A dynamic key, an unproved write or an unsafe alias retains the corresponding tracing path. The manifest must agree with a fresh proof at verification.
- **Strings and JSON.** `6b35581ec` folds stable text and joins integer and string fragments with fewer transient strings. `8b857fcbe` emits typed writes for nested record runs and reads open-record entries in insertion order. `9abb3b7aa` extends field selection to literal alternatives, known dictionary keys and discarded siblings. The decoder checks skipped values, input limits and duplicate keys before publication. It scans groups of four digits while preserving the exact numeric checks. Unsupported inputs still use the general checked path.
- **Fixed images.** `0f3f06d20` emits immutable widget callback and binding tables with the other fixed registration data. Host decoding handles additional trap codes C44 through C51. State, captured values and event queues remain owner-local.
- **Integration corrections.** `7ed7eec1e` excludes dead initializers and synthetic JavaScript catch bindings from layout planning. It also tests valid reference-only prefixes, invalid descriptors and reading mutable text from the current field before JSON decoding. `600d8cc8a` applies numeric truth conversion inside shared field methods. `cdb3fbb52` and `55d71d7cf` check revised instruction boundaries, cursor escape and await sites. The fixed and interpreted round counts agreed for main (102,527), extended (246,748 then 259) and async (26 then 6,541). Counted firmware was not re-flashed.
- **Host verification.** `466197c48` rechecks generated widget callbacks, their installation and field bindings against the verified package. All four same-size or missing-installation mutations failed as intended. Both measured UI examples passed the stricter check. `889aef55a` charges a pointer-returning scalar allocation's largest temporary call chain once. Worker stack planning still uses the actual application object stack sizes and retains the 24 KiB reserve.
- **Mutable helpers.** `04c2d003d` applies small read-modify-return methods and private helpers directly to frame slots. The closed layout proof includes the write and returned field. Arguments execute before field reads, including alias writes. Escaping objects use a checked store, and a wrapper cannot substitute a by-value copy of its receiver. Tests exercise inherited arithmetic, compound updates and `u8` wrapping on both executors. No new firmware timings are claimed for this path.
- **Integrated test fixtures.** `d31b06411` verifies string joins and the widths of eliminated moves against the actual UVM40 representation table. A pair of distinct callbacks preserves the indirect-call mutation tests. Spreads exercise the thread alias checks. A checksum keeps every field in the 64-field inheritance test observable.
- **Device follow-up.** The [Music comparison](native-integration-results.md#music-command-latency) timed the click handler, UI work, frame submission, queue inspection, first reaction and playback. The alternative console order was confined to a separate instrumented build. Both trials drained and the Display image was restored on COM46.

### Verification of the integrated branch

The initial `npm.cmd test` passed type checking and the workspace build,
then stopped on two Rust layout assumptions. The remaining steps were
run separately. The results combine the bulk runs with focused reruns.

| Check | Result |
| --- | --- |
| Rust workspace | The resumed workspace run had 1,606 passes and one failure. The corrected shared-prefix fixture passed in isolation. Four ignored tests comprise one compiler dump and three opt-in audio hardware tests. |
| JavaScript and native execution | The first five files had 18 passes. After restarting at `aot.test.mjs`, the remaining 311 files reported 2,550 passes, 21 failures and one skip. All 21 failures passed on focused reruns after corrections. The skipped UI click case passed with the machine runtime explicitly selected. |
| Follow-up | Type checking, ownership shadow counts, Rust and LLVM AddressSanitizer probes, verifier mutations, updated numeric cases and the added fixed-widget tamper test passed. |
| Board | The paired comparison failed its performance criteria. See the [measured results](native-integration-results.md#matched-firmware). Reference-count elision remains disabled in shipped firmware. |

The resumed JavaScript run required LLVM. Its separate host build used
`CARGO_PROFILE_RELEASE_LTO=off` and 16 code generation units to avoid
repeating expensive ThinLTO at every native fixture. The firmware build
profile did not change. A single uninterrupted green run with the default
host profile has not been demonstrated.

## Paired NG8 and NG4 acceptance work (2026-12-20 UTC)

- Added a linked trace with two waiting observers, an intervening
  runnable peer and a ready loop. Node, interpreter, fixed native and
  budgeted execution preserved ordering across reset.
- Recorded [all three board comparisons](native-integration-results.md#ng8-and-ng4-combined-implementation)
  and the second watchdog soak. Verified asynchronous UI handlers
  on separate Smart Hub and Widgets builds. Checked offline Music in
  both orders with a muted bundled track and automatic Display restore.
- Retained `8e28d194c`. The isolated trial `eb3539efd` improved first
  admission but worsened warm repeat and added a JSON regression flag.
  The timing thresholds are unchanged. The implementation checkpoint
  can proceed despite misses, per the user's scope for NG8 and NG4.

## Async placement and linked resource checks (2026-12-20 UTC)

- The first board profile found that all 25 sampled nested children
  borrowed a wide suffix. A proof over returns and catch edges now
  lets a private child keep a right-sized frame through its first
  suspension. A normal return that can bypass await blocks the hint.
  The scheduler still decides when to resume. Reuse of an empty
  parent allocation is bounded by capacity. Keep paired-site decoding
  out of the ordinary repeated-await probe.
- A muted Music build exposed a false rejection of compiled resource
  rows. Require the linked accessor and an independently matched flash
  metadata object when the compiler replaces the parser. The verifier
  passed both real Music inputs and the two focused fixture tests.

## Combined NG8 and NG4 implementation (2026-12-20 UTC)

- The compiler and independent register verifier agree that TRUTHY
  produces a Boolean. Native integer branches keep all bits. Ordered
  comparisons handle NaN and both signs of zero. A fixed mixed frame
  can reuse a clean predecessor's release set only with the exact PC
  and scheduler checks described in [ABI v10](../spec/aot-abi-v10.md).
- First-ready timer jobs handle the single-slot release directly. A
  clean continuation can reuse storage and collection bounds after
  releasing its timer root. Every job still observes control and due
  deadlines. No RTOS, heap or clock-policy changes.
- Private suspended children compact sparse borrowed frames in one pass.
  A waiting parent can hand back an empty arena within the existing
  2 KiB cap. Promise callbacks forward scalar results across reactions,
  including absent handlers and finally, without losing observable identity.
- Proven integer streams update uncaptured counters directly. Delegated
  ranges accept bounded expressions and immutable bounds. Private cursor
  projections retain independent value and done snapshots across awaits.
- The board kit records private frame occupancy, sharing and first versus
  later park cycles only with profiling. The optional async-native image
  measures an offline local interface query. The Widgets test overlays
  an async callback in memory and checks tab changes and reset.
- Focused Rust checks passed on the development host (46 AOT, 228
  default runtime and 231 with threading and profiling, overlapping).
  Linked parity and board comparisons are recorded separately.

## NG8 ready-call verification (2026-12-20 UTC)

The [session 64 results](native-integration-results.md#ng8-ready-calls-on-es3c28p)
compare `a159edd9a` with `aef51aaa1`, including `c12e94af0`.
The call comparison passed. The extended suite and its two cycle
limits did not. Display was restored on COM46. Session 63's two
failed calibrations remain separate. No full suite was run.

Focused checks passed 45 AOT and 226 runtime tests, plus 19 Node
async and register-proof cases. The linked selection passed all
eight other cases, including the native continuation check, NaN and
signed zero, rejection, peer order and identity. Its ninth case used
a stale debug verifier and reported a register mismatch. The same
test passed in the 19-case run after rebuilding the debug runtime.

## NG8 exact scalar continuation types (2026-12-20 UTC)

The call probe exposed a lost type fact. The register allocator could
reuse a dynamic cell slot for a loop accumulator after an integer await,
forcing checked moves every iteration. The compiler and the Rust
verifier now independently propagate the representation of a bare
number or boolean through the await. A stored Promise or conflicting
write remains dynamic. See the [UVM40 rule](../spec/package-v40.md#scalar-await-results).
The focused type checks passed 25 Node and 22 Rust cases, including
forged representations, cycles and handler writes.

## NG8 continuation measurements (2026-12-20 UTC)

Session 62 passed the control repeat and drift checks, workloads and
Display restoration. The [paired results](native-integration-results.md#ng8-continuation-timing-on-es3c28p)
miss all five cycle limits. The first timer await did not wait on the
platform in any of 25 instrumented samples. Parking the nested child
was the largest measured phase. Keep the timing work open.

## NG8 small scalar async calls (2026-12-20 UTC)

- An immediately awaited arithmetic helper can now contain up to two
  local const declarations. The caller evaluates each initializer once
  after validating the complete body. Constant returns can take zero
  arguments. The previous limits of three arithmetic operations and
  two inline sites still apply. A caller's await stays in the package.
- A shadowed name, repeated local use, argument mutation and an earlier
  reaction passed the targeted checks. The linked case matched the
  interpreter under both native modes. The fallback fixture initially
  expected four async calls. Inspection showed the later register proof
  independently selected two ordinary calls. The corrected test checks
  the two async calls, two ordinary calls and all four awaits.
- In the isolated scalar probe the compiler removes the ready function
  and its async call. Direct and bare-await controls use the same input
  sequence. This eligibility does not cover escaping Promises, real I/O
  or a function that may throw before returning.

## NG8 scalar call comparison (2026-12-20 UTC)

Added an isolated benchmark for inline arithmetic, a direct function,
a scalar await and an immediately awaited function. The four loops use
the same integer recurrence and changing seed. Each reports inclusive
microseconds per operation over 256 steps. The probe checks equal final
values and avoids timing the initial yield and logging. It is separate
from the existing async and iterator suites and their acceptance limits.

## NG8 direct async returns (2026-12-20 UTC)

- The linked handoff check caught an unnecessary condition in the
  emitter. It required a child suspension mask before using the private
  link, excluding children whose every return was synchronous. The
  caller's verified dead result, adjacent await and handler checks
  prove exclusive use. An escaping Promise keeps its normal identity.
- The linked tests now check both kinds of equality and inequality
  after a private return of NaN. They also check an earlier queued
  reaction, preservation of negative zero and widening to f64. Bit
  preservation in frame tests is distinct from application equality.
- All 45 focused AOT tests passed again. The five linked comparisons
  passed with the release emitter, including the failed handoff case
  and the new numeric check. The stepped generator check also passed
  on the current release. The updated emitter reproduced the verified
  LLVM IR of all eight candidate and restore images in session 62.

## NG8 continuation storage and native entry (2026-12-20 UTC)

- Fixed native await declines write verified scalar slots from the
  same frame base. An argument, uncertain owner or mismatched tag
  keeps the ordered runtime setters. An Xtensa assembly check found
  four direct writes at the nested extended site.
- Suspended frames with mixed word-sized scalar kinds can store native
  words and packed tag bits. This preserves holes, undefined, NaN
  payloads and signed zero. A failed allocation keeps the original
  frame. The worker stack calculation includes the new packing call.
- A private child returning a scalar synchronously now keeps the bits
  in its parent link. A peer registered inside the child runs first.
  The ordinary Promise path still handles escapes and adoption. A
  proven scalar call can use the typed entry inside this link.
- Acyclic images use the remaining owner jobs as their allocation
  window. Pure same-site repeats reuse the original capacity check
  while checking clock, pressure, deadlines and cancellation.
- Private i32 generator reductions can update a local directly. A
  whole-trip proof can group two or four updates in their original
  order. Floating bounds and steps retain their actual conversions.
- Profiling now separates initial child and timer costs. See the
  [probe descriptions](../profiling-guide.md#reading-initial-awaits).
  The previous local capture directory was absent. The board kit can
  take a fresh reference with the reference command. It requires the
  same verified images, identity, lock, repeatability and Display
  restoration as a normal run. It writes reference.json only. The
  subsequent run still requires a separate drift comparison and A/A.
- Focused checks included 224 runtime tests, 45 AOT tests, 51 Node
  tests and paired interpreter/native generator and spill fixtures.
  Performance qualification requires the actual target measurements.

## NG8 verification and open limits (2026-12-19)

[Sessions 58 through 61](native-integration-results.md#ng8-private-handoffs-on-es3c28p)
cover private handoff, queue selection, frame storage and the rollback
of a slower experiment. All five cycle limits remain unmet. The board
kit verified Display restoration on COM46. The first implementation
passed 320 focused checks. After the rollback and queue change, 212
runtime tests with profiling and threading, 43 AOT tests, 18 worker
stack checks and 11 linked checks passed, including instruction
counts and Node, interpreter and LLVM ordering. Six checks passed
for the diagnostic tools. These runs overlap. Full suites remain
reserved for the end of NG10.

## NG8 diagnostic coverage (2026-12-19)

The board kit can capture the existing async counters for the nested
iterator in extended and the first, short and sustained async streams.
Each diagnostic has its own instrumented image. Keep diagnostic cycle
totals separate from uninstrumented timing and use the isolated handoff
probe exclusively for its selection percentage.

## NG8 private waiter selection (2026-12-19)

Remove the separate owned-frame transfer after session 59 showed a
slower nested iterator and a larger worst-case fallback stack. Keep
the wide-frame tests and the one-time stack estimate. A single ready
child and a parked parent now skip building the queue cursor in either
order, only when no other job can compete. Keep the private Promise
charge at the exact slot limit without reading its phase on every step.

## NG8 direct transfer of owned suspension frames (2026-12-19)

Session 58 found that the extended nested iterator spent an extra
3.375 microseconds per item on the new build. A private child and
its parent can now move owned register files directly into the
scheduler when the live storage bound, scalar payload and sole pending
owner are all known. Borrowed frames, managed child payloads, peer
jobs, adoption and pressure retain ordinary suspension handling.
A test counts actual transfers for narrow and wide frames and checks
scalar and managed results and rejection. Worker stack planning
charges the larger live await helper chain once.

## NG8 private async handoff and ordered resumptions (2026-12-19)

The fixed emitter recognizes a direct call followed by the only use
of its Promise. One eligible child may share the parent's completion
identity internally while suspended. Only a scalar success can stay
inline through settlement. The caller parks and resumes in the original
job order. Other outcomes recover a normal Promise. Count the logical
slot, retain live owners and record the handoff in profiling builds.
The [ABI notes](../spec/aot-abi-v10.md) describe the private operand.
Use matching generated code and runtime. Package bytes stay at UVM40.

- Pack sparse mixed child frames in the borrowed register suffix and
  store one surviving scalar in the task header. Reuse the verified
  byte bound across pure same-site discarded awaits on fixed targets
  without native async or threading.
- Merge consecutive resumptions, Promise reactions and adoptions in
  a 16-entry FIFO of job kinds. Check cached indices against the
  ordering oracle after compaction and private Promise materialization.
- Specialize scalar Promise callbacks with immutable captures or unused
  arguments. Fold private delegated ranges, including into an escaping
  generator, and inline eligible fresh synchronous producers in ordinary
  and async loops. Preserve observable objects and abrupt cleanup.

On Windows, 211 selected runtime checks with profiling and threading,
43 AOT unit tests and 37 worker stack, package and async checks passed.
The stack checks include the single temporary chain for opcode 55.
Full suites remain reserved for final integration.

## NG8 suspended children and iterator continuations (2026-12-18)

The [Rust async layout model](https://doc.rust-lang.org/reference/expressions/block-expr.html#async-blocks)
motivates the per-suspension state. SilicTS keeps eager execution to the
first await, the existing scheduler and the verified resume switch. On a
borrowed child frame of at most 32 registers, use the suspension mask to
save zero, one or two live scalars in the queued task. One value can use
all 64 bits. Two must each fit a word. A rejected wait preserves any old
destination needed by a catch. Other layouts retain their existing roots
and storage. The saved header and package format stay the same.
The [checked writeback](../spec/aot-abi-v10.md#checked-async-scalar-writeback)
uses an additional typed producer in the existing ABI.

- Typed fulfillment callbacks can consume an inline environment and
  scalar settlement directly. Each reaction still has its own job. An
  async callback keeps its inner Promise and adoption. An adapter decline
  runs the original body once with the reserved completion.
- A private conditional iterator can prove that only a cold edge needs
  the async producer. On that edge the compiler saves the private scalars
  in temporary cells and checks the writes after fulfillment. The native
  code reloads a verified scalar after the original UNBOX. Shared cells,
  observable cleanup and uncertain effects retain their ordinary behavior.
- Up to two simple yield-star wrappers over fresh signed integer ranges
  share the range loop. Public cursors and arbitrary delegates use the
  generator protocol. Preserve polls, async close and the final done turn.

Focused Rust checks passed for 199 runtime cases with threading and
profiling, and 41 compiler cases. Keep the full suites for final integration.

### NG8 follow-up on the ES3C28P (2026-12-18)

In `ed5873ac3`, use the union of possible owner slots entering each
discarded scalar await to bound the direct storage scan on success.
A high live owner, the previous destination and both halves of a wide
cleanup mask have dedicated regression checks. The native UNBOX result
must be the promised type before generated code reads the output bits.
A cell-limit test exercises multiple real suspensions with one temporary
cell available and checks the over-limit failure separately.

The final focused run passed 200 runtime tests with threading and
profiling, 42 compiler tests and 25 integration checks. The latter
included Node order comparisons, interpreter and native parity, queued
peers, timer roots, rejection, reset, cancellation and accounting.
[Hardware measurements](native-integration-results.md#ng8-on-es3c28p)
include the gains, regressions and open cycle targets. Leave the full
test suites for final integration.

## NG4 board results (2026-12-18)

See [the paired timings, regressions and remaining checks](native-integration-results.md#ng4-on-es3c28p).
The NG4 probe verifies a reset while suspended and ten minutes of progress
using independent host and device clocks. The board kit also supports
verified page switching on the narrow Smart Hub layout.

- `35ae713b5` passed 120 targeted runtime tests with profiling and
  threading, two compact-restore tests, 17 LLVM and ordering checks,
  22 board-kit tests and 14 Python capture tests. The new sparse
  normal and exceptional resume case passed separately.
- `1809c5cac` passed the 120 runtime tests again and 10 targeted
  LLVM, order and accounting checks. Both hardware sessions restored
  Display and verified its snapshot. Leave NG4 timing acceptance open.

## NG4 first-site follow-up (2026-12-18)

Session 54 showed faster short and sustained loops but a slower first
timer await. The linked general entry still reserved 384 stack bytes for
payload handling before it knew if a scalar result was discarded. Move
payload processing behind a separate call after the common preflight.
The additional executable regression checks distinct normal and catch
reloads under fixed, budgeted and interpreted execution.

## NG4 ready awaits on dev_pending (2026-12-18)

- Split verified discarded-scalar admission from general Promise extraction
  and suspension. Keep lock, pressure and job checks ahead of each commit.
  Share a bounded allocation window only across proven scalar continuations.
  On a 32-bit target advance the low words when no carry or sentinel is
  possible. The full saturating counters handle every other case.
- For two to four distinct sparse continuations, restore per-PC live slots
  when each row drops at least two loads and total table entries stay within
  150% of the union. Preserve the original spill order and ABI.
- Added the optional NG4 reset and ten-minute watchdog probe. Its session
  verifies binary state snapshots and progress on both clocks. Keep
  production in flash pending placement and application measurements.

## NG3 checkpoint on dev_pending (2026-12-18)

- Local commit `4a63004cc` includes the requested ignore and example
  edits. Moved 180 untracked historical files under the ignored local
  `out/plans-history-20261218/docs/plans/` directory with checksums
  verified. Historical links to workflows, reports and raw evidence below
  refer to those local copies. Tracked plans and open requirements remain.
- Gave the remaining Map, Set and iterator operations direct native
  entries. Preserved storage checks, frozen diagnostics and alias order.
  Reused the bounded scalar await window for live repeat results only
  at the same site with proven scalar slots.
- Removed redundant PC writes on pure cached table reads. The previous
  extended image in session 52 had a repeated PC store at 0x4206ef47
  on the private row path. The IR tests cover both the pure path and
  the slow edge before any helper can observe a position.
- Compare each typed snapshot's instruction charge and failure across
  the interpreter, fixed and budgeted execution. Added single-round
  [accounting and control probes](../profiling-guide.md#board-sessions)
  for the three suites, both control placements and fatal worker events.
  The timing images do not contain the new test command. The optional
  Widgets workload verifies all three tab selections with snapshots.

The first hardware run passed the control trials and stopped before
counted capture. The host validator rejected its own transport metadata.
Allow the verified port, identity and output paths in this mode. Retain
the restrictions on commands and the separate USB identity checks. The
regression uses the same nested request shape as the board runner.

- `62b1a5f3a` implements the paths and probes. `2ebfe51c9` checks the
  Widgets transitions. `19768c07e` corrects the capture validator.
  All 12 Python capture tests passed with the correction.
- [Session 53](native-integration-results.md#ng3-on-es3c28p) verified
  the same candidate images on COM46. All six original limits, all
  three instruction counts and 256 control trials passed. The kit
  kept two tighter misses and two first-use flags. The changing-input
  control exposed three slow paths. The [roadmap](roadmap.md#ng3-hardware-results-2026-12-18)
  tracks them alongside the remaining iteration work. Display was
  restored. Keep reference-count elision gated.
- The requested full `npm test` finished successfully at 05:53 UTC−6.
  Strict types and the workspace build passed. Across 18 Rust batches,
  1,548 tests passed and four were ignored (one diagnostic loop dump and
  three opt-in system audio checks). All 2,537 Node tests passed, with
  no failures, cancellations or skips. This includes the previous font,
  async and preview cases. Run with `UVM_REQUIRE_LLVM=1` and
  `SILICTS_MACHINE_RUNTIME` set to the absolute path of
  `target/debug/uvm-runtime.exe`. See `out/n1/full-ng3.log`.
- Date allocation retains the checked storage accounting path. Any
  wider cache needs proof that allocation and quota failures stay
  observable at the original call.

## First projection of a counted cursor

The [two-suite check](native-integration-results.md#focused-follow-up-on-3ecdda04d)
met the 256-key target. Eight keys still cost an extra microsecond
per key. The new emitter asks for the whole span at the first read,
combining the scalar and range checks. It passes both frame slots to
the runtime. A refusal still executes the original first read. Empty
loops and single reads keep their original behavior.

The profiling and scalar-block runtime build passed 52 focused tests.
Three host LLVM tests passed, including the eight-key case, aliasing,
deletion, partial consumption and exhaustion. The [ES3C28P check](native-integration-results.md#first-cursor-projection-on-3ad9b0f91)
measured 6.125 µs per key for eight keys and 0.297 µs for 256.
The extended image grew by 400 bytes relative to session 47.

## Follow-up to the 225600929 device run

These runtime changes came **after** the pinned board measurements.

- NG4 and NG8 can reuse the first repeat in a private child when the
  suspended parent owns both registered completions and is blocked on
  that child. The real first suspension still queues. A peer, an adoption,
  a reaction or a saturated clock prevents reuse. The tests cover an
  intervening deadline, a pending child, settlement and a dead promise.
  The compiler reuses the verified owner mask on new discard sites,
  keeping the real operand and full cleanup on the spill edge. The
  Xtensa IR for the async suite targets slot 2 at PC 27 and slot 77
  at PC 69 on immediate admission.
  Profiling builds now reacquire the scheduler after cleaning the
  register mask, fixing a mutable borrow error.
- NG7 keeps loops shorter than 24 trips on the checked per-item path.
  Larger loops count the live source slot once before checking other aliases.
  A copied cursor can stop the scan at its earlier owner. An alias
  outside the frame still prevents borrowing, in either slot order.
- NG3 and NG10 reject the quiet GC path immediately on a counter
  overflow. This preserves the saturating comparison and pressure
  checks. Tests compare both formulas across the 32- and 64-bit limits.
- With the extended Xtensa release settings, the scalar allocation
  symbol went from 815 to 783 bytes and kept its 128-byte stack frame.
  Three other assignment variants produced larger symbols and were
  discarded. The scheduler poll symbol grew by 318 bytes in the
  isolated build and the cursor helper by eight bytes. These are
  object-file deltas before adding discard masks and the short-loop
  threshold. A new pin is required for hardware timings.
- The runtime passed 165 focused tests with profiling and scalar
  block reuse. Two AOT unit checks and nine host integration checks
  passed, including timer cancellation, rejection, startup, the turn
  limit, and cursor lengths 23, 24, 32 and 33.

## Native handoff and loop reuse on dev_pending

- NG4 and NG8 carry charged owner bounds through suspension and keep a
  small parent dense behind its own private-ready child. Waiter registration,
  full suspension masks, job order and resource limits remain in force.
- NG7 keeps the first checked public cursor step and borrows compact i32
  Map or Set rows only for a closed counted loop. Aliases outside the frame,
  partial extents and early exits retain checked iteration. Shared insertion
  code keeps receiver checks and the standard ESP-IDF allocator.
- NG5 reuses verified string joins in synchronous loops until either
  input or the result changes. Self-appends still run every time.
- Focused checks passed for 170 async and storage tests, 18 AOT unit tests,
  23 async and collection integration checks, and four string and quota
  checks. See [ABI v10](../spec/aot-abi-v10.md) for the contracts.
- `87a14b45b` guards borrowed cursor spans against changes in external
  memory while a native operation, provider or worker is active. All 23
  focused cursor and provider tests passed. The earlier partial build
  was retired before flashing. The [paired board check](native-integration-results.md#public-cursors-and-nested-awaits-on-225600929)
  used `225600929`, which also contains the host ELF audit fix.
  Five of 38 requirements passed. The short Map and async results
  motivated the follow-up above.

## Follow-up on dev_pending

The [sealed board results](native-integration-results.md#table-and-continuation-measurements-on-d6622d318)
cover source commit `d6622d318`. The additional LLVM regression checks
that a live Map cursor survives widening, deletion and reinsertion when
stored values start as undefined.

* The compiler projects fields from eligible fresh literals and constructors
  while evaluating all siblings in order. Small escaping numeric records
  keep their identities and prototypes in a single mutable allocation.
* Fixed AOT passes private i32 insertion arguments as native words. Short
  hinted runs of consecutive integer keys with undefined payloads use an
  inline bitmap. Deletion keeps insertion sequences. Widening prepares
  replacement storage before changing the table. Tracing rechecks leaf
  storage on every collection, including after a table gains references.
* Immediate awaits release only possible owners within a bounded window.
  The next real suspension still clears every possibly populated dead
  slot. Cell growth invalidates both retained and suspended storage bounds.
* Ordered JSON projections validate discarded scalar tuples and disjoint
  token unions, including array items. Fixed keys and short escaped text
  use bounded reads. Unmatched inputs retain the checked decoder.
* The firmware builder selects ten collection operation groups separately.
  Verification and dispatch share the exclusions. Protocols retain implicit
  iterator creation and step operations.

Focused checks include ordered-table mutation and quotas, cycle re-entry,
ready and pending awaits, physical frame masks, JSON error and budget
parity, LLVM argument passing, and firmware feature selection. Preserve
the original performance thresholds and the earlier measured pins.
Keep D7 off, the standard allocator, and the default flash placement.

## Integration on dev_pending

### Native records and ownership

- Flatten a private class or record in any one of up to four consumer parameters. Preserve the order of argument evaluation, observe all effects and limit the generated scalar inputs. Ambiguous aliases keep ordinary construction.
- Use eight bodies per dense scalar page after warmup and native-width identity counts. Retain the slack limits, allocation charges and system heap. Reuse the owner's headroom proof below collection pressure.
- Extend the checked receiver-loan candidate to multiple scalar reads and bounded setup. Keep the production switch off pending full audit and board acceptance.
- Prove common layout origins across joins and allow outgoing storage edges into closed record graphs. Unknown references, rejected operations and possible cycles keep collection enabled.
- Focused checks cover origin and loan mutations, quota and alias behavior, compiler output and builder feature selection. Integrated measurement follows the remaining stages.

### Dense lists and collections

UVM40 lists use one native-width cell per item with stable logical quotas.
AOT windows use a separate symbol for the new stride. Extended predicates,
same-lane reductions and private cursor reductions preserve callback order.
Map and Set retain insertion order across compact growth and widening.
Focused tests cover float bits, live aliases, growth, predicates and cursor
projection. Board timing is pending.

### Native suspension and resumption

Private streams now admit successive loops with the same proven producer.
Immediate awaits distinguish a mixed frame with no roots to release from a
fully scalar frame. The first wait still spills. Generated masks coalesce
adjacent release windows, and sparse resumes can reuse bounded idle slot
capacity. Focused tests exercise owner lifetime, decline, effect order and
mask equivalence. Device latency remains to be measured.

### Strings, JSON and fixed firmware

Exact integer conversions use the native prelude when both slots qualify.
Short joins stay inline. Repeated raw JSON objects can consume scalar fields
against the previous shape. A typed projection can validate nested siblings
and homogeneous scalar arrays without keeping them. The fixed builder selects
11 string operation families independently. Host checks include Unicode case
expansion, exact counters, duplicate keys, nested budgets and linked-symbol
mutations. Physical size and performance are separate checks.

### Record publication

Direct array publication now keeps the proven private i32 subscript native.
The normal edge consumes the temporary on both replacement and checked
growth. Release masks keep the old bit at control-flow joins.

### Leaf-only property installation

Added a separate host proof for data properties, accessor descriptors and
noncapturing methods. The builder rechecks the proof label and linked
symbols. Thirteen focused Rust checks and four Node checks passed, including
real compiled positive and negative fixtures. Class prototype backreferences
still need collection. Production receiver loans remain gated.

### Receiver loan audit

The new two-read fixture initially kept its temporary alive until a later
owner transfer. The independent verifier correctly declined the loan. An
additional scalar read makes the temporary expire while the owner remains
live. The original result, grouped-read requirement, reference-count checks
and verifier rules remain intact. The isolated audit checked five field
reads across eleven starts per executable.

### Integrated corrections and native code checks

The UVM40 fixed Math path now assigns the declared result representation
for both integer selectors. A proven u32 input to `Math.clz32` lowers to
LLVM `ctlz` with a defined result of 32 on zero. The host suite exposed
an old mismatch when the direct integer formatter read a floating slot.
The isolated execution and ABI checks cover in-place writes to both operands.
Three test launchers now accept absolute Cargo target paths. Cursor tests
check the actual success and fallback branches. The ordinary buffered-reset
test allows a slow debug startup without changing urgent cancellation limits.

- NG3 removes the board policy from SFXI v6. The checked builder keeps it
  and still validates all wiring. Fixed startup only reads the selected
  connections, including externally defined touch controllers. Unused policy
  storage is now one pointer. The symbol audit rejects a linked policy reader.
- NG7 combines a signed loop exit and cached bounds test for a proven i32
  index. Cache the lower of the two bounds after successful access. On a
  miss, preserve the signed comparison, original access and re-pin after
  possible growth. Negative indices, empty inputs and declined windows
  retain the original failure behavior. The first ordered cursor projection
  can populate an empty scalar slot directly after the same lane and quota
  checks as subsequent projections.
- NG4/8 reuse GC allocation headroom on a proven scalar continuation at
  the same await site. Every iteration still consumes its own scheduler job
  and checks cancellation, capacity, pending work, storage and pressure.
  A managed write or a different continuation invalidates the window.
- NG5/9 defer the complete hash of a long JSON string until key use. Plain
  and escaped values retain byte and UTF-16 lengths and short hashes.
  The new path never shares a mutable backing between decode results.

### Integrated measurements and ownership verification

See the [ES3C28P comparison](native-integration-results.md) for the 22
verified images and 32 captures on each candidate, all timing targets,
RAM, storage, symbols and the final host retries. The scalar replacement
fixture checks both constructor effects and direct field access.

The trial now requires the same grouped read after scalar setup as the
host verifier and independent checksums for four cases in every round.
A missing read, changed owner, alternate copy, repeated log or missing
lifetime proof cannot satisfy it. The separate ASan scalar-page harness
exercises allocation, live aliases, sparse drops and reuse. Seven focused
ownership checks passed. The earlier failed board run has no authority
to enable this transformation.

### Immediate field reads and compact first insertion

For a fully erased class family with exact scalar inputs, the compiler
can read a field of a fresh copy-only instance without constructing the
receiver. It evaluates every input once in order, including unread fields.
The proof still requires class initialization and excludes stores. Twelve
boundary cases passed, including checked and native execution of both
constructor arguments.

For fresh numeric tables with key zero, create the compact row off-table
after checking quota. Keep subsequent dense rows on the compact path when
a reservation runs out. Physical reservation, allocation retry, charged
capacity, key identity and widening rules still apply. All 41 collection
cases passed in the isolated trial. Target results are separate.

### Async calls with private lexical cells

Private module functions used only by fixed-arity direct async calls can
receive their lexical cells in the existing argument prefix. The cells
retain their identity when another argument or a suspended caller writes
to them. Value uses, unsupported signatures and exports retain closures.
The generated call still creates the completion and preserves the await.

Pass an existing retained-storage upper bound through a call without rest
packing. Reuse it after a direct uncharged fulfillment. New string or
buffer payloads, adoption, rejection and real suspension force a refresh.
After Promise construction, replace any intermediate bound the executor
cached before it rejected. Focused checks on the integrated runtime passed
87 cases across async behavior, heap aliases and collections.

### Final paired comparison on dev_pending

- `a81bd5209` projects an immediately read field from a proven fresh
  class while evaluating all constructor arguments in source order.
  Compact numeric Map and Set rows can initialize directly.
- `99e3ece48` passes captures directly for private async calls whose uses
  are all proven. Promise rejection now restores storage accounting.
- The [third hardware comparison](native-integration-results.md) verified
  22 images and completed 32 captures. All four ownership cases passed
  their checksums. The performance rules still block D7. Eight-entry Set
  insertion, short awaits and the extended async iterator took longer
  than the control. The report separates the full host run from later
  repairs, targeted tests and the final board results.

## 1. Summary

The current work is in the main checkout on `dev`. The local S1a checkpoint is `afa23a52e`. The first S1b checkpoint is `e003d688b`. See [NEXT.md](NEXT.md) for the remaining steps.

| Work | State | Evidence |
|---|---|---|
| Phase 3a configuration | Optional speed profile implemented in main | [ES3C28P measurements and tradeoffs](es3c28p-typed-checks.md) |
| S2a typed fields | Proven layouts and targets | Closed scalar and mixed layouts, finite overrides, native stores and retained array construction. [Package v38](../spec/package-v38.md) |
| S2b typed JSON | Checked schema and flat object paths | [Schema decode](../collections-guide.md#typed-json-input), direct stores, bounded charges and unique storage reuse |
| S2c sequences | Native loops where verified | Numeric Map and Set access, ordered cursors, checked byte spans, balanced stack loops and string dispatch |
| S2d firmware | Selected dependencies | Verified feature selection and descriptor dispatch pruning |
| S3a–S3b | Proven references and signatures | Staged borrows, callback arena reuse and ABI2 shims. [ABI v9](../spec/aot-abi-v9.md) |
| S4–S5 | Measured native paths | [Async checkpoints, grouped records, flash tables and optional host panic symbols](#native-performance-follow-up) |
| S1c fixed code | Implemented for current UVM38 builds | [ABI v9](../spec/aot-abi-v9.md), 1,464 functions across 42 examples with zero strict duplicates. [Benchmark, timing exception and stack measurements](es3c28p-typed-checks.md#s1c-typed-native-firmware) |
| S1b checked access and class specialization | Included in the S1c checkpoint | 826 Rust tests passed, 3 ignored, 28 focused tests passed, 42 example packages verified. [Board measurements](es3c28p-typed-checks.md#checked-access-and-class-specialization) |
| S1b register representations | Committed locally at `e003d688b` | [UVM38](../spec/package-v38.md), 42 packages verified, 24 AOT tests and 60 focused tests passed, Rust 814 passed and 3 ignored |
| Home board checks | Display controls confirmed manually, offline checks passed | Live Wi-Fi, network playback and WebSocket checks pending |

### Earlier handoff snapshot (superseded by section 11)

The state below is as of about 12:10, with the test results updated at 12:50 and 12:58 (section 11 has the entries). Nothing is committed. The base commit is `448b9fda5` on branch `dev`.

| Workstream | Location | Base | Status | Patch | Tests | Board |
|---|---|---|---|---|---|---|
| Phase 1: stripped fixed image, no boot checksum passes | main checkout `E:/Software projects/Other projects/SilicTS` | HEAD `448b9fda5` | done; reviewed; 11 findings fixed | `E:/Software projects/Other projects/SilicTS/out/overnight/phase-1.patch` (27 files) | cargo 773/0/3; AOT 20/20; related node 85/85; typecheck passes. The lead reran cargo (all passed) and AOT (20/20). Full `npm test` not run. | all PASS (six builds checked on the board; see 3.8) |
| Benchmark example (`examples/benchmark`) | main checkout | — | done; part of the phase-1 board check | not in phase-1.patch; see section 4 | none | measured on the board (baseline in 3.9) |
| Phase 2: batched ticks, fast-only fixed dispatch, guard rules, HTTP server gate | main checkout, on top of phase 1 | base tree `58a09847fc286616fefad011c1ed2b5c1c142370` | implemented; reviewed; fix round in progress (agent `ae93d997e939afdf9`) | not saved yet; target `out/overnight/phase-2.patch` | fix round: cargo 792/0/3; AOT 21/21; node batch 1 67/67; node batch 2 64 tests, 52 pass, 6 fail, 6 cancelled (timeouts under load from three trees; see 5.5); batch 3 rerun one file at a time still running at 12:50 (**unverified**: no fix report yet) | deferred (COM46 absent); seven builds pass verify-firmware |
| Phase 3a, task 1: board configuration experiments | worktree `E:/Software projects/Other projects/SilicTS-p3` | base tree `58a09847…` | done; recommends "f4" | only the env-gated builder hooks in `tools/firmware.mjs` | related builder tests 34/34 | measured on the board (19 variants) |
| Phase 3a, task 2: runtime hot paths | same worktree | base tree `58a09847…` | edits in place; not reviewed; **no written report** | not saved yet; target `out/overnight/phase-3a.patch` | cargo 785/0/3 (three runs, from logs). AOT and node runs never finished. | deferred |
| Phase 3a, task 3: class and for-of compiler fixes | same worktree | base tree `58a09847…` | in progress (agent `a54b91ad9d9a027b0`) | as above | class-libraries 27/27; final interpreter node batch (20 files) 199/199 at 12:41; `test:aot` still running at 12:58, 12 subtests passed so far (**unverified**: no report yet; see 6.3) | deferred |
| Stage P: whole-program type flow and pruning | worktree `E:/Software projects/Other projects/SilicTS-s1` | base tree `58a09847…` | in progress (agent `a8c78196b14813f37`) | not saved yet; target `out/overnight/phase-s1a.patch` | related "batch A" rerun: 438 tests, 438 pass, 0 fail (55 files, language-compatibility excluded); `test:aot` ended about 12:57 with 20 tests, 16 pass, 2 fail, 2 cancelled, exit 1: the 1,200,000 ms timeout again, no assertion failure (**unverified**: no report yet; see 7.4) | none needed |
| Stage S1a: sound typing rules | same worktree | — | not started | — | — | — |

The base tree `58a09847fc286616fefad011c1ed2b5c1c142370` (recorded in `out/overnight/p3-base-tree.txt` and `out/overnight/s1-base-tree.txt`) is HEAD `448b9fda5` plus `out/overnight/phase-1.patch` plus `examples/benchmark/main.ts`. It does **not** include the benchmark npm scripts in `package.json` (see section 4).

## 2. Where things are

### Trees
- **Main checkout** `E:/Software projects/Other projects/SilicTS` (branch `dev`): phase 1, the benchmark example, phase 2, and `docs/plans/`. All uncommitted.
- **Worktree** `E:/Software projects/Other projects/SilicTS-p3` (detached at `448b9fda5`): phase 3a.
  - `.cache` is a junction to the main checkout's `.cache`.
  - `node_modules`, `target` and the music and voice-assistant `config.ts` files are copies.
- **Worktree** `E:/Software projects/Other projects/SilicTS-s1` (detached at `448b9fda5`): stages P and S1a.
  - `.cache` is a real folder, but most of its subfolders are junctions to the main checkout's `.cache`.
  - `node_modules`, `target` and three example `config.ts` files are copies.
- **Before you delete either worktree:** remove its junctions with `cmd /c rmdir <link>`, which removes only the link. Never delete recursively through a junction; that would delete the main checkout's toolchain cache.

### Getting a reviewable diff without touching the real index
Run these from Git Bash:

```sh
export GIT_OPTIONAL_LOCKS=0 GIT_INDEX_FILE=/c/path/to/a/temporary-index
git -C "<tree>" read-tree HEAD
git -C "<tree>" add -A -- . ':!out' ':!docs/plans'
git -C "<tree>" diff --cached --binary 58a09847fc286616fefad011c1ed2b5c1c142370 -- . ':!docs/plans' > <name>.patch
```

`read-tree HEAD` starts the temporary index from the commit, so tracked files that match `.gitignore` are not reported as deleted. Delete the temporary index file afterwards.

For the main checkout, `diff --cached HEAD` gives phase 1 and phase 2 together. Against the base tree you get phase 2 plus the benchmark npm scripts. The helper `out/overnight/snapshot-state.mjs` writes the same diffs about every 10 minutes to `out/overnight/live/{main,main-phase2-only,p3,s1}.patch`.

**The live patches are not phase patches.** The helper excludes only `docs/plans/status/`, so `main.patch` and `main-phase2-only.patch` also contain the rest of `docs/plans/`. Strip `docs/plans/` from a live patch before applying it to another tree. The helper also reads the Claude session folder under `C:/Users/pallo/.claude/projects/`, which a non-Claude successor will not update; its tree patches still work, but its workflow-stage sections in `status/live-status.md` then stop changing.

**Overlaps between the trees** (files changed by more than one workstream), computed from the 12:40 live patches `out/overnight/live/{main-phase2-only,p3,s1}.patch`, with `docs/plans/` left out:

| File | Changed by |
|---|---|
| `tools/firmware.mjs` | phase 2 (main) and phase 3a (scratch env hooks) |
| `AGENTS.md` | phase 1 and phase 2 (main) and P (s1) |
| `docs/firmware-size-audit.md` | phase 1 and phase 2 (main) and P (s1) |
| `compiler/async.mjs` | phase 3a (super in arrows; class environment capture) and P (skips pruned nodes) |
| `compiler/index.mjs` | phase 3a (+13/−1) and P (+11/−5) |
| `docs/classes-guide.md` | phase 3a (+3/−1) and P (+12) |

`compiler/classes.mjs` is changed only by phase 3a so far, but P's task also names it (roadmap 6.1). The trees keep changing: regenerate this table before merging, for example with `git apply --numstat` on each live patch and a comparison of the file lists.

The runtime files that phase 3a changes (`values.rs`, `collections.rs`, `gc.rs`, `gc_tests.rs`, `object_shapes.rs`) have no content change in the main checkout. Some of them show as modified in `git status` only because the stat cache is stale; see 5.8.

### Builds (all in `E:/Software projects/Other projects/SilicTS/out/`, never committed)

| Build | Directory | App image | Notes |
|---|---|---:|---|
| voice assistant before phase 1 | `out/voice-assistant-device` | 4,155,168 | packageValidation v2, networkSelection v1 |
| voice assistant, phase 1 | `out/voice-assistant-stripped` | 3,958,304 | the phase-1 reference |
| voice assistant, phase 2 task B | `out/voice-assistant-p2b` | 3,769,392 | |
| voice assistant, phase 2 task C | `out/voice-assistant-p2c` | 3,730,032 | |
| voice assistant, phase 2 fix round | `out/voice-assistant-p2` | 3,658,528 | overwrote task A's 3,827,088 B build at 11:14 |
| phase-1 examples | `out/p1/{benchmark,widgets-test,smart-hub-test,music,wifi-server,timers,music-test}` | see 3.7 | flashed and checked on the board |
| phase-2 task A benchmark | `out/p2a/benchmark` | 930,880 | |
| phase-2 task C wifi-server | `out/p2c/wifi-server` | 2,912,928 | |
| phase-2 fix-round examples | `out/p2/{benchmark,widgets-test,smart-hub-test,music,wifi-server,timers}` | see 5.7 | not flashed |
| phase-3a builds | `E:/Software projects/Other projects/SilicTS-p3/out/fw/*` | see 6.1 and 6.2 | 19 config variants, music variants, probes, `t2-after`, `t2-i32` |

**Keep the reference builds.** `npm.cmd run build:voice-assistant` writes `out/voice-assistant.uvm` and `out/voice-assistant-device`, so running it in the main checkout overwrites the pre-phase-1 reference build. Build into a new folder with the explicit `silicts build`/`silicts firmware` commands instead. Never run `npm.cmd run sim:voice-assistant` or `silicts run` on a voice-assistant package: it starts billed OpenAI calls.

## 3. Phase 1: stripped fixed firmware image (done)

**Workflow:** `strip-fixed-firmware-image` ([script](status/workflows/strip-fixed-firmware-image-wf_68655289-f26.js); reports in [status/reports/strip-fixed-firmware-image/](status/reports/strip-fixed-firmware-image/)).

**Patch:** `E:/Software projects/Other projects/SilicTS/out/overnight/phase-1.patch`, 189,501 B, 27 files. It is still uncommitted in the main checkout, underneath phase 2.

### 3.1 Purpose
The goal was to stop fixed AOT firmware from carrying and re-checking the whole `.uvm` package on the device.
- The builder derives a **stripped fixed image** (`application.fixed`, magic `SFXI`) from the verified package. The image drops instruction bytes and exception records.
- The firmware links only that image.
- Every checksum pass at boot (whole image, body, embedded payloads) moves to the builder. The ESP-IDF bootloader's SHA-256 check of the application image protects the linked bytes.

### 3.2 Files changed

| File | +/− lines | Change |
|---|---|---|
| [AGENTS.md](../../AGENTS.md) | 3/3 | Fixed-AOT, UVM26 and UVM27 paragraphs: the stripped image, `precomputed-sparse-v2`, checksum passes moved to the builder, bootloader SHA-256, the embedded-font CRC exception. |
| [aot/src/lib.rs](../../aot/src/lib.rs) | 79/25 | `emit_fixed_registration_with_registries` takes the derived image. `emit_fixed_image` writes `include_bytes!` plus compile-time asserts of the image length and its 16-byte header, the ABI and `FIXED_EXECUTION_VERSION`. The builder checks that each scalar kernel ends at RETURN. SAFETY text added. |
| [aot/src/main.rs](../../aot/src/main.rs) | 137/44 | New `--emit-fixed-image FILE`. The image is published only after all checks. `check_fixed_image` parses the derived image once with the fixed loader and compares embedded images and fonts. `whole_package_crc32` removed. |
| [aot/tests/fixed_firmware.rs](../../aot/tests/fixed_firmware.rs) | 218/29 | Tests for the emitted image, `include_bytes!`, the version asserts and GUI embedded-font offsets. |
| [docs/board-and-driver-guide.md](../../docs/board-and-driver-guide.md) | 2/2 | Describes the stripped image and the bootloader hash. |
| [docs/board-driver-validation.md](../../docs/board-driver-validation.md) | 1/1 | Same. |
| [docs/firmware-guide.md](../../docs/firmware-guide.md) | 27/15 | Fixed AOT section rewritten: stripped image, compile-time assertion, `BOOTLOADER_SKIP_VALIDATE_*` rejected, verify-firmware re-derives the image. |
| [docs/firmware-size-audit.md](../../docs/firmware-size-audit.md) | 47/1 | New section "stripped fixed AOT image (2026-12-11)" with the size table. |
| [docs/font-assets-guide.md](../../docs/font-assets-guide.md) | 1/1 | Embedded-font CRC wording. |
| [docs/spec/aot-abi-v5.md](../../docs/spec/aot-abi-v5.md) | 82/34 | New section "Fixed execution descriptor version 2" with the image layout. |
| [docs/spec/package-v26.md](../../docs/spec/package-v26.md) | 6/4 | Fixed validation boundary rewritten; the older hardware-only loader is labelled legacy. |
| [docs/spec/package-v27.md](../../docs/spec/package-v27.md) | 1/1 | `load_fixed_font` CRC rule. |
| [platforms/esp32s3/src/lib.rs](../../platforms/esp-idf/src/lib.rs) | 3/2 | Comment only. |
| [platforms/lvgl/README.md](../../platforms/lvgl/README.md) | 1/1 | Font CRC wording. |
| [runtime/src/aot.rs](../../runtime/src/aot.rs) | 28/19 | `FIXED_EXECUTION_VERSION` = 2 and `FIXED_IMAGE_MAGIC` = `SFXI`. `FixedExecution` drops its version fields. The RETURN check is skipped for fixed images. `aot_ir` uses `function.code`. |
| [runtime/src/assets.rs](../../runtime/src/assets.rs) | 34/6 | `Assets::read<const CHECKED: bool>`; `Location::Embedded { checksum: Option<u32> }`; new `fixed_image` field. |
| [runtime/src/board_policy.rs](../../runtime/src/board_policy.rs) | 1/0 | A test adds `fixed_image: false`. |
| [runtime/src/fonts.rs](../../runtime/src/fonts.rs) | 66/15 | `Fonts::read<const CHECKED>`. Embedded faces of a fixed image skip the CRC; external faces keep it. New test `fixed_image_fonts_borrow_linked_faces_without_crc_and_check_external_faces`. |
| [runtime/src/lib.rs](../../runtime/src/lib.rs) | 187/162 | `Function::instruction` and `fixed_code` removed. `Reader.fixed_image`; `skip()` replaces `fixed_bytes`. `PACKAGE_MAGICS` table (37 entries) with `LATEST_PACKAGE_VERSION = PACKAGE_MAGICS.len()`. `fixed_image()` derivation, `Package::from_bytes_with_fixed_image`, `load_fixed_font` docs. |
| [runtime/src/resources.rs](../../runtime/src/resources.rs) | 8/3 | `read_table<const CHECKED>`. |
| [runtime/src/tests.rs](../../runtime/src/tests.rs) | 0/1 | Removes `fixed_code`. |
| [runtime/src/tests_fixed_aot.rs](../../runtime/src/tests_fixed_aot.rs) | 295/62 | Parity, image layout, loader rejection, bounded parsing, shifted offsets. |
| [tests/fixed-firmware.test.mjs](../../tests/fixed-firmware.test.mjs) | 130/16 | `validateFixedImageLink` cases. |
| [tests/font-firmware.test.mjs](../../tests/font-firmware.test.mjs) | 29/4 | Exact shift assertion: 8 × instructions + 2 + 16 × handlers. |
| [tools/firmware-package-policy.mjs](../../tools/firmware-package-policy.mjs) | 100/16 | Adds `FIXED_IMAGE_MAGIC`, `FIXED_EXECUTION_VERSION`, `SKIPPED_IMAGE_VALIDATION`, `isFixedImageOf`, `validateFixedImageLink`, `validateFirmwareImageIntegrityConfig` and `validateFirmwareImageHash`. `firmwarePackageValidation(mode, bytes, image)` now writes version 3; `legacyPackageValidation` keeps the old one. `pixel_checksum` is rejected for image-integrity plans. |
| [tools/firmware.mjs](../../tools/firmware.mjs) | 10/3 | Passes `--emit-fixed-image`, validates the image-integrity configuration and hash, writes manifest `packageValidation`. |
| [tools/verify-firmware.mjs](../../tools/verify-firmware.mjs) | 21/6 | Reads `application.fixed` and re-derives it with `--emit-fixed-image` in a temporary folder. Runs `validateFixedImageLink` and reports `fixedImageBytes` and `imageIntegrity`. |

### 3.3 Package, ABI and format changes
- **New linked artifact:** `application.fixed`, described in [AOT ABI v5, "Fixed execution descriptor version 2"](../../docs/spec/aot-abi-v5.md).
  - 16-byte header:
    - bytes 0..4: magic `SFXI`;
    - bytes 4..6: source package version (1..37);
    - bytes 6..8: `FIXED_EXECUTION_VERSION` = 2;
    - bytes 8..12: body length;
    - bytes 12..16: CRC32 of the source package (used by tools only).
  - Body: no instruction bytes, no exception records.
  - No package loader accepts the image; only the unsafe fixed entry point reads it.
- **Device checks:** the device checks the image's length and header only at compile time, through asserts in the generated registration. At run time there are no checksum passes over the image, body or embedded payloads. External assets, fonts and resources keep their length and CRC checks.
- **Manifest:** `packageValidation` is now version 3, with `executionMetadata: "precomputed-sparse-v2"` and `imageIntegrity: "bootloader-sha256"`. The builder and verify-firmware reject `BOOTLOADER_SKIP_VALIDATE_*`.
- **Unchanged:** `.uvm` package versions. Desktop and simulator loaders keep every check.

### 3.4 Docs and AGENTS.md
These are listed in the table above: AGENTS.md (three paragraphs), the firmware guide, the size audit, the font guide, aot-abi-v5, package-v26, package-v27, the LVGL README, and the board-and-driver guide and validation doc.

### 3.5 Tests added
- `runtime/src/tests_fixed_aot.rs`: image parity, layout, loader rejection, bounded parsing, shifted offsets.
- `runtime/src/fonts.rs`: one font test.
- `aot/tests/fixed_firmware.rs`: image emission and asserts.
- `tests/fixed-firmware.test.mjs`: `validateFixedImageLink`.
- `tests/font-firmware.test.mjs`: the exact shift.
- A test cross-checks `PACKAGE_MAGICS` against `compiler/bytecode.mjs`.

### 3.6 Test results

| Run | Result | Source |
|---|---|---|
| `cargo test --workspace` | 773 passed, 0 failed, 3 ignored | fix report, [04-fix-review-findings.md](status/reports/strip-fixed-firmware-image/04-fix-review-findings.md) |
| `UVM_REQUIRE_LLVM=1 npm.cmd run test:aot` | 20/20 | same |
| Related node tests (fixed-firmware, font-firmware, font-policy, language-v34, filesystem-firmware, firmware-console, firmware-options, firmware-validation, source-debug, upload-firmware, register-allocation, assets) | 85/85 | same |
| `npm.cmd run typecheck` | passes | same; rerun independently by the board-check verifier |
| Lead's own rerun, 02:35 | cargo: all passed; test:aot 20/20; verify-firmware on `out/voice-assistant-stripped` exit 0 | `out/overnight-report.md` (copy: [status/overnight-report.md](status/overnight-report.md)) |
| Full `npm test` | not run | deferred to the end of the sequence of stages |

The test logs are evidence not preserved.

### 3.7 Measurements

**Voice assistant**

| Item | Before (`out/voice-assistant-device`) | Phase 1 (`out/voice-assistant-stripped`) | Change |
|---|---:|---:|---:|
| App image | 4,155,168 | 3,958,304 (94.37% of the partition; 236,000 free) | −196,864 |
| Linked package data | 216,350 (`.uvm`) | 24,596 (`.fixed`) | −191,754 |
| Static internal RAM | 167,243 / 358,144 | 167,243 / 358,144 | 0 |
| IRAM | 16,384 / 16,384 | 16,384 / 16,384 | 0 |
| DIRAM | 150,859 / 341,760 | 150,859 / 341,760 | 0 |
| External assets | 865,852 | 865,852 | 0 |

The implementer's first build was 3,959,312 B. The review fixes (removing `pixel_checksum`) brought it to 3,958,304 B.

**Phase-1 example builds** (`out/p1/`, built by the board-check workflow; all pass verify-firmware)

| Build | App image | Package | Fixed image | Static internal RAM | Built with |
|---|---:|---:|---:|---|---|
| benchmark | 955,136 | 22,135 | 2,549 | 87,403 / 358,144 | `--console usb` |
| widgets-test | 1,109,888 | 8,123 | 5,913 | 93,471 / 358,144 | `--test-mode --assets external` |
| smart-hub-test | 1,172,176 | 25,622 | 14,404 | 93,383 / 358,144 | `--test-mode --assets external` |
| music | 4,210,336 | 229,461 | 28,003 | 168,035 / 358,144 | `--assets external --public-dir examples/music/public` |
| music-test | 4,240,336 | same package | 28,003 | — | the music build with `--test-mode` |
| wifi-server | 2,995,920 | 164,884 (see note) | 17,578 | 155,011 / 358,144 | `--public-dir examples/wifi-server/public --assets external` |
| timers | 745,264 | 2,007 | 837 | 87,403 / 358,144 | `--console usb` |

**Note on the wifi-server package size:** section 7.4 gives a wifi-server package baseline of 164,912 B, measured by the stage-P agent in the SilicTS-s1 worktree. The two figures come from different trees and builds and are not comparable; re-measure both with the same command before using either as a baseline.

Every build used `node tools/silicts.mjs build <entry> --target ES3C28P … -o out/p1/<name>.uvm`, then `node tools/silicts.mjs firmware out/p1/<name>.uvm -o out/p1/<name> --console usb [--test-mode]`, then `node tools/verify-firmware.mjs out/p1/<name>`.

### 3.8 Board check (all PASS)
The board-check workflow is [board-check-phase1](status/workflows/board-check-phase1-wf_3d180ada-a83.js), with reports in [status/reports/board-check-phase1/](status/reports/board-check-phase1/). The third report is an independent re-check of the raw evidence.

| Check | Verdict | Detail |
|---|---|---|
| Six builds succeed | PASS | package and firmware exit 0 |
| verify-firmware, six builds plus music-test | PASS | native-only; build-time hardware, execution and font validation; `precomputed-sparse-v2`; `bootloader-sha256` |
| Test-mode and console-input flags | PASS | true for widgets-test, smart-hub-test and music-test; false for the rest |
| Stripped image linked, not the package | PASS | every `firmware.bin` contains the `SFXI` image and not the `.uvm` |
| benchmark | PASS | 25 rounds of 20 BENCH lines each, one boot, no fault |
| timers | PASS | full sequence; a 400 ms pause measured 403,122 µs (403,123 µs on a second boot) |
| widgets-test | PASS | snapshots identical to the Dec 9 run; after the commands: name "Hello board", experience 72, team false, loggedIn false; `click 18` gave the expected "widget is disabled" error |
| smart-hub-test | PASS | 284 widgets; page 0 → 1 → 0; charging true, battery 72, 30 min, 3600 Wh |
| music (production image) | PASS, boot only | one boot, mount log line, no warnings |
| music-test (radio) | PASS, inferred in part | Wi-Fi connected; radio streams (snapshots show Playing, LIVE, elapsed 0:03 then 0:11). About 22,347 B internal RAM free after Wi-Fi starts (largest block 21,504), the same as Dec 9. |
| wifi-server HTTP | PASS | six 200 responses and one 404; bodies byte-identical to `examples/wifi-server/public`; `/api/status` showed no reboot |
| No panic, abort or reset loop | PASS | all captures |
| Uploads | PASS | each log says `Board: ES3C28P` and "Hash of data verified" |

The verifier found four overstated claims, none of them a functional failure:
- The build warnings were more than "unused imports", but none are new compared with Dec 9.
- The desktop ratio of class allocation to `JSON.parse` is 12.0×, not "about 11×".
- "Rounds start exactly 3 s apart" cannot be checked from the capture.
- The wifi-server console silence during requests cannot be checked from the capture.

Tests were not run in that workflow. The raw captures are evidence not preserved, except the benchmark files copied to [design/phase1-baseline-evidence/](design/phase1-baseline-evidence/).

### 3.9 Board benchmark baseline (`out/p1/benchmark`)
- **Run:** 25 rounds, medians in µs/op, empty-loop cost subtracted except on its own row.
- **Raw data:** [design/phase1-baseline-evidence/bench-board.txt](design/phase1-baseline-evidence/bench-board.txt) and [bench-board-median.tsv](design/phase1-baseline-evidence/bench-board-median.tsv).

| Case | Median | Min | Max | Desktop interpreter, round 1 |
|---|---:|---:|---:|---:|
| empty-loop (raw step) | 0.686 | 0.686 | 0.686 | 0.225 |
| direct-call | 0.488 | 0.488 | 0.489 | 0.2 |
| closure-call | 135.361 | 134.58 | 140.853 | 0.506 |
| method-call | 696.512 | 685.033 | 700.523 | 1.321 |
| class-field-read | 155.311 | 147.76 | 155.755 | 0.648 |
| class-field-write | 138.106 | 137.523 | 139.923 | 0.749 |
| object-field-read | 34.449 | 32.045 | 34.516 | 0.652 |
| array-index-read | 41.077 | 41.065 | 41.085 | 0.415 |
| array-index-write | 44.54 | 44.394 | 44.549 | 0.483 |
| array-push-pop | 127.62 | 125.504 | 127.74 | 1.604 |
| array-for-of (per element) | 890.088 | 882.428 | 893.217 | 6.295 |
| string-equals | 46.246 | 46.22 | 46.296 | 0.147 |
| string-switch-6 | 120.116 | 119.979 | 120.192 | 0.589 |
| string-concat | 82.076 | 82.033 | 82.143 | 0.276 |
| map-get | 49.023 | 48.979 | 49.145 | 0.312 |
| buffer-index-read | 16.098 | 16.094 | 16.104 | 0.115 |
| buffer-readInt16LE | 23.804 | 23.802 | 23.808 | 0.209 |
| class-allocation | 6943.377 | 6814.314 | 6952.127 | 36.318 |
| json-parse | 701.314 | 697.023 | 737.523 | 3.029 |
| round-ms (ms per round, not a speed figure) | 1705.66 | 1611.854 | 1715.476 | 1271.638 |

The desktop column is round 1 of [bench-desktop.txt](design/phase1-baseline-evidence/bench-desktop.txt): the release desktop runtime interpreting `out/p1/benchmark-desktop.uvm`.

**Caveat:** there is no board run from before phase 1, so phase 1's own effect on speed is unknown.

### 3.10 Review findings and how they were resolved
Two reviews ran: safety, and consistency. They reported 11 findings in total; all were fixed.

The safety review reported findings 1–2 and the consistency review findings 3–11 ([02-review-safety.md](status/reports/strip-fixed-firmware-image/02-review-safety.md), [03-review-consistency.md](status/reports/strip-fixed-firmware-image/03-review-consistency.md)).

| # | Severity | Finding | Resolution |
|---|---|---|---|
| 1 | important | Nothing tied the linked `application.fixed` to its registration any more. | The registration embeds the image length and 16-byte header as compile-time asserts; a stale pairing fails to compile. |
| 2 | nit | AGENTS.md (UVM27) and `docs/font-assets-guide.md` still described on-device length/CRC checks for `load_fixed_font`. | Wording fixed together with finding 3. |
| 3 | important | Several docs (AGENTS.md, the font guide, the LVGL README) said the MCU always checks font CRCs. Embedded faces of a stripped image skip it. | Wording fixed: embedded faces of a stripped image skip the CRC; external faces keep it. |
| 4 | important | The `load_fixed_font` doc comment still promised CRC checks. | Doc and Safety section rewritten. |
| 5 | nit | The size audit said `pixel_checksum` stays linked. | `pixel_checksum` became const-generic and is absent from fixed builds; only `crc32_update` remains (external storage). |
| 6 | nit | aot-abi-v5 said handler counts are compared. | Wording fixed. |
| 7 | nit | package-v26 contradicted itself about the whole-file CRC. | Section rewritten; the old loader labelled legacy. |
| 8 | nit | verify-firmware's new checks were untested. | Moved into `validateFixedImageLink` with tests. |
| 9 | nit | `LATEST_PACKAGE_VERSION` was hard-coded. | Derived from `PACKAGE_MAGICS`, cross-checked against `compiler/bytecode.mjs`; the builder parses the derived image. |
| 10 | nit | rustfmt differences in the new code. | Fixed in the changed lines. |
| 11 | nit | The font test assertion was too weak. | Exact shift asserted. |

### 3.11 Known issues and limits
- `crc32_update` is still linked, because external assets, fonts and resources use it.
- The builder's check of the derived image does not compare embedded resources: `Package` has no public resource-read API. `tests_fixed_aot.rs` covers resource offsets.
- Nothing checks that `application.o` matches the registration. This gap existed before phase 1.
- There is no pre-phase-1 board benchmark, so phase 1 has no speed A/B.

### 3.12 How to revert
Phase 2 is built on phase 1 in the same working tree, so phase 1 cannot be reverted alone without first removing phase 2 (section 5.10).

With phase 2 removed, `git apply -R out/overnight/phase-1.patch` in the main checkout reverts phase 1. Then delete `examples/benchmark/` if it is no longer wanted, and the benchmark scripts in `package.json`.

Any revert discards uncommitted work. Save the patches first and get the user's approval.

## 4. Benchmark example (added by the phase-1 board check)

**Files**
- [examples/benchmark/main.ts](../../examples/benchmark/main.ts): new, 370 lines, untracked. It is included in the base tree `58a09847…`.
- [package.json](../../package.json): +4 lines, scripts `build:benchmark:package`, `build:benchmark` and `sim:benchmark`. These are **not** in the base tree or `phase-1.patch`, so they appear in every phase-2 diff against the base tree. The worktrees do not have them.

**What it does:** a microbenchmark with 19 cases plus `round-ms`.
- Each case grows its operation count until one timed run lasts at least 50,000 µs (`TARGET_MICROS`).
- Each result subtracts the empty loop's cost per step.
- Every case logs `BENCH <round> <case> <µs/op>`; on the board each line has the prefix `console.log: `.
- A round runs every 3,000 ms (`setInterval(runRound, 3000)`).

**How to use it**
- Board: `npm.cmd run build:benchmark`. This builds `out/benchmark-device` with `--console usb` and never flashes.
- Desktop, headless: `npm.cmd run sim:benchmark`.
- Take medians over at least 25 rounds.

## 5. Phase 2: native quick wins (fix round in progress)

**Workflow:** `phase2-native-quick-wins` ([script](status/workflows/phase2-native-quick-wins-wf_d687caeb-ee9.js); reports in [status/reports/phase2-native-quick-wins/](status/reports/phase2-native-quick-wins/)).
- Current run: `wftg83mjv`. It was restarted at 11:00 with board work deferred.
- Location: main checkout, on top of phase 1.
- Diff against the base tree `58a09847…`: 51 files, excluding `docs/plans/`. That count includes `package.json` (section 4).

### 5.1 Purpose
Stage S0.1–S0.3 of the typed-lowering design:
- **Task A:** remove per-instruction runtime calls from fast native code, and make fixed firmware fast-only.
- **Task B:** stop fast code falling back to strict code on guards that can never pass.
- **Task C:** link the ESP-IDF HTTP server only when the application uses it.

**Postponed** (flash-only wins that typed lowering makes obsolete): resume-switch trimming and single-copy run-once functions.

### 5.2 Task A: batched ticks and fast-only fixed dispatch
- **Agent:** `a3f773a300ae01295`.
- **Report:** [01-impl-ticks-and-dispatch.md](status/reports/phase2-native-quick-wins/01-impl-ticks-and-dispatch.md).

**Design**
- Unlimited-budget (fast) native code never calls `uvm_aot_tick`.
- Before every effectful helper, it stores its position in the invocation's `#[repr(C)]` position record `{function, pc}`, returned by `uvm_aot_enter`. The fix round later made this a PC-only store (5.5).
- It defers instruction charges in a native counter of at most 256. The counter is settled by `uvm_aot_checkpoint` at compiler-placed check sites (every loop, and at most 256 instructions apart on every path), by `uvm_aot_return_counted`, or by `uvm_aot_account` on every other exit and before a strict continuation. As a result, `metrics.instructions` still matches the interpreter.
- It observes thread failure, cancellation and watchdog expiry at function entry and at checkpoints.

**Fixed firmware is fast-only**
- `emit_fixed_llvm` exports each fast body directly, with no `uvm_aot_fast_enabled` dispatch.
- It emits an internal strict copy only where fast code can continue in one.
- The registration declares `CompiledProgram::fast_only()`. Mounting with a nonzero instruction budget is rejected, and workers inherit the budget.
- The manifest records `nativeDispatch: "fast-only"`. verify-firmware checks it (`validateFirmwareNativeDispatch`).

**Bug fixed on the way:** an unsigned reload branched to `guard_fallback`.

**Results**

| Measure | Before | After |
|---|---:|---:|
| Voice-assistant app image | 3,958,304 | 3,827,088 (91.24%) |
| `uvm_aot_tick` calls in voice-assistant fast code | 17,404 | 0 |
| Voice-assistant fast-code `uvm_aot_checkpoint` calls | 5,768 | 137 |
| Voice-assistant strict copies | 225 | 167 |
| Benchmark app image | 955,136 | 930,880 |
| Static internal RAM | 167,243 | 167,243 |

**Tests:** cargo 777 passed / 0 failed / 3 ignored; test:aot 20/20; node 36/36 + 25/25 + 35/35.

### 5.3 Task B: guard rules
- **Agent:** `ab0560ae5e20b9e35`.
- **Report:** [02-impl-guard-rules.md](status/reports/phase2-native-quick-wins/02-impl-guard-rules.md).

**Design**
- New [aot/src/values.rs](../../aot/src/values.rs) (515 lines) computes per-value use requirements:
  - `never_number`, a greatest fixpoint: non-number constants, comparison and NOT results, text results and concatenations never hold a Number;
  - speculated numbers;
  - requirements per value, with liveness, so a reused register never passes one value's requirement to another.
- A value that never holds a Number imposes no Number requirement on the other operand of ADD/EQ/LT/LE.
- ADD and EQ require Number only when an operand is speculated or required to be a Number.
- A recognised default-parameter prologue with a scalar literal guards its parameter as that kind or `undefined`, using the new helper `uvm_aot_is_undefined`, and applies the literal natively.
- `compiler/registers.mjs` gains `defaultTests`, kept in step with `values.rs`.
- **Deviation from the task:** LT/LE still require Number on both operands unless one never holds a Number. The reason given: the VM orders only numbers, primitives and BigInts, so this guard cannot always fail.

**Results** (voice assistant, p2 → p2b)

| Measure | Before | After |
|---|---:|---:|
| Functions whose fast code always falls back at entry | 27 (the lead's baseline said 24) | 0 |
| Functions with an always-failing read guard partway | 25 | 1 |
| Strict copies | 167 | 142 |
| Read guards | 329 | 248 |
| App image | 3,827,088 | 3,769,392 |

**Tests:** cargo 789/0/3 (18 suites); test:aot 21/21; node 80/80; aot crate unit tests 47.

**Side effect:** the agent ran `cargo fmt -p uvm-aot -p uvm-runtime` once by mistake.
- It restored 29 files byte-identically.
- rustfmt-only hunks remain in `runtime/src/lib.rs`, `execution.rs`, `aot.rs`, `threading.rs`, `tests.rs`, `assets.rs` and `resources.rs`. They are harmless but enlarge the diff.

### 5.4 Task C: HTTP server gate
- **Agent:** `a46e575f99f3091ff`.
- **Report:** [03-impl-http-gate.md](status/reports/phase2-native-quick-wins/03-impl-http-gate.md).

**What changed**
- `platforms/esp32s3/main/uvm_network.c` and `uvm_network_transports.h` compile the server only under `UVM_WITH_HTTP_SERVER`. The HTTPS listener dispatch moved to `step()`.
- Server limits moved to two new overlays, `sdkconfig.http-server.defaults` and `sdkconfig.https-server.defaults`.
- The server is selected only by linked HTTP server operations, WebSocket upgrades or `silicts.tls.httpListen`.
- The manifest records `networkSelection` version 2: `{version: 2, tcp, httpServer}`.
- verify-firmware requires `httpd_start` only for version-1 manifests or `httpServer: true`. Firmware without the server must define no `httpd_*` symbol, unless a project native library is linked.

**Results**

| Measure | Before (p2b) | After (p2c) |
|---|---:|---:|
| Voice-assistant app image | 3,769,392 | 3,730,032 (−39,360) |
| Voice-assistant static internal RAM | 167,243 | 165,395 (−1,848) |
| `httpd_*` / `http_parser*` symbols | 63 / 6 | 0 / 0 |
| wifi-server app image (`out/p2c/wifi-server`) | 2,995,920 (p1) | 2,912,928; still links the server, as it should |

**Tests:** cargo 789/0/3; test:aot 21/21; node 33/33 + 148/148.

### 5.5 Reviews and the fix round

**Correctness review** (`aedae7b4636a7835d`; [04-review-correctness.md](status/reports/phase2-native-quick-wins/04-review-correctness.md)): one important finding, a performance regression rather than a bug.
- Task B's ADD/EQ rule stopped pure numeric helpers from being proven scalar kernels. A probe with `add/same/sum3/twice` got 4 kernels in phase 1 and 1 after task B. Music `Reader_take` and `ClientStreamResponse_constructor` were affected.
- All parity probes (interpreter against desktop native: logs, failure position and instruction totals) matched exactly.

**Performance review** (`af77067f4edf89ccb`; [05-review-performance.md](status/reports/phase2-native-quick-wins/05-review-performance.md)): three nits, no correctness defects.
1. Every effect re-stores the function ID as well as the PC (`aot/src/scalar.rs:2286`). In p2c, 12,339 of 18,515 effects cannot change it.
2. The `docs/firmware-guide.md` strict-copy list omits the failed-result-guard case.
3. aot-abi-v8 and AGENTS.md omit the register re-guard on async/generator resume.

**Fix round** (stage `fix:review-findings`). There have been three attempts:
- `a9b6cd6ec464267c9`: cut off by the usage limit at about 09:00.
- `acfc5ef4e8509689c`: 10:44–11:02.
- `ae93d997e939afdf9`: running since 11:02.

Changes visible in the tree so far:
- **Kernel proofs:** they require Number on ADD/EQ operands (`Proof::Kernel`). Callers apply a callee kernel's parameter kinds only when the argument already has numeric evidence.
- **PC-only stores:** fast code stores only the PC (the stats script counts `fnstores=0`). The runtime gives the position's function back after a completed same-Machine call, a property kernel or a caught exception (`reclaim_position` in `runtime/src/execution.rs` and `async_execution.rs`). A callback scalar kernel restores the caller's whole position.
- **New test** in `tests/native-calls.test.mjs`: "addition and equality helpers stay inlined kernels without guarding unknown callers".
- **Docs:** fixed in `docs/firmware-guide.md`, `docs/spec/aot-abi-v8.md` and AGENTS.md. New size-audit section "PC-only position stores and ADD/EQ kernels (2026-12-11)".

Fix-round tests, from the agent's logs (**unverified**: the report is not written yet):

| Run | Result |
|---|---|
| `cargo test --workspace` | 792 passed, 0 failed, 3 ignored, 18 suites |
| `UVM_REQUIRE_LLVM=1 npm.cmd run test:aot` | first run: 2 failed and 2 cancelled after the 1,200,000 ms timeout while other jobs loaded the machine; rerun alone: 21/21 |
| node batch 1: register-allocation, fixed-firmware, firmware-validation, language-v34, source-debug, emitted-source-debug, thread-stacks, firmware-features, firmware-network-policy | 67/67 |
| node batch 2: native-calls, native-records, native-scalar-reads, async-aot, iterator-generators-aot, native-aot-numeric, threads-aot, labelled-async-loops-aot, buffer-aot | ended at 12:30: 64 tests, 52 pass, 6 fail, 6 cancelled (EXIT 1); see below |
| node batch 3: the timed-out files rerun one at a time | started about 12:30. `iterator-generators-aot` alone: its main test again hit its own 1,200,000 ms timeout after 12 of 14 subtests passed (each took 69-138 s); the other two were cancelled. `native-aot-numeric` was running at 12:58 with 5 subtests passed |

**Batch 2 failures.** Every failure is a timeout (600,000 ms or 1,200,000 ms) or a "parent finished" cancellation. They happened while AOT-heavy tests were running in all three trees at once. There are 12 failed or cancelled tests in three files:

| File | Tests |
|---|---|
| `tests/iterator-generators-aot.test.mjs` (6) | async protocol versus async from sync values and close; LLVM custom iterator protocols and synchronous generators match Node and the interpreter at O0/O2 (timed out); symbol descriptors spread and isolated string enumeration; generator expression reentry and iterator close; labelled nested protocol loops close and fresh bindings; reachable declarations retain protocols through defaults callbacks namespaces and recursive generators |
| `tests/native-aot-numeric.test.mjs` (4) | native scalar lowering preserves numeric semantics and managed boundaries (timed out); async resume guards preserve initialized dynamic locals and rejection handlers; sparse scalar flushes preserve dirty values across joins, backedges and clean resumes; an optimized infinite numeric loop remains interruptible by the watchdog |
| `tests/native-records.test.mjs` (2) | native records preserve object behavior while specializing own scalar slots (timed out); property helper specialization preserves the original call-depth limit |

No assertion failed, so these look load-induced, but that is **not established**. Batch 3 ran each file alone in this tree, but the S1 and phase-3a trees were running `test:aot` at the same time, and `iterator-generators-aot` still exceeded its timeout: its 12 finished subtests add up to the full 1,201.8 s. A slower native compile after phase 2 (checkpoint placement, strict continuations) would look the same, so compare the per-subtest durations with a run on the base tree under the same load, or on an idle machine. Before accepting phase 2, rerun each of the three files alone with `--test-concurrency=1` while no other tree runs AOT tests, and record the counts here.

These logs are in the scratch folder: evidence not preserved. The fix report will be copied to `status/reports/phase2-native-quick-wins/` when it exists.

### 5.6 Files changed in phase 2 (main checkout against the base tree)

| File | +/− | Change (task) |
|---|---|---|
| [AGENTS.md](../../AGENTS.md) | 6/4 | Fast-only fixed firmware (A); per-value guard requirements and the default-parameter prologue (B); stored positions and the deferred counter replace per-instruction ticks (A, fix); HTTP server gate (C); registers.mjs roles kept in step with `values.rs` (B); pointer to `docs/plans` (lead) |
| [aot/src/lib.rs](../../aot/src/lib.rs) | 225/126 | `emit_fixed_llvm` fast-only emission; strict copies only where reachable; `.fast_only()` registration; check-site placement; requirement wiring (A, B, fix) |
| [aot/src/main.rs](../../aot/src/main.rs) | 12/4 | `--fixed-firmware` emits fast-only code (A) |
| [aot/src/property.rs](../../aot/src/property.rs) | 12/2 | fast property kernels leave through `%exit`, so deferred charges are settled (A) |
| [aot/src/scalar.rs](../../aot/src/scalar.rs) | 1668/171 | position stores, deferred counter, checkpoint/account/return_counted, default-parameter prologue, kernel proof rule, unit tests (A, B, fix) |
| [aot/src/values.rs](../../aot/src/values.rs) | 515/0, new | per-value use requirements and liveness (B) |
| [aot/tests/fixed_firmware.rs](../../aot/tests/fixed_firmware.rs) | 14/3 | fast-only registration, no budget dispatch (A) |
| [compiler/registers.mjs](../../compiler/registers.mjs) | 40/12 | `defaultTests`; comment on per-value guards (B) |
| [docs/firmware-features.md](../../docs/firmware-features.md) | 21/7 | `networkSelection` v2, HTTP server group (C) |
| [docs/firmware-guide.md](../../docs/firmware-guide.md) | 34/7 | fast-only fixed firmware; HTTP server group (A, C, fix) |
| [docs/firmware-size-audit.md](../../docs/firmware-size-audit.md) | 182/3 | sections for A, B, C and the fix round |
| [docs/http-client-guide.md](../../docs/http-client-guide.md) | 1/1 | server linked only for server imports (C) |
| [docs/network-protocols-guide.md](../../docs/network-protocols-guide.md) | 5/2 | same (C) |
| [docs/networking-guide.md](../../docs/networking-guide.md) | 3/2 | same (C) |
| [docs/spec/aot-abi-v5.md](../../docs/spec/aot-abi-v5.md) | 13/7 | fixed execution is fast-only (A) |
| [docs/spec/aot-abi-v8.md](../../docs/spec/aot-abi-v8.md) | 195/6 | new sections on stored positions and the deferred counter, specialization guards, fast-only fixed firmware; new helpers (A, B, fix) |
| [package.json](../../package.json) | 4/0 | benchmark scripts; belongs to section 4, not phase 2 |
| [platforms/esp32s3/README.md](../../platforms/esp-idf/README.md) | 4/1 | HTTP server group (C) |
| [platforms/esp32s3/main/uvm_network.c](../../platforms/esp-idf/main/uvm_network.c) | 80/19 | `UVM_WITH_HTTP_SERVER` gate; HTTPS listener dispatch in `step()` (C) |
| [platforms/esp32s3/main/uvm_network_transports.h](../../platforms/esp-idf/main/uvm_network_transports.h) | 10/3 | gate (C) |
| [platforms/esp32s3/sdkconfig.http-server.defaults](../../platforms/esp-idf/sdkconfig.http-server.defaults) | 6/0, new | server limits (C) |
| [platforms/esp32s3/sdkconfig.https-server.defaults](../../platforms/esp-idf/sdkconfig.https-server.defaults) | 4/0, new | HTTPS server limits (C) |
| [platforms/esp32s3/sdkconfig.network.defaults](../../platforms/esp-idf/sdkconfig.network.defaults) | 2/3 | server settings moved out (C) |
| [platforms/esp32s3/sdkconfig.tls.defaults](../../platforms/esp-idf/sdkconfig.tls.defaults) | 0/1 | same (C) |
| [runtime/src/aot.rs](../../runtime/src/aot.rs) | 143/11 | `uvm_aot_enter`, `uvm_aot_account`, `uvm_aot_return_counted`, `uvm_aot_is_undefined`; `Position`; `CompiledProgram::fast_only()`; some rustfmt hunks (A, B) |
| [runtime/src/aot_property_tests.rs](../../runtime/src/aot_property_tests.rs) | 32/22 | tests (A) |
| [runtime/src/aot_scalar_tests.rs](../../runtime/src/aot_scalar_tests.rs) | 166/23 | tests (A, B) |
| [runtime/src/assets.rs](../../runtime/src/assets.rs) | 5/1 | rustfmt only (B's side effect) |
| [runtime/src/async_execution.rs](../../runtime/src/async_execution.rs) | 33/29 | positions across await/resume; `reclaim_position` (A, fix) |
| [runtime/src/execution.rs](../../runtime/src/execution.rs) | 369/131 | position and failure handling, `Machine::is_undefined`, `reclaim_position`; fast-only budget rejection; rustfmt hunks (A, B, fix) |
| [runtime/src/generator_execution.rs](../../runtime/src/generator_execution.rs) | 4/4 | failure position via `aot::Position` (A) |
| [runtime/src/lib.rs](../../runtime/src/lib.rs) | 164/52 | mount rejects a nonzero budget for fast-only code; rustfmt hunks (A, B) |
| [runtime/src/resources.rs](../../runtime/src/resources.rs) | 12/2 | rustfmt only |
| [runtime/src/tests.rs](../../runtime/src/tests.rs) | 23/3 | rustfmt only |
| [runtime/src/tests_fixed_aot.rs](../../runtime/src/tests_fixed_aot.rs) | 35/0 | `fast_only_registrations_reject_explicit_budgets_before_mounting` (A) |
| [runtime/src/threading.rs](../../runtime/src/threading.rs) | 27/8 | workers inherit the budget; failure positions (A) |
| [tests/aot.test.mjs](../../tests/aot.test.mjs) | 46/1 | parity cases for guard rules and default parameters (B) |
| [tests/firmware-features.test.mjs](../../tests/firmware-features.test.mjs) | 61/8 | HTTP server selection (C) |
| [tests/firmware-network-policy.test.mjs](../../tests/firmware-network-policy.test.mjs) | 39/8 | `httpd_*` symbol policy (C) |
| [tests/fixed-firmware.test.mjs](../../tests/fixed-firmware.test.mjs) | 23/1 | `validateFirmwareNativeDispatch` (A) |
| [tests/native-calls.test.mjs](../../tests/native-calls.test.mjs) | 21/0 | ADD/EQ helpers stay inlined kernels (fix) |
| [tests/native-metadata.test.mjs](../../tests/native-metadata.test.mjs) | 3/1 | selection version 2 (C) |
| [tests/network-cancellation-native.test.mjs](../../tests/network-cancellation-native.test.mjs) | 3/1 | same (C) |
| [tests/network-firmware.test.mjs](../../tests/network-firmware.test.mjs) | 60/5 | server gate (C) |
| [tests/register-allocation.test.mjs](../../tests/register-allocation.test.mjs) | 22/2 | guards case; `omitted_` allocas (B) |
| [tools/firmware-config.mjs](../../tools/firmware-config.mjs) | 7/1 | `validateFirmwareProtocolConfig(config, features, selection)` (C) |
| [tools/firmware-features.mjs](../../tools/firmware-features.mjs) | 41/6 | `firmwareNetworkSelection` v2; `firmwareNetworkSdkconfigOverlays` (C) |
| [tools/firmware-network-policy.mjs](../../tools/firmware-network-policy.mjs) | 27/5 | server symbol checks (C) |
| [tools/firmware-package-policy.mjs](../../tools/firmware-package-policy.mjs) | 36/0 | `validateFirmwareNativeDispatch` (A) |
| [tools/firmware.mjs](../../tools/firmware.mjs) | 14/12 | overlays, `networkSelection` and `nativeDispatch` in the manifest (A, C) |
| [tools/verify-firmware.mjs](../../tools/verify-firmware.mjs) | 10/5 | native-dispatch check; `httpd_start` only for v1 or `httpServer` (A, C) |

### 5.7 Fix-round builds
- **What:** seven ES3C28P builds, all exit 0 and all pass verify-firmware. Not flashed.
- **Command template:** the same as phase 1, with outputs under `out/p2/`. The voice assistant was built into `out/voice-assistant-p2` with `--assets external --console usb`.

| Build | p1 app image | p2 app image | Change | Static internal RAM, p2 | Manifest |
|---|---:|---:|---:|---|---|
| benchmark | 955,136 | 925,392 | −29,744 | 87,403 (unchanged) | fast-only |
| widgets-test | 1,109,888 | 1,103,264 | −6,624 | 93,471 (unchanged) | fast-only |
| smart-hub-test | 1,172,176 | 1,111,952 | −60,224 | 93,383 (unchanged) | fast-only |
| music | 4,210,336 | 3,844,528 | −365,808 | 166,179 (p1: 168,035) | `{version 2, tcp true, httpServer false}` |
| wifi-server | 2,995,920 | 2,852,128 | −143,792 | 155,011 (unchanged) | `{version 2, tcp false, httpServer true}` |
| timers | 745,264 | 744,528 | −736 | 87,403 (unchanged) | fast-only |
| voice assistant | 3,958,304 | 3,658,528 (87.23%) | −299,776 | 165,395 (p1: 167,243) | `{version 2, tcp false, httpServer false}` |

The package files are byte-for-byte the same size as phase 1's; phase 2 changes only native code and the firmware selection. The build and verify logs are evidence not preserved; the builds themselves are in `out/`.

### 5.8 Known issues and limits
- **No board measurements of phase 2 yet.** The tick and guard wins are measured as instruction and IR counts and image sizes, not as speed.
- **ADD/EQ of unknown values no longer speculate in function bodies.** If callers always pass numbers, this may be slower on the board. It should be measured.
- **LT/LE keep their Number requirement** (the task B deviation).
- **142 strict copies remain** in the voice assistant after task B (fix round count not reported). Typed lowering (S1c) is meant to remove them.
- **rustfmt-only hunks** from task B's accidental whole-crate format inflate the diff.
- **Stale "M" entries in `git status`:** nine files show as modified with no content change. They are `aot/src/ir.rs`, `runtime/src/collections.rs`, `gc_tests.rs`, `generator_state.rs`, `host_services_tests.rs`, `host_view.rs`, `peripherals.rs`, `values_equality.rs` and `values_snapshot.rs`. `git diff` shows nothing for them, and they must not be counted as phase-2 changes. Checked again at 12:55: each file is byte-identical to its `HEAD` blob (same SHA-1 of the raw bytes, same CRLF line count), so there is no line-ending change to restore. The committed blobs contain CRLF and `core.autocrlf` is `true`; Git leaves such files unconverted on `add`, and none of them appears in the live patches. A plain `git status` (without `GIT_OPTIONAL_LOCKS=0`) normally refreshes the index stat cache and should clear the "M"; that was not tried, to avoid writing the index while other agents work in the checkout.

### 5.9 Still to do in phase 2
- Finish the batch-3 rerun of the timed-out files (5.5) and write the fix report. Agent `ae93d997e939afdf9` was doing this at 12:58; `iterator-generators-aot` had already timed out again (5.5). If it stopped, rerun `tests/iterator-generators-aot.test.mjs`, `tests/native-aot-numeric.test.mjs` and `tests/native-records.test.mjs` one at a time with `UVM_REQUIRE_LLVM=1 node --test --test-concurrency=1 <file>`, while no other tree runs AOT tests.
- Board check and evidence check (deferred). See section 8.1.
- The lead saves `out/overnight/phase-2.patch`. The phase-2 script does not write it.

### 5.10 How to revert phase 2
1. Save the phase-2 diff, for example `out/overnight/live/main-phase2-only.patch`, or make a fresh one as in section 2.
2. Note that this diff also contains `docs/plans/` and the benchmark npm scripts. Exclude `docs/plans/` when you make the patch, and keep the `package.json` hunk unless you mean to remove the scripts.
3. Run `git apply -R --binary <that patch>` in the main checkout. This returns the tree to the base tree (phase 1 plus the benchmark).
4. Rebuild `target/` and the firmware afterwards.

This discards uncommitted work, so get the user's approval first.

## 6. Phase 3a: board configuration and hot paths (in progress)

**Later update.** The main checkout now exposes the f4 configuration as `--performance-profile speed` and allows `--icache 16k` or `--icache 32k`. Keep the existing defaults pending a minimum internal RAM requirement and application checks. See the [board comparison](es3c28p-typed-checks.md). The following records describe the original experiments.

**Workflow:** `phase3a-hot-paths` ([script](status/workflows/phase3a-hot-paths-wf_e89f89bf-378.js); reports in [status/reports/phase3a-hot-paths/](status/reports/phase3a-hot-paths/)).
- **Current run:** `werlx7rq4`, restarted at 11:00 with board work deferred.
- **Location:** worktree `E:/Software projects/Other projects/SilicTS-p3`. Its diff against `58a09847…` was 15 files at 12:10 and 22 files at 12:40 (`out/overnight/live/p3.patch`; the full list is in 6.3).
- **Origin:** the plan comes from the board hot-spot investigation. Its root causes are summarised in `out/overnight-report.md` (copy: [status/overnight-report.md](status/overnight-report.md), 07:20 entry), and its plan, critique and profile are copied in [design/](design/).

### 6.1 Task 1: board configuration experiments (done)
- **Agent:** `ac5e622434be59133`.
- **Report:** [01-impl-config-experiments.md](status/reports/phase3a-hot-paths/01-impl-config-experiments.md).
- **Evidence:** the full 19-variant table, the sdkconfig and CMake fragments and the scripts are in [design/board-config-evidence/](design/board-config-evidence/).

**How it was run**
- All variants are production `--console usb` builds of the benchmark, made from the worktree at the phase-1 code state.
- The benchmark package is byte-identical to `out/p1/benchmark.uvm`, and the rebuilt default reproduces p1.
- Medians are over rounds 2–21. Spread within one run is ±1–2%.

**Variant names**
- I32: 32 KB instruction cache.
- D64 / D16: 64 KB / 16 KB data cache.
- XIP: execute from PSRAM.
- PERF: whole ESP-IDF at -O2 with silent assertions.
- heapO2: only the IDF `heap` component at -O2.
- O2: Rust opt-level 2. "O2" alone means the `uvm-runtime` and `uvm-esp32s3` packages; "O2 all" means the whole Rust tree including std.
- **f4 = I32 + heapO2 + O2 all.**

**Medians in µs/op: default (= p1) against f4**

| Case | a default | b I32 | f4 | f4 change |
|---|---:|---:|---:|---:|
| empty-loop | 0.69 | 0.69 | 0.68 | 0% |
| direct-call | 0.49 | 0.49 | 0.49 | 0% |
| closure-call | 135 | 86.3 | 68.4 | −49% |
| method-call | 696 | 216 | 176 | −75% |
| class-field-read | 155 | 93.8 | 75.9 | −51% |
| class-field-write | 138 | 98.5 | 79.5 | −42% |
| object-field-read | 34.4 | 34.5 | 29.0 | −16% |
| array-index-read | 41.1 | 40.9 | 32.9 | −20% |
| array-index-write | 44.5 | 44.4 | 35.2 | −21% |
| array-push-pop | 128 | 123 | 100 | −22% |
| array-for-of | 890 | 470 | 374 | −58% |
| string-equals | 46.2 | 46.2 | 38.3 | −17% |
| string-switch-6 | 120 | 120 | 101 | −16% |
| string-concat | 82.1 | 82.1 | 67.2 | −18% |
| map-get | 49.0 | 49.0 | 40.0 | −18% |
| buffer-index-read | 16.1 | 16.1 | 12.9 | −20% |
| buffer-readInt16LE | 23.8 | 23.8 | 19.4 | −18% |
| class-allocation | 6889 | 4217 | 3669 | −47% |
| json-parse | 701 | 310 | 251 | −64% |

**Flash and RAM costs** (benchmark)

| Variant | App image (Δ against default) | Static internal used / capacity | Internal heap at boot (Δ) |
|---|---|---|---|
| a default | 955,264 | 87,403 / 358,144 | 382,972 |
| b I32 | 955,232 (−32) | 87,403 / 341,760 | 366,588 (−16,384) |
| b2 I32 + D64 | 955,200 (−64) | 87,403 / 341,760 | 333,820 (−49,152) |
| c XIP | 956,784 (+1,520) | 88,491 / 358,144 | 381,860 (−1,112); PSRAM pool 8,192 KiB → 7,296 KiB + 29 KiB; boot +24 ms |
| d PERF | 944,960 (−10,304) | 84,339 / 358,144 | 386,196 (+3,224) |
| d2 heapO2 | 956,400 (+1,136) | 88,051 / 358,144 | 382,460 (−512) |
| e Rust O2 | 1,008,464 (+53,200) | 87,403 / 358,144 | 382,972 |
| **f4** | **1,016,400 (+61,136, +6.4%)** | 88,051 / 341,760 | **366,076 (−16,896)** |
| f5 = f4 + XIP | 1,017,952 (+62,688) | 89,139 / 341,760 | 364,964, plus about 0.9 MB of PSRAM |

**Other measured costs**
- **Rust O2 on music:** +79.7 KB (4,240,400 → 4,320,112 for the test-mode build).
- **Owner stack:** the lowest free owner stack at the deepest probe (30 nested frames) is 23,432 B at opt-level s, 22,120 B with per-package O2 and 21,192 B with f4.

**Music RAM with I32** (test-mode builds, radio streaming)

| Measure | Default | I32 |
|---|---:|---:|
| Free internal RAM after Wi-Fi starts | 22,347 B | 20,315 B |
| Minimum during playback | 347 B | 363 B |

The playback minimum is set by the 128 KB internal/DMA reserve, which the cache size does not touch.

**Verdicts**
- Adopt f4 for all firmware. The user has settled this; see the README.
- Make XIP optional.
- Reject D64 and D16. D16 gave no RAM back in IDF 5.5.1.
- Consider `ASSERTIONS_SILENT` later as a flash and RAM saving (the user's call).
- **Builder:** default to the 32 KB I-cache, fall back to 16 KB with a printed note only when the static heap headroom drops below a floor, and keep a `--icache 16k` override.

**Repository change:** three env-gated scratch hooks in the worktree's `tools/firmware.mjs` (+5/−1); the diff is in [design/board-config-evidence/scripts/firmware-hooks.diff](design/board-config-evidence/scripts/firmware-hooks.diff).
- `UVM_FIRMWARE_SDKCONFIG_EXTRA`: one sdkconfig fragment, merged last.
- `UVM_FIRMWARE_PROJECT_CMAKE_EXTRA`: CMake appended after `project()`.
- `UVM_FIRMWARE_CARGO_CONFIG`: `;`-separated `--config` values for cargo.

They are scratch mechanisms. The phase-3a fix stage decides whether to keep them; adopting f4 properly needs real builder options.

**Tests:** related builder tests 34/34 (firmware-console, firmware-options, firmware-validation, firmware-memory). No Rust or compiler code changed in this task.

**Board state afterwards:** the board was left on `out/fw/a-default`. It was later disconnected: a flash attempt at about 10:52 already failed, and COM46 has been absent since.

### 6.2 Task 2: runtime hot paths (edits in; not reviewed; no written report)
**Agents**
- `a9767180743356bc7` (08:14–09:03, cut off by the usage limit) made all the edits.
- `accd628f28507a4ca` (10:45–11:02) made no edits. It reran tests and tried to flash `t2-after`, which failed because the board was absent.
- `af3d868444f9f01d9` (11:02–11:15) made no Rust edits. It added a layout probe to `tests/library-aot.test.mjs` and then **ended without a written report**. Its "report", [02-impl-runtime-hot-paths.md](status/reports/phase3a-hot-paths/02-impl-runtime-hot-paths.md), is only a placeholder saying it was waiting for background runs.

What follows is reconstructed from the diff and the transcripts; no report confirms it.

**Task items** (numbers refer to the hot-spot plan and its critique in [design/](design/))
- #1a: O(1) bound-based storage accounting with a release-mode exact refresh.
- #1c: lazy `room()` pruning.
- #3: class instances start Shaped, with the shape-cap prune rate limit and the root transition table fix.
- #12a/#12b: cheaper GC gate and graph hashing.
- M4: a `&str` put path.
- #9: JSON parser allocation cuts.

**Files** (worktree paths)

| File | +/− | Change |
|---|---|---|
| `runtime/src/values.rs` | 757/54 | `storage_bound`, `bound_growths` and `BOUND_REFRESH` = 256: storage growth checks against a running bound with an exact rescan every 256 growths. Oracle test `bound_growth_decisions_match_exact_scans`. Class instances start Shaped. `put_data`. JSON parser: direct UTF-8, borrowed strings, small-integer fast path. |
| `runtime/src/object_shapes.rs` | 294/23 | root transition table; `push_data`; prune rate limit |
| `runtime/src/gc.rs` | 65/22 | `LocalMap` node ids instead of SipHash maps; `quiet_until` gate |
| `runtime/src/gc_tests.rs` | 192/0 | random cyclic-graph collection test |
| `runtime/src/collections.rs` | 2/10 | iterator results use `put_data` |
| `tests/library-aot.test.mjs` | 56/0 | layout probe (added by `af3d868444f9f01d9` with a Python edit) |
| `docs/memory-stability.md` | 10/0 | bound-based accounting |
| `docs/object-layout-guide.md` | 11/0 | Shaped class instances, root transitions |
| `docs/native-async-guide.md`, `docs/native-evolution-plan.md`, `docs/ssr-guide.md` | 1/1 each | wording |

The task asked the agents not to touch `runtime/src/{aot,async_execution,execution,lib,threading,generator_execution}.rs`. They did not.

**Desktop A/B** (12 runs, medians in µs/op; desktop runtime on `examples/benchmark`; from `a9767180743356bc7`'s scratch file, evidence not preserved)

| Case | Interpreter before | Interpreter after | Desktop AOT before | Desktop AOT after |
|---|---:|---:|---:|---:|
| class-field-read | 0.655 | 0.627 | 0.774 | 0.271 |
| class-field-write | 0.744 | 0.727 | 0.883 | 0.310 |
| object-field-read | 0.668 | 0.633 | 0.282 | 0.281 |
| array-push-pop | 1.622 | 0.540 | 1.794 | 0.662 |
| array-for-of | 6.189 | 1.429 | 6.000 | 1.248 |
| class-allocation | 31.424 | 20.891 | 34.620 | 22.308 |
| json-parse | 2.758 | 0.952 | 2.772 | 0.974 |
| method-call | 1.298 | 1.242 | 1.471 | 1.481 |
| string-equals | 0.151 | 0.149 | 0.413 | 0.385 |

Other cases changed by less than 10%. The exception is the desktop AOT empty-loop and direct-call figures, which are below 0.01 µs and are noise.

**Tests** (logs in `E:/Software projects/Other projects/SilicTS-p3/out/`)

| Log | Result |
|---|---|
| `t2-cargo-test.log` (08:46), `t2r-cargo-test.log` (10:53), `t3-cargo-test.log` (11:11) | each 785 passed, 0 failed, 3 ignored, 18 suites |
| `t2-test-aot.log`, `t2r-test-aot.log`, `t3-test-aot.log` | incomplete: cut off after 16, 4 and 4 passing subtests; no failures seen |
| `t2-node-tests.log`, `t2r-node-tests.log`, `t3-node-tests.log` | incomplete: 39, 31 and 28 passing; no failures seen |

test:aot and the node tests are therefore **not confirmed**.

**Builds**
- `out/fw/t2-after` (default config): app image 955,936, static internal 87,267 / 358,144. verify-firmware passed (`out/t3-verify-t2-after.json`).
- `out/fw/t2-i32`: 955,904. verify-firmware passed (`out/t3-verify-t2-i32.json`).
- `out/fw/t2-f4`: interrupted, no `firmware.json`.
- None of them was flashed.

### 6.3 Task 3: class and for-of compiler fixes (in progress)
- **Agent:** `a54b91ad9d9a027b0`, running since 11:15.
- **Files so far** (worktree):
  - `compiler/classes.mjs` (+279/−24): undecorated classes get direct "plain" lowering (`record.plain`, `plainDefinition`, a hidden-slot array for the base class, private brands, auto-accessor storage and computed keys; `windowOp`/`direct` emit value operations without temporary moves). Decorated classes keep the old lowering.
  - `compiler/control-flow.mjs` (+50/−6): for-of over a run-time Array as an index loop.
  - `compiler/async.mjs` (2/2): an arrow function that uses `super` now captures `this`. The agent's probes showed `super.method()` inside an arrow returning the wrong value in both the baseline and the new compiler (Node printed "base b!", the VM printed undefined or faulted). That makes this a fix of a bug that predates phase 3a (from the transcript, **unverified**).
- **Tests so far:** class-libraries 27/27 at 11:34 (**unverified**). At about 12:08 the agent was probing for-of corner cases against Node with its oracle script.
- **Left:** finish both items, add tests (class, language, iterator, interpreter-against-AOT parity), measure the voice-assistant package and the bytecode count of `new Point(...)`, and update `docs/classes-guide.md` and any iteration docs.

**Update at 12:50** (from the 12:40 live patch and the agent's transcript; **unverified** until its report exists). The worktree now differs from the base tree in 22 files. Added since 12:10, with +/− lines:

| File | +/− | Change |
|---|---|---|
| `compiler/index.mjs` | 13/1 | new `parameterSymbol(node)`: a constructor parameter property's name binds the parameter, not the class property |
| `compiler/library.mjs` | 1/1 | capture lookup uses `parameterSymbol` |
| `compiler/async.mjs` | 2/2 | also: the lexical class environment is captured only when `compiler.classes.needsEnvironment(...)` says so |
| `docs/classes-guide.md` | 3/1 | parameter-property ordering (ES2022); undecorated classes compile directly |
| `docs/collections-guide.md` | 2/0 | a `for...of` over an array-typed source indexes it when the value is an array at run time |
| `tests/class-libraries.test.mjs` | 131/2 | undecorated-class cases: computed keys, privates, static blocks, fresh brands, auto-accessors, derived fields after `super`, symbol-keyed generators, parameter properties, no decorator bookkeeping; LLVM layout and private-state parity |
| `tests/collection-fixtures.mjs` | 35/0 | for-of over arrays: mutation, holes, reassigned source, destructuring and member targets, closures, labels |
| `tests/loops.test.mjs` | 22/0 | instructions per element of an array `for-of` (about 12.4 without custom protocols and 23.5 with them, against about 27 and 61 for the iterator lowering, as written in the test) |

The other counts at 12:40: `compiler/classes.mjs` 289/24, `compiler/control-flow.mjs` 72/6, `tests/library-aot.test.mjs` 118/0 (it was 56/0 at 12:10). The runtime and doc files of task 2 are unchanged.

- **Voice-assistant package** at about 12:33: 187,983 B, 277 functions, 20,434 instructions; class definitions 8 functions with 1,154 instructions, constructors 8 functions with 222 instructions. The base is 216,350 B.
- **Tests:** the final interpreter node batch (20 files, including class-libraries, library, language-v33/v34, collections, iterator-generators, loops, json, threads and native-calls) passed 199/199 at 12:41. `UVM_REQUIRE_LLVM=1 npm.cmd run test:aot` was still running at 12:58, with 12 subtests of the main test passed and no failure so far.
- The report, the reviews and the fix stage are still to come.

### 6.4 Known issues and limits
- **No review yet.** The runtime changes are unreviewed, and their AOT and node test runs never finished.
- **Scratch hooks:** the builder hooks in `tools/firmware.mjs` must not be merged as they are.
- **Merge overlaps:** `tools/firmware.mjs` with phase 2; `compiler/async.mjs`, `compiler/index.mjs` and `docs/classes-guide.md` with P (section 2 has the current table).
- **No board measurement** of the runtime or compiler changes.

### 6.5 How to revert
Phase 3a lives only in its worktree; not merging it reverts it. To discard the worktree:
1. Remove its `.cache` junction with `cmd /c rmdir "E:\Software projects\Other projects\SilicTS-p3\.cache"`.
2. Run `git worktree remove --force "E:/Software projects/Other projects/SilicTS-p3"`.

Ask the user first: the worktree holds uncommitted work, and copies of secret `config.ts` files that should be deleted with it.

## 7. Stages P and S1a: type flow, pruning, sound types (in progress)

**Later update.** Stage P and S1a are in the local checkpoint. The first S1b work builds on that checkpoint. See section 11 for the verification results and [NEXT.md](NEXT.md) for the remaining gates.

**Workflow:** `stage-s1a-p-sound-types` ([script](status/workflows/stage-s1a-p-sound-types-wf_ffade44e-d97.js)).
- **Current run:** `wt94d74iu`.
- **Location:** worktree `E:/Software projects/Other projects/SilicTS-s1`. Its diff against `58a09847…` is 14 files (12:40 live patch).
- **Agents:** the first attempt, `a78049af73b5a6255`, was cut off at about 09:00. `a8c78196b14813f37` has been running since 10:45.
- **Reports:** none written yet.

### 7.1 Purpose
- **Stage P:** a whole-program, context-insensitive, field-based type flow (`compiler/typeflow.mjs`), solved as a least fixpoint together with reachability.
  - It finds class sets per variable, field, parameter, return and element.
  - Pruning removes never-instantiated classes and dead members.
  - It exports the call graph and effect summaries for S1a smart downcasts and S2a layouts.
- **Stage S1a** (not started): the sound typing rules as compile errors, SDK and example migration, and `docs/sound-types.md`.

### 7.2 Files changed so far (worktree)

| File | +/− | Change |
|---|---|---|
| `compiler/typeflow.mjs` | 1536/0, new | the analysis, pruning and exported results |
| `tests/typeflow.test.mjs` | 325/0, new | type-flow and pruning tests |
| `compiler/index.mjs` | 11/5 | runs `analyzeTypeFlow`; `prune` option; returns `typeFlow`; replaces `PURE_CLASSES` pruning |
| `compiler/modules.mjs` | 0/50 | removes `unusedPureClass*` |
| `compiler/async.mjs` | 4/0 | pruned classes and members capture nothing |
| `compiler/iterators.mjs` | 1/0 | skips pruned nodes |
| `sdk/catalog.mjs` | 0/1 | removes `PURE_CLASSES` |
| `sdk/thread/bindings.mjs` | 0/4 | removes the `PURE_CLASSES` list |
| `tools/silicts.mjs` | 6/2 | `build --no-prune` |
| `tests/thread-compiler.test.mjs` | 1/1 | expects `UVMQ` instead of `UVMY`: pruning removes unused Thread statics, so no packed metadata is selected |
| `docs/classes-guide.md` | 12/0 | new section "Unused classes and members" |
| `docs/firmware-size-audit.md` | 43/0 | pruning measurements (overlaps phases 1 and 2, which also add sections) |
| `docs/modules-guide.md` | 1/1 | links that section |
| `AGENTS.md` | 1/0 | new paragraph on `compiler/typeflow.mjs` and pruning |

### 7.3 Package and format changes
- There is no new package version.
- Pruning can lower the version a program selects, when the only feature that needed a higher version was in pruned code. Example: a thread test's package goes from `UVMY` to `UVMQ`.
- `--no-prune` must reproduce the unpruned package.

### 7.4 Measurements so far (**unverified**, from the agent's transcript)

| Example | Package before → pruned | Functions | Instructions |
|---|---|---|---|
| voice assistant | 216,350 → 188,813 | 277 → 228 | 23,903 → 20,839 |
| music | 229,461 → 218,910 | 325 → 313 | — |
| echo-bot | 127,045 → 101,568 | 200 → 137 | — |
| audio | 15,673 → 14,020 | — | — |
| filesystem | 36,012 → 35,367 | — | — |
| thread | 32,487 → 31,711 | — | — |
| wifi-server | 164,912 → 164,099 | — | — |

- **`--no-prune` check:** every example's `--no-prune` package was reported identical to its baseline **except echo-bot** (127,045 against 137,989 B). The section the agent added to `docs/firmware-size-audit.md` in the worktree gives the reason: echo-bot "no longer gets the thread-only allow-list" (the removed `PURE_CLASSES` list), so its unpruned package grows to 137,989 B and pruning takes it to 101,568 B. That is the agent's own explanation (**unverified**); see section 9.
- **VA firmware** (from the same doc section, **unverified**; phase-1 code base, no phase-2 changes): `--no-prune` 3,958,464 B (94.38%) → pruned 3,703,792 B (88.31%), −254,672 B. `.flash.text` −238,408 B, `.flash.rodata` −16,256 B, linked `.fixed` image 24,596 → 21,603 B, static internal RAM unchanged at 167,243 B. 49 functions are removed: the TLS `Server` class, 28 Canvas2D `Context` methods, seven `Context` getters and three setters, an object-spread helper, `Device.close`, `Device.setVolume`, `Parser.digit` and the TLS and UDP `Socket.info` methods. No device was flashed.
- **Typeflow tests:** one run had a failure ("dynamic keys keep every member…"); later runs passed.
- **Related tests, first "batch A" run** (ended about 12:07): 477 tests, 464 pass, 11 fail, 2 cancelled.
  - `tests/canvas-context.test.mjs` failed several tests with "A callback capture must reference a lexical variable in the enclosing scope".
  - `tests/language-compatibility.test.mjs` timed out (1,200,000 ms) while other trees were running AOT tests.
  - `tests/thread-compiler.test.mjs` expected `UVMY` and got `UVMQ`; the agent then changed the test (7.2), and the file passed 9/9.
- **Batch A rerun** with the final code, about 12:19–12:31: 55 test files, 438 tests, 438 pass, 0 fail. It included `canvas-context`, so that failure is fixed in the current code. `language-compatibility` was left out of the rerun.
- **Not known yet:** whether `tests/language-compatibility.test.mjs` fails on the base tree as well. Run it alone with `--test-concurrency=1`, once in the S1 worktree and once on the base tree, before accepting stage P.
- **`UVM_REQUIRE_LLVM=1 npm.cmd run test:aot`** ended about 12:57: 20 tests, 16 pass, 2 fail, 2 cancelled, exit 1. The main test "LLVM AOT executes the same verified packages as the interpreter" hit its 1,200,000 ms timeout after 15 subtests passed; "native executable relocates with external assets" was cancelled, and "benchmark protocol excludes serialization" and "invalid packages never produce an executable" could not start. This is the same pattern as phase 2's first `test:aot` run (5.5), which passed 21/21 when rerun alone. Rerun it alone before accepting stage P.

### 7.5 Left in this workflow
- **Stage P:** finish the voice-assistant firmware build into `out/s1/voice-assistant`. The Git Bash attempt failed with ESP-IDF's "MSys/Mingw is not supported"; it was retried from PowerShell and is running. Then finish batch A and write the report.
- **S1a part 1, `impl:sound-rules-S1a`:**
  - `compiler/sound.mjs` enforces every rule of design section 4.1 at every assignability site:
    - no `any`;
    - `as` only as an upcast or `as const`, plus smart downcasts proven by type flow;
    - contravariant method parameters; invariant mutable fields and elements;
    - numeric kinds disjoint from `number`;
    - nominal classes;
    - narrowing only for const locals and never-reassigned parameters;
    - no `!:`;
    - two-phase constructors;
    - no holes;
    - no non-Promise thenables;
    - `yield` typed `TNext | undefined`.
  - Also: the SilicTS lib without `any`, `at()`, `tests/sound-types.test.mjs` and a violation list in the scratch folder.
- **S1a part 2, `impl:migration-S1a`:** migrate the SDK, examples, tests and docs without weakening rules.
  - Emitted bytecode must be unchanged except for pruning and `at()`.
  - Write `docs/sound-types.md`, update the libraries, classes, numeric-types and async guides, and add the AGENTS.md paragraph.
- **Review:** a soundness adversary with at least 60 new probes that tries to get a wrongly-kinded value past the compiler, including pruning soundness. A consistency and usability review: about 30 idiomatic programs, false positives, error messages, docs.
- **Fix:** close every hole with a rule.
- **Verify:**
  - rerun the tests;
  - compare every example package with the baseline;
  - build seven firmware images and run verify-firmware;
  - write `E:/Software projects/Other projects/SilicTS/out/overnight/phase-s1a.patch` and list its overlaps;
  - rerun five of the strongest probes.

### 7.6 How to revert
The work lives only in its worktree. To discard it:
1. Remove the junctions inside its `.cache` folder with `cmd /c rmdir`, one link at a time.
2. Run `git worktree remove --force "E:/Software projects/Other projects/SilicTS-s1"`.

Get the user's approval first.

## 8. In-progress work: what each remaining stage was asked to do

The complete prompts are in the scripts in [status/workflows/](status/workflows/). Here they are in summary.

**Which scripts matter.** Only three scripts hold unfinished work: `phase2-native-quick-wins-wf_d687caeb-ee9.js`, `phase3a-hot-paths-wf_e89f89bf-378.js` and `stage-s1a-p-sound-types-wf_ffade44e-d97.js`. The others are kept for reference. The design, audit, size, board-check, typed-lowering and `review-ffi-std-websocket` runs are finished (every stage "done" in `status/live-status.md`). `ffi-simulator-*`, `gpt-live-protocol-and-fit`, `review-console-input-removal`, `review-owner-wait`, `review-voice-assistant`, `runtime-change-regression-review` and `voice-assistant-feasibility` are older work from before this effort; `status/live-status.md` does not track them, and they need no continuing.

**Stale entries in `status/live-status.md`.** `sound-types-design (wf_8a1c54f5-a24)` shows four stages "in progress or cut off". That run was superseded by `wf_ff19dc8f-5db`, whose stages are all done (reports in [status/reports/wf_ff19dc8f-5db/](status/reports/wf_ff19dc8f-5db/)). `handoff-plan-docs (wf_73c523d4-79c)` is the documentation task that wrote this folder. Neither needs continuing.

**Running a stage without the Claude workflow runner.** Each `agent(...)` call in a script is one stage. Its prompt is the template string passed to it, with `${COMMON}` (defined at the top of the script) prepended; read both. Do the task yourself in the named tree, then do the review, fix, board and verify prompts that follow it in the same script, in order. Board and verify stages run only when the script is given `args.board`; run them by hand once the user says the board is connected. Scratch paths in the prompts are mapped to their copies in [design/README.md, "Scratch-path map"](design/README.md#scratch-path-map).

**Before you edit a tree, make sure no agent is still working in it.** Check that no `node`, `cargo`, `clang` or `idf.py` process runs from it, for example in PowerShell `Get-CimInstance Win32_Process | Where-Object CommandLine -like '*SilicTS-p3*'`, and that none of its files changed in the last 15 minutes.

Every stage shares these rules:
- never commit, stash or change branches;
- never read `examples/*/config.ts`; worktrees may copy them byte-for-byte without printing;
- follow AGENTS.md;
- per-stage tests are `cargo test --workspace`, `UVM_REQUIRE_LLVM=1 npm.cmd run test:aot` and the related node files, not the full `npm test`;
- use `npm.cmd` on Windows.

While the board is absent, every stage builds firmware and runs `node tools/verify-firmware.mjs`, and lists board checks as DEFERRED.

### 8.1 Phase 2 (`phase2-native-quick-wins`)
1. **Fix (running):**
   - Verify each review finding and fix the real ones.
   - Run the per-phase tests: cargo, test:aot and node files including register-allocation, fixed-firmware, firmware-validation, language-v34 and source-debug.
   - Rebuild `out/p2/{benchmark,widgets-test,smart-hub-test,music,wifi-server,timers}` and `out/voice-assistant-p2`, and run verify-firmware on each.
   - Report sizes against `out/p1/*` and 3,958,304 B.

   **Left:** the batch-3 rerun of the three files that timed out in batch 2 (5.5), then the report.
2. **Board (deferred; runs only with `args.board`):**
   - Flash with `node tools/upload-firmware.mjs out/p2/<name> --port COM46 --baud 460800`, holding `out/com46.lock`, and confirm `Board: ES3C28P`.
   - Capture the benchmark for at least 60 s and compare its medians with the phase-1 medians. If needed, flash `out/p1/benchmark` again and alternate.
   - Check timers, widgets-test, smart-hub-test, music and wifi-server against the phase-1 behaviour.
   - Report PASS/FAIL/BLOCKED with evidence, and the table (case, p1, p2, change %).
   - Leave the board on the benchmark or timers firmware.
3. **Verify (deferred):**
   - Recompute the medians from the raw BENCH lines and confirm every PASS against the evidence.
   - List the phase-2 files: the diff against HEAD minus the phase-1 files.
   - Report residual risks.
4. **Lead:** save `out/overnight/phase-2.patch`.

### 8.2 Phase 3a (`phase3a-hot-paths`)
1. **Compiler fixes (running):** see 6.3. The same opcodes are kept, and UVM37 is unchanged.
2. **Review:**
   - A correctness and parity reviewer looks at quota decisions, GC, enumeration order, accessors on Shaped instances, field initialization order, private brands, for-of corner cases, JSON edge cases and thread transfer, using probe programs run in the interpreter, in desktop AOT and in Node.
   - A performance and consistency reviewer checks the claimed wins, new hot-path costs, docs and AGENTS.md wording, rustfmt and tabs, and the config recommendation.
3. **Fix:**
   - Apply the fixes and run the tests.
   - Rebuild into `E:/Software projects/Other projects/SilicTS-p3/out/p3a/`: benchmark (default config), `benchmark-best` (f4, if clearly better), widgets-test, smart-hub-test, music, wifi-server and timers. Run verify-firmware on each.
   - Write `E:/Software projects/Other projects/SilicTS/out/overnight/phase-3a.patch`, excluding `out/`, `.cache` and scratch mechanisms, and list the overlaps with the main checkout.
4. **Board (deferred):**
   - Benchmark for at least 60 s, compared with p1 and with the config agent's default rebuild, to separate code wins from layout noise; also `benchmark-best`.
   - The same example checks as phase 1.
5. **Verify (deferred):** independent re-check of the evidence and test counts.

### 8.3 Stages P and S1a (`stage-s1a-p-sound-types`)
See 7.5. Order: P (running) → S1a part 1 → S1a part 2 → Review (two reviewers in parallel) → Fix → Verify. Verify writes `out/overnight/phase-s1a.patch`. No board stage.

### 8.4 After these three
This order is from the README and `out/overnight-report.md` (copy: [status/overnight-report.md](status/overnight-report.md)); the details are in [roadmap.md](roadmap.md).
1. Merge phase 2, then 3a, then P + S1a.
2. Run the tests and a combined board check.
3. Adopt f4 as a builder setting.
4. Continue with stage 3b and S1b.

The full `npm test` runs once at the end of that sequence.

## 9. Differences between agent reports and the actual trees (found while writing this file)

1. **Always-fail baseline count:** Task B recounted the voice-assistant "always falls back at entry" baseline as 27; the lead's task text said 24. The difference comes from the counting method, not from a code change.
2. **Overwritten build:** `out/voice-assistant-p2` no longer holds Task A's build. Task A reported 3,827,088 B; the folder now holds the fix-round build, 3,658,528 B, written at 11:14. Anyone checking Task A's numbers against that folder will see a mismatch.
3. **Phase-2 file lists in the reports are incomplete:**
   - `tests/native-calls.test.mjs`, added by the fix round;
   - the rustfmt-only hunks in `runtime/src/tests.rs`, `assets.rs` and `resources.rs`;
   - `package.json`, whose benchmark scripts show up in the phase-2 diff against the base tree but belong to the phase-1 board check.
4. **Stale `git status` entries:** nine files show as modified in the main checkout's `git status` but have no content diff (5.8). Do not include them in phase-2 patches or reviews.
5. **`package.json` is in no base:** its benchmark scripts are neither in `phase-1.patch` nor in the base tree `58a09847…`, so the worktrees lack them.
6. **Phase-3a runtime testing is weaker than it looks:** only cargo (785/0/3) is confirmed. Every test:aot and node log stops partway. The "report" of `af3d868444f9f01d9` is a placeholder.
7. **Unreported test change:** `tests/library-aot.test.mjs` (+56) in the phase-3a worktree was added by `af3d868444f9f01d9` and is described in no report.
8. **New file since the earlier reading:** the S1 worktree now also changes `tests/thread-compiler.test.mjs` (expects `UVMQ`).
9. **`--no-prune` difference:** the S1 agent's check found echo-bot's `--no-prune` package (137,989 B) larger than its baseline (127,045 B). This contradicts the requirement that `--no-prune` reproduces the unpruned package. At 12:40 the agent's size-audit text explains it: removing the thread SDK's `PURE_CLASSES` allow-list means `--no-prune` no longer prunes echo-bot's thread classes (7.4). The S1a Verify stage must confirm that explanation, and the roadmap's acceptance wording ("`--no-prune` reproduces the unpruned package") should then say "the unpruned package of the new compiler".
10. **Pre-existing bug fixed in phase 3a:** the compiler agent fixed a `super`-in-arrow bug in `compiler/async.mjs` (6.3). It predates phase 3a and should be called out in that phase's report and patch description.
11. **Config experiments touched the board:** they flashed COM46 while it was present, and the board was left on `out/fw/a-default`. The later `t2-after` flash attempt failed because COM46 was absent. Nothing was flashed after the board went away.

## 10. How to keep this file current

**This file is the change log for the native-performance work.** For every change that lands (a stage finishes, a patch is saved or merged, a board check runs, or a decision changes what was done), append an entry to section 11 and update the summary table in section 1 and the affected phase section. Do not delete history: mark superseded facts instead.

**If you are not Claude** (for example Codex continuing after Claude stopped): the snapshot helper only re-reads the Claude session's transcripts, which stop changing when Claude stops, so `status/live-status.md` will no longer show your progress. Record your own progress here, in section 11, at least at the start and end of each stage and whenever you stop. The helper still refreshes the tree patches in `out/overnight/live/` if you run it.

**Each entry states:**
- the date and local time;
- the workstream and stage;
- the tree and base;
- the files changed, with a one-line description each;
- package, ABI or format changes;
- docs and AGENTS.md changes;
- tests run, with exact counts and log locations;
- builds, with app image and static RAM;
- board results and where the raw captures are;
- review findings and their resolution;
- known issues;
- how to revert.

**Further rules**
- Mark anything not confirmed by a finished report or an independent check as **unverified**.
- Copy needed text evidence into `docs/plans/design/` or a new folder under `docs/plans/`. Never copy binaries, packages, ELF files, `.bin` or `.uvm` files, `config.ts` files, or any log line that contains a Wi-Fi network name or a key.
- After writing, search the new text for credentials and remove any.
- Record plan changes in [roadmap.md](roadmap.md), not here.

## 11. Entries

- **2026-12-11 12:10:** this file was written from the trees, the workflow journals and the reports. It covers phase 1, the benchmark example, phase 2 (fix round running), phase 3a (task 3 running) and stage P (running). The next entries should record the phase-2 fix report, the phase-3a review and fix, and the S1 reports as they land.
- **2026-12-11 12:50:** cold-start review of `docs/plans/` applied (documentation only; no code changed). Sources: the 12:40 live patches, the scratch test logs (evidence not preserved) and the agents' transcripts; everything below is **unverified** until each stage's report exists.
  - **Phase 2 (5.5, 5.9):** node batch 2 ended at 12:30 with 64 tests, 52 pass, 6 fail, 6 cancelled. All 12 failed or cancelled tests are timeouts or "parent finished" cancellations in `iterator-generators-aot`, `native-aot-numeric` and `native-records`, under load from three trees. Batch 3 reruns them one file at a time; it was still running at 12:50 with no failure so far.
  - **Phase 3a (6.3):** the worktree has 22 changed files. The final interpreter node batch passed 199/199 at 12:41; the VA package is 187,983 B; `test:aot` was running.
  - **Stage P (7.2, 7.4):** 14 changed files, adding `docs/firmware-size-audit.md`. The batch A rerun passed 438/438 (55 files, `language-compatibility` excluded); the earlier `canvas-context` failure is gone. The VA firmware measured by the agent shrinks from 3,958,464 to 3,703,792 B on the phase-1 base. The echo-bot `--no-prune` difference has an explanation from the agent. `test:aot` was running.
  - **Overlaps (section 2):** recomputed. New: `docs/firmware-size-audit.md` (main and s1), `compiler/index.mjs` and `docs/classes-guide.md` (p3 and s1).
  - **Other fixes:** the overnight journal was copied to [status/overnight-report.md](status/overnight-report.md); `read-tree HEAD` was added to the diff recipe; the live patches were noted to include `docs/plans/`; the wifi-server package sizes were marked as not comparable; PSRAM units were corrected to KiB.
- **2026-12-11 12:58:** test logs read again (scratch logs, evidence not preserved; **unverified**).
  - **Phase 2 (5.5):** batch 3's one-file rerun of `iterator-generators-aot` timed out again at 1,200,000 ms with 12 of 14 subtests passed and 2 cancelled, while the other trees ran `test:aot`. Load is still the likely cause, but a slower native compile after phase 2 is not ruled out; compare durations with the base tree.
  - **Stage P (7.4):** `test:aot` ended with 16 pass, 2 fail, 2 cancelled: the main test's 1,200,000 ms timeout, no assertion failure. Rerun alone.
  - **Phase 3a (6.3):** `test:aot` still running, 12 subtests passed.
  - **Line endings (5.8):** the `runtime/src/*.rs` files listed as line-ending-only are byte-identical to `HEAD`; nothing to restore.
  - **Navigation:** [design/README.md](design/README.md) gained a scratch-path map and notes on the design's numbers and §11 links; [design/typed-lowering-design.md](design/typed-lowering-design.md) gained one provenance note in §0.1; section 8 of this file now says which workflow scripts matter, which `status/live-status.md` entries are stale, and how to run a stage by hand.
- **2026-12-11 13:30 (Claude stopped; handover to Codex).** The user asked Claude to stop and hand over. All workflows, monitors and the snapshot helper were stopped; no agent is running in any tree.
  - **Phase 2:** the fix stage finished (report `status/reports/phase2-native-quick-wins/06-fix-review-findings.md`): all four review findings fixed; cargo 792/0/3; `test:aot` 21/21 alone. Patch: `out/overnight/phase-2.patch` (against the worktree base tree, without `docs/plans/`). Board check pending.
  - **Phase 3a:** the compiler step (#6 decorator-free classes, #4 for-of index loop) was cut off in its final AOT parity run, with no report. Its logs, copied to `out/overnight/logs/p3a-compiler/`, show two possibly real AOT failures: the for-of mutation/holes test and the async enumeration/switch capture test. Some node-batch failures may be load.
  - **Stage P:** cut off while running batch B, with no report. Logs are in `out/overnight/logs/s1-typeflow/`: batch A rerun 438/438, `language-compatibility` 39/39, `test-aot-rest` 5/5.
  - [NEXT.md](NEXT.md) lists the exact remaining steps.

- **2026-12-11 (Codex resumed).** User confirmed Claude workflows, watchers and snapshot helper are stopped. Continuing from NEXT.md in the existing main, SilicTS-p3 and SilicTS-s1 trees; base commit remains 448b9fda5.
  - Phase 3a: investigating the two unfinished AOT failures first; one tree at a time owns the heavy test slot. Independent read-only review covers storage accounting/shaped classes/GC.
  - Stage P: auditing the existing type-flow implementation and reconstructing its pending tests before continuing strict-typing S1a.
  - Phase 2: preserving completed implementation and review fixes; isolated iterator-generators-aot rerun remains queued.
  - No commits, flashing, serial access or billed voice-assistant runs. Board checks remain DEFERRED until the user confirms the device is connected. Current work adds no package or ABI change.

- **2026-12-11 (Codex review and direction).** The user reiterated the agreed direct typed-native route: ordinary language operations should become native operations without runtime dispatch/type lookup; kernel services remain. No additional dynamic-runtime tuning is being added.
  - Read-only Phase 3a runtime review against 58a09847fc286616fefad011c1ed2b5c1c142370 found no concrete correctness defect in storage-bound accounting, shaped class stores, JSON decoding or GC changes. This is a code-review result, not new test or board evidence.
  - Corrected roadmap claims: #1c lazy room() pruning was not implemented. Existing weak-registry scans also determine GC thresholds; a capacity-only shortcut would alter collection scheduling. Deferred in favor of typed-native work.
  - #12b changes graph hashing only. Existing try_reserve calls occur when capacity is exhausted; no reserve-policy optimization is claimed.
  - Current compiler investigations and Stage P soundness fixes are prerequisites, not a change to the agreed runtime-kernel boundary. No package/ABI change, build or board result in this entry.

- **2026-12-11 (board availability).** User confirmed they are at the office without the board and authorized firmware compilation/verification. Hardware checks remain DEFERRED; no COM46 access or flashing.

- **2026-12-11 (S1a integration review).** Added [S1a integration checklist](design/s1a-integration-checklist.md): complete cast evidence, constructor effects, explicit trusted library identity, at() result normalization and stage boundaries. This is planning evidence only; S1a implementation is not yet enabled. The static-spread question stays open and AOT guards remain until typed IR and verification justify removal. No code, package or ABI change.

- **2026-12-11 (Phase 3a isolated core validation).** In SilicTS-p3, UVM_REQUIRE_LLVM=1 tests/aot.test.mjs with test concurrency 1 passed 20/20, with 0 failures, cancellations or skips (601.7 seconds). Log: SilicTS-p3/out/codex-handoff/aot-initial.log. No production source changes were needed. The two new for-of fixtures and async enumeration fixture belong to collections-aot; their separate focused parity run is still pending. No hardware performance claim or board check.

- **2026-12-11 (review checkpoint; implementation paused).** User asked to review runtime helpers and confirm the architecture. No S1a implementation, merges, firmware builds or commits have started. All validation processes are stopped.
  - **Phase 3a:** isolated core AOT 20/20 (601.7 s); three targeted collection fixtures plus parent 4/4 (125.7 s); two new class/layout fixtures 2/2 (84.3 s). Required LLVM, concurrency 1, Node/interpreter/native O0/O2 parity where applicable. No production source change or for-of fix was necessary. Logs: SilicTS-p3/out/codex-handoff/{aot-initial,collections-focused,classes-focused}.log. Formal final reviews, firmware builds and integration remain pending.
  - **Stage P:** only SilicTS-s1/compiler/typeflow.mjs and tests/typeflow.test.mjs changed. Fixes cover erased-assertion key pruning, construction effects, constructor replacement objects and computed delete-key effects. Added conservative summary metadata with proofComplete:false; it is not sound-cast evidence. Two focused regressions passed. Earlier full typeflow run was 16/17: the old aggressive voice-assistant pruning expectation no longer holds after conservative dynamic-key handling. Final edits/tests have NOT been validated; complete this before accepting Stage P. Reviewer independently confirmed pruned/unpruned constructor replacement and computed-delete outputs with the existing interpreter.
  - **Still queued:** main checkout iterator-generators-aot isolated rerun; Stage P final focused suite, baseline package/snapshot comparisons and pending AOT batch. Board checks remain DEFERRED. No fresh size or MCU-performance claim.

- **2026-12-11 (work resumed after architecture confirmation).** User explicitly approved completing the pending Claude work and continuing the agreed typed-native plan. Final acceptance requires emitted MCU language operations to avoid shared interpreter execution helpers; native allocation/scheduling/drivers remain kernel services. Verification must inspect generated IR and linked firmware, not infer architecture from timing alone.
  - Main checkout: isolated iterator-generators-aot rerun started, the only heavy AOT job.
  - SilicTS-p3: finishing review, phase patch and build runner; no new runtime tuning.
  - SilicTS-s1: final conservative pruning tests/package evidence; inactive S1a standard-library groundwork prepared separately to preserve the Stage P comparison. No soundness enforcement or guard removal activated yet.

- **2026-12-11 (Stage P validation; S1a groundwork).** SilicTS-s1 focused typeflow suite 20/20 and application snapshots 10/10 passed (30/30 total, 70.84 s). All 42 examples compile; current no-prune package sizes match archived comparisons and the preserved voice-assistant no-prune package is byte-identical. Current VA package reduction is 3,742 bytes (216,350 to 212,608); final firmware saving is not yet measured. Evidence: SilicTS-s1/out/codex-handoff/typeflow-review.md and stage-p-packages.json. Integration/AOT batches remain queued.
  - Added planned S1a sequence access in compiler/sequence-at.mjs, compiler/library.mjs and compiler/buffers.mjs, plus tests/sequence-at.test.mjs and library-guide documentation. Array/string at() evaluates operands once, uses relative indices and returns undefined outside bounds. Buffer/PackedArray absence is normalized from the old selector null to source-level undefined; successful packed values keep exact bits. Existing opcodes only: no new runtime entry point, ABI or package format. Four focused Node/interpreter tests passed; AOT validation queued.
  - Soundness-pass and no-any standard-library implementation are underway independently; enforcement is not yet wired into compiler/index.mjs. Current Stage P summaries explicitly are not proof for removing AOT guards.

### 2026-12-11: completed isolated Phase 2 check and integrated Phase 3a

- Main isolated iterator-generators-aot passed 15/15 (14 fixtures plus parent), O0/O2, 630.1 seconds; log: out/codex-handoff/phase2-iterator-generators-aot.log.
- Applied reviewed out/overnight/phase-3a.patch into main after a clean git apply --check. The pre-merge files are saved in out/codex-handoff/main-before-phase3a.json; the real index is untouched and nothing is committed.
- Stage P integration snapshots passed 9/9 in the s1 worktree. Its remaining original AOT/batch checks are running serially before soundness activation.
- S1a groundwork includes an inactive compiler/builtins.mjs registry that binds trust to the actual selected declaration symbols/content, not arbitrary .d.ts filenames. No firmware/runtime behavior has changed from this groundwork.
- Physical timing/RAM gates remain pending: the user has no board at the office. This integration is not a claim that final typed native lowering or hardware performance validation is complete.

### 2026-12-11: integrated build verification and S1a migration checkpoint

- Main Phase 2 + Phase 3a: cargo test --workspace passed 804 tests, 0 failures, 3 ignored (71.8 seconds). Log: out/codex-handoff/main-p2-p3-rust.log.
- ES3C28P benchmark firmware compiled and passed verify-firmware: 880,864 application bytes, no external assets, GUI/network/storage/audio/thread support omitted. Widgets firmware compiled and passed verification: 1,103,056 application bytes plus 949,180 external asset bytes; GUI linked, networking omitted. Both use fast-only dispatch; physicalExecutionTested is false. Builds are under out/p2-p3/; logs under out/codex-handoff/.
- Stage P isolated core AOT passed 20/20; final targeted class/collection/iterator suite passed 63/63. The inherited broad batch was stopped intentionally after 40 passing checks and no assertion failures: its duplicate long matrices are deferred to the final merged suite. It is not recorded as a full pass. Additional bounded actual-key proofs and their regressions are being finalized before refreshing the phase patch.
- S1a SDK migrations in the s1 worktree give thread/HTTP native handles compile-time payload/kind identity, remove fabricated Canvas casts, and remove any from UI/timer declarations. Thread and Canvas probes preserve emitted packages byte-for-byte; HTTP handle-only changes also preserve bytes. The HTTP JSON response boundary now explicitly rejects JSON.stringify(undefined), adding 125 bytes in the focused package. No extra native dispatch or binding version is introduced. Soundness enforcement and the noLib switch remain inactive until migration checks pass.
- The user clarified the direct-memory acceptance example is Uint8Array, not raw ArrayBuffer. S1b/S1c must emit direct byte loads/stores, retain only unproven bounds checks, and remove bounds checks when verified range facts permit it. Inspect LLVM/MCU code for per-element helper calls, boxing and redundant conversions; compare with equivalent safe native loops. Current Uint8Array language reads remain ordinary number; PackedArray<u8> reads are u8. Do not claim the current transitional AOT path already meets this acceptance criterion.
- No commits, serial access, flashing or hardware performance claims. Final removal of shared interpreter execution helpers still depends on verified typed IR and native lowering.

### 2026-12-11: Stage P integration and enforced S1a worktree checks

- Main includes Stage P after preserving Phase 3a capture rules; combined typeflow/application checks passed35/35. Seven frozen-source no-prune packages match their saved baselines byte-for-byte. Additional bounded actual-string-key proofs remove no extra bytes from those seven applications. Stage P is not a complete type proof.
- S1a in SilicTS-s1 now selects sdk/lib/silicts.d.ts with noLib and enforces validateSoundTypes before generation, including exact builtin/native-binding identities and strict optional/override/return options. Main does not yet contain S1a. The SDK-only preview reaches zero diagnostics; example and test migrations and independent reviews are ongoing. No package/ABI change or native guard removal in this stage.
- Canvas retains readonly native-projected operations with actual receiver identity; private save/restore storage is proven from its fresh-record origin without runtime wrappers. Known nullable SDK handles use stable const snapshots. Shared.update now returns the stored frozen snapshot through the existing read boundary, correcting its former mutable callback-result assertion. This correctness change is not byte-identical.
- HTTP buffer snapshots preserve Node/interpreter behavior in10 focused offline checks and preserve the22478-byte fixture. WebSocket headers now reject explicit non-string values at the boundary; valid wire output is unchanged, focused fixture+135B. No network or device access was used.
- The JSON benchmark retains its consumed numeric id validation outside the measured loop. The compiler now recognizes checked unknown values narrowed to object & Record<K,unknown>; scalar brands and native storage keep specialized classification. Focused integration exposed further source-check false positives and legacy fixtures requiring migration; these are not recorded as a full pass.
- Buffer baseline:11783-byte package,749648-byte verified app,86795-byte static internal RAM, no external assets or GUI/network/storage/audio. Interpreter matches Node28/28 lines. Indexed accesses still call uvm_aot_buffer_op (131 buffer helper sites total); direct byte loads remain a typed-native acceptance requirement. Evidence: out/codex-handoff/buffer-native-baseline.md. No MCU timing measurement.
- User reiterated: spend more compiler time to eliminate removable MCU work, preserve safety and use selective inlining. No commits, serial access or flashing.

- **2026-12-11 (COM3 basic board available).** User connected an ESP32-S3-N16R8 basic dev board on COM3 USB OTG and authorized basic tests. It has no display/audio hardware. Port enumeration confirms COM3. A minimal isolated board profile and bounded capture helper are prepared under out/com3-native/; first buffer firmware build is running. This supersedes the no-hardware status only for those basic checks; no ES3C28P GUI/audio result is implied. S1a focused O0/O2 LLVM parity passed1/1 (44.0s), log SilicTS-s1/out/s1a/source-integration-aot.log.

- COM3 buffer build/verification passed:726144 application bytes,76987 static internal RAM, no GUI/network/filesystem/audio/peripheral drivers. Upload stopped during the read-only chip probe with no flash write: esptool reported no serial data. A direct probe confirmed the cause; user asked to enter download mode. Corrected uploader failure reporting to retain esptool stdout when stderr is empty, so this error is visible.

### Codex S1a final source pass and COM3 availability (2026-12-11)

- The user connected a basic ESP32-S3-N16R8 at COM3 on USB OTG, without display/audio. A minimal external board profile and verified buffer firmware are saved under out/com3-native. The application image is 726144 bytes with 76987 bytes static internal RAM; no GUI, networking, filesystem, audio or peripheral driver group is selected. The upload stopped at the esptool flash-ID probe with no serial response; no flash was written. Manual download-mode readiness is pending. COM46 display/audio gates remain deferred.
- S1a now enforces source rules before lowering. Exact SDK/native identity hardening passed the focused trust checks. All 42 examples pass the compile/pruning inventory (public configuration templates; no application execution), and the pruned packages never exceed their corresponding no-prune sizes. Native-capable state<T> now names NativeNumeric explicitly in its generic constraint.
- The final combined source suite found one checker crash at an assignment target without a property receiver (248/249 passed). It is being corrected before integration; the isolated AOT suite and remaining source-fixture migrations are running. These are source-proof prerequisites, not evidence of helper-free native field/index access.

- S1a isolated core AOT completed:20/20 passed with UVM_REQUIRE_LLVM=1 (522.9s). Native/interpreter parity includes UI events, examples, scalar operations, exception/finally completion, budgets, watchdogs, serial payload lifetime and external-asset relocation. Buffer/async source and interpreter checks28/28 passed, including the full buffer example against Node. No hardware timing or guard-free field/index claim is made.

### COM8 board check and typing-policy pause

The user directed the retry to COM8. Upload and flash hashes succeeded; detected16MiB flash and8MiB PSRAM. Both buffer startup/reset runs match all28 Node reference lines; no timing claim. Root paused dependent S1a source migrations/merge after the user stated no unknown types, which is stricter than the saved unknown-at-boundaries design. Scope clarification is pending; all agents and command sessions are stopped. Main and all uncommitted work remain intact.


## Approved strict-type contract (2026-12-11)

The user approved rejecting both any and unknown in application code and SDK APIs. Concrete types, resolved generics and explicit closed unions are required before native generation. Compiler analysis may use unresolved placeholders internally, but must resolve them or diagnose before emission. No catch-all replacement alias is permitted. External data is validated into declared types; errors use concrete contracts. S1a migration has resumed in SilicTS-s1; main merge remains gated on validation. This is source-contract enforcement, not evidence that typed native lowering or guard removal is complete.


### S1a merge gate: strict contracts and SSR correction

The user asked when SilicTS-s1 will merge. The integration point is the completed S1a source-contract milestone, before S1b typed IR and S1c native lowering. All42 examples compile with public configuration overlays; no private configs were read and no example services were started. The final combined source batch passed344/348: loose-equality native fixture nesting and genuine-generator completion expectations caused the failures, and their focused corrections pass. The SDK/project checker and Error catch projection remain concrete; no any/unknown escape hatch was added.

A final native declaration audit found that SSR snapshot<T>(T):T|Error was not honest: its old JSON normalization changed native numeric kinds, nonfinite values, optional fields and class objects. A bounded version2 snapshot correction is in progress before freezing S1a: preserve successful data types and isolation, reject unsupported props, keep quotas and cleanup. This is a semantic safety correction, not a claim that S1a removes native runtime language helpers. Main integration and post-merge AOT/firmware checks remain pending. No commits.


### S1a main integration

Applied the reviewed delta from frozen StageP tree bfe76effd75008afff1ebe5d965c87962f767845, rather than copying S1 compiler files over main.93 files applied cleanly; AGENTS.md, SSR guide and three test fixtures were reconciled with both sides preserved. Main Phase3 direct class construction, async handling, for-of and storage accounting remain. Before-merge files and the patch are retained in out/s1a-main-merge; the real Git index and commits were untouched.

Main SDK/project checks report zero diagnostics with public configuration overlays; all42 examples compile. Focused source/interpreter tests322/322 and classes39/39 pass. An obsolete Music renderer fixture was migrated to explicit i32/u8 state values. A snapshot metadata test was corrected to use Registry operations instead of bypassing Phase3 accounting; the production accounting assertion was preserved. Final Rust/native execution/firmware logs remain the completion gate.


### S1a merge validation completed

Main is now the active tree for S1b. SilicTS-s1 remains a backup; the initial integration patch is not a replacement for subsequent fixes in main. No commit, index update, serial access or firmware upload was performed.

Main validation: SDK/project zero diagnostics; 42/42 example compilations with public config overlays; 322/322 focused source/interpreter tests; 39/39 class tests; Rust workspace 806 passed and 3 intentionally ignored. Core AOT completed with one failing scalar-guard fixture plus its parent failure: the fixture still used prohibited any/unsafe calls, and valid explicit undefined/default arguments exposed a checker bug. The corrected fixture preserves all native assertions and passes its isolated LLVM rerun. A separate source rejection test covers the now-prohibited calls. The checker correction admits undefined only where an initializer replaces it, including tuple spreads, and excludes replaced undefined from generic inference; all 217 sound-type tests pass and independent probes found no new soundness hole. Core cases therefore pass across the full run and targeted rerun, not a claimed fresh full-matrix rerun.

SSR LLVM parity passes at O0/O2 and reset, including exact native snapshot values and async isolation. Snapshot v2 rejects v1 packages, which must be rebuilt. Buffer firmware built and passed verify-firmware: 726128 application bytes (previous baseline 726144), 76987 static internal RAM bytes (unchanged), 11797 package bytes, zero external assets; no GUI/network/storage/audio selected. Physical execution was not tested for this build, and no speed gain is claimed. Logs and verification: out/s1a-main-merge/.

The full npm suite and GUI/audio board checks remain final sequence gates. Next work is verified typed IR and native lowering; shared language-operation helpers have not been removed by S1a.


### Local checkpoint authorized after S1a integration

The user authorized a local commit of the completed native-performance and S1a changes, explicitly without publishing. This checkpoint retains the verified implementation, regression tests, SDK/example migrations and continuation documentation. Raw workflow/status artifacts, board captures and generated outputs remain local outside the commit. The preceding validation results apply; no new development, flashing or broad test run was started for this commit. Resume with S1b in main after the pending display-board checks.

### 2026-12-11 — First S1b implementation and ES3C28P checks

Added opt-in [UVM38](../spec/package-v38.md) register representations, representation-aware allocation, independent Rust verification and desktop write checks. The host verifies the package before generating fixed firmware and strips the proof table. `run --unchecked-types` skips repeated write checks only. Host AOT can use `--fixed-shape` to exercise the firmware dispatch path. Default package selection and firmware settings remain unchanged.

An initial class regression led to two compiler changes limited to UVM38. Calls reuse contiguous argument registers where safe and functions omit an unreachable implicit return when no branch or handler needs it. The corrected build passed the 3% per-operation threshold twice. Compared with the same speed settings on the earlier package, median class reads fell from 22.549 to 14.314 µs and byte indexing from 8.946 to 7.517 µs. The app shrank by 6,848 bytes with unchanged boot heap. The speed profile itself costs 17,152 bytes of boot heap on this benchmark. The [ES3C28P results](es3c28p-typed-checks.md) include the three builds, the direct-call slowdown and the variable iteration counts.

On COM46 the user confirmed both Display buttons and brightness. Other checks covered Widgets, Smart Hub, Buffer, Timers, seven stack cases, offline Music state and HTTP routes over on-board loopback. The board was left running the production benchmark with profiling disabled. Audio quality, live Wi-Fi, network streaming, WebSocket traffic and the full npm test run remain unverified.

Verified 42 UVM38 packages, compared checked and unchecked desktop runs, and exercised the GTK simulator. The final offline Rust workspace run passed 814 tests with 3 ignored. All 24 LLVM AOT and fixed-shape tests and all 60 focused compiler, CLI and firmware tests passed. Local evidence is under `out/home-s1/`. Panic and Option semantics, typed calls, verified polling and removal of shared language-operation helpers remain open. Committed locally at `e003d688b`. No publication.

### 2026-12-11 — S1b checked access and class specialization

The follow-up to `e003d688b` remains uncommitted. [UVM38](../spec/package-v38.md) now distinguishes required sequence and dictionary reads from optional access. The interpreter and AOT support fatal panic and non-null unwrap, array append and truncation, checked fixed-size views and optional relative reads. Invalid indices preserve the failing operation's PC. Host source lookup accepts duplicate function names only when the possible sites agree. The old package selection and standard firmware profile remain unchanged.

The compiler removes a proven non-null check from native execution and preserves instruction accounting. An indexed value still crosses a checked boundary. An exact-kind match can feed native arithmetic. A mismatch resumes after the read without repeating it. Simple plain-class constructors can define fields directly from parameters, and eligible methods that ignore their receiver can use scalar kernels. Dynamic construction and calls, tagged storage and legacy operation helpers still exist. Explicit tag and conversion operations, verified polling and typed call boundaries are the next S1b work.

The Rust workspace passed 826 tests with three ignored. The required LLVM run (`UVM_REQUIRE_LLVM=1 npm run test:aot`) passed all 22 tests. The focused Node suites passed 23 compiler, debug and execution tests plus five scalar-read tests after migrating obsolete `any` fixtures to concrete types and testing rejection of unsafe views explicitly. All 42 offline examples compiled and passed host verification with public configuration overlays. The full npm suite remains open.

Six fatal cases matched between host executors and the ES3C28P test image. All three production runs after the compiler changes passed the 3% per-operation limit. The [board report](es3c28p-typed-checks.md#checked-access-and-class-specialization) includes the intermediate regressions and memory figures. The board remains on the unprofiled production benchmark. Local artifacts are under `out/home-s1/` (`panic-final`, `bench-clean`, `bench-seq`, `bench-reload`, `bench-class`).

#### Desktop register-check overhead

The release headless interpreter ran each UVM38 package in ten pairs. Run `uvm-runtime app.uvm --benchmark N --warmup 30` once with default checks and once with `--unchecked-types`, alternating the order between pairs. Each iteration resets the app. The table gives the median of the ten paired percentage changes. Each pair had identical logs and instruction counts. Loading and snapshot encoding are outside the timer.

| Example | Resets per run | Checked vs unchecked |
|---|---:|---:|
| Buffer | 2,000 | +2.59% |
| Classes | 500 | +1.22% |
| Collections | 1,000 | −0.95% |
| Packed memory | 3,000 | +2.04% |

These four cases stayed within the 15% target. A concurrent host LLVM test run adds timing noise. Treat small differences in either direction cautiously. The timings cover the desktop interpreter only. Raw samples are in `out/home-s1/seq-simulator.log`.

### 2026-12-11 — S1b call contracts, checkpoints and direct methods

The combined change adds tag masks, boxing and checked unboxing, verified signatures and checkpoint placement in [UVM38](../spec/package-v38.md). The experimental suffix now requires feature word `0x101`. Rebuild UVM38 artifacts made with the register-only schema. Existing legacy packages and the default version selection are unchanged. The host derives the proofs independently and the builder strips them from fixed firmware.

Closed-instance analysis can convert a method lookup into a direct call. Only small numeric return expressions are inlined in loops, with a limit of two sites per helper. Dynamic method replacement still works via the conservative path. A possible rule restricting it remains a discussion item. S1c still needs to remove the remaining duplicate managed bodies. S2a and S2c need to address layouts, accessors and direct sequence storage.

The combined Rust pass reached one failing test whose jump pointed at the poll intended to be skipped. Correcting that test made all 601 runtime tests pass. Earlier in the workspace run 92 AOT and 84 simulator or graphics tests had passed. The workspace run stopped at the fixture failure, so there is no new full-suite pass. All 42 offline examples compiled and passed host verification before the final leaf optimizations. The final focused register and boundary run passed 11/11, including checked, unchecked and native execution. The broader batch covered source positions, panic parity and poll insertion. One earlier register assertion expected a now-proven `u8` to remain opaque. A new derived-class test needed an explicit `override`. Both are corrected.

[ES3C28P measurements](es3c28p-typed-checks.md#direct-methods-and-loop-inlining) cover the production benchmark and the failed intermediate direct-call timings. Local artifacts live in `out/home-s1/` under `bench-contract`, `bench-leaf` and `bench-inline`. No commit or publication.

### 2026-12-11 — Declared methods and the first S1c native bodies

- Strict source checking rejects changes to declared methods and class prototypes. Class overrides and function-valued data fields keep their respective behaviors. Calls on known instances follow their actual constructor and base chain. Interfering writes or a choice of different implementations keep normal dispatch. The Wi-Fi dashboard now reads the optional LED field from its JSON dictionary and checks the value before use.
- Synchronous loop callbacks with explicit, required numeric or Boolean parameters can use an in-place UVM38 assertion prefix. AOT fuses exact assertions with native entry loads, keeping PC and accounting on failures. Fixed verified code can omit dead resume loads and avoid replay for scalar leaf depth failures. ABI v8 and feature-based default package selection are unchanged.
- A repeat confirmed a 4.9% class allocation regression in the first firmware. For a plain class that only copies one to four parameters to corresponding fields, the compiler can define the fields directly at one loop call site, avoiding the argument array and invocation. It keeps the prototype, evaluation order and normal constructor for other sites.
- Focused verification covered 96 Rust AOT tests, 261 class and source checks, the affected object coercion case and six UVM38 boundary tests. The constructor test initially counted the two deliberate zero-argument callbacks as constructor invocations. Its corrected argument-count assertion passed separately. The interpreter and native executables agreed on constructor side effects, overrides and the malformed second callback argument. All 42 example packages passed the offline compiler and loader matrix before the final constructor optimization. See the [ES3C28P measurements](es3c28p-typed-checks.md). Full npm and broader rollout gates remain pending.

### 2026-12-11 — S1c scalar arguments and read continuations

- The UVM38 compiler identifies scalar consumers before register reuse. It emits exact entry checks for eligible unresolved inputs after the four-round proof, including methods and callbacks outside loops. Known string operations and the 128-instruction expanded scalar call budget limit extra checks. Branches skip the entry prefix and polls stay outside a read and its check.
- Required fields, accessors and numeric indices can use checked reads. AOT fuses exact checks with native loads, retains the original failure PC and charges, and never repeats a completed getter. Short mixed expressions can rejoin a managed return path locally. Built-in array iteration reads the native iterator result directly. Custom iterators keep getter semantics.
- Recompiled both versions of the same benchmark source with ESP Clang for `xtensa-esp-elf`, `-mcpu=esp32s3`, `-O2` and function/data sections. Fixed LLVM output for 33 functions went from 12 duplicate strict bodies to zero, and from nine calls to `uvm_aot_enter_strict` to zero. GNU size reported 74,260 → 53,770 text bytes for the application object, a 20,490-byte reduction (27.6%). Stripped fixed data remained 2,441 bytes. Local evidence lives under `out/home-s1/read-final`. The source map hashes matched. Linked firmware size, memory use and device speed await the next board run.
- 101 Rust AOT tests and 24 focused Node tests passed across typed boundaries, polls, registers and read contracts. The new cases exercise exact 64-bit reads, a getter changing from number to string, a deliberately malformed getter result, an indirect numeric callback and built-in iteration. The same failure location and side effects were observed in the interpreter, fixed native executable and dual executable with and without a budget.
- This is still the opt-in ABI v8 path. Other sources can retain strict bodies. The benchmark IR still contains 31 checked frame loads. Their distribution is recorded in [NEXT.md](NEXT.md).

### 2026-12-11 — S1c scalar delivery and native loop locals

- Fixed UVM38 functions can receive scalar arguments during the existing entry checkpoint. Property call completion and checked sequence or buffer reads can deliver the exact result bits in the same operation. A completed getter runs once even when a type check fails. The [ABI v8 guide](../spec/aot-abi-v8.md#scalar-transfers-for-fixed-uvm38-code) records the status, tag and ownership contracts.
- Small scalar callbacks now pack just zero, one or two declared parameters. The larger path remains separate. In verified synchronous bodies, purely native locals can skip writes to the managed frame across unrelated effects. A sole managed consumer must already have a writeback site. Mixed continuations, handlers and resumable bodies keep conservative writes.
- The 33-function ES3C28P example under `out/home-s1/read-final` and `out/home-s1/locals-final` produced byte-identical 20,175-byte packages. The fixed LLVM IR lost 31 separate checked frame loads, 135 Number writes and one Boolean write. There were 1,788 direct calls to `uvm_aot_*` symbols before and 1,621 after, including calls between generated functions. These counts describe call sites before LLVM optimization, not the number of calls executed.
- ESP Clang at `-O2` for Xtensa ESP32-S3, with function and data sections, produced 53,770 → 48,444 application object text bytes (−5,326 bytes, 9.9%). The stripped fixed data image stayed at 2,441 bytes. Runtime code is linked separately. Device latency, memory use and linked size await the combined board run.
- Focused validation covered 49 runtime tests selected by `scalar`, 103 AOT tests and eight Node tests in `typed-boundaries` and `typed-read-contracts`. The latter two read-contract tests ran again after the final loop change, including execution with a mismatched getter, exact failure position, wide integers and mixed results. No board upload.

### 2026-12-11 23:36 CST — S1c nullable reads, opaque inputs and async frames

- SilicTS main checkout on `dev`, based on `e003d688b`, uncommitted. The S1c work remains opt-in. No package version, feature word, default selection or ABI version change. Rebuild experimental UVM38 packages and their paired AOT/runtime outputs together. The new read lowering can change bytecode.
- `compiler/library.mjs` emits explicit branches for eligible nullable scalar reads with literal defaults. `aot/src/lib.rs` enables the fixed lowering. `aot/src/scalar.rs` and `values.rs` preserve single evaluation, restrict mixed-result joins to safe live ranges, and select scalar inputs at fresh entry and resume. An opaque type mismatch keeps the strict fallback. A review found that a previous string could remain rooted on a numeric iteration. A loop join now requires the managed result to be replaced when necessary.
- `runtime/src/aot.rs` and `execution.rs` distinguish a completed nullish read from another representation mismatch. Indexed `.at()` retains relative index and hole semantics. The entry checkpoint uses the saved PC. A fulfilled await and a rejected await can use different masks, sharing one buffer sized to the largest transfer. Per-PC initialization relies on the verified success and exception edges. Complex subsets and unconverged analysis retain the frame probe.
- Coverage in `runtime/src/aot_scalar_tests.rs`, AOT unit tests, `tests/typed-read-contracts.test.mjs` and `tests/native-aot-numeric.test.mjs`. Logs under `out/home-s1/` include 51 scalar runtime tests (`batch-runtime.log`), 109 AOT tests (`edges-codegen.log`), and 11 read and poll tests (`optional-final.log`). The loop and async comparisons passed again in `batch-host.log`. The final two-PC change passed the single native async comparison in `edges-host.log` with a shared input in different packed slots. Repeated runs overlap.
- ESP Clang compiled the 26-function read fixture and the three-function async fixture at `-O2` for ESP32-S3. The final `resume-final.ll` and ELF object `resume-final.o` use `uvm_aot_resume_pc` and `uvm_aot_enter_scalars`, with zero `uvm_aot_register_initialized` or `uvm_aot_try_get_*` references in the object. The async function still has a strict fallback for its opaque Boolean parameter. No firmware link, upload or new board measurements. Device speed, stack, RAM and linked size remain unverified.
- Updated `NEXT.md`, `roadmap.md`, `docs/spec/package-v38.md` and `docs/spec/aot-abi-v8.md`. No AGENTS change in this increment. Use `--package-version 37` for the pre-UVM38 path. To undo this batch alone, reverse its source and test hunks together, preserving earlier uncommitted S1b and S1c work.

### 2026-12-12 00:17 CST — S1c async inputs, class fields and compiler audit

Uncommitted on dev at `e003d688b`. The comparison starts with the working tree immediately before this batch, including earlier S1c work. Opt-in UVM38 only. No runtime source, opcode, ABI, default package version or AGENTS change in this increment.

- `compiler/index.mjs` and `compiler/classes.mjs` can check selected required scalar arguments and reads in async code and declared fields or getters on `this`. Captures and receivers precede the argument window. Async signatures remain opaque. Getter dispatch, overrides and receiver evaluation are preserved.
- `aot/src/scalar.rs` checks fresh arguments once. A saved parameter keeps the local proof only if no operation, await destination or catch binding can replace it. A read and its assertion can share an exception handler if the assertion has no other entry. A throw belongs to the read. A representation mismatch belongs to the assertion and the read is never replayed.
- `aot/src/values.rs` and the scalar emitter use native consumers to decide which saved slots to restore and which managed primitive results need a native copy. Managed consumers keep the frame value. An inconclusive result keeps the checked load.
- 111 AOT tests passed in `out/home-s1/receiver-tests.log`. Four focused checks passed in `receiver-parity.log` from `tests/typed-boundaries.test.mjs` and `tests/native-aot-numeric.test.mjs`. They cover the argument window, an invalid second async argument with matching checked and native failure location and charges, fulfillment and rejection, a getter throwing on the second call, and legacy exclusions.

| Application | Functions | Duplicate strict bodies | Standalone scalar loads | ESP32-S3 executable bytes before → after |
| --- | ---: | ---: | ---: | ---: |
| Music | 316 | 51 → 30 | 156 → 140 | 685,411 → 622,110 (−9.24%) |
| Voice Assistant | 271 | 56 → 19 | 25 → 24 | 779,589 → 623,433 (−20.03%) |
| WiFi Server | 169 | 55 → 23 | 22 → 22 | 644,359 → 512,843 (−20.41%) |
| Classes | 33 | 6 → 5 | 0 → 0 | 61,191 → 59,921 (−2.08%) |
| Widgets | 41 | 0 → 0 | 0 → 0 | IR only |
| Smart Hub | 128 | 0 → 0 | 0 → 0 | IR only |
| Buffer | 8 | 0 → 0 | 0 → 0 | IR only |

Local artifacts under `out/home-s1/` include `scan-fixed.mjs`, `audit-before/`, `audit-receiver/` and the corresponding scan logs. The audit used the first package script's target for each example, external assets and example configuration files in place of private settings. Fixed-shape Xtensa IR counts are static. Loads count standalone `uvm_aot_try_get_*` sites in primary bodies. ESP Clang compiled the four changed applications with `--target=xtensa-esp-elf -mcpu=esp32s3 -ffunction-sections -fdata-sections -x ir -O2 -c`. Byte counts sum allocated executable ELF sections before linking. Runtime, linked firmware, assets, device latency, stack and RAM were outside this comparison.

Duplicate bodies fell from 168 to 77, including 58 remaining in async functions. Standalone loads fell from 203 to 186. Across the four changed applications, ordinary `uvm_aot_unbox` sites in primary bodies rose from 19 to 32, excluding entry and read error blocks. Check their execution frequency before drawing speed conclusions. Group linked firmware and board gates at integration.

Updated NEXT, roadmap, the UVM38 package spec and ABI v8 notes. Rebuild experimental packages to pick up the compiler changes. Use `--package-version 37` for legacy behavior. To revert this increment alone, reverse the corresponding compiler, emitter and test hunks together while retaining prior S1c changes.

### 2026-12-12 01:33 CST — S1c fixed native generation and application builds

Main SilicTS checkout, branch `dev`, base `e003d688b`. This checkpoint includes the checked access, call and method work listed above.

- `aot/src/ir.rs` and `runtime/src/aot.rs` bind the verified representations to ABI v9 with typed feature bit 1. The UVM38 feature word remains `0x101`. Fixed images retain descriptor v2 and omit the proof table.
- `aot/src/lib.rs` and `scalar.rs` discard candidate code that would need a second body. Reanalysis keeps explicit checks where the result is uncertain. Sparse slot transfers restore live scalars across suspension. The value and primitive adapters deliver scalar results without replaying a getter or completed call. `scalar/budgeted.rs` keeps straight-line arithmetic native between exact desktop instruction charges.
- `compiler/index.mjs`, `library.mjs`, `types.mjs` and the Rust verifier preserve the binding order for literal defaults and the distinction between a missing value and zero or false. Runtime sequence operations retain bounds checks, assertion locations and exceptions.
- `tools/aot-lowering.mjs`, the firmware builder and verifier check ABI identity, registrations, emitted IR and linked symbols. The same current package can be measured with ABI v8 using `--legacy-lowering`. No earlier package is needed for that comparison.
- The user dropped backward compatibility as a requirement. `tools/silicts.mjs` and the AOT and SSR benchmarks use `CURRENT_PACKAGE_VERSION` from `compiler/opcodes.mjs`. New CLI builds use UVM38 regardless of features and reject a pin to 37. Low-level compiler functions can still produce older format fixtures. Existing reader code remains in the tree. Use a current source rebuild for deployment.
- Updated AGENTS.md, the main readme, the plan and handoff, sound types, package v38 and ABI v5/v8/v9 documentation. See [the board report](es3c28p-typed-checks.md#s1c-typed-native-firmware) for the complete comparison.

**Verification** under `out/home-s1/` (local only)

- `s1c-workspace.log` records 883 Rust passes and 3 ignored. `s1c-policy.log` records 18 fixed firmware and stack checks. `s1c-panic-read.log` records 18 checks. `s1c-host.log` records 7. These test groups overlap.
- `s1c-combined.log` includes all five differential checks, including the 32-bit i686 leg, and nine stack checks. Its first run also found strict-source violations in eight fixtures. The repaired async case and two resume cases passed in `s1c-async-final.log`. All eight finally cases passed separately with typed errors. Twelve iterator cases passed in the original run. The two corrected iterator cases passed separately at O0 and O2 using writable callback fields. The original failed log was retained.
- `s1c-matrix.log` covers 1,464 functions across 42 examples with public configuration overlays. Fixed Xtensa IR has one primary body per function and no strict duplicates, speculative frame loads or strict transfers. This was a compile audit. The full npm sequence remains open. The older-format run in `s1c-legacy.log` was stopped at the user's direction after ten passing checks.
- All three selected CLI cases passed in `s1c-current-cli.log`. The default ES3C28P build of `examples/benchmark/main.ts` produced `bench-current-cli.uvm` with the same SHA-256 as the board-tested `bench-final.uvm`.

**Measurements and decisions**

The ES3C28P on COM46 ran the speed-profile benchmark with profiling off. Application size fell from 912,128 to 896,416 bytes. Static internal RAM stayed at 87,915 bytes. Buffer and array indexed read times fell 34.44% and 30.44%. Direct calls changed from 0.260 to 0.275 µs after subtraction. The user accepted the 15 ns difference for this comparison. Retain the normal 3% threshold in future. The slower experimental scaling shortcut was removed. The separate recursion check left a minimum of 22,160 bytes of main stack free. Captures are `bench-final-device.log` and `owner-v9-device.log`.

Offline Voice Assistant builds with the same package used 2,825,728 and 2,474,944 application bytes respectively, with 165,379 static internal RAM bytes each. The original estimate included duplicate code removed at earlier stages. See `va-legacy-check.json` and `va-v9-check.json`. Voice Assistant was never deployed. Heap layouts and raw buffer access still need separate work.

**Rollback** — Compare generated code with `--legacy-lowering` on the same verified input. To restore the previous compiler, revert this checkpoint as a unit and rebuild packages, sidecars and firmware together.

### 2026-12-12 01:49 CST — S2a scalar layouts and field access

- Main SilicTS checkout based on `94451eb2a`. Published through that S1c checkpoint to `origin/dev` with user approval. S2a remains local.
- Compiler typed-heap analysis, records and class construction select closed scalar fields. Runtime verification and execution enforce layout and field contracts. LLVM emission and firmware registration use the UVM38 HEAP bit and ABI v9 layout fingerprint.
- First checks passed for six compiler and 83 AOT library tests. The AOT log is `out/home-s1/s2a-aot.log`. Integration and device results will follow. Code review tightened receiver liveness for additional writes.
- This is the first part of S2a. General dispatch, object headers, traced reference fields and module storage remain outstanding. Revert this stage as a unit to the S1c checkpoint, retaining unrelated local edits.

### 2026-12-12 02:12 CST — S2a compact bodies, S2b typed JSON and S2c entry

- Main SilicTS checkout based on `94451eb2a`. The staged plan allows S2b to use the current object sink. The byte loop proof depends on S1c scalar facts and has no dependency on a new general object layout.
- `runtime/src/typed/heap.rs` adds owner-local leaf bodies. The compiler suppresses unobservable data class definitions. Ordinary packed objects skip cycle scans until a reference-bearing transition. The new allocation marker now passes the independent verifier.
- `compiler/json-schema.mjs` emits UVM38 constant tag 10. `runtime/src/typed/decode.rs` supplies an independently verified schema decoder. Selectors 209 and 210 cover throwing and recoverable forms. The firmware feature is selected from actual use. The Wi-Fi LED endpoint rejects extra and duplicate keys. The Voice Assistant keeps its audio scanner.
- Updated AGENTS, package and ABI specs, object, JSON, feature and source-type guides. The initial Rust libraries passed 92 AOT and 612 runtime tests (`out/home-s1/s2-compact.log`). Typed JSON passed desktop checked, fixed and budgeted execution with resets. The first compact object integration run exposed a missing verifier case, now fixed. Final parity, board and size checks follow.
- No S2 changes published. Roll back these related compiler, SDK, runtime and builder changes together to S1c, preserving unrelated work.

### 2026-12-12 03:18 CST — Native fields, sequences, calls and suspensions

- Published the requested S1c commit `94451eb2a` on `origin/dev`. Follow-up changes remain local. The [board log](es3c28p-typed-checks.md#typed-heap-and-native-loop-checkpoint) distinguishes the unchanged benchmark from extensions.
- **S2a** uses a compact owner-local scalar body, exact-width field offsets, direct accessors and private scalar fields for proven non-escaping classes. Calls through closed helper parameters and lexical `super` can resolve to the original implementation with the leaf receiver. Distinct overrides and unproved aliases retain normal dispatch.
- **S2b** validates borrowed UTF-8 buffers and views and decodes branded Base64 directly. The SDK HTTP request can carry a schema across the asynchronous body read. Dynamic JSON keeps its own bounded limits. The dashboard checks a single boolean field and rejects unknown keys. The voice fixture uses typed control messages and retains the direct audio path.
- **S2c–d** include checked byte and numeric loop windows, dense ordinary numbers, pre-sized numeric map outputs, collision-checked string switches and verified selection of firmware operations. Firmware checks every function and keeps implicit iterator dependencies. Math calls no longer allocate a vector for conversions.
- **S3a–b** include selected shared scalar kernels, stack accounting for the outlined call graph, final-use string transfers, local arrow calls, scalar callback loops and direct clock reads. The monotonic and wall clocks retain their original units and error paths.
- **S4** saves compact native-width scalar runs and retains all roots in sparse suspended frames when storage is at most half of the dense form. A 96-slot synthetic host test used 3,072 B dense, 120 B for booleans or u8, 240 B for u16, 480 B for f32 and 960 B for ordinary numbers, excluding allocation headers. Promise readiness now borrows settled values. Immediate values register directly, and a pruned scalar allocation can be reused only without other owners or weak observers.
- **S5** bounds reusable scalar storage by owner and optimizes binary64 scaling by constant powers of two on Xtensa. The exact slow path remains for exceptional values. Making it a constrained floating operation kept the compiler from speculating a software arithmetic call on the fast path.
- The synchronized host run passed 99 focused tests. Earlier failures used a stale release runtime with a newer emitter. The first integrated Rust library run after compact suspension and the new value gates passed 101 AOT and 646 runtime tests. Additional changes require their own validation.
- Open work includes general reference-bearing layouts, distinct-target virtual dispatch, complete SSA reference lifetimes, typed callback and Promise payloads, static image generation and wider allocation analysis. Preserve the SDK, package and ABI changes together when reverting.

### 2026-12-12 — Shared strings, native list operations and owner storage

- Literal string spans and packed field descriptors use version 3 of the fixed image contract. Shared immutable dynamic text caches UTF-16 lengths and fingerprints. String comparisons check actual content on a hash match. Owner-local synchronous calls now use indexed register windows in one growable allocation. Caller roots survive nested calls and unwind.
- Typed JSON checks schema-ordered keys in place, handles small integer tokens directly, and avoids temporary objects for common scalar fields. The bounded prefix reservation for mixed shapes preserves quota checks. The decoder passed 13 focused Rust tests.
- Proven numeric lists support an ordered reduction with a numeric seed, a single-register push and a pop with a literal numeric default. Indexed loops retain the original first-access checks and instruction boundaries. Near pressure the push refreshes retained storage before committing.
- Plain synchronous generator loops can step and inspect completion separately. Sparse frames store exact numeric runs and settled promises can keep small scalar results inline. Explicit generator protocol calls retain observable result objects.
- The collector can be left out for a verified scalar-only fixed program. A rebuilt ES3C28P Loop image reported `omitted-scalar-v1`, 646,912 application bytes. The linked Loop and Benchmark images passed the firmware verifier. A public-template matrix verified the packages and fixed Xtensa IR for 42 examples. The synchronized host run passed 33 focused tests before the latest push encoding.

### 2026-12-12 — Native byte stores, callbacks, acyclic firmware and board timing

- UVM38 can reuse argument ranges and copy a suffix if a prefix reaches the end of the frame. Indirect calls over 32 slots fail at the source. Closed module data permits folding readonly literal fields, and duplicate JSON schema nodes share storage.
- Buffer and DataView loops use a checked write followed by bounded native byte stores where the receiver, inputs, alignment, aliasing and results permit. The verifier keeps observable offsets, range errors, NaN conversion and unsupported shapes on their original paths. Byte-store code and the result of unaligned readback were checked on ES3C28P.
- Widget calls transfer captured arguments directly into callee slots and reuse dirty and dependency masks. Verified suspension masks release dead roots while preserving rejection and cleanup inputs. The fixed registration asserts mask bounds during the build.
- A verified acyclic opcode and import subset can omit collection from fixed firmware. Its matching desktop owner can skip collection. Omission preserves allocation limits and accounting for startup and ordinary struct fallback nodes. Source diagnostics report possible field and capture cycles independently of the proof. No weak-reference API was added.
- Board measurements exposed a cost from repeated byte accounting. A shared string records its byte length in its backing allocation. Register assignment computes the incoming charge once. A repeated numeric clock destination can be written directly after a successful sample. The time and flash effects are in the [measurement table](es3c28p-typed-checks.md#final-stage-timing-and-board-checks).
- The 42-example matrix uses public templates in place of private configuration. It compiles and verifies the package and its fixed Xtensa LLVM IR. Linked firmware and device checks are recorded separately. General calls, reference lifetimes and fallback cases still use runtime services. A direct operation in one loop does not imply that the whole application is free of such calls.

### 2026-12-12 — Final compiler, ownership and sequence corrections

- Strict checking now handles representation-preserving shared native payloads, string unions, disjoint overload inputs, discarded loop expressions and supported destructuring. Optional receiver chains retain their module object when the emitter needs the base. Arguments and independent key expressions remain eligible to fold. Corrected tests use the declared decorator types and legitimate readonly transfers. Malformed thread writes are checked separately with test-only bytecode mutations.
- The desktop profiling path clears dependent move proofs whenever it drops register representations. The collector pressure decision shares its container count with allocation, including RegExp instances and replacement plans. Capture-free callables, built-in generator and iterator methods and plain errors without a child are omitted from candidate scans. Quotas and obligations for promise resolution remain in force.
- Contiguous PackedArray reads in eligible loops now acquire an exact-kind, read-only subview. The AOT emitter uses unaligned loads of i8, i16, i32, i64, float or double. Proven dominating length comparisons avoid another per-element index comparison. The acquisition and cold checks remain. Branch entries, an overwritten bound, unstable owners, other effects and managed readers can invalidate the proof. See [ABI v9](../spec/aot-abi-v9.md#guarded-sequence-loops).
- The host firmware verifier reports direct IR helper call counts and independently lists linked ELF support symbols. The [final ES3C28P runs](es3c28p-typed-checks.md#final-stage-timing-and-board-checks) cover the production benchmark and an isolated exact-width readback. The S1c baseline for these changes is `94451eb2a` on `dev`. Rebuild the runtime, compiler, sidecars and firmware together.

#### Final integrated checks

The full npm sequence ran once at the end of the implementation batch. Its original log is `out/home-s1/s5-final-npm.log`. Type checking and the workspace build succeeded. Rust passed 993 tests with three device-only cases ignored. Node reported 1,569 passes, 98 failures and one skip in 1,668 tests. The skipped case requires the pinned ES8311 archive in the local cache. Two local TLS test processes failed to exit after setup errors. The fixtures now release their listeners on early failure.

Focused reruns in `out/home-s1/repair-*.log` cover all 98 failures. Of those, 91 match by exact test name, five BigInt cases now check compile-time rejection, one library fixture checks strict record and array rules, and one serial fixture covers typed aliases and rejects throwing raw buffers. The native WebSocket timeout passed in isolation. The full command was not repeated. The later offline Rust workspace check passed 1,001 tests with three OS audio cases ignored. The packed-array and dense-list parity tests passed on the interpreter and fixed and budgeted LLVM paths. All ten firmware-policy tests passed. The [allocation parity test](../../tests/quota-parity.test.mjs) confirmed that throwing out of a function releases its temporary objects. The checked interpreter, fixed LLVM executable and budgeted LLVM executable all reached the 1,024-container limit at the same allocation and instruction.

The final public-template check found zero source diagnostics. The offline matrix compiled and verified all 42 example packages, emitting 1,422 fixed Xtensa LLVM function bodies. Only selected examples were linked and exercised on hardware. Keep the raw local logs, private configuration and test artifacts outside the commit.

General mixed heap fields, mutable module statics, virtual dispatch tables, general reference SSA, callback trampolines, wider suspended payloads and per-type cycle candidates remain open. The verification report makes remaining helper calls visible. These results establish selected native paths and their measured costs. Whole-program native parity remains unproven.

### 2026-12-12 — Compiler proofs, retained objects, JSON and iterators

This working tree builds on `b113b641c`. Rebuild packages and firmware
together. The complete figures are in [ES3C28P measurements](es3c28p-typed-checks.md#compiler-driven-native-paths-on-december-12-2026).
The [extended entry](../../examples/benchmark/extended.ts) keeps distinct
objects alive, changes Map keys, checks iterator sums, and builds dynamic
JSON inputs outside the timed region.

**Selection at build time**

- S2a recognizes closed class families, constructors whose fields can be
  carried directly through a loop, instances held by a private array and
  startup-only mutable fields. A verified scalar allocation charges the
  owner once and writes the layout using LLVM stores. Escaping identity
  and retained aliases are tested separately from local substitution.
- S2b validates bounded literal JSON at compile time. Dynamic input uses
  precomputed schema actions and ordered stores when possible. Mixed
  records can hold packed scalars and a bounded number of managed fields.
  Plain strings collect metrics while searching for the closing quote.
- S2c handles exact-width loads and stores on eligible packed arrays and
  ordinary views. Stable Map lookups are evaluated on their first actual
  execution. Map and Set preserve insertion order during mutation. A
  private projection of a built-in iterator skips the result wrapper.
- S2d adds feature exclusions for unused object operations, probes,
  conversions and bitwise operations. Fixed firmware verifies the linked
  call tables and the selection of property helpers.
- S3a supports forward branches with exact path costs in private scalar
  calls. A host proof allows the caller's final read-only argument slots
  to overlap the callee's prefix. Handler writes, transfers, returns,
  early releases and suspension can disqualify a call. Argument placement
  increased the proof coverage from 2 to 15 of 3,294 remaining managed
  preparation sites across the example matrix. These static counts
  exclude inlined and already-native calls and do not indicate frequency.
- S3b allows scalar closure adapters where all producers agree about
  immutable captures. The general closure and callback paths remain for
  values with unknown lifetime or mutable shared identity.
- S4 retains real await ordering and error handling for private async
  iterators. A closed count generator can lower to an ordinary loop.
  General delegates retain protocol behavior, including cleanup and
  observable iterator results.
- S5 links immutable fixed tables and eligible constant pools, reuses
  bounded storage, and releases selected allocation owners from the
  verifier's liveness results. The broad temporary-release experiment
  was rejected after the board showed a regression.

**Verification boundaries**

- A final offline pass produced 42 verified packages, 1,418 fixed functions
  and 42 Xtensa object files at `-O2`. Public templates supplied example
  configuration. This checks code generation before linking. Only the
  benchmark images were flashed in this pass.
- Both ES3C28P benchmarks completed 25 measured rounds after warmup.
  Comparing the two extended runs isolates later work. It cannot measure
  the full change from the prior commit because the entry was new.
- The fast host-test link uses prebuilt non-LTO Rust libraries only under
  Node's test runner with `CARGO_PROFILE_RELEASE_LTO=off`. It records
  `testHostLto: false` in that test manifest. Normal native CLI and
  ESP32-S3 release settings remain unchanged.
- Remaining general cases, including reference SSA, persistent mutable
  statics and full callback specialization, are tracked in the
  [roadmap](roadmap.md#65-s2a-typed-heap-structs-classes-interfaces-methods).
  Peak application RAM and live service measurements require separate
  instrumented runs.

#### Integrated test results for this checkpoint

The single `npm test` run passed the strict type check. Rust reported
1,024 passed and three ignored. Node reported 1,723 passed, one failed
and one skipped out of 1,725. The pinned ES8311 archive was absent from
the local cache. The failure was the old test's hard-coded buffer-operation
filter. It omitted the new checked write selector 57 and expected 37.
The corrected test asserts the exact selectors for Buffer, Uint16Array
and PackedArray. Both tests in `tests/typed-panic-aot.test.mjs` passed
on a focused rerun, including original panic messages, source PCs, reset
and handler bypass across interpreter and both native execution modes.

The final numeric-array branch layout was adjusted during this pass.
The separate final matrix and device checks used that change.
The full suite was not repeated after the test correction.

### 2026-12-12 — Ready async continuations, numeric keys and independent range proofs

[ES3C28P measurements](es3c28p-typed-checks.md#native-iterators-and-collections-on-december-12-2026)
cover both benchmark entries, timed with the speed profile. The final
extended round measured 185.838 ms, down from 225.824 ms. The 16-value
async loop includes 17 awaits. It measured 86.500 µs per value, down
from 626.063 µs. Both final images stayed inside the 3% timing gate.
The board was left running the adaptive benchmark.

- **S2a** passes a module-local instance directly through closed synchronous
  calls. Its immediate field-only alias can reuse the incoming register.
  Repeated sealed replacements avoid a retained-heap rescan after a checked
  reservation. Escaping aliases still observe each distinct object.
- **S2b** scans four ASCII bytes at a time where possible. A special byte
  preserves the cursor for the normal escape, control or UTF-8 logic.
  Typed objects borrow matching keys and delay duplicate bookkeeping.
- **S2c** widens a still-changing numeric range and its consumers without
  discarding independent integer proofs. The final points loop uses integer
  counter arithmetic and retains binary64 for a reused accumulator.
  Native lookups can consume changing numeric keys. Built-in cursor
  projections reuse the quota bound when they cannot increase the charge.
  Tiny tables grow through 1, 2, 4 and 8 entries with an exact-fit fallback.
- **S2d** omits the feature-gated scalar allocation reference for field-only
  programs. The field ABI stays available when the program needs it.
- **S3a–S3b** allow nested scalar branch functions with exact executed-path
  charges and bounded call depth. Immutable captures can become leading
  scalar arguments. An LLVM source audit of the 42 example entries still
  found 3,287 managed preparation sites, including 15 borrowed windows.
  These are static sites before optimization. They do not count executed
  calls, and general reference SSA remains open.
- **S4** proves a private numeric async iterator, snapshots each result before
  its await and preserves the final step. A resumed task can keep its native
  frame if its continuation is next. A decline leaves the job unconsumed.
  The compiler can defer the remaining loop spills to the suspension branch.
  Queued work, cancellation, worker failures, job limits, GC, quota and
  profiling continue to apply.
- **S5** links fixed record layout references directly into eligible constant
  pools. Ordinary packages still validate each layout. Two exact-size scalar
  blocks can coexist within the existing 256-byte per-owner cache limit.

#### Verification of the native continuation changes

The 42 example entries generated 1,418 fixed functions and 42
optimized Xtensa objects. A separate registration check used embedded
display assets, a retained class array and an ordinary object with native
field reads. It confirmed that layout constants reached the flash pool
and that field access alone omitted the packed allocator. The two
benchmarks and [muted Music playback](es3c28p-typed-checks.md#music-playback-memory)
ran on hardware. Music gained 6,100 bytes of minimum free internal memory.
Its application grew by 60,912 bytes with the same external assets.

The [seeded differential check](../../tools/typed-fuzz.mjs) compares Node,
the checked simulator, fixed-shape native execution and budgeted native
execution across reset. Seeds 0, 5359416 and 4294967295 passed. Its
host-only non-LTO link used a separately built matching Rust library.
To reproduce one seed in PowerShell with the normal host build, run

```powershell
$env:SILICTS_FUZZ_SEED = '5359416'
$env:UVM_REQUIRE_LLVM = '1'
node --test tools/typed-fuzz.mjs
```

The final `npm test` run passed the strict check, 1,038 Rust tests
and 1,737 Node tests with no failures. Three opt-in Rust tests for live
microphone and speaker endpoints stayed disabled. The only skipped Node
test required the pinned ES8311 archive. The builder downloaded the
archive from Espressif and verified its SHA-256 before a focused
`node --test tests/audio-codec.test.mjs` run passed. The complete run
used normal host linking. Use PowerShell environment assignments and a
separate matching Cargo target directory for non-LTO host checks.

## Native performance follow-up

The ES3C28P measurements and comparison method are in the
[board report](es3c28p-typed-checks.md#native-performance-follow-up).
The compiler selects the specialized code. A cast alone cannot justify
removing an observable operation or a safety check.

### Implementation checkpoints on dev

- `9cd853073` covers async iteration, typed JSON, class construction,
  collections, borrowed references and selected native imports.
  The compiler recognizes private iterator steps, proves when a ready
  result can be discarded and avoids spilling unchanged scalar locals.
  The owner still respects other jobs, the wait budget, cancellation,
  exception edges and async-from-sync ordering. Timer wakeups and
  checkpoints share the ESP32 owner's tick history.
- For JSON the compiler can plan ordered fields and stage stable arguments.
  The decoder checks the input and can charge a bounded transaction, with
  exact accounting near pressure. Plain strings use aligned scans and
  defer hashing the tail. The result retains normal identity and aliases.
- Eligible classes with a finite set of declared implementations can use
  direct targets. A sealed allocation immediately transferred into an
  array can share storage with three other records. Each record retains
  distinct ownership. In the speed profile, the heap bounds space
  reserved for vacant scalar slots at 8 KiB per owner. This bound
  excludes allocation headers and bookkeeping.
- Numeric Map and Set lookups can use a verified dense receiver while it
  is stable. Private cursor projections advance once. The fallback handles
  mutation, different shapes and escaped results. Fixed native bindings
  resolve each ABI2 signature at build time and check buffer aliasing.
- `48f40281f` adds [optional host panic symbols](../debugging-and-profiling.md)
  for six typed traps. The compact firmware form needs its matching host
  metadata. The default retains readable diagnostics.
- `56a652f5f` reuses synchronous callback storage and folds directly awaited
  private scalar Promise resolutions. The await remains a real checkpoint.
- `5de1de93a` isolates live loop registers, reuses a stable switch dispatch
  after its first evaluation and forwards balanced numeric push/pop pairs
  after the first checked pass. It also tightens JSON storage bounds and
  reuses only a retired, uniquely held result. See the [ABI notes](../spec/aot-abi-v9.md)
  for the guard and ownership rules.

### Verification

The speed-profile preflight passed 749 runtime tests and 118 AOT tests.
Two focused Node batches passed 15 tests each. Offline compilation verified
42 example packages. Xtensa Clang produced 42 objects containing 1,418
application functions. Six registration checks covered fixed constant
pools and selective inclusion of typed heap support. The board checks
covered the three benchmark entries and a build with host panic symbols.
No live account, microphone or external service was needed.

The December 12 `npm test` run on the code through `5de1de93a` exited
successfully. Strict type checking and the workspace build passed.
Rust passed 1,065 tests with three opt-in microphone and speaker tests
ignored. All 1,763 Node tests passed, with zero skipped or cancelled.
The host checks required LLVM and used `CARGO_PROFILE_RELEASE_LTO=off`.
That host override did not apply to the board measurements.

General reference SSA, escaping asynchronous captures, unrestricted
virtual dispatch and arbitrary composite flash constants remain outside
these proofs. See the [remaining work by stage](roadmap.md#remaining-work-from-s2a-to-s5)
for the next implementation tasks and acceptance checks.

## Native follow-up on dev

### S3a · borrowed selections

Single-test leaf functions can return a selected argument without building
a managed callee frame. The compiler follows both paths through temporary
copies, and AOT verifies the condition and return slots. The owner of a
dead argument can transfer it on successful publication. Parent loans,
exceptions and observable side effects keep their checked behavior.
Four focused Rust checks and 15 Node checks passed across the borrow,
quota, stack, conditional reference and ready-job cases. The existing
object-based stack planner reads the optimized call edges. General
reference SSA and more complex ownership joins remain open.

### S2a · class layouts and overrides

Module receivers can flow through local immutable alias chains, read-only
consumers and additional mixed records. A closed helper with at most eight
possible layouts numbers the layouts once and reuses the selector across
callers with different choices and orderings. The generated calls branch
directly to the known implementations. The focused class and retained-array
checks passed with the interpreter and LLVM. Open targets and mutable
escaped aliases still require ordinary dispatch.

### S3b and S4 · captured cells and iterator cleanup

Eligible synchronous arrows pass initialized mutable cells as hidden
arguments. Their callers and observers see the same writes on normal
returns and throws. Capture discovery also accepts the optional set of
unreachable declarations supplied by the pruning pass. Async iterators
with private state, expression arrows or an observable return method can
skip redundant protocol lookup. The compiler keeps getters, awaited close,
rejection precedence and observable result identities. The combined
class, local arrow, retained-layout and iterator batch passed 30 tests.
Callbacks that escape and unknown protocol shapes retain managed state.

### S2c · private cursor steps and callback projections

Pure callbacks can reuse the selected element and the captured length. Typed views can use direct indexing and seeded reductions omit the first-element branch. A private synchronous iterator step snapshots both fields before any alias can advance. Escaped steps still have identity. Native numeric cursor expressions include division, remainder and unary negation. The sequence projection, numeric list and AOT parity checks passed as part of a combined 16-test run.

### S5 · immutable BigInt pools

The fixed-image emitter and linked constant loader agree on the inclusive signed 64-bit range. Larger values and owner-dependent descriptors keep the materialized pool. The two linked-image unit tests, emitter boundary test and language feature checks passed. This changes constant placement and does not require BigInt support in programs without BigInts.

### S2d · application reachability

Follow resolved symbols from startup effects and retained declarations. Dead pure module constants, literal tables and callback chains stop rooting classes, captured cells and function bodies. Static function tables follow only the selected members. Keep class bases, runtime object escapes, initializer effects, temporal dead zones, callbacks and computed calls. Use `--no-prune` as a control.

38 targeted checks passed, including the [linked fixture](../../tests/firmware-pruning.test.mjs). Its two live markers were present in application.uvm, firmware.elf and firmware.bin. The unused method, accessor, field, static data, helper and callback markers were absent. The separate platform audit found generic hardware paths in the original linked image.

### S2b · reordered telemetry and short decimals

The typed decoder accepts a permutation of up to 16 required flat fields
without an intermediate object. Only out-of-order keys need a lookup mask.
Each result preserves wire order without changing the ordered schema cache.
Short decimal fractions use exact integer operands and a single division.
On any miss the ordinary decoder still checks shape, limits and offsets.
Both raw and typed parsers reject signed or malformed Unicode escapes.

[Telemetry fixture](../../tests/fixtures/typed-json-benchmark/README.md)
on ES3C28P at 240 MHz with the speed profile. Each value is the median
of three batches after warm-up, in microseconds per decode, 64 per batch.
The fixture retains a previous record and checks a 64-bit ID.

| Payload | Bytes | Before | After |
|---|---:|---:|---:|
| Schema order | 128 | 42.172 | 39.984 |
| Reordered | 128 | 131.453 | 78.875 |
| Escaped text | 134 | 56.734 | 54.109 |

These are in-memory results. The test does not force a heap region or include
I/O. The 22 decoder tests passed, including duplicate fields, malformed keys,
negative zero, failed scans and error positions.

### S2d · inherited members and linked dependencies

Reachable classes that never construct an instance, including through a
subclass, keep their identity and prototype without a constructor closure.
Consecutive literal instance overrides and hidden static literals can drop
a base value under a closed hierarchy proof. Preserve reads during
initialization, protocol behavior, deletion, sibling use and key order.
The inheritance and pruning batch passed 10 checks across the compiler,
interpreter and both AOT modes. The [linked image checks](../firmware-size-audit.md)
also confirmed both overrides, the getter, static and instance `super` and
child field values on ES3C28P.

Select descriptor, prototype, conversion and reflection paths from verified
operations. Select platform trait implementations, callback entry points and
cleanup by actual I/O use. The verifier checks the manifest and linked
symbols. The identical 1,717-byte two-method package saved 80,096 B of
application flash and 11,204 B of static RAM on ES3C28P. Reference-target
builds verified the four-port fixture and the GPIO example without flashing
them. The Display test image handled two coordinate inputs and brightness
100 → 80 → 100 with four fault-free snapshots on ES3C28P. Console injection
does not test the physical touch sensor.

### S2d · final function reachability

The linked benchmark exposed an original generator body after all uses
had become counting loops. Start from the remaining startup, UI and device
callbacks and follow the emitted calls and closure creations. The compiler
now discards unreachable bodies and rebuilds the surviving tables before
register allocation. A generated switch table ID has its own relocation
site even if its value is shared with an ordinary numeric constant.

The [three regression cases](../../tests/post-lowering.test.mjs) cover
surviving direct and saved calls, source lines, handlers, class methods,
field keys, string switches and UART events. Comparing 42 public example
packages found one changed entry. The adaptive benchmark lost its inlined
helper and remained executable. The extended benchmark also lost the
unreferenced generator, dropping from nine LLVM bodies to eight. The two
linked inheritance and class fixtures were byte-identical to their tested
packages.

### S2c and S4 · bounded accumulators across loops

The AOT range proof now combines per-instruction writes from independent
bounded scalar loops. A slot is eligible only when every write fits, including
resets. An incoming argument, an omitted write, a fractional or opaque result,
an exception edge or an unproved reentry cannot establish that proof. The
trace consumes compiler fuel and never depends on the value of an await.

All 120 AOT tests passed in the isolated build. The protocol comparison
against Node still checks cleanup and ordering. Its structural assertion now
counts eight await sites, including the live next and return operations for
the private iterator and the full protocol for an alias. All nine cursor
tests passed on rerun. The latest ES3C28P build measured 106 µs for first
response, 5.125 µs per short step and 2.742 µs per steady step over 25
rounds. The extended benchmark's synchronous generator step fell from
0.641 to 0.328 µs. The post-load async result varied between runs.

### S2d · three-level inheritance

The field liveness pass now checks the closed family and proves overwrites
one parent-child edge at a time. A live middle object or an inheriting sibling
retains its value. A named chain of consecutive literal overrides can lose
both earlier values. All seven inherited-field cases passed, including the
interpreter and native checks for construction effects and key order.

All eight firmware pruning cases passed with both linked images supplied.
The three-level fixture ran on COM46 with the inherited getter, two concrete
overrides through a base reference, instance and static super and the final
child data. Both hidden versions of the static and instance strings were
absent from the package, ELF and binary. All 42 public-template example
packages were byte-identical to the previously verified compiler output.

### S2a and S2d · inherited initializer reuse

For proven forwarding-only classes the generated definition reuses the
initializer of its evaluated base. Distinct class identities, normal
prototype lookup, explicit setup and necessary super environments remain.
This removes a generated function and an invocation on each construction
through that level. No new VM instructions or runtime features are needed.

The three-level fixture dropped three functions and 1,744 application bytes
with identical observable output. The separate computed-key case ran again
on COM46, preserved the two super calls, getter, key order and JSON output,
and excluded the unused sibling marker in the package, ELF and binary.
All 42 public-template example packages stayed identical. The focused
class run passed 54 cases. Its new forwarding test initially used an invalid
field initializer. Reading the inherited property after initialization fixed
the fixture and the focused rerun passed on all three execution paths.

### S2d · disabled branches

The solver, dependency walk and emitter share one branch decision for
literal Booleans and earlier inert module flags in the same statement
list. A mutable or captured binding or an effectful condition stays live.
Adding disabled calls to a base method, an accessor, an override and an
unused subclass left the verified board package byte-identical. The 11
pruning tests passed, including both actual ELF and firmware binary checks.
All 42 public-template example packages still match.

### S2c · current-index callback coverage

The full suite found that the old negative case for `source[i]` was now
eligible for the dense map path. The new positive case checks the compact
source, absence of a closure and the result `2,4`. An alternate index
`source[1 - i]` still exercises the general path. The two affected files
from the full run, including the async iterator checks, passed 76 of 76
tests when run together after the corrections.

### S2b · large escaped telemetry

The typed decoder counts and validates long escaped ASCII strings before
filling one allocation with the text and its cached metrics. Short strings,
Unicode and malformed or over-budget inputs keep the normal decoder and
its error positions. All 58 focused Rust JSON, text and decode tests passed.

The [ES3C28P probe](../../tests/fixtures/typed-json-benchmark/psram/README.md)
verified the borrowed input regions and held a previous result live. An
18,664-byte PSRAM request fell from 5,351.25 to 2,436.50 µs per decode.
Additional internal heap fell from 34,712 to 14,224 bytes. The diagnostic
image grew by 896 bytes with unchanged static RAM. The 131-byte internal
request took 90.00 µs, down from 94.25 µs, with the same 224-byte heap
increase. See [measurements and limits](es3c28p-typed-checks.md#large-escaped-telemetry-in-psram).

### Integrated verification on dev

The single final-stage `npm test` passed type-checking, builds and 1,071
Rust tests. Three system audio tests were ignored. Node passed 1,795 of
1,797 tests. The command exited with two outdated code-generation
expectations. The async iterator case now emits eight awaits and the
current-index map case qualifies for direct code. The corrected files
passed all 76 tests together, including observable behavior and fallback
checks. There was no second full run.

Supplemental checks covered 120 AOT tests, 58 focused Rust JSON and text
tests and 11 pruning tests with actual linked images. The 42 public-template
examples compiled through LLVM to Xtensa objects at `-O2` with 1,415
functions. Their packages remained byte-identical after the final
inheritance and disabled-branch changes.

On the ES3C28P, the [three-level class fixture](../firmware-size-audit.md#checking-reachability-in-the-linked-image)
kept both overrides, inherited accessors and super calls. Removing three
forwarding bodies saved 1,744 bytes with unchanged static RAM. The
[device measurements](es3c28p-typed-checks.md#compiler-reachability-and-numeric-loops)
include the variable latency of async work after a CPU-heavy loop and the
flash cost of the large-string optimization. The Display image was restored
on COM46. Console events verified increment, reset and brightness from
100% to 80% and back. No physical touch was required for that check.

The [roadmap](roadmap.md#remaining-work-from-s2a-to-s5) separates verified
coverage from remaining proof and measurement work.

## Native ownership and specialization follow-up

### S2a · stable aliases and inherited calls

Block-local records and eligible classes can share field registers across
alias chains. Every use must stay in the same activation with no identity
observation, rebinding or capture. Alias declarations are elided only if
the root actually receives slots. Stable lexical receivers can reuse a
selector. When every possible assignment resolves to the same inherited
implementation, dispatch needs no selector.

The focused heap tests passed 67 cases and the class plan tests passed 11.
Coverage includes different overrides, replacement of a binding, shared
updates through aliases and cases that must retain object identity.

### S4 and S2c · iterator state and projections

The compiler now recognizes private factory state, exclusive constant
aliases, abbreviated iterator results and counted generators with stable
bounds. Async-from-sync iteration preserves the Promise turns for next
and close. A private cursor step can share its field snapshots across up to
16 aliases. Escaping results and observable operations retain the protocol.

The iterator and sequence suites passed 29 checks. The added fixture
matched 59 lines from Node in the interpreter, fixed LLVM and budgeted LLVM.
For this synthetic input the package changed from 27,849 to 13,392 bytes
and from 23 to 18 functions. This measures package size only.

### S3a · borrowed decision trees

Compiler normalization and independent LLVM analysis now recognize up to seven
pure Boolean selections of parameter references. The selected leaf carries its
own PC, charge and transfer bit. Caller ownership remains live on failure.
Mutation, suspension and throwing paths use regular calls. Rebuild ABI 9
artifacts as a pair.

Rust ownership checks and the interpreter and LLVM reference cases passed,
including a shared return and a Boolean that lives in a frame slot.
On ES3C28P the [reference probe](../../tests/fixtures/reference-ownership-benchmark.ts)
measured 15.99 versus 19.53 µs for a two-way choice and 41.02 versus 53.32 µs
for four ways, including the index read and accumulation. The same firmware
also includes the block-local callback improvement. See the combined report
in [hardware checks](es3c28p-typed-checks.md).

### S3b · block-local callbacks

Allow a small numeric arrow to read a proven live parameter or earlier
local and update one binding in its original activation. Cap substitution
at two sites. Preserve the closure when a reference escapes or crosses a
function boundary. The focused suite covers nested handlers, iteration
lifetimes and mutation. ES3C28P measured 10.78 versus 26.52 µs per captured
counter iteration. The combined S3a/S3b probe used 566,528 versus 573,280
flash bytes and unchanged 76,271 bytes of static RAM.

### S2c · packed callback blocks

Lower up to three pure local declarations into the existing packed array
map, filter and reduce loop. Preserve numeric conversion boundaries and
reuse source and index aliases only when the original slot is proven.
The [packed callback tests](../../tests/packed-blocks.test.mjs) compare
overlapping subviews, observable writes and 64-bit results across executors.

### S2d · separated overrides

Walk the reachable family across intermediate classes before discarding
an overwritten definition. Keep construction effects, intermediate
observations, direct base construction and sibling key order. The
[inheritance tests](../../tests/inherited-fields.test.mjs) passed, including
LLVM execution of a deep family and negative cases for other branches.

### S5 · private string choices

A conditional string literal used exclusively by matching switches can
stay an ordinal. Direct const-enum cases can join the string table. A
loop may reuse a proven immutable selector. Mutable, captured, escaped
and effectful cases keep normal evaluation. The [switch tests](../../tests/string-switch.test.mjs)
cover matched and unmatched arms, fallthrough, mutations and host LLVM.
The combined focused batch for S2b–S5 passed all 35 checks.

### S2b · exact escaped text and nested telemetry

The compiler now plans the leading required fields of eligible optional
records. Wire order, omitted keys, quota and failure offsets retain their
ordinary behavior. The decoder predicts the byte length, validates each
escape while filling one allocation and publishes only on an exact match.
A failed prediction uses the original cursor. Short strings finish their
hash immediately. Only a longer value can have an unread hash suffix.

An initial two-validation implementation took 5,197 µs per nested packet
and was discarded. A short-input regression found during hardware checks
led to direct handling of short ASCII and Unicode escapes. All 751
runtime library checks passed after the final adjustment. On the
ES3C28P the 18,531-byte case fell from 4,304.75 to 3,606.75 µs per decode
and the internal heap increase fell by 10,108 bytes. The two small
cases improved as well. See [the comparison](es3c28p-typed-checks.md#ownership-and-specialization).

### S4 · private iterator measurements

The [private-state benchmark](../../tests/fixtures/private-iterator-benchmark.ts)
moves each index inside its iterator factory. Compiling the same source
with 2ab92118e and the new compiler reduced the package from 4,046 to
2,669 bytes and removed six factory and next functions. Both packages
used the same current firmware backend. ES3C28P medians over rounds 2–26
were 1,118 → 103 µs to finish an empty stream, 322.125 → 5.063 µs per
value for 16 items and 314.227 → 2.750 µs per value for 512. Regular
await and scheduler paths remain for actual pending work. The result
applies specifically to private scalar iterator state.

### S5 · compact fatal diagnostics

The existing `--panic-sites host` switch can replace eleven more fatal
execution messages with C1–C11 at build time. No new checks on successful
calls. The ordinary device configuration still prints full diagnostics.
The offline decoder requires a marked manifest and an exact fatal line.
Tests compare all eleven entries with the Rust definitions and check
ordinary suffixes, unknown codes, source PCs and unmarked captures.

The ES3C28P private iterator probe, with the same package and idle
acknowledgement in both variants, measured 593,664 bytes in device mode
and 593,392 bytes in host mode. Static internal RAM was 76,359 bytes in
both. Device / host medians were 112 / 115 µs for the empty stream,
5.188 / 5.000 µs per value for 16 values and 2.748 / 2.742 µs for 512.
These figures compare diagnostic settings only. Keep host mode opt-in.

### S3a · shared reference suffixes

The compiler intersects slot origins on incoming forward edges. AOT
independently proves the graph and chooses a slot in SSA. Each edge
adds only the difference in entry depth for that path. A shared tail
appears once, with the original return PC. Conflicting aliases, mutations,
catch handlers and back edges retain the ordinary call.

All 120 emitter unit tests, 17 reference and stack checks plus a separate
32-path, two-join case passed. The fixed and checked executors preserved
writes and aliases. The [join probe](../../tests/fixtures/reference-join-benchmark.ts)
on ES3C28P took 38.971 µs per operation versus 48.182 µs before. The same
25 rounds produced the sum 2,176. Static internal RAM stayed at 76,271
bytes. The application grew from 563,680 to 564,848 bytes, including the
first use of the reference forwarding bridge. The ordinary function
table still retained a callable body with no remaining direct callers.

### Deterministic owner progress check

The single integrated run passed the type check, 1,077 Rust tests (three
ignored) and 1,824 of 1,825 Node tests. The owner notification fixture
assumed the main timer would run before a worker finished sleeping for
20 ms. The capture showed every queue operation and result was correct
but no tick had been observed. Have the worker wait for the first owner
timer notification with a bounded timeout. A blocked main owner still
fails the test. All 24 tests in `tests/threads.test.mjs` passed on
rerun under compiler load. No production thread behavior changed.

### S2d and S4 · fixed entry points and async checkpoints

A single set of external roots drives the verifier and [fixed call
selection](../firmware-size-audit.md#checking-reachability-in-the-linked-image).
A verified synchronous target that cannot be called indirectly no longer
roots a second adapter or the original body through the table. The fixed
loader preserves IDs. The checker compares each placeholder with its
proof and checks the linked symbols. Among 42 checked example packages,
292 of 1,415 IDs could omit the table reference. Five of those had no
direct LLVM callers. The shared-tail probe dropped 304 application bytes
and retained the same static RAM. Its linked ELF omitted function 2.
The [depth probe](../../tests/fixtures/reference-depth.ts) reached the
32-frame bound and also called the same function directly and by timer.

The pinned ESP32 owner can resume as soon as its own idle task runs.
This applies at the existing async checkpoint after a long busy stretch.
A timeout, unavailable hook or stale notification cannot bypass required
idle service. The semaphore is independent of device notifications.
The helper and its storage are selected at build time. A synchronous
image stayed at 549,424 application bytes and 76,239 static RAM bytes.
The extended async image used 180 additional static bytes. No change
to explicit scheduler or thread yields, Promise order or watchdog feeds.

All 753 runtime unit tests and the 11 focused firmware policy and
owner checks passed. The native harness covered disabled, unpinned,
pinned, timeout and stale signal paths. The linked ES3C28P checks
included inherited calls and a mixed direct and timer callback.

### S3a and S4 · native scalars across async effects

The compiler can omit a writeback at an unrelated effect if every managed
reader is already covered and each suspension either kills the value or
still writes it. The logical suspension masks include the rejection edge.
Missing masks, unsupported operations, catch destinations and generators
stay conservative. Ready awaits preserve the native value. A declined
probe still publishes the original suspension inputs before retrying.

The [async test](../../tests/async-aot.test.mjs) covers a redefined local
read only in the second await's catch. All 122 emitter unit tests, ten
fixed firmware tests and 40 targeted Node tests passed. Fixed dispatch
was verified offline on 42 example packages. The public async benchmark
went from 62 to 17 static number write sites in the fixed LLVM. On the
ES3C28P the first response took 97 µs and a stream of 16 took 4.563 µs
per item. Keeping the old writes at every other effect had taken 5.313 µs
per item in the intermediate build. No reduction in Promise checkpoints.

### S2c · stable public iterator windows

A backward check proves the argument slot and owner already hold the
same cursor on every incoming path. A one-operation numeric step can
skip copying the iterator and current sum. The preflight checks the old
sum temporary before any advance. A failed preflight still executes the
real copies and can then use the original numeric step. Retaining that
second chance fixed an 8-key slowdown when the first iteration overwrote
a managed value. The emitter limits both paths together to eight sites.

The [projection tests](../../tests/collection-projections-aot.test.mjs)
cover replacement partway through a loop, insertion order after mutation,
value defaults and exhaustion. The final linked ES3C28P benchmark measured
9.250, 3.781 and 3.191 µs per key at 8, 64 and 256 keys, respectively.
The earlier revision took 10.625, 5.594 and 5.148 µs. The main benchmark
emitted identical LLVM before and after this final change.

### S2a · wider inherited families

The compiler groups local assignments by complete visible member identity.
A shared method remains direct even beyond eight concrete layouts. Distinct
getters and setters still distinguish groups. Two contiguous targets now
split at the actual change of implementation, so each has one call site.
More than eight distinct tables keep ordinary dispatch for varying targets.
The compiler still validates every write, including the last override.

The [family probe](../../tests/fixtures/receiver-families.ts) exercised
twelve receivers with independent method and getter overrides. Per pair
the median fell from 156.245 to 40.201 µs on the ES3C28P. Application
bytes rose from 599,840 to 600,096. Static internal RAM stayed at 76,271
bytes. All 90 class, inheritance and typed heap checks passed. Compiling
42 existing examples again produced byte-identical packages using public
configuration templates.

### Handoff after the ownership and specialization pass

The [roadmap](roadmap.md#remaining-work-from-s2a-to-s5) separates the
implemented cases in all eight stages from the proofs and live tests
still needed to broaden them. See the [hardware measurements](es3c28p-typed-checks.md#ownership-and-specialization)
for the controls, time per operation, stack and memory scope, and where
the firmware grew. The final main and extended benchmark medians stayed
within the 3% timing gate. Main array map rose 2.8%. The extended and
standalone async workloads improved.

One full `npm test` run found the owner timing race described above.
The corrected suite passed separately. Subsequent changes were checked
using the targeted Rust, LLVM, interpreter and firmware tests recorded
with each change. The final 42-example compilation used public templates
and reproduced the package bytes checked by the fixed-registration pass.
No live service, audio stream or microphone was required. The ES3C28P
was left on the Display application at 100% brightness after four
fault-free console-driven snapshots.

### S2c and S3b · native Number masks and shifts

The compiler and verifier derive Number results from the same operand
windows. The scalar emitter and dense numeric callbacks use LLVM integer
operations for proven inputs. Proven low words and masked bounds avoid
conversions. General binary64 values use a defined low-word conversion,
including large magnitudes and non-finite inputs. BigInt and unresolved
sites keep their own operations. Fixed firmware drops the managed bitwise
path only with an emitter proof covering every site. Five new simulator
and LLVM comparisons passed. The [ES3C28P probe](es3c28p-typed-checks.md#native-bitwise-operations-in-calls)
measured the callback at 0.142 µs/op, down from 10.780.

### Strict ordinary number inference

The checker joins numeric evidence across assignments, captures,
destructuring, unannotated function results and class field writes.
Diagnostic 98016 asks for a numeric annotation where the representation
is ambiguous. Explicit number stays binary64. The source check adds
no MCU decision or tag. Mixed animation, audio and numeric test values
now state their contract. Checked the project, acceptance and rejection
cases and the compiler entry point, including a bare let with two
proved numeric stores.

### S2a · wider inherited dispatch

Known receiver families use up to sixteen distinct method tables. Ordered
argument and receiver snapshots share one call window. A balanced selector
has at most four comparisons and repeated targets share a call site.
Unknown receiver sets keep checked dispatch. Nine focused tests passed,
including the 17th-table fallback, mixed receivers, accessors and reset.
On ES3C28P the twelve-implementation fixture improved from 75.984 to
24.874 µs/call. Application bytes went from 592,496 to 593,248 and
static internal RAM stayed at 76,271 bytes.

### S2b · planned optional fields and wide JSON

The compiler puts the optional flag in bit 7 of each verified scalar
action for flat records up to 64 keys. General and nested schemas retain
their existing field plans. Reordered flat input uses a bounded mask
and wire permutation outside recursive frames. Missing keys occupy no
slot. Full schema order alone qualifies for shape caching. The new
22-field mixed fixture also checks retained values and the exact u64 ID.
All 27 targeted decoder tests and 16 schema tests passed.

### S2c and S3b · private callbacks

Single-use named packed map, filter and reduce callbacks use the
read-only expression proof. Parameter aliases reuse the corresponding
registers. A mutating callback or escaped reference still has an
independent closure. Small scalar helpers also work in method and async
activations, with ordinary capture cells where another callable observes
the value. Focused package and reset probes passed.

### S2d · mixed dependencies

Added an ES3C28P class hierarchy that uses GPIO and has inactive SDK calls.
The two marker tests passed on the package, LLVM output, ELF and binary.
The live override and GPIO remain. GUI, networking, storage and audio
are omitted. Set SILICTS_MIXED_FIRMWARE to the linked directory to repeat
the audit. This is evidence for this fixture, not a universal absence proof.

### S3a · repeated arguments from one owner

A bounded loop proof checks the last use of both staged argument roots
on success and catch edges, including retries. Roots must remain stable
on every path back to the call. The first copies, polls, callee reads,
throws and mutations retain their original execution order. The focused
shared-owner tests passed on interpreter and both LLVM execution paths.

### S4 · parameterized async iteration

A private iterator may now read numeric owner parameters and use masks
and shifts. The yielded value is still captured before the Promise turn.
Other closures see the live binding. Retained and effectful protocols
continue to perform ordinary lookups. The new reset and disposal test
exercises a suspended iterator with an independently scheduled mutation.

### S5 · switch choices and bounded reuse

Private string choices can share a numeric ordinal across switches with
different literal order and missing labels. Branches retain source-order
fallthrough. A mixed-size release now checks whether the recent block
fits before evicting an older compatible one. The same two slots and
256-byte limit remain. In the 64-batch 4/28/24-word release probe each
pool needed 66 fresh blocks, down from 129. This measures allocation
counts. It is not an MCU latency measurement.

### S2c review · reentrant conversions

A valueOf hook in a loose comparison can write through an overlapping
view after the callback receives its value. The inliner now checks
scalar operands before reusing a current-element read. Both literal
and named callbacks see the updated bytes in the simulator and both
LLVM executions. Direct source and index aliases still share registers.

### Native firmware overview and S2a–S5 measurements

The [main README](../../readme.md) shows the default LLVM firmware path,
the separate desktop interpreter and the ES3C28P speed build. The C++ and
Rust speed target is distinct from the measured SilicTS comparisons.
Checked the local links and npm script names, including the corrected
`sim:counter` command. See [device measurements](es3c28p-typed-checks.md#class-dispatch-optional-json-and-shared-arguments)
for class dispatch, typed JSON, shared arguments and linked feature selection.
The [roadmap](roadmap.md#remaining-work-from-s2a-to-s5) records the proof
limits and open device work for each stage.

### Integrated numeric and local callback fixtures

The state tuple test deliberately indexes with an integer and a fraction.
The rejection fixture assigns both 0.25 and 100 to the same local. Both now
declare `number`, preserving the original runtime checks under diagnostic
98016. The two targeted tuple tests and all 14 native numeric tests passed.

The local arrow tests use observer aliases to keep a closure visible after
a captured write. They also check two inline additions for the single-use
sum and three direct calls for the reused sum. All eight cases passed.

### Final S2a–S5 integration pass

The typed heap fixture checks the single-use multiply in place, a callable
body for three uses and a shared observer through an alias. The startup
test explicitly types the deliberately failing `null! + 1` initializer.
It still requires both unwrap checks. The affected heap test and all six
unwrap compiler tests passed on rerun.

The combined `npm test` ran once with LLVM required and the mixed ES3C28P
image available. Type checking passed. Rust reported 1,088 passes and
three opt-in host microphone and speaker checks ignored. Node reported
1,833 passes and nine failures, including the parent of the failed numeric
subtest. The eight distinct cases were in components, local arrows, native
numeric lowering, typed heap and unwrap compilation. Each passed on focused
rerun after the fixture changes described above. The original aggregate
run exited with errors. No second full run was performed. The linked
mixed firmware checks passed during the aggregate run.

### Platform scope in the README

The [README](../../readme.md) describes the native compilation pipeline
independently of the target. It identifies ESP32-S3 as the current firmware
target and broader embedded platform support as future work. The build
example and measurements remain specific to the hardware used.

### SilicTS project logo

The GitHub [README](../../readme.md) now uses [the SilicTS mark](../assets/silicts.svg).
Its SVG matches the Wi-Fi Server favicon byte for byte. The example keeps its
own public asset so serving it needs no paths outside the example.

### Native numeric calls across widths

The typed AOT pass now proves integer widening, floating conversions and
explicit `Number` conversions from verified operands. LLVM can keep the
values in typed function signatures. Checked conversions retain their original
fault path. A 64-bit integer going to f32 keeps the specified intermediate
binary64 rounding. No interpreter operation is needed in the proven kernel.

The [conversion probe](../../tests/native-cast-calls.test.mjs) compared
the interpreter, fixed AOT and budgeted AOT and inspected their native call
signatures. The Rust range test covers all 64 pairs of integer types.

### Compiled JSON runs and inline telemetry text

New [UVM38 field actions](../spec/package-v38.md#compiled-field-plans) describe
runs of required numbers and skips across absent optional keys. Each eligible
plan can remember one alternate permutation. Matching checks keys and decodes
fresh values. The decoder checks exact integer ranges, skips software division
for exact short binary fractions and avoids a heap allocation for plain labels
up to six bytes without growing the three-word string handle.

Focused schema, text and decoder tests passed. On ES3C28P the 22-field
[telemetry probe](../../tests/fixtures/typed-json-benchmark/mixed/main.ts)
moved from 112.563 to 81.547 µs per full record, from 153.172 to 76.781 µs
with four keys omitted and from 196.266 to 76.578 µs in reversed order.
Application flash grew by 10,176 bytes. Linker RAM stayed at 76,711 bytes.
The bounded permutation cache uses runtime memory, excluded from that RAM figure.

### Scalar receivers for read-only class families

Eligible [numeric methods and getters](../object-layout-guide.md#read-only-numeric-methods)
can read local inputs selected at construction or reassignment. When alternatives
disagree on an operator the compiler can share the operands and emit just the
arithmetic choice. Tests cover nested conditional side effects, stateless
strategies, loop replacement, signed zero, typed wrapping and alias fallback.
The twelve-receiver probe on ES3C28P took 0.744 µs per call including the
loop, down from 24.874 µs. The same package bytes were reproduced after
the conditional and stateless extensions.

### Guarded reference results

Small synchronous loop helpers that validate an interface property and
return an argument can reuse the evaluated argument registers. Two sites
per helper can inline. Ordinary property reads, throws and the caller's
handlers keep their semantics. The [new tests](../../tests/guarded-references.test.mjs)
exercise two aliases, distinct arguments, mutation, catch and finally. The
existing shared-window test uses a local statement to keep a real call.

The ES3C28P shared-owner fixture improved from 17.754 to 10.405 µs per call
including one throw per 1,024 iterations. The guard still needs a property
read if the underlying record layout cannot be proved.

### Device measurements and next proofs

Updated the main benchmark table, [measurement details](es3c28p-typed-checks.md#native-receivers-and-telemetry),
numeric guide and [remaining milestones](roadmap.md#remaining-work-from-s2a-to-s5).
All three final benchmark packages matched their measured inputs byte for byte.
The Display firmware was verified and restored on ES3C28P. Its USB console
reported the touch counter and 100% brightness after restoration.

### Project documentation

The planning READMEs now describe the project, current checkpoints and
archived designs. Superseded local workflow instructions were replaced
with links to the preserved material. Project naming guidance lives in
[AGENTS.md](../../AGENTS.md). Checked all tracked SilicTS README filenames
and content for assistant names.

### Embedded UI in the project introduction

The [main README](../../readme.md) puts declarative touchscreen UI and
native TypeScript firmware together. Compiled the TSX snippet with the
counter entry point and ran two simulated taps. The displayed counts
were 0, 1, 2 and the doubled values were 0, 2, 4. Both text bindings
updated each time.

### Numeric contracts and register allocation

The register allocator now reserves possible scalar results and argument
windows for `Number(value)`, including helper calls that become typed kernels.
The [allocation test](../../tests/register-allocation.test.mjs) confirms the
same LLVM code shape with and without register reuse.

Receiver projection requires compatible visible and concrete parameter
and result types. Wrapped writes retain their setters. The [class tests](../../tests/class-native-plans.test.mjs)
cover the strict numeric diagnostics and the wrapped setter alongside
the native arithmetic cases.

### Native receiver integration results

One final `npm test` passed with strict type checking, 1,092 Rust tests and
1,849 JavaScript and LLVM tests. Three opt-in Rust checks requiring live
desktop microphone or speaker access stayed ignored. LLVM was required.
The mixed SDK audit checked the previously built linked image and found
GPIO and the live override, without unused driver groups or dead markers.
The separate [ES3C28P measurements](es3c28p-typed-checks.md#native-receivers-and-telemetry)
cover the three firmware probes flashed in this pass.

### S3a · Linked strings in worker messages

Immutable strings already stored in the linked image keep their static descriptor when crossing a worker boundary. Heap strings still copy into owned message storage. The focused Rust test checks pointer identity in a real worker, Unicode metrics and message size limits. Native async provider ownership is separate.

### Native records across private calls

Combined S2a and S3a work on `dev`. The compiler follows allocations, aliases,
arguments and returns. Eligible field formulas use native scalar parameters.
A closed class family can share a bounded dispatch tree. Retained module
objects have initialization and capture checks. Larger mixed layouts use
one aligned storage block with the wide path selected only when needed.

The AOT emitter carries proven reference selections through joins and
terminal calls, with per-path costs and ownership checks. Fresh owners can
cache hot fields with write-through, including the retry path. Separate
recursive activations stay separate. Observable identities and unresolved
call sites retain checked execution. Immutable mixed constants and private
repeated JSON literals can avoid allocation under the same escape rules.

The [hardware report](es3c28p-typed-checks.md#native-record-arguments-and-ownership)
covers the product and retry controls, a wide record, the general benchmark,
muted Music and the driver link audit. Strict type checking, the Rust workspace,
the new argument tests and differential seed 5359416 passed. The single
integration run is recorded separately. See the [stage table](roadmap.md#remaining-work-from-s2a-to-s5)
for remaining bounds and follow-up work.

### Record and call integration results

One `npm.cmd test` run for `888facd76` passed strict type checking and
1,102 Rust tests. The three opt-in live desktop audio tests stayed ignored.
Node reported 1,864 passing and nine failing entries, including one parent
suite. The eight failing cases asserted older code generation. No production
code changed after the run. The corrected checks still exercise the guarded
paths and add explicit coverage for the optimized ones.

- JSON and native records passed 31/31 together. An aliased mutable field
  uses a direct read followed by a real decode. Both direct and guarded
  field access trap at the same 32-frame limit. A direct field read
  consumes no extra helper frame.
- Typed heap passed all 67 tests, including reset, overrides, default fields,
  observable constructors and enumeration order. Both typed-read contracts
  then passed separately with distinct known and indexed Boolean inputs.
- The seeded differential test (5359416) and the linked mixed GPIO
  firmware audit passed. Host LLVM tests used release archives with LTO
  disabled for host linking. Firmware used the unchanged speed profile.

These are focused reruns of the four affected files. The full workspace
suite was not repeated. The [measurement backlog](roadmap.md#candidates-to-measure-next)
distinguishes validating incoming JSON from saving storage for unused fields.

### S5 · Mixed initialization and bounded JSON reuse

Mixed layouts precompute key and slot charges. Initialization counts variable string bytes while storing each root. Failed specialization still discards its private body and takes the checked path. The speed profile can keep a single cleared typed JSON slot vector of up to 512 bytes, enough for a 22-field Reading on ESP32-S3. Raw-only firmware keeps the 256-byte bound. Uniqueness, alias, quota and pressure checks remain in force.

Focused mixed layout and reuse checks passed, including exact quota, fallback, weak-reference behavior and the wider capacity boundary. Timing comparisons are tracked in the device notes.

### S3a and S3b · Native argument and callback boundaries

AOT keeps verified Boolean joins in native SSA and encodes a sparse argument mask for fixed calls. Only slots proven free of storage charges can leave the scan. An acyclic pure scalar callback with one return location can now reuse a branchy native kernel. The version 3 adapter reports the work actually executed, including called children. Unproved operands, explicit instruction budgets and ambiguous return locations retain the checked paths.

Focused checks covered verifier masks, argument quotas, borrowed aliases, conditional joins, the callback ABI and a branchy Array.map through the interpreter, fixed executable and budgeted executable. This establishes code generation and parity without claiming a device timing gain.

### S2d · Exact receiver propagation

Named invocations and accessors propagate their lookup receiver into inherited bodies. A super lookup starts at the parent while preserving the calling receiver. Indirect reads and escapes can still widen the possible set. Tests cover side-effectful initializers, dormant data, sibling overrides, accessors, statics and late call targets.

The combined projection, module owner and type-flow tests passed (47 cases). Against the preceding analysis, the five small inherited-method fixtures lost 149–423 bytes from their .uvm packages. These sizes describe the test packages only.

### S5 · Linker readback correction

The first Music verification exposed an assumption about static field names. Generated firmware borrows literals, while the host readback creates a process-lifetime table with owned names. Both now compute the same key charge. The focused wide mixed layout test covers local, fixed and host readback layouts.

### S2b · Selective typed JSON

The compiler proves a closed set of root reads from the AST. The loader verifies the field mask once and firmware only links the projected reader when a schema requires it. Selective reads preserve complete schema validation. A single required scalar can bypass both the result object and property lookup. Escaping identities, mutation and dynamic keys preserve the full decoder.

The [ESP32-S3 comparison](es3c28p-typed-checks.md#selective-json-on-es3c28p) caught a slower first attempt. With the dedicated flat path, median per-parse time was 65.33 µs for full, 53.89 µs for two fields, 47.70 µs for one and 46.41 µs for validation. The 33 decoder tests, six compiler proofs and focused changing-input checks passed.

### S2b · Skipped binary and nullable children

An unobserved Base64 field can now validate padding, escapes and decoded byte limits without reserving or adopting a buffer. A unique object, array or string alternative in a nullable or disjoint union can follow the same discard path. Ambiguous tagged objects keep normal branch selection. All 34 focused decoder tests passed, including zero retained registry and external buffer charges.

### S2a · Private factories and module views

A closed factory can supply a private module owner when every use follows initialization. Eligible repeated calls pass bounded immutable view references in the existing argument window. Numeric field copies depend on the safety of every source write, including later writes in callbacks. An unsafe write propagates through the dependency graph. Replaced views, alternate returns, escaping owners and oversized calls retain ordinary access.

All 12 module-owner checks passed. The [muted Music comparison](es3c28p-typed-checks.md#private-factory-views-during-music-playback) measured a 28.9% reduction in median drawing time with unchanged minimum free internal RAM and main stack during playback.

### S2c · Direct typed map loops

Prove the length snapshot, independent source and fresh output for simple inlined typed and packed array mappers. Use native views for the loop with checked conversion fallback. Mutating, guarded or ambiguous callbacks retain ordinary lowering. The paired benchmark now converts its explicit length to the constructor's numeric type.

The [native comparison](../../tests/view-map-aot.test.mjs) matched all nine outputs and 1,071 instructions before and after reset. The packed block tests passed. ES3C28P produced matching results for map and the explicit loop, including repeated allocations. The yield-inclusive timings are scheduler-sensitive.

### S4 · Ready scalar continuations

Forward immediate scalar bits to native operands while preserving turns and instruction charges. Reuse the frame accounting proof only for a clean repeat at the same await. Restore proven literals directly and reload live values from the frame after real suspension. Handlers, cancellation and observable effects retain the checked path.

The focused Rust groups passed 12 AOT and 12 runtime tests. The [host comparison](../../tests/iterator-inline-async.test.mjs) covered live scalar ordering, suspension and budgets. ES3C28P returned 32,640 for 256 immediate awaits in each of six runs, with a median of 1,454 µs over the five warm batches including the outer async call.

### S2d · Linked sibling audit

The [receiver fixture](../../tests/fixtures/firmware-exact-receivers.ts) uses both siblings, a getter, a setter, a super call and observable initialization. The interpreter and native host agreed. The package, ELF and 561,744-byte application kept the live read, write and initializer markers and omitted all four unreachable methods' markers. All seven were present with pruning disabled. The linked artifact check also matched the LLVM body count to the compiler's function list.

### S3a · Reference joins and string quotas

A forward-only alias graph now carries the maximum temporary copy count at each join. This avoids charging both branches in the same call. The compiler shares its storage proof with argument staging, so verified null and undefined bindings need no string quota retry. A dynamic value still requires the conservative check. Nine focused Rust tests passed, including the merged bound, sentinel-only paths and missing proof cases. This change targets avoidable fallback near quota. No isolated timing improvement was measured.

### S2c · Seeded reductions and explicit packed transforms

Private constant views can retain their backing across direct calls without repeatedly reading a cell. A numeric seeded reduction snapshots length, pins on first read and preserves ordered accumulator width. Explicit packed transforms into new storage retain independent source and output checks. An immediate overwrite on loop exit can reclaim the discarded store result without preventing direct stores.

The 14 module-owner cases, fixed storage comparisons, typed maps, seeded reductions and the fatal shorter-output check passed. The interpreter and native executors agreed on the failing PC. The [device benchmark](es3c28p-typed-checks.md#packed-loops-with-yields-outside-the-timer) excludes waits. Per 128 elements, mapping took 190.35 µs, the explicit transform 234.75 µs, reduction 68.30 µs and manual sum 80.60 µs. Static RAM stayed flat and application flash grew by 544 bytes versus the intermediate control.

### S2b · Destructured JSON fields

Named object bindings share the root selection proof with ordinary reads. A
single required scalar can bind directly, even through a rename. Nested
patterns and binding defaults keep the selected fields in a record. Rest
and computed keys never qualify. The strict checker still requires proof
of an ordinary data object before it permits rest.

All 10 projection and selective JSON checks passed. The tests inspect
the emitted masks, scalar type checks and lookup elimination, then compare
the interpreter, fixed LLVM and budgeted LLVM for aliases, exact integers,
default evaluation order and rejection of malformed discarded fields.
No package or device decoder change was required.

### S3a · Named return aliases

A verified chain of local result copies now publishes to the final return
slot. In the string fixture the fast path skips four staging copies and
two result copies. The original instructions remain available near storage
or depth limits. The compiler accounts for each possible copy before entry
and charges post-call instructions only on success. Logging a value before
return still uses the original continuation.

Ten Rust ownership tests and both focused reference-call checks passed,
including fixed and budgeted LLVM comparison with the interpreter. The
copy count is from generated LLVM. No device speedup is inferred.

### Native performance integration handoff

The [stage table](roadmap.md#remaining-work-from-s2a-to-s5) separates
verified cases from remaining proof obligations. The [handoff](NEXT.md)
links the selective JSON, Music, packed-loop and linked class checks.
These are scoped comparisons. The final integration suite and live service
verification remain outstanding. Display was restored on COM46 after the
device checks.

### S2a and S2d · Private factory exits and method keys

The compiler shares a closed call-site index between receiver selection
and member reachability. A private factory with multiple normal exits can
prove one inherited method while preserving constructor effects, exceptions
and the factory call. A distinct override keeps dispatch. Literal key sets
flow through bounded fixed-arity private calls. Passing a helper as a value,
mutating a key, or encountering open inputs prevents that pruning.

Focused checks compared package markers with pruning disabled and exercised
both factory outcomes, a thrown exit and an actual override in the interpreter
and fixed and budgeted LLVM builds.

### S5 · Remove orphaned constants and native imports

The UVM38 reachability pass now checks imports and constants independently
of whether any functions disappeared. It marks the original switch table
and its generated operand separately. A complete pool keeps its indices.
For example, replacing the implicit null return with undefined no longer
leaves null in the package when nothing else uses it. The regression fixture
keeps both source functions and removes one constant. This is a package
size check. Device flash savings depend on the final link.

### S2c and S3b · Ordered transforms and short mappers

A proven packed transform can borrow the input and output together after
the first checked store. Shared storage uses a single base pointer. Each
view keeps its own offset, element kind and length. The native loop keeps
read-before-write order even when one iteration changes the next input.
A checked fallback invalidates both addresses. Rebuild AOT and runtime
together for the new paired-window entry point.

A tiny read-only named callback can expand at two synchronous sites in
the same activation, reading captures at each use. Longer bodies, mutation,
escape and a third use retain the closure. The [host checks](../../tests/view-overlap-aot.test.mjs)
cover both overlap directions, in-place and independent storage, a shorter
output fault, reset and a gain change between two audio channels.

### S3a and S4 · Return paths, generator arithmetic and ready awaits

A forwarding wrapper can select an original owner after one verified
Boolean branch. It selects the executed PC and instruction charge with
the owner and reserves the greater temporary storage of the two paths.
The [return tests](../../tests/reference-calls.test.mjs) compare native
and interpreted execution and preserve the checked path for effects.

Verified synchronous generators can restore numeric locals into native
slots and run scalar operations between yields. The resume payload stays
dynamic. The implicit reason write invalidates any earlier integer range.
A ready, repeated scalar await with a native consumer keeps the returned
bits on the immediate edge. A decline spills before ordinary suspension.
[Continuation tests](../../tests/iterator-inline-async.test.mjs) cover
job order, injection, return, throw, finally and live numeric results.

### S2b · Nested selection for typed JSON

For a dynamic input, a chain such as `JSON.parse<Packet>(text).left.id`
can now return the required scalar directly. Multiple paths share masks
and construct only the required parts of eligible objects. The compiler
combines demands for shared descriptors and keeps whole values at escapes.
[Schema versions 4 and 5](../spec/package-v38.md#selective-typed-parsing)
preserve the complete validation table. Discarded children still report
invalid numeric ranges, malformed binary data and missing keys.

Focused checks covered 35 Rust decoder tests, 10 compiler projection
cases and 17 schema tests. The [execution fixture](../../tests/json-selective.test.mjs)
also checks exact u64 results, shared descriptors, nested destructuring
and errors in a discarded sibling.

### Native integration and linked image

The combined `npm test` run passed strict type checking and 1,123 Rust
tests. Three opt-in desktop audio tests were ignored. LLVM was required.
Of 1,916 JavaScript and native integration tests, 1,915 passed on the
first run. The only failure expected a shadowed value to survive when a
private helper's only caller supplied a literal key. Split this into a
closed-key test and an indirect call that really can escape. All 11 tests
in [inherited fields](../../tests/inherited-fields.test.mjs) then passed
with LLVM. The correction changed tests only.

An ES3C28P speed build combined the ordered subview and mapper fixture,
nested selective JSON with a u64, a conditional borrowed return and
synchronous generator resumes. The image verifier confirmed 12 AOT
functions, two paired-window call sites, four reference-forwarding sites,
a generator yield and valid checksums. Application flash used 733,520
bytes and external assets used zero bytes. Static internal RAM used
76,239 bytes. GUI, audio, networking, filesystem and peripheral drivers
were omitted. This build was linked without flashing. Runtime throughput,
peak memory and physical behavior need independent measurements.

### S2d and S5 · Collector selection for data programs

After the published `51223acf0` checkpoint the host can also certify
programs using ordinary containers, typed JSON and scalar Map entries.
Each proof covers all retained functions. Insertion requires verified
scalar operands even for keys. In mixed programs a collection can bypass
isolated leaves before allocating graph entries. Quota entries still
receive a visit. A cycle introduced later remains detectable.

The 384-owner regression retained no graph scratch for isolated leaves,
then found and reclaimed a two-owner cycle after the last root dropped.
The linked ES3C28P speed image for a nested reading, scalar Map and array
reported `omitted-acyclic-v1`. Its verified application occupied 646,896
bytes with 76,239 bytes of static internal RAM. No board run.

### S2b · Closed scalar results and retained field order

The decoder reuses verified runs, handles unknown keys in strip mode
without restarting the record, and can reuse a complete retained shape
despite a different order among discarded fields. Closed scalar paths
skip registry accounting scans. The register still charges returned text.
Discarded floats keep range checks where the token length or exponent
could allow overflow. The 38 focused typed decoder tests cover a duplicate
after 64 keys, float-array limits, permutations and original error paths.

### S2a and S5 · Guarded receivers and grouped records

Switch factories account for local breaks and normal exits. A stable
receiver can use an existing early return, throw or short-circuit guard
to select an inherited implementation. A possible override keeps normal
dispatch. The release LLVM comparison covers both choices.

On a grouped scalar allocation, a matching live page supplies its own
slot descriptor without a temporary owner or displacement of the two
ordinary cached layouts. Seven speed-feature heap tests passed, including
three interleaved layouts, aliases, sparse releases and cleanup.

### S2c, S3a, S3b and S4 · Native transforms and continuations

Two packed inputs can share the destination backing. The emitter keeps
source order and checks a common index against the shortest view. Shifted
indices keep separate checks. A short map can capture a second stable
channel. An invalid read still reaches the first failing instruction.

After a conditional call the selected owner can feed a field read, length
or strict equality without copying the returned reference. Scalar loops
can carry native state through distinct ready await sites. Declining the
immediate path still publishes live values and respects queued work.

All 57 release comparisons across the reference, packed channel, class
and async iterator files passed. A separate ESP32-S3 link found four
packed mix sites, six forwarded call sites and eight awaits in the IR.
No device throughput is inferred from these counts.

### S2a · Fixed-width index writes in mixed programs

A paired ES3C28P test uncovered a regression. The packed loop's `u32`
index invalidated all class targets, even the unrelated method named
`read`. The compiler now distinguishes numeric key producers from the
ordinary Number producers required for dense binary64 lists. Unresolved
strings still block specialization. Numeric method names stay protected
across direct calls, branches and forwarding helpers, including exact
64-bit keys and non-finite spellings.

All 36 affected release tests passed with LLVM. The [board control](../../tests/fixtures/native-phase-check.ts)
produces the exact package used for the corrected device measurement.
The paired median fell from 28,661 to 22,269 µs for 128 guarded calls.
The same board was restored to its prior Display image and checked via
the USB console.

### Combined native path verification

On 2026-12-13 the combined workspace run passed strict type checking,
1,131 Rust tests and 1,923 JavaScript and native integration tests with
LLVM required. Three opt-in desktop audio tests were ignored. The
speed-feature heap suite passed seven tests separately. The device
check then identified the fixed-width index issue described above.
After that compiler-only correction, all 36 affected tests passed in
`class-native-plans`, `inherited-fields` and `view-mix-aot`. The
workspace count is from before this last correction.

In a [matched comparison](../firmware-size-audit.md#collector-selection-and-native-transforms-on-es3c28p)
the telemetry application shrank by 8,608 bytes. The combined application
grew by 528 bytes and linked one fewer application function. Static RAM
was unchanged for each pair. These are separate programs from the
[device timing control](es3c28p-typed-checks.md#paired-native-paths-on-es3c28p).
That control grew by 5,504 bytes. Its five measured batches took less time
on the same physical board. The original Display image is running again.

The [stage table](roadmap.md#remaining-work-from-s2a-to-s5) distinguishes
these cases from more general layout, ownership, callback and allocation
work. Mixed graphs still visit weak quota entries. Peak heap, stack use
and playback responsiveness need separate measurements. No live service
was invoked for the paired device test.

### Class identity, native reference calls and the ES3C28P controls

On 2026-12-13 the compiler started numbering closed class families by
subtree. It can fold a fixed answer, carry the selector of a construction
through private calls or compare the actual class ID. Inherited methods,
getters and setters select the correct override regardless of a source
guard. A local assignment can carry the same selector. Sibling identities
remain distinct until every observed slot and guard agrees. Constructor
initialization, replacement, mutable keys and captures retain their effects.

The compiler and both executors now agree on the class identity operation
and mixed records of up to 64 fields. Native calls can lend a subset of
their arguments and transfer an owner on normal return or escaping throw.
A chain of up to eight selectors can project one native-width field read.
Proven acyclic bounds remove redundant depth checks. Distinct immediate
await sites can skip an empty release sweep in a scalar frame. A loop can
specialize a bounded literal length selector and inline a private projected
JSON scalar decoder while preserving validation and error locations.

The [board controls](es3c28p-typed-checks.md#class-identity-and-borrowed-calls-on-es3c28p)
matched the final packages byte for byte. The alternating call batch fell
from 22,269 to 638 µs. The combined image shrank by 3,856 bytes. The
[Music image](es3c28p-typed-checks.md#memory-during-bundled-playback)
grew by 5,984 bytes with unchanged minimum free internal heap and main
stack. Drawing timings moved in opposite directions. Display was restored.

The full integration run exposed a scalar-await mode on single-site loops.
After restricting it to multiple sites we resumed at the workspace build.
Rust passed 1,153 tests with three opt-in ignores. Node passed 1,939 of
1,948 on the initial pass. Eight decorator cases exposed a type-only
capture. One class test expected dynamic lookup on a closed false branch.
All nine passed after the fixes. The 88 affected decorator, class and
JSON checks passed, followed by 119 class, layout and inheritance checks
after extending local assignment analysis. These batches overlap. Strict
typing passed. The [sanitizer check](../../tools/check-reference-asan.mjs)
instrumented all five LLVM field loads and passed 22 starts. It does
not instrument the Rust runtime. Further scope is recorded in the
[stage table](roadmap.md#remaining-work-from-s2a-to-s5).

### Inherited methods calling an override through this

The [compiler](../../compiler/direct-methods.mjs) resolves a transparent
`return this.convert(x)` using the caller's actual receiver set. It checks
both signatures and parameter order. Shared targets reuse one direct
call. Polymorphic expansion is limited to two sites per wrapper, four
targets and eight class-ID runs per site. Captured inner targets can
fall back to the original direct wrapper. Lexical super calls keep their
receiver. No application type assertion proves a target.

Five [focused checks](../../tests/class-native-plans.test.mjs) passed,
including a grandchild, a setter on a callable field, side effects,
reference identity and mutations, a captured target and the expansion
limit. Strict type checking passed. All three measured packages matched
their device inputs byte for byte. None exercises this new shortcut, so
there is no separate device timing claim for the shortcut.

### Mixed synchronous calls and returned owners

A partial read-only argument window can transfer a returned owner when every
lent input retires on the normal successor. The compiler reuses the loan
mask and one private prepare-call bit. An overlapping destination, a live
input or a loan from an ancestor prevents consumption. No frame storage or
package changes are needed. The four AOT and nine runtime reference tests
passed, including mixed transfers, quota failure, ancestor loans, two mask
words and exception unwinding.

### Native arithmetic across JSON and nested loops

The register allocator separates checked scalar projections from opaque
temporaries. AOT takes the result directly from the decoder. A malformed
sibling still throws at the parse and an unexpected tag traps at the
original check. The range proof restarts with no facts at the last join
before a nested loop. A path that bypasses the reset cannot prove a bound.

All 18 range tests passed. Focused tests exercised the interpreter, fixed
native and budgeted execution, including exception state, changing source
strings, exact words above 2^53 and boolean conditions. The ES3C28P
[combined control](es3c28p-typed-checks.md#native-accumulators-across-typed-reads)
verified all outputs and restored Display.

### Nested field access and inherited forwarding

The field planner joins overlapping loop intervals and checks the whole
region for mutations. It can reuse fields across a native-only scalar call
when the deepest route fits the caller's verified depth bound. A changed
outer receiver, a managed fallback or an interfering operation still
prevents reuse. The compiler follows up to eight transparent `this` calls
and stops at the first differing override. A split counts against each
wrapper's expansion limit. Cycles keep their original entry.

The eleven Rust field tests, three field execution cases and seven focused
class checks passed. Separate programs exercise a stable receiver and a
replacement after each inner loop. The compiler also selected an override
in the middle of a chain and preserved argument side effects.

### Private records and repeated virtual calls

Read-only argument groups now pass scalar fields through nested conditional exits and private relays. Shadowed locals keep their own bindings. A cold write preserves object identity, with fixed loads and stores when the source and destination share a proven layout. A cumulative budget bounds class-ID branch expansion across ordinary calls and forwarded methods.

The class planner, dispatch budget, typed heap and inherited field suites passed 128 checks. The new execution fixtures agree in the interpreter, fixed native code and budgeted native code.

### Shared class IDs and selected scalar returns

- Keep nominal identity in UVM38 scalar layouts when the entire alias group is known. Preserve IDs across the simulator, fixed images and worker transfers. Compare integer IDs directly in AOT and allow firmware to omit class construction independently.
- Read a field of a selected argument in the caller. Preserve alias order, control checks, exact bits and failure PCs. Effectful selectors still run normally.
- Host tests cover layout and fingerprint validation, switching factories, alias snapshots and exact-width field returns. A combined ES3C28P probe linked at 586,176 application bytes and 76,239 static internal RAM bytes. No timing measurement was taken for this build.

### Borrowed calls with an effectful alternative

- Project a pure early return even if a sibling path has a handler, loop or effect. A wrapped selector retries before either logical entry. A leaf can return a dead argument while unrelated loans remain live.
- Verified both outcomes of the same selector call sites in native and interpreted runs. Only the effectful branch logged a message. The Rust loan tests include alternate handler returns and nested-call rejection.

### Mixed class layouts, direct traced slots and guarded locals

Closed mixed records share a numeric identity in the layout. A traced
slot uses field kind 13 and keeps its owner, growth charge and collection
point. The builder selects the access implementation only when used.
The compiler can expand small arithmetic overrides and eliminate local
guarded objects across assignments. A private caller proof allows late
class erasure after an earlier effect and preserves initialization errors.

The focused checks covered exact slot validation, retained storage, cycles,
alias writes, getter order and class selection in both executors. Both local
guard kernels were call-free. Rebuilding the matching release emitter and
runtime together resolved an artifact description mismatch. The
[ES3C28P link comparison](es3c28p-typed-checks.md#mixed-class-layouts-and-factories)
saved 35,456 application bytes with unchanged static internal RAM.

### Direct traced fields across aliases and shared owners

The compiler intersects traced keys across every allocation and validates
all numeric producers against the reserved descriptors. It preserves
constructor and prototype reads for classes that still need them. Unknown
initializers, unmatched layouts and ordinary storage retain checked access.
The interpreter checks covered opposite field orders, 64 fields, an opaque
unused scalar, array replacements, callback owners and reset. All 14
module-owner tests passed with the current debug interpreter.

### Alias-safe class identity and worker stack bounds

Closed mixed classes reject descriptor-changing writes before an alias can
lose its class ID. Valid replacements retain the original owner and ID.
The fixed image omits these generic write checks without class identity
operations. The stack planner distinguishes temporary argument preparation
and release from frames retained through recursive callbacks and generators.
It includes stand-alone scalar adapters and bounds interpreter recursion
independently of native call elimination. All 25 selected runtime checks
and the 15 stack-planner tests passed. Stack costs remain calculated bounds.

### Reference ownership across branches

The AOT pass intersects owner relationships at control-flow joins, including
loops and exceptions. It removes an already established managed copy while
preserving instruction charges. Register reuse, release, owner transfer or
any differing predecessor invalidates the affected proof. It emits no alias
table. All 16 focused Rust tests and both interpreter and native comparison
tests passed, including a real TypeScript join through distinct temporaries.

### Single-field updates through inherited slots

Resolve each override by the selected body or class ID. A private caller can share one field write after a branch, or write distinct fields on separate arms. Keep overlapping local projections coherent. Preserve calls for side effects and observable postfix returns. The 180-case integration run found four structural expectations. Three checked older code generation. The fourth exposed a local allocation which the independent scalar proof now eliminates. The four focused reruns passed.

### Native continuation copies

Trace reaching definitions through copies of the same native kind. A fixed continuation can reconstruct an identical literal after resuming. Skip saving a value only if every consumer can use the native value or reconstruct it. Keep managed and exceptional edges, speculative transfers, signed zero and budgeted resumes distinct. All 14 targeted Rust resume tests passed.

### Projected native argument reads

A private direct wrapper can read a scalar field or string length from the actual caller root across control-flow joins. Preflight argument copies, depth, quota and accounting before taking the direct path. Observable operations retain their frames. The depth-limit test and linked parity test passed with exact u64 values and a non-BMP string.

### Lexical private slots

Identify each private data field by declaration. A small closed instance and its local immutable aliases can stay in registers across method calls. Private names never enter public string descriptors. Separate base and derived fields of the same spelling. Keep the object when the brand is observable or initialization can run external code. Five private-slot cases passed, including reset.

### Conditional field updates

Let the first executed write obtain one checked pointer. Later operations can reuse that address only for the same immutable receiver, exact field and scalar kind. A possible release, another heap operation or a call that needs a managed frame cancels the proof. Thirteen loop analysis tests passed. Linked checks include zero trips, a write on either arm and repeated reads of the current value.

### Two-input native view operations

Use explicit internal tags for ordinary byte and numeric views. Prove window lengths independently, compare a shared index once and retain the source order for aliases. Test ordered overlapping writes, clamped bytes, Float32 and Uint16 inputs, Float64 output and a shorter destination. Runtime and linked transform checks passed.

### Local callback reachability

Small local numeric functions can follow immutable aliases in a single activation. Share the expansion budget across all calls. Exclude unreachable captures from cell planning and omit inert unused callbacks, including dependencies used only by their bodies. The three-callback control package went from 1,293 to 645 bytes. Fourteen local callback tests passed.

### Selective typed JSON across collections

Extend projection masks to 256 fields, preserving the compact 64-field plan. Ordered keys count as a prefix until the first reordered key. Trace immutable nested aliases and literal element reads across arrays and tuples while retaining every index check. Validate all declared values before exposing a result. Rust masks and linked array, tuple, missing-index and malformed-input checks passed.

### Mixed borrowed and transferred arguments

Account for the actual roots of a terminal selector even when its physical return names a local. Preserve unrelated loans and let an overlapping destination keep its owner. Six AOT ownership tests and two targeted runtime transfer tests passed.

### Read-only fixed layout tables

Use compatible field prefixes across the fixed descriptor tables and refer to linked string constants for eligible field names. Keep the descriptor ID and class ID unique. The generator tests check compile-time construction, width mismatches, namespace separation and omission when no layout is selected. Two focused tests passed.

### Wider closed override groups

Class ID ranges or caller selectors can share equivalent formulas and choose a differing numeric constant before executing the body. Bound total expansion across all uses, including selector branches. Prove disjoint plain record writes from actual private inputs so an unrelated `value` update cannot disable class specialization. Keep the original call when either proof fails. Seven focused dispatcher tests and three alias, signed-zero and unrelated-write tests passed.

### Mixed record ownership on fixed targets

A verified image without thread or private-field operations drops each object's unused private vector. Eligible mixed bodies keep a traced slot and a numeric word in their owner, with a compile-time size check. The registry amortizes weak pruning while rechecking capacity and storage before a limit failure. Tests check alias writes, exact quota and address stability. The combined ES3C28P fixture still shows appreciable mixed-call costs.

### Bounded host event storage

Successful synchronous callbacks and binding entries may return cleared registers and caller storage to one owner-local spare of at most 2 KiB. Suspended or failed calls do not publish active frames. Reset and disposal release the spare. Focused tests cover reuse, ownership, lifecycle and the capacity limit.

### Required scalar through nested aliases

Direct child bindings can collapse to a required scalar. A hot private decoder can inline a chain of up to four immutable bindings only when the return site is the exact selected leaf. Validation still covers unselected fields. Number runs in discarded subtrees reuse the validated mantissa prefix. The focused Rust decoder tests, 49 combined checks and 16 projection tests passed. The first device run with alias projection measured 813.5 µs per eight validated messages, before expanding private wrappers.

### S4 private cursor and range extensions

Inline eligible stepped ranges while preserving argument snapshots, end tests, induction order, breaks and async turns. A direct synchronous generator with unobservable completion can feed a for-await loop through its value/done pair. Keep the complete protocol for delegation, aliases and observable returns. All 16 focused range, cursor and state tests passed, including native rejection and abrupt-close handling.

### Closed calls and class side effects

Discarded members and inactive branches no longer keep unrelated class metadata alive through an unused alias or write. Preserve effectful computed keys on uninstantiated classes and keep checked non-null expressions in static initializers. Six pruning checks, two decorator checks and three dependency checks passed.

### Two-channel numeric maps

Typed arrays and Buffer can share a checked current-index read in a numeric map, including differently sized elements. Acquisition verifies independent lengths and backing ownership. The four focused native/simulator comparisons passed, including overlapping Buffer reads, clamped half ties and both short-channel errors.

### Sparse frame byte accounting

The saved frame stores its last slot index and a direct-byte count in the original header. The pack pass measures only ordinary roots, and skips holes without decoding scalar tags. Counts above the compact range use the full rescan. The maximum index, aliases, overwritten inputs, boundary cases and host cancellation passed 27 scheduler and 33 native async tests.

### Linked firmware reachability

Trace direct and address-taken symbols from fixed registration and scalar adapters. Reject leaked bodies, cycles and class or record helpers used only from dead functions, allowing folded addresses and removed bodies. Fifteen focused checks passed. On the ES3C28P the field fixture retained four out of four reachable function bodies and Display retained nine out of nine. This check does not identify anonymous data.

### Native calls through bounded control flow

Reuse the integer proof to bound one backedge. Charge the executed path, including nested calls and the final failed test. Keep the existing 128-instruction and depth limits. The return-identity pass reuses only live owners after a successful result and preserves all transfer and catch behavior. All 169 AOT unit tests passed, followed by two targeted loop tests including the new nested case. AddressSanitizer checked five generated loads over 22 starts. The Rust runtime was not instrumented.

### Mixed temporary records across calls

A verified copy-only class may be scalarized between a private factory and a straight-line consumer, with no escape of its identity. Field versions preserve the prior string reference across an overwrite. Literal lengths use UTF-16 units. All five focused checks passed, including early factory entry before the class initializes, argument evaluation with mutation, side effects, and simulator/native parity. The ES3C28P fixture reduced 32 such factory calls and consumers from 3,258.5 to 38 µs.

### Class initialization and dead code

Class pruning now proves that same-file lexical reads in computed names and static values are initialized at definition time. A hoisted call can precede an earlier declaration. Keep its temporal dead zone failure at startup and reset, including shorthand fields and `typeof`. Safe reads still disappear with the unused class. Nine class effect tests and 30 typeflow tests passed.

### Async-from-sync rejection and cleanup order

Use two direct awaits for the value and the consumer on a successful synchronous step. A synchronous throw or failing result accessor closes immediately and reaches the consumer on the rejection turn. A rejected yield closes before its peer jobs. Distinguish genuine async methods and preserve a pending body throw over close failures. Fifteen cursor and range tests passed, including Node ordering, interpreter reset and LLVM range and cleanup checks.

### Paired offline measurements

[Two reproducible checks](es3c28p-typed-checks.md#local-fields-typed-json-and-async-iteration-on-es3c28p) compare `8aa138940` with the final field and sequence code on ES3C28P. All outputs matched in each of 20 timed rounds. Median times went from 84,707 to 598 µs for 64 local class operations and from 12,181.5 to 1,634 µs for eight promises in an async loop. The application flash savings were 70,800 and 17,504 bytes with unchanged static internal RAM. These are fixture-specific comparisons. Both runs restored Display and checked its snapshot.

### Five implementations behind an inherited interface method

A transparent inherited method with five inner overrides used to enter the shared outer method and repeat the inner lookup. Pool the same eight possible target calls across the two eligible sites per wrapper, preserving the ID run and family limits. One-, two- and five-implementation tests exercise direct selectors, a grandchild and a factory returning a base interface. A second large site still calls the shared wrapper and selects the same override. Twelve class cases and the family-budget gate passed, including checked and linked execution. The five-way selector fixture grew from 5,466 to 5,718 package bytes. This comparison measures package bytes. Linked flash can differ after inlining and section collection.

### S4 resume coverage after constant reconstruction

The numeric resume fixture now takes three binary64 arguments. The compiler
can rematerialize literal initializers, so those literals no longer exercised
the differing success and rejection slot masks. The regression still checks
the packed slot index, failure PCs, checked loads and identical results in
the interpreter and linked native binary. The focused rerun passed.

### S4 filtered numeric generators

A private numeric for-loop can use up to three immutable local calculations,
one comparison and a conditional yield or early continue. The compiler
snapshots the current index and advances it exactly once. Rejected values
loop synchronously. Only delivered values and exhaustion perform the
async steps. Mutable predicates, outside captures, additional yields,
guarded while-loop updates and observable cursors retain the protocol.

The four focused checks cover the emitted package, excluded source forms,
Node job ordering, callback capture and fixed and dual native execution.

### S2a private record aliases

A loop-local constructor, single-return factory or mixed literal can pass
its fields through a linear chain of constant aliases and into one private
consumer. The producer runs at the declaration. Input slots capture its
values before intervening effects. The consumer runs at the call site.
The compiler limits staged inputs to 16 per caller and keeps the previous
consumer limits. Mutable aliases, nested repeated use, captures, try
blocks and suspension retain ordinary ownership. Checks cover mutation,
alias identity, startup and reset, UTF-16 lengths, interpreter execution
and fixed and portable native results.

### S3a caller-side projections at separate returns

A wrapper with several terminal length reads or compatible scalar field
reads can select the source, descriptor, PC and executed work in SSA.
The register window uses a copy bound valid for the selected PC. A cold
arm retries the original wrapper before any effects or virtual entry.
The existing checked call ABI and expansion limits apply. Three focused
comparisons, including mutation and shared suffixes, passed against the
interpreter, fixed execution and the portable budgeted binary.

### Callback frames, cursor costs and host diagnostics

Fixed headless applications with no possible callback entry can exclude the
spare frame cache. Check linked symbols and keep UART callback zero live.
Seed uncharged arguments while preparing the other frames, then use normal
quota checks from the first charged argument. Scan pairs of aligned words for
plain JSON text. Walk numeric cursor indices as bytes on Xtensa. Compact
host diagnostics now cover 32 execution failures and six typed traps.

The extended COM46 control passed the 3% comparison after the cursor change.
Display kept the cache and passed console tap, reset and slider checks.
The original Display image was restored. See the board checks for the costs.

### Synchronous capture proof for fixed firmware

The acyclic data proof checks every cell write and every closure target.
Self-capturing assignments and unproved edges retain collection. All 41
focused Rust tests and 35 package and feature tests passed. A two-call
multiplier produced `6 10` in the interpreter. Its verified ES3C28P image
used 520,864 application bytes and 76,239 static internal RAM bytes.
The image excluded both the collector and the callback cache. This was
a link check only.

### Linked regular expressions on fixed targets

S5 moves eligible verified patterns into flash-backed tables in SFXI
revision 4. Each matcher keeps its own position and accounts for its
logical storage. Worker boundaries still enforce their own limits.
Rebuild fixed images, host tools and their sidecars together. The
application package version remains UVM38.

The 1,190-byte ES3C28P pattern package produced a 580,864-byte application
before this change and a 573,136-byte application afterwards. The two
USB speed builds used 76,239 static internal bytes each. The verification
covered malformed descriptors, limits, distinct matcher state, optional
linking, generated code and an on-board match and reset. This comparison
measures size. It does not establish a timing improvement.

### Typed JSON consumers across private calls

S2b follows private read-only parameters across four call edges, up to
128 references per transfer and 16 path components. Aliases, escaping
subtrees and dynamic use keep all required fields. Unused fields still
undergo validation. The compiler cases passed 19 checks and the focused
native projection run passed nine, including exact integers, malformed
siblings, empty arrays and repeated payloads.

### Ownership across calls and suspension

S3a removes a redundant post-call copy only if every successful return
identifies one surviving owner. Loop entries and handlers participate
in the proof. Each call, its releases and its instruction cost remain.
Fourteen focused reference tests passed.

S4 can resume an exclusive managed string, buffer, array or object through
an available destination. It preserves the logical limits, registry
order and a real microtask turn. The targeted runs passed 43 async and
51 owner and typed-runtime cases. The combined ES3C28P check exercised
managed awaits with dispatch and captures.

### Inherited dispatch from retained arrays

S2a and S2c use the actual receiver ID for proven related record
layouts. The element retains its identity through getters, setters,
overrides and descendant checks. The loop reloads the array length
and current receiver after mutation. Dispatch expansion has a shared
budget. Invalid or cyclic proofs keep ordinary evaluation.

Six compiler and three native cases passed. The combined check on
ES3C28P and both host paths produced `119 3 next true true` after
array growth, replacement and inherited dispatch.

### Private decoder exits and conditional retained records

S2a proves both arms of conditional array initializers, pushes and
replacements while evaluating only the selected arm. An unproved input
preserves normal prototype dispatch. Seven retained-array cases passed.

S2b merges the paths required by all known callers of a private decoder.
Nested destructuring checks the immediate owner of the leaf, including
when an unrelated root field has the same name. Mutable aliases, unknown
callers, escapes and excessive fan-out preserve complete records.
Thirty-nine focused projection and schema checks and two private-consumer
cross-executor checks passed.

### Native owner proofs and widget dispatch

S3a follows a returned owner through up to eight direct callees with a
combined budget of 512 expanded blocks. Recursion and ambiguous or
suspended results end the proof. All 17 focused checks passed, including
LLVM comparisons for identical and distinct roots.

S3b allocates one table of widget callbacks at mount. Dense widget IDs
use a direct slot and gaps are limited to half the populated count. Sparse
IDs use binary search. Binding replaces the live callback in its declared
slot. Eligible synchronous entries seed primitive arguments and captured
cells on first use and on reuse. Charged values retain assignment order.
All 11 focused event and frame checks passed.

### Saved sequence lengths and dense map windows

S2c follows up to 32 single-definition copies before a loop header. A
length captured from one view proves bounds only for a matching receiver.
For a dense numeric map with equal lengths and distinct owners, the
compiler shares the window check across both reads and the result store.
Reentry and releases invalidate the proof.

Focused simulator and native checks cover the generated loop, resets,
instruction accounting and a short second view that must still trap at
PC 17. See [the regression cases](../../tests/sequence-snapshot-aot.test.mjs).

### Linked JSON plans and worker isolation

S2b, S2d and S5 move the verified schema, key spans, nested packed
layouts, projection actions and union selection into the generated Rust
registration. The fixed MCU loader checks offsets and lengths. It
instantiates private caches and keeps target-sized quota charges. The
host reader still checks arbitrary packages. Linked verification rejects
leftover plan parsers while allowing code that decodes live input.

Worker transfers reuse immutable plans, layouts and RegExp programs.
Each worker has its own mutable state, including the matcher position.
The checked simulator and ES3C28P both printed
`schemas 46 46 {"valid":true,"id":27}` on a combined worker and owner
probe. The board returned to Display. The generated registration compiled
against the runtime, the focused loader and worker tests passed, and the
linked-image checks passed for the worker, integration and benchmark
images. Corrected RegExp storage accounting includes linked patterns.

### S3a branch joins after ownership transfers

The host now solves a bounded dataflow problem for the source slots of
unconditional moves. A clear at a branch target disappears only when
every incoming path leaves that slot empty. The old destination survives
a failed call, exception bindings introduce new owners and backedges
participate until convergence. Resumable frames stay separate.

All 20 focused Rust tests passed. A generated conditional allocation
kept the transfer and its later required release, dropping only the
redundant release immediately after the join.

### S2c and S5 string choices

Inline conditional strings can branch directly to switch clauses. A
reused private choice can now use an ordinal with as few as two labels.
Only an exhaustive choice may omit the final miss comparison. Literal
concatenations must be well-formed and below the key limit. Effectful
case expressions keep source order and the general implementation.

The [new switch tests](../../tests/string-choice-branches.test.mjs)
and 11 earlier switch tests passed. The first fixture's package fell
from 2,550 to 2,012 bytes. Linked firmware sizes require a separate check.

### S2b and S5 shared constant pools

The fixed builder can now evaluate every UVM38 constant tag in a typed
pool at compile time, provided all BigInts fit signed 64 bits. Each
schema handle stores its plan and dense slot. Rust computes target-sized
charges including direct and alternate caches and nested packed layouts.
Workers share the immutable slice through a private Sync interface.
Each owner constructs private decoder state. No general Value becomes
Send or Sync. A wider BigInt still selects the owner-local pool.

The 33 focused runtime tests, BigInt boundary test and six registration
and language checks passed. They cover the exact prefix, quota and wire
identity, generated Rust, and two owners with distinct caches sharing
one fixed constant table.

### S2a closed interface parameters

A conditional selection and a chain of private helpers can carry a live
array element without losing the receiver. The compiler checks every
caller, alias and subsequent store before specializing the parameter.
A setter, accessor or inherited override still runs for the selected
receiver. Unknown callers, escaping references and unstable writes
retain the ordinary method path.

All 16 focused tests passed. The [nine new cases](../../tests/retained-helpers.test.mjs)
compare both package variants through startup and reset. The first
mixed-class case fell from 4,523 to 1,504 package bytes. Linked flash
also depends on the selected runtime and inlining.

### S2c ordered numeric keys

A dense numeric map or set already has an index in its entries. Keep it
slot-free, use binary search after a middle deletion and build a hash
index on the next insertion if space permits. Clearing releases the
index. Primitive comparisons remain exact, including negative zero and
wide integers. The 23 collection tests passed, including live iteration,
clear, promotion and an exact-fit insertion near the memory limit.

The first 25-round ES3C28P run with the queue code gates reduced the
median per insertion at 256 keys from 17.348 to 16.156 µs for Map and
14.176 to 13.016 µs for Set compared with the shared-pool image. The
eight-key iterator still cost 10.25 µs per key against 9.75 µs.

### S2d, S3b and S4 owner jobs

The host scans all surviving UVM38 functions for the instructions that
create timers, frame callbacks and explicit Promise reactions. A verified
fixed image can omit either queue independently, including its fields,
cleanup and scheduling. Await and adoption retain their own state. A
cancellation still evaluates and validates the ID. The linker audit
checks selected symbols and the recorded choices.

Synchronous timer, frame and reaction callbacks can enter the poll
owner directly. Reuse up to 2 KiB of cleared registers within the same
turn. Preserve arguments, captures, logical depth and trap sites.
A successful callback restores the owner's position before registering
the next Promise. The 32 focused scheduler tests include a full Promise
registry during finally. The 31 feature tests cover both selections.

On ES3C28P, the worker image without either queue fell from 881,840 to
867,760 app bytes. Static internal RAM stayed at 77,179 bytes. These are
linked values. The scheduler itself lives in runtime storage.

### S2c direct construction and write calls

The AOT build binds Map and Set construction, insertion and iterator
creation to direct functions with verified argument slots. It bounds
sequential insertion by the real capacity step and keeps a conservative
owner total for later steps. Sparse stores and near-limit operations
use the exact external budget. Every operation samples concurrent jobs.

All 26 focused Rust checks passed. The typed cursor test checks the
emitted calls and compares the interpreter, fixed and budgeted AOT.
On ES3C28P, 256-key insertion fell to 11.719 µs for Map and 8.309 µs
for Set. The eight-key iterator took 9.125 µs per key. The application
grew 3,552 bytes from the preceding intermediate build and was still
14,352 bytes smaller than the 8aa138940 control. The new paths cut
the median round from 105.760 to 100.373 ms against that control.

### Retained implementations from independent roots

Use one class ID read for related and unrelated closed implementations of the same structural interface. Keep private brands separate and preserve prototype setup, getter shadowing, field order and mutation. The four-class fixture shrank from 7,383 to 2,395 package bytes. The focused class set passed 20 tests including startup and reset.

### Returned inputs and private awaits

Trace copies saved before parameter writes, local throws and the previous destination on call failure. Reuse an identity only after every path agrees. Retain the independent transfer and unwinding checks. All 18 ownership tests passed, including argument 31 through a handler. Eligible private awaits can keep buffers, views, collections, iterators and typed objects in the existing owner. The 34 focused async tests passed with alias checks, job order, release and quota failure coverage.

### Reference copies across handlers

Keep catch assignment on its own edge. A local throw copies its original owner and a failed synchronous call leaves the old destination intact. Normal and exceptional predecessors must still agree after entry releases. Both emitters keep the first copy and the cost of every executed instruction. All 19 reference tests passed.

### JSON exponents

Adjust the decimal scale before rounding for common signed exponents. Fall back on overflow, malformed tokens and inexact binary32 numerators for fractions. A projected floating array can skip conversion only after proving the decimal remains finite at its declared width. The 42 typed decode tests include signed zero, exact bits, delimiters, range and syntax errors.

### Scalar page retirement

A fully retired four-slot page can serve another page or an equal-sized scalar body. A weak cursor or a live alias excludes reuse. Check both slack limits before allocating new descriptors. The 256-byte spare limit is unchanged. Fifteen focused tests passed with reuse enabled and six with defaults. The alternating layout test checks addresses, initialized slot counts and zero quota totals after release.

### Synchronous captures

Inline proven private counter increments and decrements with prefix and postfix semantics. Share the body of larger zero-argument arrows and pass initialized enclosing cells to direct synchronous calls. The per-iteration regression retains one escaping reader and two direct calls, down from three closures. Sixteen local arrow and three heap tests passed.

### Dependency pruning for compound flags

Interpret Boolean constants in evaluation order when selecting a build-time branch. Preserve every possibly evaluated unknown operand and all required side effects. The ES3C28P fixture went from 8 functions in 2,762 package bytes to 2 in 990 bytes. Both interpreter outputs matched and six related pruning checks passed. Linked size is a separate measurement.

### Typed owner disposal checks

The [headless host audit](../debugging-and-profiling.md#checking-release-on-the-host) checks registered weak owners and typed allocation counts without extending their lifetime. The negative test holds an array, scalar record and numeric list past teardown and checks that releasing them clears the report. The flag is host-only.

The focused Rust check and 20 Node cases passed. The interpreter and LLVM executable each completed the combined worker, callback and async fixture across reset, dispose, reset and quit. Eleven offline examples passed repeated teardown. A separate host binding of the native numbers example retained all six exports and the exact integer and signed-zero results.

### Repeated inherited numeric updates

S2a uses a cumulative expansion budget for small private methods. A fourth
call no longer rules out an entire family by itself. Inherited increments
and decrements preserve the selected width and the value returned by the
prefix or postfix form. Numeric methods named `next` stay ordinary methods.
Actual iterator sites still check their protocol.

The new [counter test](../../tests/class-native-plans.test.mjs) exercises both
branches for u8, i32, u64, f32 and f64. Interpreter and both host LLVM modes
agree on wrapping and rounding. The selected bodies have direct operations
and no managed call instructions. The related type, dispatch, budget and
retained-helper tests passed 241 cases.

### Named assignment and class reachability

S2d follows the keys of proven literal sources to preserve observable
getters, inherited setters and static setters. Unknown keys and possible
aliases still need conservative reachability. All seven [class effect
tests](../../tests/class-pruning-effects.test.mjs) passed. The first new
ES3C28P fixture went from 20 to 16 functions and 6,308 to 5,281 package
bytes with pruning enabled. These are package sizes.

### Surviving owners at resume

S3a and S4 can reuse a proven copy on both sides of a suspension. This
requires the registers to survive the actual suspension mask. The proof
invalidates resumed input, completion kind and caught errors on their
respective edges. A missing proof keeps the original operation. The
focused AOT run passed 43 tests for copies, borrowing, spills and awaits.

### Poll jobs and callback argument storage

S3b fills argument and capture slots directly. An eligible synchronous
animation frame, timer or Promise callback can borrow cleared event
storage when it already exists. The combined limit remains 2 KiB. A
timer-only image does not acquire an event buffer for this path. All
11 selected runtime checks passed, including reuse across three frames,
quota failure, thrown errors and release.

### Fixed BigInt magnitudes

S5 keeps signed 64-bit literals inline. Larger values through 4,096 bits
can reference their canonical bytes in flash. This lets the rest of the
pool keep its fixed layout and allows Map and Set to compare and hash a
borrowed integer directly. Formatting and arithmetic may still need
temporary storage. Twelve focused Rust checks, the emitter test and two
registration cases passed.

### Verification across S2a to S5

See the [eight stages](roadmap.md#remaining-work-from-s2a-to-s5), the
[comparison with the control](es3c28p-typed-checks.md#extended-workloads-and-owner-jobs)
and the [integrated board check](es3c28p-typed-checks.md#integrated-check-after-the-timing-run).
We used an offline ES3C28P. The timed checkpoint and the subsequent
correctness check used separate builds. Display was restored. Live
services and physical touch were outside this run.

We ran `npm test` once during integration. TypeScript passed. The Rust
workspace reported 1,192 passed and three opt-in tests ignored. Node
reported 2,039 of 2,043 passing in that run. One fixture still expected
constants in the saved mask after the compiler started restoring them on
resume. The corrected expectation passed. Three link failures occurred
while builds with different LTO settings used the same archive directory.
Those cases passed with isolated artifacts. The thin-LTO parity batch
passed all 25 cases.

After the fixes we ran focused groups, including 98 JavaScript checks,
20 teardown and debugging checks and 42 LLVM host cases. Counts overlap.
The final compiler produced Xtensa objects for all 42 example builds with
public template settings, covering 1,415 registered bodies. This covers
compilation. It does not imply that each example was flashed or that
the whole workspace ran again at the last commit. Regenerate earlier
fixed images with the current builder and its version 4 format.

### Overrides at a shared call site

A shared call can select an inherited implementation on one branch and
an override on another. S2a and S2d now analyze each receiver with its
actual body. A ninth distinct class or an open receiver restores the
conservative join, including earlier inputs. The [tests](../../tests/class-pruning-effects.test.mjs)
cover instance and static calls, a callback, `super` and the wider case.
All ten class effect cases passed. The two small ES3C28P packages each
lost one unused body and 144 bytes. These are unlinked packages.

### S3a worker stack accounting

The AOT planner now distinguishes temporary work in opcode 55 from
callbacks that retain a parent frame. It preserves the VM bound, depth
limit, runtime reserve and margin. All 16 stack tests passed. The same
ES3C28P application that failed to start a worker at 127,232 bytes
completed with a planned 103,680 bytes. The separate Thread example
ran both its producer and consumer with 90,880 bytes per worker.

### Indexed records, callbacks and startup tables

S2a and S2b use a compact insertion-ordered dictionary for open keys in
typed JSON. It reuses the decoder's uniqueness proof and stores hash
buckets in its entries beginning at eight keys. S2d selects the feature
from verified record schemas. Full descriptors take over when needed.
Existing key enumeration, charge and duplicate error priority are covered
by tests. The [device run](es3c28p-typed-checks.md#worker-stacks-and-open-keys)
confirmed the index was present only in the image with the schema.

S3b and S4 keep a single numeric or Boolean capture inline with exact bits
and preserve the separate identity of each closure. Other captures keep
their owned environment. S5 borrows the state and function rows following
the constants. The additional two slices cost 16 static bytes on a 32-bit
target. Widget and later sections still use the checked reader.

The focused Rust run passed 117 checks, the feature and pruning group
passed 52, and type flow, inheritance and typed JSON passed 68. The
Xtensa matrix again emitted 1,415 registered bodies across all 42
examples. These are focused checks after the earlier workspace run.

### S2 to S5 handoff on dev

The [restart instructions](checkpoints.md#start-here-on-dev) identify `cee3c84a5` as
the last code commit. The [completion checklist](roadmap.md#completion-checklist-for-s2a-to-s5)
pairs escaping object layouts with synchronous ownership first. It separates
the remaining compiler, runtime and firmware work from the historical board
timings and isolated test reruns. This handoff changes documentation only.

### S2d linked-image removals

Fixed AOT firmware now links fewer paths. Each selection comes from the verified
package and from the linked native libraries. The builder records it in
`firmware.json`, and `verify-firmware` re-derives it and checks the linked symbols.
The mechanism numbers follow the local size audit `out/size-audit/removal-plan.md`.
Each runtime gate takes effect only on ESP-IDF. Desktop, simulator, VM and
legacy-lowering builds therefore keep every path
([feature selection](../firmware-features.md)).

- **Owner turn (M2.1, M2.5).**
  - `fixed-no-native-async`, `fixed-no-bindings` and `fixed-no-events` remove the
    native async bridge, the binding flush and the event-argument path from
    packages that use none of them. The fixed loader rejects a package that needs
    an omitted path.
  - Applications with asynchronous imports publish a ready count. The owner then
    locks the completion queue only when work is waiting.
  - Files: `runtime/src/native_async.rs`, `native.rs` and `lib.rs`, and
    `platforms/esp32s3/src/lib.rs`.
- **Checkpoints (M2.2, M2.3).**
  - Cancellation and watchdog expiry share one 32-bit control word. Each
    checkpoint reads it inline with `l32i` and `memw` (`system::acquire_word`).
    Writers use a compare-exchange loop. The worker-failure flag is read the same way.
  - Fixed firmware drops the budget, 256-charge and bad-PC traps from checkpoints
    and rejects nonzero budgets at mount.
  - `fixed-no-instruction-count` omits the count from images that have no console
    reader.
  - Files: `runtime/src/system.rs`, `threading.rs`, `execution.rs` and
    `async_execution.rs`.
- **No 128-bit arithmetic on the owner (M2.4).** The owner's sleep time is computed
  in u64 microseconds with `ceil_micros`, and integer display uses i64 or u64.
- **Math groups and absent sections (M2.7, M2.8).**
  - Each group of Math and number-parsing helpers has its own Cargo feature.
  - An empty configuration section gets a stub that accepts only the empty
    encoding (`runtime/src/fixed_sections.rs`).
- **Configuration and GUI (M2.6, M3.1 to M3.4, M4.1, M5.2 to M5.4).**
  - lwIP is built without IPv6 (`sdkconfig.ipv4-only.defaults`).
  - LVGL omits L8, AL88 and I1 blending and the grid layout.
  - Arc, bar and slider are linked only when the widget inventory uses them.
  - The renderer's control decoder is behind `native-controls`.
  - The Gauge label no longer uses printf.
  - Wi-Fi events are stored as one-byte codes.
  - C++ exceptions and RTTI are omitted when every driver source is C.
  - TLS is client-only unless a TLS server is used.
  - IPv6, the formats and grid stay when a linked native library declares them in
    `platformNeeds` (`compiler/libraries.mjs`).
  - Files: `platforms/lvgl/`, `platforms/esp32s3/`, `tools/firmware-widgets.mjs`,
    `firmware-cxx.mjs` and `firmware-network-policy.mjs`.
- **Build paths and font faces (M6.1, M1.5 with M5.5).**
  - Images name build directories only through the virtual roots `silicts`,
    `cargo` and `rust` (`tools/firmware-paths.mjs`).
  - A bold face is packaged only when a style can select bold (`compiler/fonts.mjs`,
    `tools/firmware-font-policy.mjs`). GUI packages that contain an unused bold face
    must be recompiled.
- **Review fixes.**
  - Built-in driver manifests keep their identities.
  - Manifest records must be the current version
    (`validateFirmwareManifestRecords`).
  - Leftover async provider code is removed from gated images.

The builder and verifier changes for all of these are in
`tools/firmware-features.mjs`, `firmware.mjs` and `verify-firmware.mjs`.

The focused tests ran with `UVM_REQUIRE_LLVM=1`, and the AOT suites ran one at a time:

| Run | Passed |
| --- | --- |
| `cargo test -p uvm-runtime` | 853 + 19 + 1 |
| The same `--lib` tests with `fixed-aot` and all 14 gate features | 854 |
| `cargo test -p uvm-lvgl`: by default, without `native-controls`, and with the firmware's draw omissions | 81 + 4 + 1; 34 + 4 + 0; 81 + 4 + 1 |
| `cargo check --workspace --tests` | no warnings |
| 30 Node suites, including firmware-pruning (20), firmware-features (36), threads (24), firmware-options (13) and firmware-widgets (11) | 240 |
| Linked owner-turn checks on the final minimal-headless and music images | 2 |
| [`tests/aot.test.mjs`](../../tests/aot.test.mjs) | 22 |

All 11 audit images were rebuilt with the audit's packages and command, and each
passed `verify-firmware`. The table compares application images with the original
audit. Static internal RAM fell only in the GUI and network images: by 216 to
224 bytes in the GUI images and by 6,336 to 7,872 bytes in the network images.

| Image | Audit | Final | Change |
| --- | ---: | ---: | ---: |
| minimal-headless | 446,208 | 375,344 | -70,864 (-15.9%) |
| minimal-headless, speed | 468,928 | 393,536 | -75,392 (-16.1%) |
| benchmark-extended | 694,320 | 614,816 | -79,504 (-11.5%) |
| benchmark-extended, speed | 752,544 | 665,456 | -87,088 (-11.6%) |
| timers | 514,368 | 443,136 | -71,232 (-13.9%) |
| minimal-gui | 823,488 | 684,800 | -138,688 (-16.8%) |
| widgets | 914,512 | 833,456 | -81,056 (-8.9%) |
| smart-hub | 928,064 | 820,464 | -107,600 (-11.6%) |
| wifi-server | 1,750,640 | 1,666,864 | -83,776 (-4.8%) |
| music | 2,602,800 | 2,532,320 | -70,480 (-2.7%) |
| voice-assistant | 2,479,136 | 2,377,376 | -101,760 (-4.1%) |

The minimal-gui and voice-assistant asset partitions also lost the unused bold face,
falling from 865,852 to 756,072 bytes. The
[size audit](../firmware-size-audit.md#s2d-final-verification-audit-totals-and-board-results-2026-12-14)
lists RAM and assets for each image.

**Board A/B on the ES3C28P (COM46, USB, 240 MHz, speed profile).** The candidate's
benchmark packages are identical to the control's. The control is the same-day HEAD
run in `out/native-gap/board/`. All values are medians of rounds 2 to 26. The main
suite's values have the loop subtracted, and its ratios use inclusive time.

| Suite | Geomean candidate/control | Round time (ms) | Against optimized C | Against C++ with integer counters | Against C++ with `double` counters |
| --- | ---: | --- | ---: | ---: | ---: |
| main (22 cases) | 0.945 | 1,405.8 → 1,385.7 (0.986) | 16.78x (was 17.76x) | 0.89x | 0.61x |
| extended (34) | 0.948 | 101.4 → 96.6 (0.953) | 16.63x (was 17.54x) | 1.71x | 1.42x |
| async (3) | 0.901 | | 33.69x (was 37.40x) | 1.21x | 1.18x |
| all 59 cases | | | 17.30x (was 18.32x) | 1.32x | 1.03x |

No frequently executed operation got slower:

| Operation | Control (µs) | Candidate (µs) |
| --- | ---: | ---: |
| empty-loop (back edge and checkpoint) | 0.649 | 0.618 |
| direct, method and closure call | 0.067, 0.067, 0.004 | 0.064, 0.063, 0.004 |
| class field read and write; object field read | 0.054, 0.070; 0.016 | 0.054, 0.064; 0.016 |
| array index read and write; push and pop | -0.301, -0.080; 0.669 | -0.308, -0.089; 0.493 |
| string equals | 1.237 | 1.228 |
| map get; at 8, 64 and 256 entries | 0.026; 1.434, 1.115, 1.082 | 0.025; 1.369, 1.070, 1.033 |
| buffer index read; clock read | -0.081; 2.285 | -0.087; 2.279 |
| async-short and async-steady (ready awaits) | 4.938, 2.723 | 4.438, 2.215 |

Only two cases got slower, and both are within the [gate rules](roadmap.md#gate-rules):

- json-parse-1024B: +0.25 µs (+0.5%). Its noise is 0.99 µs.
- generator-for-of: +0.015 µs (+8%). The change is under 0.1 µs.

The largest gains were set-add-8 (-3.1 µs), async-for-await (-1.6 µs) and
map-keys-next-8 (-1.25 µs).

First use in round 1:

- Main round time fell from 1,405.6 to 1,386.6 ms.
- async-first fell from 523 to 421 µs.
- json-parse-1024B and async-for-await were each about 2.3% slower in round 1
  only.

**Device checks.** All images were built from the final tree.

- **Widgets, test mode.** Snapshots showed 90 mounted widgets with no fault, and arc,
  bar and slider came from the inventory. The firmware reported 165 instructions and
  26 bindings, matching the desktop interpreter.
- **Instruction count.** A deterministic probe of loops, calls, arrays and strings
  reported 106,265 instructions and the same log on test-mode firmware, desktop AOT
  and the interpreter.
- **Timers, Thread and System examples.** Each produced its normal output.
  - Thread ran its producer, consumer and cooperative cancellation with 8 MiB of
    PSRAM in the heap.
  - System printed its sum and stopped its application watchdog.
- **Worker failure and dual-core cancellation.**
  - A probe trapped one worker on core 0 while another spun on core 1. The
    application faulted with the interpreter's message.
  - The error is printed only after shutdown has cancelled and joined both workers.
    The spinning worker therefore saw the cancellation through the inline
    control-word load.
  - The board did not hang, and the idle task on core 1 kept the task watchdog
    satisfied.
- **Watchdog expiry.** A probe that started a 300 ms application watchdog and never
  fed it triggered the hardware task watchdog for "uVM application", aborted and
  rebooted.
- **Wi-Fi server with the private configuration.**
  - It joined in station mode and got a private IPv4 address.
  - The PC fetched the dashboard (200, 2,383 bytes), its stylesheet and its script.
  - No IPv6 output appeared.
  - The example uses no TLS, so TLS client-only was not exercised on the device.
- **Display.** Display was restored from a verified flash backup. Its snapshot
  matched the pre-test reference, including Tap here, Reset count and Brightness.

**Limits.**

- The change is not committed. The full `npm test` and `cargo test --workspace` were
  not run.
- Profiling firmware keeps the instruction count, but no console command reports it.
- The race between watchdog expiry and cancellation is covered only by a desktop
  unit test, because firmware expiry is the hardware task watchdog.
- The control word was not deliberately placed in PSRAM.
- No image has yet been linked with a real native library that declares IPv6 or grid.
- Owner-turn time was not measured separately from the suites.
- When a worker failure faults the application, the headless console prints the
  application's earlier log lines a second time. `Runtime::fail` keeps those logs for
  the failure report, and this poll path did not change.

### NG1 integer loop nests

**2026-12-14, entry written at 16:30.** Stage NG1 of the [native-gap plan](native-gap-analysis.md#ng1-integer-loop-nests-aot-only),
on the branch `ng1-integer-loops` (worktree `.claude/worktrees/ng1-integer-loops`, base
`4908aadab`). Committed on that branch, not merged and not pushed.

Fast native bodies now run counted loop nests on exact integer locals. Each nest is
classed as **static** (proven at compile time; the integer loop replaces the binary64
loop in place, with no guard and no copy), **guarded** (a preheader guard over values
known at nest entry selects an inline integer copy or the unchanged binary64 loop) or
**rejected** (the binary64 loop stays; the builder reports the first reason). The
integer version keeps the same charges, checkpoints, position stores, polls, helper
calls, traps and error order, and converts every live value back to binary64 exactly
at each exit. Both versions are native code of the same registered body (decision
D1); no version is outlined in the measured images.

**Files**
- `aot/src/intloop.rs` (new): nest discovery and classification, guard conditions in
  checked `i64` arithmetic, value ranges, coverage reasons and the
  `silicts-loop-coverage-v1` report. 35 unit tests.
- `aot/src/loopemit.rs` (new): the integer emitter, the preheader guard, the inline
  copy, exact exits and the per-function copy cap (24 KiB).
- `aot/src/integer.rs`: the shared trip-count derivation (`trip_count`), exact
  literals, entry constants and `MAX_EXACT`, reused by the nest analysis.
- `aot/src/scalar.rs`, `aot/src/lib.rs`: emission hooks for static and guarded nests,
  the switch and the loop report in fixed and fixed-shape IR.
- `aot/src/main.rs`: `--no-integer-loops` and `--emit-loop-report`.
- `aot/tests/lowering.rs`: two tests on compiled packages: guarded versions keep the
  binary64 fallback equal to the control (including the benchmark loops), and static
  nests have no guard and no duplicate.
- `tools/aot-integer-loops.mjs` (new): the A/B switch (`--integer-loops on|off`,
  `UVM_AOT_INTEGER_LOOPS=0`), report reading and the IR checks used by tests and
  `verify-firmware`.
- `tools/aot.mjs`, `tools/firmware.mjs`, `tools/silicts.mjs`: pass the switch, write
  `application.loops.json` and the manifest's `integerLoops` summary.
- `tools/verify-firmware.mjs`: re-derives the `--no-integer-loops` control from the
  verified package and checks that the linked IR has no tick, strict copy or
  outlined version, and that the binary64 operations it replaced match the report.
- `tests/integer-loops-aot.test.mjs`, `tests/integer-loop-fixtures.mjs`,
  `tests/aot-integer-loops.test.mjs` (new): Node, checked interpreter and fast-only
  native parity with instruction counts, traps, panics and watchdog cancellation
  inside nests, and the report and IR contract.
- `tools/typed-fuzz.mjs`: a seeded "integer loop shapes" fuzz test against Node.
- `tests/collection-cursors-aot.test.mjs`, `tests/number-lists-aot.test.mjs`,
  `tests/view-reduce-aot.test.mjs`: IR assertions accept the integer copy (`.i`
  names) or the static nest.
- `examples/benchmark/main.ts` and README: the byte-scan, stepped-int16-sum and
  pcm-level cases over changing inputs, and `--integer-loops off`.
- `docs/spec/aot-abi-v9.md` ("Integer loop versions") and `docs/aot-guide.md`.
- `docs/plans/native-gap-analysis.md`: the plan as committed on `dev` at `a4aaa1854`,
  with NG1 marked implemented and the measured results below.

**Package, ABI and format.** No package, typed-IR, verifier, interpreter or register
allocation change. The AOT ABI v9 document gains the "Integer loop versions" section.

**AGENTS.md: not changed.** The plan requires the S1c sentence "Fixed builds emit one
function body per registration", the fixed AOT paragraph and the full-test sentence to
name the guarded integer version. That amendment is left to the lead; agents may not
edit AGENTS.md.

**Tests** (worktree, `UVM_REQUIRE_LLVM=1`, one suite at a time; logs in the gitignored
`out/ng1/` and `out/ng1/ab/`)
- `cargo test -p uvm-aot --release`: lib 220 passed, 1 ignored; main 7; fixed_firmware
  10; lowering 21.
- node, after the last code change: integer-loops-aot 2/2, aot-integer-loops 6/6,
  register-allocation 3/3, collection-cursors-aot 2/2, number-lists-aot 2/2,
  view-reduce-aot 1/1, native-aot-numeric 14/14, loops 10/10, differential 5/5,
  typed-panic-aot 2/2, typed-polls 9/9.
- `tools/typed-fuzz.mjs` "integer loop shapes" against Node: the default seed
  (5359416) and seeds 1–5, 6/6.
- `rustfmt --check`: the two new files are clean; the changed existing files keep
  exactly the formatting differences they had at the base.

**Coverage**
- Benchmark images. main: 18 guarded, 19 rejected, 394 duplicated instructions, 63
  binary64 operations replaced. extended: 1 static, 2 guarded, 18 rejected, 32
  duplicated instructions, 5 replaced. async: 3 rejected (suspension).
- 42 examples (Xtensa, compile only, public config templates): all built. 4 static,
  24 guarded, 211 rejected, 550 duplicated instructions.
  - Versioned: benchmark 18 guarded; echo-bot 3 guarded; libraries `crc16` static;
    music `chunkLength` and `encodedControls` static and `__spread_object` guarded;
    system startup static; voice-assistant `answer` and `__spread_object` guarded.
  - Rejection reasons: no counted test 86, suspension 43, catch in nest 38, dynamic
    induction 21, no Number values 10, binary64 remains 6, overlapping loops 6,
    variant inner bound 1.
  - **Not met:** both loops of Voice Assistant's `level()` and the three loops of
    `stringValue` are rejected as dynamic induction (their counters live in dynamic
    registers). The benchmark's `level()` port is rejected the same way.

**Sizes** (`--target uvm-esp32s3-reference`, speed profile; `verify-firmware` passed
for all six)

| Image | Application bytes, control | Candidate | Change | Static internal RAM (both) | AOT `.text`, control → candidate |
|---|---:|---:|---:|---:|---:|
| main | 782,304 | 794,576 | +12,272 (+1.57%) | 76,271 | 58,548 → 71,161 |
| extended | 754,192 | 754,560 | +368 (+0.05%) | 76,451 | 27,087 → 27,473 |
| async | 582,752 | 582,752 | 0 | 76,451 | 4,766 → 4,766 |

The async objects are identical; the two images differ only in the build time.
Growth stays below the 2% report threshold.

**Stacks.** The Thread example (control and candidate both 817,968 B and 77,091 B
static RAM; 3 nests rejected) plans the same worker stacks: 90,880 B per worker,
longest path 45,280 B. In the main image the largest AOT frame grows from 192 to 208 B,
and the versioned functions grow by 16–64 B each; the extended frames are unchanged
(largest 336 B).

**Board A/B (COM8, 2026-12-14 15:56–16:09).** This ran on the generic reference
board on COM8 (`uvm-esp32s3-reference`, no display or audio), not on the ES3C28P.
Control and candidate were built from the same commit, uploaded with the board check
"Board: uvm-esp32s3-reference" and captured back to back at 115200 with DTR and RTS
off: main and extended 27 rounds each, async 49 (control) and 50 (candidate), no
faults. Values are medians of rounds 2–26, in µs per operation; main-suite cases are
inclusive of the empty loop; cycles are µs × 240. The floors are the C, C++ (`int`
counters) and C++ (`double` counters) ports, measured again on COM8 (their C values
equal the ES3C28P ones). The COM8 control agrees with the ES3C28P `HEAD` medians
within 0.5% per suite (largest case difference 2.4%). Raw captures:
`out/ng1/ab/runs/`, `out/ng1/ab/rep/runs/` (the extended repeat) and
`out/ng1/ab/cfloor/` in the worktree (gitignored). **An
ES3C28P confirmation run is still to do.**

| Suite | Cases | Geomean candidate / control | Round time, control → candidate | Candidate / C, C++ (int), C++ (double) | Control / same |
|---|---:|---:|---|---|---|
| main | 25 | **0.447** | 1,659.7 → 1,976.8 ms (adaptive; see below) | 10.06x, 0.68x, 0.40x | 22.48x, 1.53x, 0.90x |
| extended | 34 | **0.954** (repeat in reverse order: 0.955) | 101.41 → 100.61 ms (repeat 101.50 → 100.62) | 15.41x, 1.70x, 1.42x | 16.16x, 1.78x, 1.48x |
| async | 3 | 0.996 (identical code) | not printed by this suite | 22.61x, 1.28x, 1.25x | 22.70x, 1.29x, 1.26x |

- **All 62 cases:** geomean 0.704. **The plan's 59 cases** against the section 2.2
  floors (ES3C28P, cross-board): C 18.34x → 12.71x (NG1 estimate 11.6x), cases within
  2x of C 4 → 7 (estimate 13), C++ (`int`) 1.40x → 0.97x, C++ (`double`) 1.09x →
  0.75x. With the COM8 floors: 17.11x → 11.86x, 4 → 7, 1.38x → 0.96x, 1.08x → 0.75x.
- **Main round time.** `measure()` grows each batch until it takes 50 ms, so faster
  cases run more operations and the round is not fixed work. Replaying the batch rule
  on the measured medians (`out/ng1/ab/simulate_round.py`) gives 1,589.5 → 1,900.9 ms,
  311 of the measured 317 ms; for example class-field-write's last batch grows from
  84,800 to 320,000 operations. At the control's batch sizes the candidate would take
  911.7 ms instead of 1,589.5 (0.574; derived, not measured).
- **Regressions.** None beyond noise and 0.1 µs. In the first extended run
  json-parse-1024B was 0.78 µs slower beyond its spread; the reverse-order repeat gave
  49.938 µs for both. map-set-8 (+0.75 and +1.0 µs) and map-keys-next-8 (+0.25 and
  +0.375 µs) are within their spread in both runs; each times only 8 operations with
  a 1 µs clock. array-map-inclusive +0.035 µs is within noise.
- **Frequent operations.** main map-get 0.675 → 0.675; extended map-get-8/64/256
  1.430 → 1.402, 1.111 → 1.100, 1.078 → 1.064; class-local-read 0.453 → 0.145;
  async-for-await 33.19 → 33.56 (within its 32.8–35.3 spread; 33.00 → 33.69 in the
  repeat, also within spread); async-short 5.000 → 4.938; async-steady 2.723 → 2.723.
  None regressed.

Main suite:

| Case | Control (µs) | Candidate (µs) | Change (µs) | Candidate cycles | Gate (cycles) | / C | / C++ (int) | / C++ (double) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| empty-loop | 0.649 | 0.105 | -0.544 | 25.2 | ≤ 26 | 1.94x | 0.28x | 0.17x |
| direct-call | 0.716 | 0.106 | -0.610 | 25.4 | ≤ 30 | 2.12x | 0.17x | 0.12x |
| closure-call | 0.653 | 0.110 | -0.543 | 26.4 | ≤ 26 | 2.04x | 0.30x | 0.18x |
| method-call | 0.716 | 0.106 | -0.610 | 25.4 | ≤ 30 | 2.12x | 0.17x | 0.12x |
| class-field-read | 0.703 | 0.703 | 0.000 | 168.7 | ≤ 30 | 14.06x | 2.85x | 1.13x |
| class-field-write | 0.719 | 0.308 | -0.411 | 73.9 | ≤ 48 | 6.16x | 0.81x | 0.50x |
| object-field-read | 0.665 | 0.096 | -0.569 | 23.0 | ≤ 30 | 1.92x | 0.40x | 0.15x |
| array-index-read | 0.348 | 0.348 | 0.000 | 83.5 |  | 29.00x | 1.44x | 0.55x |
| array-index-write | 0.569 | 0.154 | -0.415 | 37.0 |  | 19.25x | 0.40x | 0.24x |
| array-push-pop | 1.318 | 1.318 | 0.000 | 316.3 |  | 17.57x | 2.98x | 1.91x |
| array-for-of | 0.428 | 0.427 | -0.001 | 102.5 |  | 35.58x | 1.77x | 1.73x |
| string-equals | 1.886 | 1.347 | -0.539 | 323.3 |  | 17.96x | 2.07x | 1.53x |
| string-switch-6 | 0.767 | 0.187 | -0.580 | 44.9 | ≤ 50 | 1.80x | 0.16x | 0.13x |
| string-concat | 2.755 | 2.195 | -0.560 | 526.8 |  | 43.90x | 1.10x | 0.98x |
| map-get | 0.675 | 0.675 | 0.000 | 162.0 | ≤ 32 | 10.07x | 0.74x | 0.52x |
| buffer-index-read | 0.568 | 0.259 | -0.309 | 62.2 | ≤ 24 | 21.58x | 0.68x | 0.34x |
| buffer-readInt16LE | 0.724 | 0.144 | -0.580 | 34.6 | ≤ 36 | 2.29x | 0.25x | 0.15x |
| class-allocation | 0.650 | 0.113 | -0.537 | 27.1 | ≤ 30 | 2.26x | 0.016x | 0.016x |
| json-parse | 1.578 | 1.044 | -0.534 | 250.6 |  | 19.33x | 0.016x | 0.016x |
| json-typed | 0.698 | 0.121 | -0.577 | 29.0 | ≤ 30 | 2.24x | 0.0017x | 0.0017x |
| array-map-inclusive | 1.836 | 1.871 | +0.035 | 449.0 |  | 43.51x | 2.51x | 2.51x |
| clock-read | 2.934 | 2.376 | -0.558 | 570.2 |  | 2.66x | 1.67x | 1.42x |
| byte-scan | 6.193 | 5.868 | -0.325 | 1,408.3 | ≤ 3x C | 326.00x | 266.73x | 13.46x |
| stepped-int16-sum | 8.675 | 8.258 | -0.417 | 1,981.9 | ≤ 3x C | 121.44x | 19.03x | 5.68x |
| pcm-level | 703.552 | 694.969 | -8.583 | 166,792.6 | ≤ 3x C | 35.10x | 26.34x | 10.54x |

Extended suite (class-local-read gate ≤ 16 cycles):

| Case | Control (µs) | Candidate (µs) | Change (µs) | Candidate cycles | / C | / C++ (int) | / C++ (double) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| map-set-8 | 28.000 | 28.750 | +0.750 | 6,900.0 | 16.43x | 4.69x | 3.83x |
| set-add-8 | 20.250 | 18.500 | -1.750 | 4,440.0 | 14.80x | 2.85x | 2.55x |
| map-get-8 | 1.430 | 1.402 | -0.028 | 336.5 | 15.93x | 1.08x | 0.82x |
| map-has-8 | 1.154 | 1.154 | 0.000 | 277.0 | 16.25x | 0.94x | 0.72x |
| set-has-8 | 1.182 | 1.156 | -0.026 | 277.4 | 15.62x | 1.03x | 0.74x |
| map-for-of-8 | 5.293 | 5.307 | +0.014 | 1,273.7 | 160.82x | 11.06x | 10.07x |
| set-for-of-8 | 4.961 | 4.949 | -0.012 | 1,187.8 | 247.45x | 20.45x | 16.66x |
| map-keys-next-8 | 8.375 | 8.625 | +0.250 | 2,070.0 | 69.00x | 23.00x | 11.50x |
| map-set-64 | 12.250 | 12.156 | -0.094 | 2,917.4 | 10.65x | 1.79x | 1.72x |
| set-add-64 | 8.406 | 8.000 | -0.406 | 1,920.0 | 9.31x | 1.19x | 1.11x |
| map-get-64 | 1.111 | 1.100 | -0.011 | 264.0 | 12.79x | 0.91x | 0.70x |
| map-has-64 | 1.024 | 1.019 | -0.005 | 244.6 | 14.15x | 0.89x | 0.68x |
| set-has-64 | 1.040 | 1.020 | -0.020 | 244.8 | 13.42x | 0.98x | 0.71x |
| map-for-of-64 | 3.184 | 3.184 | 0.000 | 764.2 | 117.93x | 6.39x | 6.32x |
| set-for-of-64 | 2.863 | 2.871 | +0.008 | 689.0 | 179.44x | 11.77x | 11.21x |
| map-keys-next-64 | 3.484 | 3.469 | -0.015 | 832.6 | 55.06x | 12.35x | 5.16x |
| map-set-256 | 11.789 | 11.699 | -0.090 | 2,807.8 | 18.72x | 1.93x | 1.86x |
| set-add-256 | 8.367 | 8.066 | -0.301 | 1,935.8 | 16.53x | 1.37x | 1.28x |
| map-get-256 | 1.078 | 1.064 | -0.014 | 255.4 | 12.37x | 0.73x | 0.59x |
| map-has-256 | 1.009 | 1.000 | -0.009 | 240.0 | 14.49x | 0.69x | 0.56x |
| set-has-256 | 1.032 | 1.004 | -0.028 | 241.0 | 13.75x | 0.74x | 0.57x |
| map-for-of-256 | 2.928 | 2.932 | +0.004 | 703.7 | 108.59x | 5.84x | 5.82x |
| set-for-of-256 | 2.654 | 2.656 | +0.002 | 637.4 | 166.00x | 10.89x | 10.62x |
| map-keys-next-256 | 2.934 | 2.922 | -0.012 | 701.3 | 53.13x | 10.98x | 4.48x |
| class-local-read | 0.453 | 0.145 | -0.308 | 34.8 | 3.72x | 0.17x | 0.21x |
| class-escaping-store | 8.445 | 8.422 | -0.023 | 2,021.3 | 2.50x | 2.15x | 2.01x |
| json-parse-32B | 21.922 | 22.063 | +0.141 | 5,295.1 | 1.89x | 0.35x | 0.35x |
| json-typed-32B | 18.953 | 18.891 | -0.062 | 4,533.8 | 1.75x | 0.29x | 0.29x |
| json-parse-128B | 33.813 | 33.781 | -0.032 | 8,107.4 | 2.14x | 0.47x | 0.47x |
| json-typed-128B | 30.672 | 30.672 | 0.000 | 7,361.3 | 2.19x | 0.38x | 0.38x |
| json-parse-1024B | 48.969 | 49.750 | +0.781 | 11,940.0 | 0.94x | 0.31x | 0.31x |
| json-typed-1024B | 46.672 | 46.641 | -0.031 | 11,193.8 | 1.12x | 0.26x | 0.26x |
| generator-for-of | 0.188 | 0.148 | -0.040 | 35.5 | 3.79x | 0.37x | 0.23x |
| async-for-await | 33.188 | 33.563 | +0.375 | 8,055.1 | 76.63x | 3.84x | 3.81x |

Async suite (the COM8 floor files give 240, 90 and 65 cycles for these C ports, where
section 2.2 lists 69.0, 69.6 and 65.1):

| Case | Control (µs) | Candidate (µs) | Change (µs) | Candidate cycles | / C | / C++ (int) | / C++ (double) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| async-first-us | 88.000 | 88.000 | 0.000 | 21,120.0 | 88.00x | 9.78x | 9.78x |
| async-short-us | 5.000 | 4.938 | -0.062 | 1,185.1 | 13.17x | 0.59x | 0.57x |
| async-steady-us | 2.723 | 2.723 | 0.000 | 653.5 | 9.97x | 0.36x | 0.35x |

**NG1 gates (inclusive cycles per operation).** Met: empty-loop 25.2 (≤ 26), direct-call
and method-call 25.4 (≤ 30), object-field-read 23.0 (≤ 30), buffer-readInt16LE 34.6
(≤ 36), string-switch-6 44.9 (≤ 50), class-allocation 27.1 (≤ 30), json-typed 29.0
(≤ 30). Missed, with causes from the emitted IR and disassembly:
- **closure-call** 26.4 (≤ 26): the empty loop is 25.2 and the call adds 1.2
  cycles; missed by 0.4 cycles (0.002 µs).
- **class-field-read** 168.7 (≤ 30) and **main:map-get** 162.0 (≤ 32): rejected,
  binary64 remains (the field value and the `map.get(i) ?? 0` result are binary64
  Numbers summed into the accumulator).
- **class-field-write** 73.9 (≤ 48): the field holds a binary64 Number, so the integer
  copy calls `__floatunsidf` every iteration to store the counter. The field slot is
  resolved once; a checkpoint call follows about every 15 iterations.
- **buffer-index-read** 62.2 (≤ 24): the byte load is native and in bounds, but each
  iteration also stores two position PCs, updates the deferred charge counter,
  checks the staged window and adds into a 64-bit accumulator kept partly on the stack.
- **class-local-read** 34.8 (≤ 16): LLVM folds the integer body to a closed form; the
  remaining loop only adds 24 charges per iteration and calls `uvm_aot_checkpoint`
  about every 9 iterations, which is nearly all the cost. NG3 (polls and charges).
- **byte-scan 326x, stepped-int16-sum 121x, pcm-level 35.1x C (each ≤ 3x C):** NG1 only
  removed the soft-float counter work, 78 and 100 cycles per element in the first two.
  The scan's inner loop and the stepped inner loop are guarded, but their integer
  copies still flush the index with `uvm_aot_set_number` and read each element through
  `uvm_aot_buffer_get_scalar` (the stepped sum also flushes three call arguments and
  converts the offset to binary64). The remaining 1,400 and 1,980 cycles per element
  sit in that helper path, which was not profiled. The outer loops are rejected (no
  counted test; variant inner bound). In pcm-level no nest is versioned: `pcmLevel`
  keeps a binary64 accumulator and both `level()` loops have dynamic induction. Its
  1.2% gain is outside its spread but does not come from a versioned nest.

**Not done**
- Music (muted, offline) and Widgets page switching: COM8 has no display or audio.
- The AGENTS.md amendment (above).
- Voice Assistant `level()` and `stringValue` are not versioned.
- The ES3C28P confirmation run.

**Revert.** Revert the NG1 commit on `ng1-integer-loops`, or build with
`--integer-loops off` (`UVM_AOT_INTEGER_LOOPS=0`) to keep the binary64 loops.

**Post-review fixes (2026-12-15).** verify-firmware now requires the `integerLoops`
record for every fast-only ABI v9 firmware and rejects NG1 markers in any other
`application.ll` (EFF-1). It re-emits the verified package with the host emitter and
the builder's exact options (recorded switch, font root, native registry, and the
source map applied by `annotateLlvm`) and requires `application.ll` and
`application.loops.json` to equal that build byte for byte (EFF-2 to EFF-4), so
tampered charges, calls, guards or report fields fail; the control-build policy checks
remain. The emitter is deterministic: all eight `out/ng1/ab` firmware folders re-emit
identically. The window guard follows an in-nest MOVE of a receiver only when the
receiver is dead at the nest header (EFF-5; fixture `swappedWindow` is now rejected).
A `compacted_guards` test evaluates reduced, compacted and emitted guards exactly,
with undefined trip counts failing their condition (G1, G2). Tests:
`tests/aot-integer-loops.test.mjs` (re-emission and tampering),
`tests/integer-loops-aot.test.mjs` (`swappedWindow`), `intloop::compacted_guards`.

### Wave 1 ES3C28P decision, 2026-12-15

[Board measurements, first rounds, native references and all missed targets](design/wave1-es3c28p.md).

- Accept NG1 independently. The earlier merge `dbb31ef65` and its boxed-fill cost adjustment exclude all NG2 allocator and table changes. A simple guarded counter feeding a single boxed Map/Set insertion now keeps its original loop. The new `boxed-fill-cost` reason leaves fully proven loops, reductions, lookups and more complex bodies eligible.
- The first NG1 pair flagged eight-entry Map insertion and key iteration. The adjusted extended image removed two guarded copies, saved 496 bytes and cleared both flags in both run orders. Main, extended and async geometric means were 0.3903, 0.9581 and 1.0038 of their controls. Async executable sections were identical. The remaining 1 KiB JSON parsing shift was 48.844 to 49.781 us. The parser object code was unchanged and its location moved after the local class loop shrank. The report compares the cost and the saving and records outstanding wave 3 targets.
- Focused checks included the previous 26 suites, independent review, 36 passing integer-loop Rust tests (one opt-in package dump ignored), and nine passing AOT contract and parity tests without skips. The AOT cases compare values and instruction counts with the checked interpreter and exercise traps and watchdog cancellation. The final emitter and verifier checked all twelve NG1 firmware images.
- Widgets and Smart Hub page changes and offline muted Music were exercised on both variants. The COM46 sessions restored and verified the board's original flash. COM8 remains a separate restoration task.
- Hold NG2 locally on `wave1-integration`. Allocator sampling met the 12% target at 7.59%. Small Map/Set insertion times and final internal free memory under churn failed. The 70-minute soak matched all 150 comparable checksums. No full test run is due before NG10.

### Revised D2 and system-heap measurements (2026-12-15)

The user retired the custom pool. Keep ESP-IDF's system heap on dev and
exclude the pool branches from the integration order. Favor standard Rust
and C++ techniques and measure proposed changes on the target. T1 remains
deferred. The separate N1 preview now includes projected writes and seeded
reductions through e0f20d98a.

The [matched comparison](design/ng2-system-heap.md) measured 0.9438 for
the system heap with table growth versus 0.9587 for the pooled variant
with growth, relative to the system baseline. The four test images passed
verification. The original COM46 flash was restored and verified. Production
table growth remains a separate item. This commit changes plans only.

### Platform allocation guidance (2026-12-15)

The target's allocator owns alignment and placement. Keep the system heap,
evaluate established Rust and C++ approaches first and reduce allocation
demand in generated code. The earlier A1 custom heap review is historical.
NG5's inline prelude no longer includes pool allocation.

### Map and Set verification order (2026-12-15)

Defer the independent system-heap growth experiment to wave 6, immediately
before the combined tests. Compare the final candidate with a matching
control so changes made in N1 and NG7 do not distort the result. Keep the
NG1 reference for context. Regular collection correctness checks stay with
the stages that change their behavior. No firmware change on dev.

## N1 front end on 2026-12-15

### Step 0. Independent references

The integer and rational model and a separate C++20 program provide an oracle for both target widths.
The full reference test passed all eight checks, including 612,227 comparisons with pinned Clang.
Review caught a contextual precision error for 64-bit integer Math inputs. Both references now keep
those inputs in binary64. Exact nontrivial transcendental results await the step 9 library choice.
This work is isolated on `n1-frontend` until the wave 2 integration.

### Step 1. Numeric rules

The pure rules module defines literal typing, constant arithmetic, promotions, conversions and interval
transfers. Review corrected Math result kinds, restricted contextual typing to the specified branches,
and kept typed powers out of host constant folding. The 14 focused tests passed with LLVM required,
including 2,640 C++ type assertions. A separate review checked 267,231 range cases without mismatches.
Production code generation remains unchanged.

### Step 2. Representation and SDK selection

The private development option projects the trusted f64 declaration onto binary64.
The production compiler still emits the original UVM38 representations. Seven tests passed,
including a generated SDK with Canvas and Video references. Against dev at f9c27e97c, 73
tracked programs produced byte-identical packages with the default compiler and with the
annotation rename in development mode. Two v34 fixtures using `any` retained their errors.
The comparison uses public templates in an isolated tree. It excludes programs embedded
in test harnesses. In particular, machine mode still needs a native element selector for
`PackedArray<f64>` with UVM39 at steps 8 to 10. Iterator annotation sites wait for step 8.

### Step 3. Generated primitive declarations

`machinePrimitiveDeclarations` produces the declaration file for the step 7a SDK copy.
Each width has a distinct optional symbol key. The trusted literal brand remains
recoverable after generic instantiation. The file defines int and uint as i32 and u32
aliases, integer conversion methods, parsers and typed limits. The public SDK and
command-line defaults stay unchanged until the flip.

The development checker rejects unavailable namespace members, the new checked
signatures and constructor escapes. Review added tests for destructuring, indirect
calls, generic bigint inputs, local shadows and declaration files. All 21 focused
declaration, representation and standard-library tests passed. Implement checked f64
text parsing and the pending conversions in step 9 before permitting them.

### N1 declaration preview - checked text inputs (2026-12-15)

The internal machine-numeric preview now rejects text inputs to f64, including
mixed unions and constrained generic parameters. The current Number lowering
does not enforce the promised parse errors. Numeric inputs after narrowing,
Number(text) and the existing integer conversions remain available. The user
language and firmware format have not switched. All four declaration tests
passed, including the new conversion boundary cases.

### N1 foundation on dev (2026-12-15)

Integrated steps 0 to 3 through 451a7820e. All 44 focused tests passed with LLVM required, including the independent C++ comparisons and sound library checks. The current package and public numeric rules stay active during the migration.

### Mixed-record baseline for NG3 and NG5 (2026-12-15)

The accepted NG1 release emitter produces 658 managed helper calls in 20
functions. The five focused checks passed on this base. They cover retained
aliases, real overrides and super, a reentrant write, throw order, sampled
budgets, a two-owner release loop and three quota traps. The growing string
array trips the managed-value budget on push. Its expected PC and message
come from the interpreter. The ASan tool includes this fixture but was not
run as part of this baseline. Regenerate the census intentionally with
`node tools/escaping-record-baseline.mjs --update` after a release build.

### NG3 arithmetic, cold paths and collection checks (2026-12-15)

NG3.1 uses plain IEEE operations with targeted fences. Testing caught LLVM folding an f32 widening and narrowing pair at O2, leaving a signaling NaN unchanged. A fence on the widened result now preserves the reference conversion. NG3.2 puts failures on cold edges, distinguishes position stores from disjoint windows and retains source mapping. NG3.3 skips a repeated cycle check only with all-path evidence. No collector change applies to arbitrary package operands.

Focused checks included O0/O2 raw bits against the interpreter, budgeted and older ABI cases, Xtensa assembly, stack accounting, source mapping, the AOT library (223 passing and one ignored at the branch-hint checkpoint), dataflow and forced collection tests. The NG5-0 fixture still has 658 helper calls. Board speed and combined image checks remain for the wave gate.

### N1 step 7a - SDK-only numeric projection (2026-12-15)

Run node tools/numeric-codemod.mjs --sdk to produce an ignored SDK mirror and
a review report under out/n1. The current 83 files produce 1,450 source edits.
The second run made zero writes. Types are selected from SDK declarations,
including Math and binary storage signatures. The installed SDK, public CLI and
emitted packages are unchanged. All nine focused preview and declaration tests
passed. The ordinary TypeScript and projected declaration checks do not replace
the pending step 4 SilicTS assignment, conversion and range checks.

### N1 step 4 - source constants (2026-12-15)

Bind the source constant resolver to the TypeScript checker and trusted builtins.
Keep token spelling for contextual f32 rounding and exact 64-bit arithmetic.
Calls, shadowed globals, JavaScript, and annotated variables cannot supply
untyped constants. The seven focused tests cover imports, source diagnostics,
cycles and long enum runs. This module is preparatory. The active type checker
still uses its existing rules pending the complete machine mode.

### N1 step 4 - assignment inference preview (2026-12-15)

The internal previewAssignmentKinds query reuses the sound validator's write
index. It handles direct variable and field writes, including closures,
self-referential expression paths, promotion, bit-width constraints and
dependent floating accumulators. It requires matching results at 32 and
64 pointer bits. Error 98016 identifies the binding and keeps the conflicting
leaf when available. The projection has no effect on ordinary builds.

The focused numeric and source checker run passed 265 tests. This is a portion
of step 4. The full expression checker, callback and generic inference,
destructuring projections, adapters and storage identity checks still have to
be integrated. Keep the switch private pending the remaining gates.

### N1 step 4 - destructuring, iteration and seeded reductions (2026-12-15)

The preview tracks the values supplied to individual destructuring targets,
including repeated names, and typed elements in sync and async loops.
A directly supplied numeric callback in the verified seeded Array,
ReadonlyArray and PackedArray reduce overloads uses assignment inference
for the accumulator. Return expressions in nested functions are excluded.
A floating-point reduction over f32 elements seeded with 0.0 infers f32.
An integer seed of 0 in that example reports 98016.

The focused numeric and source checker run passed 271 tests. The preview
still rejects unresolved projections, including tuple spreads and defaults
for nested patterns that need a shape join. General generic inference,
the complete expression map, storage and adapter rules and execution
goldens remain pending. The public compiler and package stay unchanged.

### N1 step 4 - typed-array assignment fixtures (2026-12-15)

Use the element of the verified native receiver for seeded reduce callbacks.
Exercise the actual generated declaration files in isolation, including
CRC-16 and CRC-32, the 31-hash, djb2, FNV-1a, xorshift and an f32 filter.
All 15 focused assignment tests pass. The assertions check inferred machine
types and 98016 for ambiguous sources. Runtime result comparison with the
reference evaluator still belongs to the execution stage.

### N1 expression and interval diagnostics (2026-12-15)

The isolated machine SDK checker now computes operation widths and conversions from source expressions and assignment history. It checks numeric storage identity in nested containers and callbacks, records eligible direct adapters, and diagnoses ambiguous uninitialized writes and implicit generic arithmetic. Range facts drive conversion and index warnings, including copy warnings for typed-array construction and set. Entry policy comes from silicts.json. The existing source validator still applies. The preview does not switch public declarations, lower adapters or change emitted packages.

All 89 focused numeric cases passed with LLVM required. Further work includes generic constraints, complete per-expression fixture coverage, lowering and independent verification before switching the public SDK.

### NG3.7 writebacks and NG3.4a integer clocks (2026-12-15)

Fixed synchronous functions can carry dirty scalar locals across unrelated effects to the first managed reader. The compiler checks operand roles, exception edges and liveness. The first prototype added 14 writes at throws. Filtering dead inputs restored the escaping-record baseline to 658 calls.

Both executors now check i64 platform clock samples for range and integrality. Invalid custom samples report a clock error. The ESP32-S3 bridge returns integral readings. The public SDK has not switched numeric models.

The AOT library ran 229 tests successfully with one ignored. Seven clock and collection checks and four typed heap comparisons passed. Three inheritance and record cases passed across the interpreter and fixed and budgeted AOT, including throwing calls and getters. The final liveness adjustment passed 11 spill tests and the helper census. Firmware measurements and COM46 verification remain open.

### NG3.6a balanced numeric pairs (2026-12-15)

After the first checked push and pop establish capacity, a verified single-entry loop can reuse a successful transient storage check until the next checkpoint. The next probe observes external storage, failure returns to the ordinary operations, and exit discards the proof. The dense-push and queued-completion pressure regressions passed, together with a 1,000-iteration comparison in the interpreter, fixed AOT and budgeted AOT. The system allocator and Map and Set growth policy are unchanged.

### N1 generic call projection (2026-12-15)

Keep TypeScript overload selection, then substitute numeric widths for value arguments, rest parameters, fixed containers and promises. Check constraints, copy boundaries and direct seeded synchronous callbacks. Indirect and async callbacks retain the existing checks. No machine operations are emitted from this experimental checker.

The 95 focused numeric cases passed including the Clang reference and both pointer widths.

### NG3.9 and NG3.10A storage and checkpoint cadence (2026-12-15)

A numeric cursor no longer rechecks external bytes to overwrite an existing numeric slot. The next real growth is still checked. Reader-free typed firmware now uses one shared 256-instruction countdown. The builder, verifier, emitter and registration agree on the policy. Test, profiling and ordinary host execution retain the count.

Six cursor tests, two countdown unit tests, nine integer-loop checks and four focused owner-turn and ABI checks passed. Both fixed ESP32-S3 fixtures compiled with the bundled Xtensa Clang at O2. Application object text changed from 70,059 to 60,752 bytes for main and 16,672 to 13,769 bytes for the escaping-record fixture. They retained 59 and 1 checkpoint calls respectively. These are object sizes, not whole images or speed measurements.

### N1 source inference corpus (2026-12-15)

Add source snapshots across the numeric chapters, 35 assignment cases, 288 ordered machine-kind pairs on the two pointer widths and a corpus of loop and checksum examples. The preview now retains f64 arrays and iteration, JavaScript return kinds, mathematical indexes and Date input handling. Method references no longer take their method result kind.

The 58 focused source checks passed. Of the 26 checker-driven arithmetic examples, 19 match the reference model and seven correctly require explicit type information. These are source and model results, not end-to-end package execution.

### NG3.0 dual-core control fixture (2026-12-15)

Only `--test-mode` builds include the seeded writer, timer race and optional PSRAM traffic. The owner joins both writers before releasing the token. An ordinary application starts no test task. The verifier checks both symbol presence and absence.

The 12 console tests passed. The ES3C28P benchmark package linked and verified in test mode and production with the concurrent NG3 read changes. Neither image was flashed. Physical trials and latency distributions remain part of the combined wave session.

### N1 source diagnostics and range proofs (2026-12-15)

The private generated SDK preview now uses one warning policy for project checks and artifact diagnostics. The checker handles return-site inference, uninitialized numeric bindings, integer defaults with rounding, spread storage and conversion diagnostics. Unknown warning keys fail the build. Runtime checks remain independent of the preview's range facts.

All 122 numeric tests passed together, including 23 exact warning fixtures with 46 silent alternatives and 144 observation sites in generated flow cases. The entry fixture uses the core generated declarations. The full generated SDK still encounters the legacy soundness checks. The public SDK, package version and arithmetic semantics have not switched. The remaining migration and device checks are tracked separately.

### NG3.8 fixed reads and full-width indices (2026-12-15)

Verified buffer and value reads can use selected native entries. Eligible scalar reads pass the index by value without a frame spill. Integer shadows preserve the high bits, and a wide unsigned value cannot turn into a relative index. The fallback preserves the original check and never replays a getter.

The 46 focused Rust checks, typed reads, retained inheritance, helper census and balanced pairs passed. ES3C28P benchmark application images linked and verified at 640,304 bytes in production and 682,832 bytes in test mode. These sizes describe two build modes, with no board timing claim. Residual math selection is separate.

### NG3.8 fixed Math and register-specific read verification (2026-12-16)

Twelve fixed-arity numeric and parsing selectors now pass one or two input slots directly. The shared arithmetic definitions preserve signed zero, NaNs and conversion failures. The verifier checks both forms of an indexed read at each result site. It rejects a different receiver, width, register, extension, flags, missing site or duplicate read. The contributor rules cover outlined integer loops and their allowed calls.

The 84 runtime comparisons, LLVM executor comparison and ten integer-loop checks passed. The same ES3C28P package linked and verified at 640,608 bytes in production (+304) and 683,168 bytes in test mode (+336). The speed-profile main and async checkpoint images linked and verified at 696,928 and 493,040 bytes. All are application image sizes. No MCU measurements were made in this step.

### NG3 image checks and N1 integration checkpoint (2026-12-16)

The optional `--helper-limits` check matches a verified build to its input package hash, board, ABI, integer loop setting and performance profile. It checks linked helpers separately from static IR calls. Both rejection tests and both real speed-profile images passed. Main linked 67 helpers with 1,853 call sites. Async linked 31 with 145. The production verifier still performs its existing symbol and re-emission checks.

See NEXT.md for the remaining source, ABI, asynchronous ordering and physical board work. The system allocator stays in place. The aggregate suites and the independent Map/Set comparison are deferred as requested.

### N1 O2 numeric slot encoding (2026-12-16)

The standalone Xtensa probe verified two 32-bit payload accesses for both 16- and 24-byte slot models at opt-level 2 and s. The NG5 layout uses separate kind and payload fields. Actual runtime layout assertions and the ABI fingerprint remain prerequisites for direct access. No production ABI or package change.

### N1 and async measurement controls (2026-12-16)

The original speed packages retain their hashes. All 26 first-round fixed and varying UVM38 results matched the C++ reference on the host. Xtensa GCC accepted the C++ source. Four finite simulator rounds passed the extra async checks including the delayed stream. The native completion control is unavailable in this timer-only image. Fractional implicit conversion requires the later numeric lowering. Board timing and the other B0 ports remain open.

### NG4.0 ordering and profiling baseline (2026-12-16)

Five fixtures exercise T1 through T12 against Node, the interpreter, O0, O2 and budgeted O2. All six harness tests passed with LLVM required. The profiling-only owner records await outcomes and inclusive phase intervals. Durations are host nanoseconds or ESP core cycles, never mixed. The 35 focused runtime tests passed and the six profile tests passed again after preserving counters across disposal. A physical trace and decisions about conditional optimizations remain open.

### N1 generated SDK expression checks (2026-12-16)

Preserve concrete numeric kinds in generated SSR, shared storage, Math and callbacks. Check projected method signatures and diagnose inferred generic storage that would silently lose its width. The independent preview and TS checks accept the generated SDK. All 130 numeric tests passed, including 320 Clang reference cases. The public SDK, UVM38 and the existing verifier stay unchanged. See NEXT.md for the migration warnings, legacy diagnostics and the open constructor inference requirement.

### NG4.1 scheduler readiness (2026-12-16)

When the owner holds no lock and has no adopted Promises, skip their scans. Keep exact checks for positive counts and heal stale hints conservatively. Cache a direct owner-only probe for the ESP checkpoint. Cancellation and watchdog checks stay independent. The profiling counters now distinguish repeated general continuations from new sites and exclude queued pruning from the inline interval.

69 focused Rust tests passed with profiling and threading. The ordering and wakeup group passed all seven cases before replacing the platform callback wrapper with the direct C pointer. The owner hook has dedicated due/idle tests. The ES3C28P profiling image linked and passed verification. Assembly confirmed the native callback address and removed the wrapper. The profile application went from 634,368 to 634,336 bytes. No board timings, IRAM placement change or physical run.

### N1 machine SDK widths and arithmetic (2026-12-16)

The 84-file generated SDK passes the machine checker on 32- and 64-bit targets with zero diagnostics, down from 93 warnings. The gate now checks warnings as well as errors. Use checked conversions after validation, keep packed WebSocket headers and NTP intermediates wide, round positive deadlines up to milliseconds, and bound HTTP lengths before arithmetic. HTTP Content-Length now accepts decimal digits only. Local facts survive lazy initialization when both paths agree. The range analysis handles variadic extrema without converting intermediate selections.

All 41 focused numeric, framing and deadline tests and five selected UVM38 application checks passed. The active SDK still uses UVM38 numeric rules. The public conversion waits for UVM39 verification and native execution. No physical measurements were taken.

### NG3 native registers across small calls (2026-12-16)

Derive nonzero integer divisors across verified same-width copies and join points. Prove small fixed-width loop bounds through exact constant control flow under the existing instruction cap. Leave dynamic conditions, unsafe conversions and unproven divisors on the checked path. Startup and async bodies that have no suspension can defer scalar writes until a managed consumer reads them. Real awaits keep their mask and resume checks.

19 targeted AOT tests passed. The optimized host application matched the interpreter, including wrapping. For the same three-call UVM38 fixture (one three-iteration u32 loop and two nonzero divisor choices), Xtensa fixed-shape output replaced three managed call setups and finishes with direct scalar calls. Startup writebacks fell from nine to three. ESP Clang O2 object text fell from 1,199 to 780 bytes. This is an object-level comparison, with no board speed or full firmware size claim.

### NG4.2 verified scalar repeats (2026-12-16)

A stable repeat in a compiled owner frame can skip general dispatch when both collector boundaries are quiet, a promise slot is guaranteed and the deadline, cancellation, locking and storage checks pass. Failure returns to the original operation before advancing the job. Keep the code in flash pending the placement comparison.

Seven selected runtime tests with profiling and threading and the owner-turn disassembly fixture passed. Built and verified the ES3C28P async-controls speed profiling image. The same package gave 635,840 application bytes compared with 634,336 in the saved profiling baseline. The 1,504-byte difference is across builds, with no claim of a speedup or attribution to this change alone. Board comparison remains in the wave session.

### NG4.6 private async iterator steps (2026-12-16)

The compiler accepts up to eight private return paths within a 48-expression proof budget. It preserves short-circuit effects, lexical initialization, shorthand binding, boolean payloads and completion effects. Unsupported cases keep ordinary dispatch. Seven focused iterator groups passed with Node and the debug interpreter. Device timings remain part of the wave comparison.

### NG5-A layout contract (2026-12-16)

The compiler fingerprints supported target layouts and verifies the selected one in generated registrations. The host and firmware builders supply the generated C header to Clang. The kernel uses the system heap, raw immutable-aware headers and capacity-based deallocation. ABI v9 calls and UVM38 remain active. Regenerate typed native artifacts before verification. The helper table conservatively treats each current call as position-reading and storage-changing.

Four kernel tests, helper coverage, three layout profiles, prelude vectors and an optimized call comparison passed. The ES3C28P async-controls profiling image verified offline. Its application grew by 112 bytes from the immediately preceding build. ELF function counts and sizes matched, with no kernel allocation or free symbol linked. No board timing inferred.

### Native scalar await chains (2026-12-16)

Prove the normal result of bare awaits from closed scalar producers. Keep the first ordinary suspension and forward native bits through later stages without a managed reload. A scalar-only frame may reuse the stable scheduler scan across sites. Mixed frames still need the exact resume PC. Invalidate stability on actual cycle reclamation, before or between jobs.

The targeted checks passed for six AOT cases including the helper table, eleven scheduler and collector cases with profiling and threading, and native vs interpreter parity for an alternating loop, a straight-line chain and the managed string exclusion. The ES3C28P speed profiling image built and verified offline (636,144 bytes, 1,808 more than the saved 634,336-byte profiling control with the same package). Board timing and production size remain unmeasured.

### NG4 scheduler evidence (2026-12-16)

Count a fast repeat only on actual direct entry. The isolated async-handoff probe measures adjacent completion and waiter selection without charging the timer sleep. Use the profiling counters handoff-pick and handoff-active over matched samples after warm-up. They bound the possible benefit of bypassing selection, without proving a single waiter. Keep NG4.3 and NG4.4 conditional on board evidence. Seven focused runtime checks with profiling and threading and the isolated host probe passed.

### NG5-B1 runtime slots and strings (2026-12-16)

Switch Value to fixed discriminants with a separate kind byte and four-byte-aligned primitive payload. Check the actual optional slots in const evaluation, including the empty tag and bit patterns. Match the existing 32-byte LP64 stride. Strings use counted or immortal headers with immutable UTF-8 storage and inline JSON values up to six bytes. Other short producers keep sharing pending board evidence. Keep exact temporary lengths until quota rejection.

Focused scalar, fixed text, kernel and await tests passed with threading and profiling. Application calls remain on v9. The intermediate literal promotion requires replacement with aligned image records before the combined firmware check.

### N1 generic constructors (2026-12-16)

Propagate arithmetic widths through inferred class instances and aliases using an isolated signature checker. Keep the original overload and reject incompatible writes and unresolved transformations. The 33 focused source checks passed. The generated SDK still has zero diagnostics at each pointer width. The public UVM38 SDK remains unchanged.

### N1 inherited generics and selector results (2026-12-16)

Resolve reordered generic parameters through base constructors. Both package verifiers derive the numeric result of selectors 55 and 64 and reject forged facts. Focused generic inference and JS/Rust verifier checks passed, including generated SDK checks at both pointer widths. No SDK or package version switch.

### NG5-B2 and C, typed ABI 10 (2026-12-16)

Fixed image v5 stores aligned immortal UTF-8 headers and payloads in one image. Publish the current window, constants and live string charge in the invocation. Use verified string slots, tag guards on mixed operands and native UTF-16 length, equality and byte-checked switches. Native and interpreted ADD now share bounded, alias-safe reuse and integer formatting. The host build checks layout and feature bits, rejects typed v9 registrations and retains ABI 8 comparisons. The pinned helper budgets have unchanged limits under the new identity.

Passed 80 focused runtime, 10 fixed-image and 13 JS layout/build checks, string emitter and prelude tests. Cross-compiled the async speed image. The combined comparison and board gates are pending. No full suite or board deployment.

### N1 F3a whole-program boxing decisions (2026-12-16)

Separate entry UNBOX placement from final BOX selection. Recheck existing dynamic boundaries after whole-program inference. Nested-loop numeric returns can stay native while mixed returns retain required conversions. Both pinned speed packages rebuild byte-for-byte. All 11 focused checks passed.

### NG5-D direct string stores and joins (2026-12-16)

Both pinned ES3C28P speed images from 1a805991b and the F3a proof passed the unchanged helper caps offline. The ABI 10 applications before direct writes measured 702,576 and 499,424 bytes. No speed measurement is implied.

The compiler now selects direct literal writes, plain copies and joins using register and control-flow proofs. A shared overwrite and join body bounds duplication. Checked growth traps once, aliases retain their owners and equal results reuse storage. Layout, native IR, C ownership and formatting vectors passed, along with a linked release host versus interpreter comparison including reset. The target ABI checks and board gates still apply to the final combined image. Growth headroom is not cached across operations.

### N1 step 8 numeric register rules (2026-12-16)

Add version-selected numeric selectors, typed view read and width checks to the compiler and the independent Rust verifier. The draft records the operands and their meanings. Reject incompatible concrete operands and forged register results. Six JS checks and 23 Rust tests passed, including the private type section, and both pinned UVM38 inputs are unchanged. UVM39 execution and the public format switch remain gated.

### N1 single rounding repair (2026-12-16)

Use exact rational conversion for folded literals and direct binary32 parsing for runtime text. Convert integer slots to f32 at their own width, including LLVM signed and unsigned 64-bit inputs. An explicit binary64 intermediate still rounds at that boundary. Three focused compiler, six primitive and two AOT conversion checks passed. The two pinned packages still match their control bytes.

### NG5-D empty joins and linked helper audit (2026-12-16)

Joining an empty string can retain the existing owner. Removed the unused bool alias and kept the canonical condition function. The prelude vector and runtime scalar checks pass. Both offline ESP32-S3 benchmark images passed verify-firmware with the existing limits (67 and 31 linked helpers). Main is 713,472 bytes against 696,928 at ABI 9, async 501,440 against 493,040. Static IR helper sites fell from 1,853 to 1,688 and from 145 to 136. These are size and code generation results only. Board performance, stack and internal memory gates remain open.

### N1 private machine expressions and register allocation (2026-12-16)

The draft UVM39 emitter selects machine arithmetic, casts, comparisons, updates, conditionals and checked conversions from numeric analysis. Check receiver, constant kind and destination before emission and distinguish unary sources during register allocation. All 16 focused JS tests passed. Full function lowering and the public switch remain pending. UVM38 is still the only public format.

### N1 private numeric execution (2026-12-16)

Add the host arithmetic, conversion, comparison and shift operations, integer clock samples, typed built-in results and bounds-checked numeric view loads for the UVM39 harness. Keep the version selector and new entry points out of ESP-IDF builds. All 64 selected arithmetic, buffer, clock, verifier and scalar tests passed. The format remains private pending complete package, native lowering and SDK integration.

### T5 host exclusion (2026-12-16)

Firmware Cargo takes an exclusive Windows handle or POSIX flock through the IDF Python interpreter. No lock replacement by timestamp or process ID. Three focused Windows tests cover contention, failure, and the abrupt exit of a holder. The same helper will protect board sessions. No change to the MCU runtime.

### T6 capture and offline analysis (2026-12-16)

Add identity-checked, time-limited serial capture with raw events, script and snapshot modes, ABBA analysis and fail-closed evidence checks. Seven Python fixture tests and six JS tests passed. Replaying NG1 recovered every median and geomeans 0.44729, 0.95354, 0.99585. The three earlier native-gap captures matched stored medians and all nine floor logs parsed. These are historical captures, without a new hardware run.

### NG4.7a opt-in flash and IRAM comparison (2026-12-16)

Add a build-only trial for two standalone async benchmark sources. Both arms use one Rust feature and differ in their linker fragment. The verifier measures the linked address bounds and recomputes the archive fingerprint. Four focused fixtures passed. Offline ES3C28P async A/B builds both verify, use 840 bytes for the group including literals, have matching fingerprints and produce 501,488-byte applications. The 4 KiB cap holds. This proves neither speed nor runtime headroom. Normal builds keep their previous placement. The board gates must precede NG4.7b.

### B0 changing inputs (2026-12-16)

Add isolated cases for push/pop, string equality, clock reads, map iteration and generator iteration. The simulator checked all five across four input rotations. The ES3C28P package compiled. Floor ports and hardware comparisons remain open.

### N1 private integer Math (2026-12-16)

Variadic extrema compare signed and unsigned winners before wrapping. Integer sign, rounding identities, imul and clz32 use width-specific operations. Eleven focused JS tests passed. Continue with nullable comparison guards, floating Math and public integration in later steps.

### NG5-D overwrite and escaping record fixture (2026-12-16)

Resolve an unknown MOVE length once in the existing overwrite function after its equality shortcut. The fixture generator now supplies the same layout and host triple as the linker. Its fixed IR went from 658 to 574 application helper sites across 20 functions (58 fewer const, 10 move, 2 set_bool, 14 set_number). The escaping-record alias, override, exception and instruction-budget comparison passed, along with the prelude test and two allocation checks. This counts emitted sites, not time saved.

### T6 and T7 controlled sessions (2026-12-16)

Use separate offline preparation, capture and replay commands. Verify each pin using a clean registered worktree, refuse forbidden sources, compare all flash segments under the output lock, allow a brief USB disconnect and stop on a changed device. Compare ordered pairs only for flagged cases. Restore a freshly verified test-mode Display package and require its active snapshot. Keep evidence in the session for review. No full flash backup or NVS restore. The example uses 1dec344fc, identical in executable sources to d97ed7c04.

Eleven board-kit fixtures, seven upload checks and seven fake-serial checks passed. Both linked async trials passed the image-pair check. Historical timings replayed without new serial access. Hardware acceptance, offline media, floor, parity, race, reset and soak trials remain outstanding. See the profiling guide.

### N1 native integer intervals (2026-12-16)

Keep primitive integer ranges separate from binary64 narrowing. Synchronous typed operations can use native division and remainder if every definition proves the divisor nonzero. Any possible wrap invalidates the endpoint bounds. Cycles, catches and unknown producers stay conservative. Three interval and seven divisor tests passed, including shared fixtures and generated Xtensa LLVM. Relational array bounds still need separate proofs.

### N1 floating result contracts (2026-12-16)

Both private verifiers and the host interpreter handle PRIMITIVE 26 through 30 for floor, ceil, trunc, round and sign. Check negative zero, NaN, ties and adjacent inputs at both widths. Ten focused Rust and nine JS checks passed. These private selectors are not yet emitted by source lowering. Public UVM38 is unchanged.

### B0 changing-input references (2026-12-16)

Provide C, C++ integer-counter and C++ double-counter versions. Host Clang built all three with warnings as errors and all 405 checksum rows matched across 27 rounds. Map and generator numbers are report-only. No ESP32-S3 timing inference.

### Wave 2 numeric buffer probe (2026-12-16)

The linked main image uses specialized indexed and register entries, so measuring only the general buffer helper would miss the active paths. Diagnostic builds sample the first attempt and every 64th subsequently per path, recording phases only on completed reads. Ordinary builds exclude all counters and clocks. Nine focused profiling checks passed, including signed offsets, trap behavior, aliased results, reset and register reads. Hardware attribution is pending.

### T6 paired handoff and read diagnostics (2026-12-16)

Keep instrumented main, async-controls and async-handoff in their own candidate images. Require 26 rounds and the complete counter set, then recheck the capture, commit and image on replay. Only the isolated handoff case reports the fraction of active cycles spent choosing a waiting task. Neither the probe nor the 10% threshold enables a scheduling change. Twelve focused session and report tests passed on synthetic data. Board measurements remain pending.

### N1 typed view loop bounds (2026-12-16)

Trace the saved length back to the same fixed view and both counter uses to one unsigned header value. Keep the checked acquisition and original length conversion. Decline alternate entries, receiver or index changes, releases and ambiguous aliases. Two proof tests and two LLVM differential tests passed, including a trap for a bound taken from a different view.

### B0 native string controls (2026-12-16)

The new isolated program exercises changing equalities including a colliding pair, fixed-length resets, and integer and fractional labels. The simulator passed all 189 observations across 27 rounds. Three host Clang builds passed 567 checksums. The board package compiled. Verify floating-point to_chars availability on Xtensa before using the C++ reference on the target.

### B0 NG3 and NG5 dispatch workload (2026-12-16)

Decode 16 typed messages covering eight event names per round. Time the two ways of routing predecoded messages separately. The ES3C28P package compiled and all 54 simulator and 162 native host checks matched. Verify the timing separately on the target.

### Wave 2 verification checkpoint (2026-12-16)

Document the pinned ABI 10 results and the remaining UVM39 integration gates. Production main and async at c71e83473 were 15,616 and 8,384 bytes above the ABI 9 binaries. After the native bounds changes, the separate main profiling build linked and passed offline firmware verification. No device timings inferred. No full suite or device upload.

### T6 standalone benchmark validation (2026-12-16)

Require complete 27-round captures and independent checksums for the separate changing input, string and dispatch programs. Each candidate entry has no historical NG1 counterpart, so its times remain outside the paired speed verdict. All 378 simulator results passed the analyzer. Fifteen focused JS checks and seven fake-port checks passed. No live board session.

### N1 native shift and division facts (2026-12-16)

Pass the operand's proven interval to scalar LLVM generation. A nonnegative AND mask also bounds an otherwise unknown input. Elide the shift mask only inside the actual operand width. The signed minimum divided by minus one keeps the wrap guard unless the divisor excludes minus one. Zero checks remain independent. Raw IR, async and uncertain cases retain their protections.

Twenty targeted Rust checks passed. The interpreter and both fixed and budgeted native executors agreed through reset on oversized and masked shifts, negative inputs, signed minimum overflow and ordinary division. The two existing speed images still passed the verifier and helper limits. Separately, the installed ESP32-S3 GCC 14.2 toolchain compiled all nine B0 C and C++ reference objects with warnings as errors. Its library provides the required double to_chars symbol. No new timings or hardware validation.

### N1 private floating Math and nullable equality (2026-12-16)

- Emit floor, ceil, floating truncation, round and sign at the checker-selected width. Fold literal inputs and preserve signed zero. Keep integer rounding as an identity.
- Evaluate both operands once, preserve folded tryFrom results and compare present numeric operands exactly. Distinguish null and undefined for strict equality. General unions retain ordinary equality, and union stores convert only the numeric member.
- Passed 47 focused emission, bytecode, constant and numeric rule tests, plus six independent Rust verifier and four host arithmetic tests. Public UVM38 output remains unchanged. COM8 cannot exercise the private emitter. No board timing or MCU parity claim.

### N1 private low-word arithmetic and exact comparison bounds (2026-12-16)

- When an implicit store keeps at most 32 bits of an i64/u64 result, compute addition, subtraction, multiplication and bitwise operations at 32 bits. Reduce a left shift only if the six-bit count agrees with the five-bit count. Keep wide lvalue writes, checked casts, division, remainder, right shifts and variable 64-bit shifts intact.
- Convert floating literals into exact integer comparison bounds. Handle NaN, infinity and thresholds outside the integer domain without dropping operand evaluation. Retain mixed comparisons for runtime floats and optional values.
- The 50 focused compiler, representation, numeric rule and literal checks passed, including signed extremes, pointer widths and values above 2^53. These are preview instruction checks. Firmware speed and size require the later native path and board comparison.

### N1 inferred single precision (2026-12-16)

Use f32 for inferred TypeScript decimals, real Math results, generic defaults and mixed arithmetic with integers. Preserve explicit f64 inputs, double contexts for untyped decimal calculations and the JavaScript dialect. Report possible loss when converting large integers to single precision. Updated the generated SDK rules, numeric specification and independent reference cases.

The focused N1 run passed 166 checks and all nine numeric reference tests passed. These checks cover the private UVM39 preview. Public builds still emit UVM38. No device timing was measured. Resume from the N1 gates in NEXT.md.

### N1 real Math and exponentiation (2026-12-16)

Added draft selectors 31–37 to the source emitter, both verifiers and the host executor. Inputs retain the selected precision and source order. Exact constant integer powers still fold. Real operations run at the target width, including the special cases for non-finite exponents. The portable library is a host-only candidate pending native measurements.

All 32 targeted compiler and 11 Rust checks passed. The locked ESP32-S3 dependency tree excludes the host library. No firmware or board results are claimed.

### N1 precision and numeric branches (2026-12-16)

The checked result selects each Math operation's precision. Verified expected types across fields, arrays, writes, function arguments, return values and nested calls. The emitter folds constant operand conversions without passing wide integers through a double. An explicitly typed input still selects its own unary overload before any final store.

Test the original operand for &&, || and ?? before converting a selected numeric result. Only direct primitive calls can skip evaluating a conversion receiver. Diagnostic 98028 rejects an indirect conversion with a potentially observable receiver. Packed array operations retain their normal signatures.

The focused compiler run passed 89 checks, including the generated SDK and inference corpus. Public UVM38 builds remain separate.

### Native signed dividend proof (2026-12-16)

The active AOT path can omit its signed overflow selection for division and remainder when the dividend cannot be the minimum signed value. A separate proof must still exclude a zero divisor. Unknown inputs retain the checks.

Eleven focused Rust tests passed across 8, 16, 32 and 64 bits. The LLVM parity case passed for the interpreter and both native modes, with direct and guarded remainder operations checked in the IR.

### Native unary Math on UVM38 (2026-12-16)

- Lower proven floating inputs to bit operations for Math.abs, Math.sign, Number.isFinite and Number.isNaN. Preserve the checked call for mixed registers and the UVM38 Number result contract.
- Both fixed Math cases passed across the interpreter, fixed native and budgeted native executors, including signed zeros, subnormals, infinities and NaNs. Compiled the second fixture to ESP32-S3 assembly offline. Hardware timing is pending.

### N1 real Math output precision (2026-12-16)

- An explicit f64 result selects double precision for sqrt, sin, cos, tan, log, exp, pow and nonconstant powers even with f32 arguments. A double operand keeps its precision. Inferred work defaults to single precision. Preserve integer arithmetic, ordinary typed operations and the public UVM38 build.
- Updated the independent model, C++ overloads and generated probes. All 82 focused tests passed, including 345 pinned Clang reference cases, both pointer widths, nested calls and powers with constants on either side. Hardware verification and the public package switch remain pending.

### N1 host execution and foreign numeric signatures (2026-12-16)

- The private UVM39 path uses the checked numeric kinds for scalar functions, loops, Math, typed views and foreign calls. Eligible LLVM operations keep their native widths. Checked operations retain the original fault path and instruction budget.
- Closed scalar arrays use eight-byte slots across all ten numeric kinds. The compiler specializes eligible for-of, map and reduce cases. Storage kind 10 uses the binary64 field representation after loading.
- Projected declarations use f64 for ABI1 and the exact C widths for ABI2. The compiler checks resolved parameter and result kinds, and the independent verifier checks registry compatibility. Target-sized arguments use the target pointer width. See [the ABI notes](../spec/native-library-abi-v2.md#machine-numeric-preview).
- The 51 focused Node checks passed, along with targeted Rust checks for scalar lowering, storage, field loading and ABI calls. The [compiled C++ probe](../../tests/numeric-machine-preview.mjs) matched interpreter output and all 454 instructions under LLVM O0 and O2. A 32-bit target package accepted its board bindings and rejected a 64-bit host signature.
- The default loader rejects the draft. No firmware flash, timing claim or public SDK switch. Keep the [remaining gates](checkpoints.md#local-progress-on-2026-12-16) open and reserve full suites for wave 6.

### N1 array searches, view copies and numeric callback adapters (2026-12-16)

- Added exact array and view searches, including reverse searches and NaN handling. The JavaScript and Rust verifiers check the new view selectors. Dense lists and typed views prepare one comparison key per search.
- Added width-aware construction, stores, fills and overlapping copies. Dense numeric lists copy under one borrow. A literal keeps each value at its own width until the destination conversion. Clamped map and assignment round once at the store.
- Generated adapters for direct numeric callback arguments, preserving listener identity and evaluation order. Stateless module targets use direct calls where possible. Fixed the AOT length entry returning binary64 to a machine i32 loop.
- Passed 131 focused JavaScript tests and 18 Rust tests. The C++ FFI probe matched all logs and instruction counts (1,842) in the interpreter and LLVM at O0 and O2. These checks used the private UVM39 host build. The shipped SDK and firmware remain on UVM38. See [the contract](../spec/package-v39.md) and [remaining gates](checkpoints.md#local-progress-on-2026-12-16).

### N1 mixed-width numeric spreads (2026-12-16)

- Convert each copied element into the destination kind. Keep the source unchanged and reject mutable aliases across different kinds. Use a typed view load or a checked array slot with an i32 loop counter. Eligible short literal spreads avoid allocating an intermediate array.
- Checked dense arrays, packed u64 values, f32 views, widening to f64, rest calls and literal spreads. The interpreter and LLVM at O0 and O2 matched all outputs and 2,257 instructions in the expanded host probe with the C++ FFI library. The final focused run passed 13 spread and array checks across UVM38 and UVM39.
- This is still a host preview. [NEXT.md](checkpoints.md#local-progress-on-2026-12-16) tracks the remaining migration and measurement work.

### UVM39 numeric bindings, class fields and collection operations (2026-12-16)

- The private compiler emits typed fields for closed records and classes, resolves eligible inherited methods and accessors, and moves literal defaults to closed call sites. Open receivers and effectful defaults retain their checked paths.
- Fresh Map and Set inputs use their declared storage widths. Integer keys can use direct lookup and integer hashing. Private cursors avoid temporary pairs. Explicit iterator results narrow after a done check.
- Scalar UI state uses the checker's literal width. The JavaScript snapshot decoder also exposes exactInteger for unsafe integer magnitudes without changing wire bytes or the numeric value field.
- Focused program, field, collection and state tests passed, including simulated clicks for signed and unsigned 64-bit state. The Counter example advanced from 0 to 1 on a headless click. Host preview only. No MCU or suite-wide performance claim.

### UVM39 native range proofs and read-only loop windows (2026-12-16)

- The AOT compiler uses verified integer ranges to simplify narrowing, fit tests, shifts and signed division overflow checks. It keeps the zero-divisor check and falls back when an edge or wrap invalidates a fact.
- Checked buffer loads and lengths can deliver scalar results directly. Fixed-shape host code uses guarded read-only storage for eligible counted loops. The first read checks the actual owner and kind. Bounds misses retain the original checked operation. New runtime window and length symbols require the machine-preview feature on a host.
- Focused AOT, typed-list, buffer and collection checks passed. The real C++ host probe matched the interpreter at dual O0, dual O2 and fixed-shape O2, including 5,425 instructions, exact 64-bit values, inherited dispatch and shifts across the mask boundary. Five read loops emitted call-free load blocks. A loop with an alias write stayed checked. The default AOT build also passed cargo check.
- Public output stays at UVM38. Retain the remaining numeric oracle, counted-loop and hardware gates in NEXT.md. No full-suite run or board measurement for this private stage.

### UVM39 default compiler, SDK and native toolchain (2026-12-16)

- Activated UVM39 (UVMd) on local dev at the user's request. Normal builds use the checked-in machine SDK, the independent Rust verifier and ABI v10 without preview settings. Public run, host AOT, firmware generation in both modes and firmware verification reject old packages before execution. Rebuild them from source. Low-level historical fixtures and inspection are separate.
- Migrated the SDK and example sources to global numeric kinds. Aligned callbacks, native replies, C++ bindings, metadata and target-sized arguments. Preserved exact numeric literal membership, inferred default arguments, non-null assertions and required index signatures. The project and SDK checks now apply the same numeric policy. Documented the new format and remaining gates.
- Reused contiguous argument windows and preserved proven scalar slots across calls. Under slot pressure the allocator can retry with exact-kind sharing. Immediate scalar Promise.resolve avoids the wrapper without skipping await. Guarded absent arguments keep the trap PC in both proofs.
- Focused checks passed. The compiler/SDK batch passed 114 tests, 17 Rust register verifier tests passed, and checked-access faults, handler bypass, resets and source positions agreed in the interpreter and both native modes. The C++ probe agreed at O0, O2 and fixed-shape O2. The public-template project check reported zero diagnostics. All 52 example entry points compiled. The tracked packed-memory source and the pre-existing local edit were checked separately.
- Verified ES3C28P Widgets and Display firmware. Widgets used 900,288 application bytes and 949,180 external asset bytes. The production Display image booted on COM46 with USB output only. The test-mode Display image reported 15 widgets, passed injected tap, reset and brightness changes from 100 to 67 and back, and remains on the board at zero taps and 100 percent brightness. The final packages matched the verified ones byte for byte. Physical touch, visual output and speed were not measured.
- Still pending are migration of the remaining old-format source fixtures, broader numeric/reference and editor checks, and the paired performance sessions. Full suites remain scheduled for NG10. No push.

### Enforce the current package contract at the binary boundary (2026-12-16)

- Require UVM39 in the low-level encoder, Rust package loader and paired fixed image. Removed alternate JS wire layouts and the production numeric mode lookup. Keep historical hand-built parser probes in Rust unit tests only. Rebuild old packages from source.
- Moved direct producer fixtures and section offsets to the current format. Match f32 and f64 string rendering to the specified decimal and signed exponent ranges, retaining the original precision.
- Checked 41 focused package tests, UART parity, and typed catch execution at both LLVM optimization levels. The runtime text checks cover the exponent boundaries, signed zero and special values. Separate numeric coverage and MCU comparisons remain open.

### Packed storage and native view transforms on UVM39 (2026-12-16)

- Fixed exact .at and iterator results, Buffer write offsets and comparisons, and the identity proof for native arrays in thread payloads. Retained checked bounds, alias order, exact u64 data and separate copies across threads. Removed the obsolete callback lowering and recovered short named and block mapper expansion under the current numeric rules.
- Enabled paired and mixed view windows on verified machine reads. Runtime acquisition checks the read kind and the destination representation separately, including byte clamping. Documented the read channel bit in ABI 10 and the optional segmented collection after NG10.
- The focused Rust run passed 66 checks. Before the transform change the interpreter and O0/O2 runs passed packed storage and callback parity, but three overlap checks exposed missing native windows and a panic text expectation. Restored ordered paired windows and corrected that expectation. The first overlapping case now passes. A concurrent rerun of the expanded native storage suite hit the 180-second build limit. Keep the full packed and overlap parity rerun in the final integration batch. No device performance claim.

### Editor feedback for machine types (2026-12-16)

- Reuse the source checker for the selected entry and imports in the local TypeScript plugin. Include VS Code configuration, an extension manifest and regression coverage.
- Host tools only. Verification of the combined changes is deferred until after implementation.

### UVM40 and native execution integration checkpoint (2026-12-16)

- Emitted and independently verified descriptor provenance and discarded immediate results in UVM40. Kept dynamic receivers, mutable aliases and possible exceptions on checked paths.
- Added numeric and view lowering, local records and compact ordered storage, scalar async entries, continuation and FIFO changes, JSON scanning and encoding, immutable image data and native helper reports. Retained the system heap.
- Added physical lifetime checks, per-type collector analysis and a separate instrumented D7 audit. Production borrowing remains disabled pending the safety and parity checks.
- This is a local implementation checkpoint. Host compilation and the first focused checks exposed fixture and verification issues. Further focused fixes, the final integrated suite and the paired hardware run are pending. No device results are claimed here.

### Native execution and checked ownership on UVM40 (2026-12-16)

- Carry machine widths through async reactions, iterators and collection views. Transfer dead suspension owners, keep live aliases, and retain observable scheduler order. Restore the integer loop proof for exact binary64 expressions.
- Extend monomorphic and inherited record calls, compact tables, list cursors, typed JSON encoding and decoding, and direct byte windows. Keep the platform heap and retry affordable growth when speculative spare rows do not fit.
- Reject invalid mortal reference counts. Check compiler-proposed receiver loans against independent slot liveness, actual native counts, interpreter shadows and AddressSanitizer. The separate trial emitter accepts only a pinned board probe. Ordinary and dual output keep reference counting.
- Focused checks covered native calls, JSON error offsets, ordered collections, numeric arithmetic, async ordering, checked panic locations and ownership. The isolated Windows row benchmark measured 9 versus 131 growth reservations for 1024 rows of 16 bytes. This is a host allocation observation only. The combined test run, trial and target timing are separate acceptance checks.

### Integration fixes for the UVM40 image (2026-12-16)

- Adjust both linked metadata offsets on the host after expanding constant strings. A regression case constructs the same metadata as the firmware and exercises a nonempty resource.
- Keep the adjacent kind check for packed reads during numeric inference. Update the Rust integration fixtures for verified UVM40, exact integer results and guarded numeric loops.
- Rechecked the Rust failures from the combined run and the 32 fixed-image cases. Device linking, the JavaScript run and the board comparison remain separate checks.

### Board audit and workload capture checks (2026-12-16)

- Reject a mismatched ownership receipt or workload capture before using it as board evidence. Retain the first periodic profile report and record minimum sampled internal RAM, PSRAM and stack headroom alongside the timings.
- The focused host and Python capture checks passed. The ES3C28P benchmark linked and passed image verification at 51e0e0710. A full paired device session is still required on the final revision.

### Exact audio input and byte references (2026-12-16)

- Check PCM input types before opening devices. Keep the SDK, Music writer and metadata fixture aligned with machine widths and use the Node Buffer reference for byte conversions.
- Root type checking, six audio checks, five Music playback checks and the Buffer example comparison passed on the host.

### UVM40 integration through class dispatch and hardware (2026-12-17)

- Preserve exact machine widths in module constants, mixed BigInt ordering, typed reads, callback arguments, default values, JSX props and state. Reject incompatible storage before lowering. Keep guard checks and signed zero where observable.
- Share preorder class IDs across private arguments and retained instances. Bound scalar method expansion, follow inherited overrides and keep rooted fields, snapshots and aliases live through mutation. Reuse the original receiver when identity or escape requires it.
- Align the editor, independent test reader, firmware Math pruning and source locations with the current wire format and native kernels. Check real UART limit violations, since an integer conversion to a byte now wraps.
- Strict checking passed. Focused checks cover ABI v10 fixed, budgeted and i686 execution, legacy rejection, mixed numerics, inferred storage, class dispatch, TSX, GPIO and firmware selection. The 16 collection cases passed across Node, interpreter and LLVM O0/O2 with the final case isolated after the parent timeout. The combined JavaScript run is ongoing. Ownership approval and hardware performance still require separate evidence.

### Observable ownership audit receivers (2026-12-17)

- Observe aliases in the mixed and repeated field probes. Replace the conditional receiver after the last read, keeping its negative path free of allocations and loans.
- The isolated mutation tests, interpreter shadow counts and AddressSanitizer on the Rust and generated LLVM loads passed for three verified loans across eleven starts per executable. The pinned device probe is prepared. Firmware elision stays opt-in and requires a separate successful board comparison and display restore.

### UVM40 kernel and scalar boundary checks (2026-12-17)

- Preserve the verified primitive input representation for native calls and keep typed, counted stores on the direct path. The out-of-range edge still reports the failing instruction.
- Honor the floating-point plan for machine opcodes, including Xtensa f32 rounding fences and exact binary64 power-of-two scaling. Emit i32 string lengths for both local and managed destinations.
- Checked scalar and string lowering, direct stores across ten packed and ten typed-array lanes, negative index traps, the library example, native calls and kernel parity at LLVM O0/O2. Device validation remains separate.

### UVM40 typed stores and module views (2026-12-17)

- Preserve numeric widths through inferred object and array aliases, numeric dictionaries, indirect calls with literal argument lists, callbacks and getter returns. Check destructuring copies independently from their sources, including default evaluation and precision warnings.
- Keep private immutable module views and record temporaries on their proven field paths. Reuse the loaded scalar for uncaptured constant dense loop bindings. Keep checks for captured or uncertain values and for reads before initialization.
- Checked the affected interpreter and native regressions, including the signed zero and single rounding cases. The combined assignment, destructuring, library and loop batch passed 62 tests. Fixed-image generation passed for the 12 benchmark and interface sources. No hardware timing claims for this checkpoint.

### NG10 device evidence (2026-12-17)

- Fingerprint the selected cross tools, ESP32-S3 platform inputs and board alongside the existing compiler and runtime sources.
- Re-read the sealed session, original capture and frozen firmware segments when validating an ownership receipt. Keep the original session and image directory for later verification.
- Six focused host checks passed, including stale evidence and changed image rejection. Promotion still requires fresh sanitizer and live device evidence.

### Static firmware payloads and async owner storage (2026-12-17)

- Read fixed images through checked slices. Retain lazy checksummed streaming for dynamic packages. Fixed startup avoids an image-sized clone, a retained heap cursor and intermediate payload copies.
- Move due callback ownership into the poller and reuse cleared bounded reaction storage up to 2 KiB. Suspended frames and externally visible Promise behavior remain intact.
- Passed 51 focused payload, reset and resource tests and six focused timer, suspension and ownership checks. Device timings remain pending.

### Linked helper attribution (2026-12-17)

- Use literal addresses and agreement across Xtensa predecessor blocks to identify register calls. Keep conflicting paths, opaque jumps and alias ambiguity visible. Report operation selectors alongside IR PCs.
- All five targeted audit tests passed. Replaying the 15 earlier candidate ELF listings reduced unresolved transfers from 10,184 to 4,963. No scalar body had an unresolved transfer in this replay. This improves observability only. The numbers do not measure speed or certify the final device images.

### Numeric optimizer coverage under UVM40 (2026-12-17)

- Distinguish promoted fields from escaping records, optimized loop projections from observable iterator objects and dynamic argument guards from row provenance. Check actual method targets and exact-width mismatches.
- Verify generic audio defaults and nullable checked input before the concrete integer ABI. All 34 focused cases passed.

### Indirect calls and relocation (2026-12-17)

- Resolve Function.call and Function.apply against actual receiver and formal slots, including defaults, tuple tails, and mixed scalar and object arguments. Reject incompatible existing storage. Fresh argument lists support per-position conversion.
- Five focused numeric tests, two library cases and three post-lowering tests passed. Relocation covers live calls, generator targets, closures and callback IDs. A default argument followed by a rest spread can require an explicit tuple annotation in TypeScript.

### Socket deadlines (2026-12-17)

- Preserve the caller's numeric width through TCP and TLS write validation, including the HTTP and WebSocket transport contracts. A fractional duration or wide value must never become an unbounded zero timeout by conversion.
- All five focused cases passed using local mock writes and compiled SDK adapters. TCP, TLS, HTTP, HTTPS and WebSocket callers compiled. No remote connections were needed.

### Table reductions across direct calls (2026-12-17)

- Resolve immutable parameters and aliases to matching built-in constructors at every direct call. Reassignment, ambiguous sources, recursion without evidence and open functions retain ordinary iterator behavior.
- The extended benchmark now emits both ordered native row loops. Its fixed module's iterate body has 103 helper references in IR, down from 495. These are static counts. The focused interpreter and LLVM comparison also passed mixed generator and reassignment cases.

### Deadline mocks (2026-12-17)

- Supply checked machine integer constructors and integer time to the standalone Node fixtures. Assert the actual reason for transport failure and the counts of writes and closes. A missing constructor can no longer satisfy the cancellation check.
- Nine focused checks passed with local transports, including rounding and saturation.

### Native reference selection (2026-12-17)

- Collapse bounded, already-proven reference choices into LLVM selects of caller slot numbers. Preserve scratch reservations, return PCs, branch-specific instruction counts, retries and the fallback for effects or conflicting aliases.
- All 19 focused Rust ownership checks and 14 selected interpreter and native comparisons passed, including shared suffixes, binary64 field loads and UTF-16 lengths.

### Public iterator projection (2026-12-17)

- Recognize a checked scalar cursor read with an exact nullish default. Advance once, retain the actual mismatched value for error handling and leave mutation, aliases, exhaustion and quota checks observable.
- Three focused interpreter and AOT comparisons and a Rust quota and mixed-key test passed. All 12 ES3C28P fixed-image inputs generated. The extended benchmark emits native i32 addition after its checked key step. Board timing remains separate.

### Serial and slider boundary checks (2026-12-17)

- Cover implicit byte wrapping, floating index conversion, checked failures, wide out-of-range indices and NaN at both the integer Slider and floating brightness boundary. Document the SerialBuffer index contract and require the current package magic diagnostic.
- All five previously failing checks passed with the simulator stub. No device or protocol change.

### Machine widths at component boundaries (2026-12-17)

- Preserve verified callback and worker return widths, including frozen records. Retain exact arithmetic for static layouts derived from board metadata. Keep mutable and narrowing cases checked.
- Return i32 RegExp indices and callback offsets, retain binary64 cursors and use integer low words for split limits. Validate SNTP waits before narrowing and read fractional audio usage. Release the local WebSocket test listener on setup errors.
- Focused follow-ups covered the RegExp interpreter and LLVM paths, worker and callback contracts, static styles, voice events with offline data, SNTP and a local TLS WebSocket exchange. These are host checks.

### Closed field projections (2026-12-17)

- Lower eligible temporary records and closed class accessors from the current machine-width proof. Follow immutable aliases and declared overrides without bypassing getter effects, declaration order or the original conversion.
- Keep narrowed copies, escaping identities, unknown receivers and observable computed accesses on their original path. Check mixed layouts, optional chains, initialization order and inherited formulas in the targeted heap and temporary-record tests.

### Native scalar entry and read checks (2026-12-17)

- Let an immutable entry check establish an exact kernel input tag inside the local proof. Recognize staged nullable reads without moving a trap or repeating a getter. Only follow a constructor prototype marker through uninterrupted copies of literal undefined in the same basic block.
- Reran register, retained-layout, inheritance, signature and typed-read cases including verifier mutations, budgets and trap positions. Reviewed the scalar proof and constructor controls on the host.

### Array transform windows (2026-12-17)

- Recognize the i32 map counter through an unsigned extent guard. Follow a recycled store-result slot only through both isolated staging moves and a stable output root. Require a dominating rebind for later reads.
- Check data windows for six eligible maps and explicit transforms, minimum shared extents, the first missing index and exact store PC, overlapping writes, float ties and four distinct reducer lanes. Host IR and interpreter probes preceded the release parity checks.

### Sequence windows in nested loops (2026-12-17)

- An ES3C28P comparison of d49b3403e with 1dec344fc found that array writes rose from 27.36 to 2976.24 cycles. Nested index reads, for-of and two Buffer cases also fell back to checked operations on every access. The initial run stopped in profiling, so these paired captures diagnose regressions only.
- Recognize canonical two-level loops, prove owner stability over the merged region and retain the checked acquisition and cold edge. Permit constant i32 Buffer offsets and dead staging slots. Reject hidden owner replacement, re-entry, stale lengths and escaped slots.
- Rust proof fixtures passed. Re-emitting the captured main package showed native windows in all five affected functions.

### Machine math footprint (2026-12-17)

- The earlier fixed VALUE_OP selector did not cover UVM40 primitive calls. Record f32 and f64 operator masks in the host description and use them to omit unused trigonometric, logarithm, exponential and power routines on fixed ESP-IDF images. Missing evidence keeps all groups.
- Check the exact selection and excluded SilicTS entry points when verifying the link. Preserve independently used native-library symbols. Tested cold callees, mixed widths, invalid evidence, selected-width arithmetic and special values.

### JSON and numeric verification (2026-12-17)

- Reuse high-bit detection across plain JSON strings and UTF-8 groups. Preserve delimiter/control detection and validate adjacent byte pairs and Unicode decoding against the reference.
- Require the SNTP timeout to preserve the input type through checked narrowing, with int as the default. The focused SDK migration test passes.

### ES3C28P diagnostics and restoration (2026-12-17)

- The first device run reached profiling, where a workload with no Buffer reads omitted four mandatory rows. Always emit the complete counter schema in profiling builds. Keep missing or contradictory rows invalid.
- Wait for the USB console banner or a bounded fallback before requesting a fresh Display snapshot. Boot text had triggered the reset guard after a premature request. The Display image was confirmed separately on COM46. Preserve CRC, reset and label checks.
- The nine capture tests, two profile analyzer tests and 51 Rust Buffer/profile checks passed.

### Ordered table setup and projections (2026-12-17)

- Follow in-place parameter guards and non-transferring numeric copies when proving a dense insertion bound. The hint still reads the immutable argument and all mutation and growth checks remain.
- An immutable local cursor can supply the built-in no-argument next receiver directly. Separate the projected value from opaque slots through the staged nullable join. The focused test passed on the interpreter, fixed LLVM and budgeted LLVM, including the zero-trip case and final cursor state.

### Reserved numeric table inserts (2026-12-17)

- When a dense integer key names the next row and the compact columns and reservation match, write directly into the existing vector. Check logical growth first, including the exact-capacity retry. All other stores retain the general lookup, mutation, widening and allocation paths.
- The 37 collection tests passed, including an exhausted-quota attempt followed by a successful single-row retry. No replacement allocator is involved.

### First private await (2026-12-17)

- For a private scalar await, an exact pointer match with the only registered completion and no tasks, reactions or adoptions prove that searching the queue and sweeping the registry would change nothing. Keep the original job accounting, two clock ticks, release and cancellation checkpoints.
- All 17 focused tests passed under profiling, including peer jobs, identity mismatch, saturation and timer-owner cleanup.

### Optional JSON members (2026-12-17)

- Generate readers for ordered scalar schemas with optional members and full or projected results. Missing members consume no slot or comma. Retain full validation for discarded fields and route uncertain order, malformed values and duplicates through the checked reader. Partial object shapes cannot alias a cached full shape.
- Six linked JSON tests and a generated Rust registration check passed. Required-only plans have no direct reference to the optional decoder.

### Native clock temporaries (2026-12-17)

- Fixed continuations can omit writeback of the original sample after copying a verified clock result into another scalar. Preserve managed consumers, errors, pre-call state, live copies, re-entry and the dual-budget path.
- Four focused Rust IR tests passed. Re-emitting the frozen package inputs for Xtensa kept all 6 async and 30 extended clock calls while reducing static primitive writebacks from 41 to 35 and 70 to 61. The main image retained its 53 clock calls and 107 writebacks. These counts describe generated IR, not device timings.

### Clean checkout pruning (2026-12-17)

- Supply the public Wi-Fi Server template for the UDP example in the typeflow comparison. The clean-checkout test now compiles every example in the pruning matrix without local credentials.

### Public key cursors (2026-12-17)

- After the GC and storage checks a compact Map iterator can refill its prior primitive result slot. Resolve the current sequence for each step. A changed representation, wrong lane, exhausted source or insufficient headroom declines before advancing.
- Both targeted public cursor tests passed with aliasing, delete and reinsert, clear, quota pressure, widening and exhaustion. The device comparison pinned at 1ff19cc4e predates this change.

### Numeric list headroom (2026-12-17)

- Creating a list uses a live counter. Share the recycled JSON row check that skips pruning unrelated weak references below container pressure. The full byte check always runs and the original prune occurs whenever it can affect GC scheduling or acceptance.
- Six focused tests passed, including mapped output accounting, an abandoned object at the pressure boundary and cycle reclamation with live lists. Device timing is pending.

### Scalar continuation prefixes (2026-12-17)

- Mark an immediate private await eligible for scalar cleanup only where all incoming paths are free of managed roots. Propagate invalidation across loops, joins and earlier awaits. Leave calls that can create roots, handlers, opaque inputs and real suspensions on their checked paths.
- Fifteen focused Rust tests passed. The fixed Xtensa IR selected the scalar mode for both targeted iterator fixtures and sustained iteration. The first and short timer cases still require mixed-frame cleanup. No device speed claim for this proof yet.

### Dense suspension release masks (2026-12-17)

- The 1ff19cc4e async control profile spent about 8,430 cycles per sampled release. In the linked Xtensa image each set bit walked through a software population count. Shift the mask at each successive position, skip empty slots and preserve forwarding and low-to-high release order. Normal sparse last-use masks are unchanged.
- All 25 selected suspension, forwarding and await tests passed with profiling enabled. Instrumented phase costs are diagnostic only. Board timing on the new loop is still needed.

### ES3C28P integration checks (2026-12-17)

- Both 20-image sets were verified before the respective board sessions. Each session passed its control checks, captured all probes and workloads, and restored Display. The latest candidate `d897a368e` measured 0.3701 main, 0.5606 extended and 1.0067 async against the archived control. Only four of 38 stage checks passed. Keep D7 borrowing disabled.
- Recorded the [measurement details](uvm40-board-check.md), including firmware plus assets, memory, helper text, the single full host invocation and focused reruns. Updated the roadmap and restart notes to distinguish implemented paths from outstanding work. No thresholds were changed.

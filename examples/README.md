<!-- SilicTS project examples. Project license not selected. -->

# SilicTS examples

Each example is an application. Open its directory in your editor or copy it into a separate workspace. The [repository manifest](../silicts.json) discovers the examples. Each application has its own board target and source entries in `silicts.json` and uses the same TypeScript configuration as `silicts new`.

## Try a copy

Try [Blink](core-blink/) for a headless LED, [Analog Read](../docs/chip-cores.md#start-without-a-display) for a sensor and serial console, or [Display](display/) for a touchscreen. The following PowerShell commands export the committed Display project to a new folder without copying build output, local settings or credentials. Start in the checkout with the [Windows preview](../docs/portable-preview.md) on your terminal PATH.

```powershell
$sample = 'display'
$destination = Join-Path $HOME 'SilicTS-lab'
if (Test-Path -LiteralPath $destination) { throw 'Choose a fresh folder for the example' }
New-Item -ItemType Directory -Path $destination
$zip = Join-Path $destination 'example.zip'
git archive --format=zip --output=$zip HEAD "examples/$sample"
Expand-Archive -LiteralPath $zip -DestinationPath $destination
Set-Location -LiteralPath (Join-Path $destination "examples/$sample")
silicts restore --offline
silicts check
silicts sim
```

If you export a [native app](#check-a-copied-native-app), stop after `restore` to set up its library before checking it. For Buffer, run `silicts sim --headless` to see its logs. A simulation runs application code. Read the example first, especially when it can open sockets, access audio devices or write files. Use `silicts check` when you only want to compile and verify the package.

`restore` creates a release lock, local SDK paths, a schema and editor tasks. Keep the lock for your own app. When sharing the project, omit `.silicts/`, `out/` and private settings. After moving the preview use `silicts restore --locked --offline`.

## Choose a project

| Topic | Examples |
| --- | --- |
| Start with TypeScript | [AOT](aot/), [Classes](classes/), [Collections](collections/), [Exceptions](exceptions/), [Libraries](libraries/), [Modules](modules/), [Primitives](primitives/) |
| Data and timing | [Buffer](buffer/), [Packed Memory](packed-memory/), [Loop](loop/), [System](system/), [Thread](thread/), [Timers](timers/) |
| Display and touch | [Assets](assets/), [Counter with custom wiring](counter/), [Desktop](desktop/), [Display](display/), [Round Display](round-display/), [Smart Hub](smart-hub/), [Widgets](widgets/) |
| Hardware | [Audio](audio/), [Bus Driver](bus-driver/), [Encoder](encoder/), [Filesystem](filesystem/), [Firmware](firmware/), [GPIO Modes](gpio-modes/), [GPIOs](gpios/), [Headless](headless/), [Peripherals](peripherals/), [Serial](serial/) |
| Media and networking | [Card Video](card-video/), [Echo Bot](echo-bot/), [Music](music/), [UDP](udp/), [Video](video/), [Voice Assistant](voice-assistant/), [Wi-Fi Server](wifi-server/) |
| Native integration | [Callback](native-callback/), [Native Library](native-library/), [Native Numbers](native-numbers/), [TFT_eSPI](tft-espi/) |
| Measurement | [Benchmark](benchmark/), [Memory Stability](memory-stability/), [Native Calls](native-calls/) |

## Project layout

```text
my-example/
  silicts.json
  tsconfig.json
  src/
    main.ts or main.tsx
    components/           where needed
  assets/                 imported files, such as images and fonts
  public/                 files served or read by resource path
  config.example.ts       local configuration template, where needed
```

The CLI chooses the declared `src/main.ts` or `src/main.tsx`. Use `--entry` with a different declared path to select a separate program. For example, in Music run `silicts check --entry src/silent.tsx`. The filesystem formatter is a separate program that erases the selected flash volume when run. Never use it as the default entry.

**Local settings.** Music, UDP, Voice Assistant and Wi-Fi Server each use their own `config.ts` at the application root. Before checking or running a copy, start with its own template. Set credentials only for services or hardware you intend to use.

```powershell
if (!(Test-Path -LiteralPath .\config.ts)) {
    Copy-Item -LiteralPath .\config.example.ts -Destination .\config.ts
}
```

UDP no longer imports Wi-Fi Server settings. Existing users should set their UDP network details in `udp/config.ts`. Credentials can appear in compiled packages and device images.

### Check a copied native app

Use the standalone Windows preview from the root of the copied app. The three C++ examples need LLVM Clang 20 and system headers. Running a native library on Windows also needs the MSVC C++ tools and Windows SDK. Only simulate trusted code. Firmware compilation and uploading still use the development checkout.

In a copy of [Native Callback](native-callback/), bind the two callback functions explicitly.

```powershell
silicts restore --offline
silicts bind library.h --name native-callback --source library.cpp --target esp32s3 --target host --sync-callback twice --sync-callback visitSamples --platform-needs none
silicts check
silicts sim --headless
```

Look for `Result: 16` and `Sample total: 5` in the logs. For the other examples, run `silicts restore --offline`, choose the corresponding command below, then run `silicts check`.

| Example | Project-local setup | Desktop simulation |
| --- | --- | --- |
| [Native Library](native-library/) | `silicts bind library.h --name native-example --source library.cpp --target esp32s3` | Add `--target host` when binding to run on the desktop |
| [Native Numbers](native-numbers/) | `silicts bind library.h --name native-numbers --source library.cpp --target esp32s3 --target host` | `silicts sim --headless` |
| [TFT_eSPI](tft-espi/) | `silicts add arduino TFT_eSPI --version 2.5.43` | Physical display only |

TFT_eSPI needs Python 3 for extraction. Add `--offline` to its install command if the shared download cache already has the Arduino index and archive. The optional benchmark heap probe uses the checkout workflow.

To share a library instead, add `-g` to its setup command in the source folder, then run `silicts library use ID` in each app. If you already installed it locally, run `silicts remove ID` first. Use `silicts library list -g` to find the ID and exact version. See [native library management](../docs/native-libraries-guide.md#manage-libraries-in-a-standalone-app).

## Develop in the checkout

Run `npm ci` at the repository root. `npm run prepare` refreshes ignored SDK and schema paths after moving a checkout or installing with scripts disabled. It leaves existing release-locked apps alone. The checkout keeps build commands such as `npm run build:display:package` and `npm run sim:buffer`. The `examples` directory needs no separate npm install.

When adding an example, keep the app self-contained. Put all imported source files under `src/`, keep public resources and imported assets separate, and declare every runnable entry. Reuse the starter configuration. Keep optional developer tools and native library sources outside `src/`.

After building the preview, run `node tools/test-example-projects.mjs` to compile fresh copies with template settings. Add `--native` to include the four native projects or `--native-only` to check just those four. These tests use Clang, Python 3 and copies of the Arduino index and TFT_eSPI 2.5.43 archive from the checkout's `.cache/libraries/`. They verify project-local installs, locked restore and global selection in temporary folders. These checks do not run applications or upload firmware. Use `node tools/test-example-projects.mjs --simulate-callback` to also run the trusted Native Callback example headlessly after removing its local binding and selecting the global one.

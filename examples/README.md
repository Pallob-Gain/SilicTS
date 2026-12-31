<!-- SilicTS project examples. Project license not selected. -->

# SilicTS examples

Each example is an application. Open its directory in your editor or copy it into a separate workspace. The [repository manifest](../silicts.json) discovers the examples. Each application has its own board target and source entries in `silicts.json` and uses the same TypeScript configuration as `silicts new`.

## Try a copy

Start with [Display](display/) for a touchscreen or [Buffer](buffer/) for a program without a screen. The following PowerShell commands export the committed Display project to a new folder without copying build output, local settings or credentials. Start in the checkout with the [Windows preview](../docs/portable-preview.md) on your terminal PATH.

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

For Buffer, run `silicts sim --headless` to see its logs. A simulation runs application code. Read the example first, especially when it can open sockets, access audio devices or write files. Use `silicts check` when you only want to compile and verify the package.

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

**Native bindings.** Native Callback, Native Library, Native Numbers and TFT_eSPI need the source toolchain and generated native declarations. The optional benchmark heap probe has the same requirement. The portable simulator alone cannot run arbitrary C++ code. See [native libraries](../docs/native-libraries-guide.md) and the example instructions. A local C++ project keeps its header and implementation beside its manifest. Firmware compilation and uploading still use the development checkout.

### Check a copied native app

Use a trusted checkout with the native development tools installed. Run these commands from a fresh copy of [Native Callback](native-callback/), replacing the checkout path with your own. The portable manager uses the development compiler and native tools for this invocation only.

```powershell
$checkout = 'E:\Work\SilicTS'
silicts restore --offline
node "$checkout\tools\silicts.mjs" bind library.h --name native-callback --source library.cpp --target esp32s3 --target host --sync-callback twice --sync-callback visitSamples --platform-needs none
silicts --from-source $checkout check
silicts --from-source $checkout sim --headless
```

The other C++ examples use their own binding names and options. For [TFT_eSPI](tft-espi/), use `node "$checkout\tools\silicts.mjs" add arduino TFT_eSPI --version 2.5.43` before the source check. That library needs its Arduino archive and a physical display for drawing.

## Develop in the checkout

Run `npm ci` at the repository root. `npm run prepare` refreshes ignored SDK and schema paths after moving a checkout or installing with scripts disabled. It leaves existing release-locked apps alone. The checkout keeps build commands such as `npm run build:display:package` and `npm run sim:buffer`. The `examples` directory needs no separate npm install.

When adding an example, keep the app self-contained. Put all imported source files under `src/`, keep public resources and imported assets separate, and declare every runnable entry. Reuse the starter configuration. Keep optional developer tools and native library sources outside `src/`.

After building the preview, run `node tools/test-example-projects.mjs` to compile fresh copies with template settings. Add `--native` on a configured development machine with Clang and the cached TFT_eSPI 2.5.43 archive and Arduino index to test the four native projects. This verification performs no application runs or uploads.

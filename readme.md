<h1 align="center">
  <img src="docs/assets/silicts.svg" alt="" width="88" height="88"><br>
  SilicTS
</h1>

<p align="center"><strong>TypeScript for Silicon</strong></p>

<p align="center">
  Write device logic in TypeScript. Build reactive touchscreens in TSX.<br>
  Compile to native firmware and reuse your Arduino libraries through the C/C++ FFI.
</p>

<p align="center">
  <a href="#quick-start">Get started</a> ·
  <a href="#performance-on-the-esp32-s3">Benchmarks</a> ·
  <a href="examples/README.md">Examples</a> ·
  <a href="docs/README.md">Documentation</a> ·
  <a href="CONTRIBUTING.md">Contribute</a>
</p>

<p align="center">
  <a href="examples/widgets/src/screens/profile.tsx"><img src="docs/assets/widgets-profile.png" width="32%" alt="Profile tab with an avatar, contact details and buttons"></a>
  <a href="examples/widgets/src/screens/analytics.tsx"><img src="docs/assets/widgets-analytics.png" width="32%" alt="Analytics tab with a line chart of monthly visitors"></a>
  <a href="examples/widgets/src/screens/shop.tsx"><img src="docs/assets/widgets-shop.png" width="32%" alt="Shop tab with monthly sales and a bar chart"></a>
</p>

<p align="center">
  The <a href="https://github.com/lvgl/lvgl/tree/71d59e8d9727f7e0e1d45d0f6b382f80dec440d6/demos/widgets">LVGL Widgets demo</a>, <a href="examples/widgets">rebuilt in TSX with SilicTS</a>.<br>
  <sub>Rendered on a 320 × 320 virtual display. Select a screen to see its TSX source.</sub>
</p>

**SilicTS brings reactive TSX to embedded displays.** Bind a label and a chart to the same state value. Change that value once and both stay in sync. SilicTS updates the affected native LVGL widgets and redraws only the changed regions.

**Touch handling is part of the component.** Add `onClick` to a button or `onChange` to a slider. The [board definition](docs/board-and-driver-guide.md) supplies the display and touch configuration. SilicTS routes each touch to the right control, so moving a button in your layout also moves its touch target.

Preview your app in the desktop simulator, then compile the same source to native machine code with LLVM. The default firmware runs without a JavaScript engine or bytecode interpreter. [Headless applications](examples/headless) can leave out the GUI entirely.

**SilicTS is experimental.** It supports a [strict subset of TypeScript](docs/feature-status.md). The first firmware target is **ESP32-S3** using ESP-IDF and FreeRTOS. We aim to bring TypeScript to more chips, including bare-metal targets, and to match hand-written C++ performance on the same hardware.

## A touchscreen in TSX

Both labels below read from the same `count` state. Each tap changes it once.

```tsx
import { Button, Text, View, state } from '@silicts/ui';

export function App() {
	const count = state(0);
	return (
		<View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', gap: 8 }}>
			<Text style={{ fontSize: 32 }}>Count: {count.value}</Text>
			<Text>Double: {count.value * 2}</Text>
			<Button onClick={() => count.value++}>Increase</Button>
		</View>
	);
}
```

Try it in `src/app.tsx` of the [Touch Counter starter](templates/touch-counter/src). Its [entry point](templates/touch-counter/src/main.ts) connects the display and touch controller. For more controls, see [Widgets](examples/widgets) for tabs, charts, forms and an on-screen keyboard.

## Performance on the ESP32-S3

How close is SilicTS to C++? On an ES3C28P at 240 MHz, the main suite took **0.92×** the C++ time and the extended suite **1.14×**. The calls and functions suites took **5.24×** and **6.91×** respectively. These are geometric means of time ratios across each suite. A ratio below 1 is faster.

The table shows median time per operation in separate sessions on the same board, using C++ `-O2` and the SilicTS speed profile. Lower is faster.

| Operation | C++ | SilicTS |
| --- | ---: | ---: |
| One PID controller step | 453 ns | 659 ns |
| Choose among six strings in a `switch` | 775 ns | 167 ns |
| Look up a key in a 256-entry `Map` | 200 ns | 151 ns |
| Add an entry to a growing `Map` | 4,505 ns | 592 ns |
| Build the string `v=17 t=170` | 5,289 ns | 6,982 ns |
| Parse 1 KiB of JSON into a typed object | 90,545 ns | 23,086 ns |
| Call a small function | 47 ns | 106 ns |
| Return a new object and read its fields | 64 ns | 104 ns |
| Read a number from a list in a loop | 13 ns | 45 ns |
| Read two fields per object in a list | 35 ns | 1,312 ns |
| Call a function stored in a list | 109 ns | 3,657 ns |

The C++ programs use `std::string`, `std::unordered_map` and a handwritten JSON reader. Other implementations can give different results. See the [board results for revision `5e541b5d6`](docs/plans/changes.md#checks-and-board-session-of-the-four-branches-2026-12-29), [workloads and build settings](examples/benchmark/floors/suites.md) and [benchmark sources](examples/benchmark/src).

## Quick start

**Start from source today.** The standalone Windows x64 bundle is a local development preview. A public installer is [planned through GitHub Releases](docs/plans/managed/github-delivery.md).

### Run an example without a board

Install Git, Node.js 22+, Rust 1.95+ with Cargo and your platform's C compiler and linker. For the graphical simulator, follow the [desktop setup](platforms/desktop-rust/README.md#build-and-run) for Python, GTK 4 and the native libraries.

```sh
git clone --branch managed_dev https://github.com/Pallob-Gain/SilicTS.git
cd SilicTS
npm ci
npm run sim:primitives
```

Look for `Primitive numeric example complete` in the output. This first check runs without a display or GTK. On Windows, use `npm.cmd` if PowerShell blocks `npm.ps1`.

Now try a touchscreen.

```sh
npm run setup:lvgl
npm run sim:display
```

Press **Tap here** twice. The screen should show **Touch count: 2**. Press **Reset count**, edit the title in [src/app.tsx](examples/display/src/app.tsx), close the simulator and run `npm run sim:display` again.

### Create your own project with the Windows preview

Prefer VS Code? Use [F5 to try the extension locally](docs/vscode-guide.md#run-from-source-with-f5), then choose **SilicTS: New Project**. Select a chip, board and starter. You can also use the terminal commands below.

If you have [built the portable preview](docs/portable-preview.md#build-the-local-preview-from-source), open PowerShell in `out/preview-win32-x64`. Use an unused project name outside the bundle.

```powershell
$env:Path = (Resolve-Path .\bin).Path + [IO.Path]::PathSeparator + $env:Path
Set-Location -LiteralPath $HOME
silicts new my-counter
cd my-counter
silicts check
silicts sim
```

Open `my-counter` in VS Code. The project includes `silicts.json`, an engine and dependency lock, SDK completions and [tasks for checking and simulation](docs/portable-preview.md#open-the-project-in-an-editor). Your application lives in `src/`.

### Run Touch Counter on a board

From the project directory, install the shared chip tools once. This example uses the ES3C28P touchscreen. Choose the port for your device.

```powershell
silicts core install esp32s3
silicts target ES3C28P
silicts build
silicts upload --port COM46
silicts monitor --port COM46
```

Only `upload` writes to the board. For [prerequisites, USB logging, offline builds and a dry run](docs/portable-preview.md#build-and-flash-a-device), see the device guide. You can also run these commands from [VS Code](docs/vscode-guide.md#select-a-chip-board-or-port).

## Set up the firmware toolchain

To build the ES3C28P Display example directly in the **source checkout**, run `npm ci` on Windows x64. Install the MSVC Rust toolchain, Python 3.10+ and Visual Studio Build Tools with **Desktop development with C++** and the Windows SDK.

```powershell
npm.cmd run setup:firmware
npm.cmd run build:display:package
node tools/silicts.mjs firmware out/display.uvm -o out/display-device --project examples/display --setup
```

The [Display project](examples/display/silicts.json) selects USB logging in [its build settings](docs/checkout-guide.md#project-build-settings). The first build downloads dependencies. Later builds can omit `--setup`. Inspect `out/display-device` for the firmware, bootloader, partition table and upload manifest. When you're ready to flash an ES3C28P, replace `COM7` with its actual port. Uploading replaces the firmware on the board.

```powershell
npm.cmd run upload:binary -- --directory out/display-device --port COM7
```

For a plain development board, start with [GPIO](examples/gpios). See [shared tool locations](docs/shared-toolchain.md), [firmware options](docs/firmware-guide.md) and the [compilation diagram](docs/checkout-guide.md#compilation-and-execution).

## Bring an Arduino or C++ library

Keep the driver you already use. SilicTS can generate typed functions and a native wrapper from a supported C/C++ header. The firmware links the wrapper and library. Arduino libraries can also use a recipe for their build settings and API.

- [Bind a C/C++ library](docs/native-binding-walkthrough.md) and see a [callback example](examples/native-callback).
- [Add TFT_eSPI](examples/tft-espi) or [manage project and shared libraries](docs/native-libraries-guide.md#manage-libraries-in-a-standalone-app). Installs belong to the project unless you choose `--global`.

## Documentation and examples

| Build something | Learn how |
| --- | --- |
| [Smart home dashboard](examples/smart-hub) | [Display and touch](docs/display-touch-guide.md) · [Widgets](docs/widgets-guide.md) · [Canvas](docs/canvas-guide.md) |
| [Wi-Fi server](examples/wifi-server) | [Networking](docs/networking-guide.md) · [WebSockets](docs/network-protocols-guide.md) · [Server-rendered JSX](docs/ssr-guide.md) |
| [SD card video player](examples/card-video) | [Storage](docs/filesystem-guide.md) · [Video](docs/video-guide.md) · [Audio](docs/audio-guide.md) |
| [Rotary encoder](examples/encoder) | [GPIO](docs/gpios-guide.md) · [Hardware counters](docs/encoder-guide.md) |

Browse the **[full documentation](docs/README.md)** and [example projects](examples/README.md). Check [language support](docs/feature-status.md) before porting a TypeScript package.

## Contribute

A board definition for hardware you own is a useful first contribution. If the chip and drivers are supported, you can add the board in JSON without modifying the compiler.

[Add a board](CONTRIBUTING.md#add-a-board) · [Write a native driver](CONTRIBUTING.md#add-a-native-driver) · [Port a chip core](CONTRIBUTING.md#port-silicts-to-a-new-chip) · [Share a library](CONTRIBUTING.md#share-a-library) · [Improve the guides](CONTRIBUTING.md#improve-examples-and-documentation)

## Tests

Run `npm test` for the workspace checks. Run `npm run test:gui` on a graphical desktop for the GUI smoke tests. See [how to submit results](CONTRIBUTING.md#open-a-pull-request).

## Provenance and licensing

SilicTS has no project license yet. The [original Moddable checkout](reference/moddable) retains its own notices. [Upstream provenance](reference/UPSTREAM.md) records the baseline commit. The SilicTS prototype does not copy XS implementation code.

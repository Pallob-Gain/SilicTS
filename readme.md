<h1 align="center">
  <img src="docs/assets/silicts.svg" alt="" width="88" height="88"><br>
  SilicTS
</h1>

<p align="center"><strong>TypeScript for Silicon</strong></p>

<p align="center">
  Build embedded touchscreens with reactive TSX. Write device logic in TypeScript.<br>
  Test both on your desktop, then <a href="#how-it-builds">compile to native firmware</a> with no JavaScript engine on the device.
</p>

<p align="center">
  <a href="#quick-start">Get started</a> ·
  <a href="#simulate-the-touchscreen-and-hardware">Simulator</a> ·
  <a href="#supported-hardware">Hardware</a> ·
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

## Why try SilicTS?

- **Build touchscreens with reactive TSX.** Add `onClick` to a button and bind a label to state. SilicTS handles touch coordinates and redraws only the regions that change.
- **Draw custom graphics.** Build a gauge or plot a waveform with familiar JavaScript [Canvas 2D](docs/canvas-guide.md) methods like `arc()`, `lineTo()` and `stroke()`.
- **Try it before you wire the board.** Tap controls, adjust virtual analog inputs and watch PWM outputs change in the [desktop simulator](#simulate-the-touchscreen-and-hardware).
- **Work with files using a Node.js-style API.** Save settings to flash with `writeFile()` or list files on an SD card with `readdir()` from [`@silicts/fs/promises`](docs/filesystem-guide.md).
- **Reuse Arduino libraries.** Call supported C/C++ libraries like [TFT_eSPI](examples/tft-espi/src/main.ts) from TypeScript through [generated FFI bindings](#how-it-builds).
- **Keep your UI when you switch boards.** Rebuild the same TSX for [boards with compatible display and touch drivers](#supported-hardware). Pin assignments live in the [board definition](docs/board-and-driver-guide.md).
- **Catch hardware conflicts before flashing.** If your app claims a pin or bus already reserved for the display, the [compiler flags the conflict](docs/chip-cores.md).

SilicTS supports a [strict subset of TypeScript](docs/feature-status.md). [Headless applications](examples/headless) can leave out the GUI entirely.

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

## Simulate the touchscreen and hardware

In [Studio Light](docs/examples/studio-light.tsx), drag either **ADC input** slider in **Peripherals**. The app reads the virtual knob, updates the touchscreen and sets the corresponding PWM output. Tap **Turn off** on the virtual display to see both outputs drop to zero.

[![SilicTS Simulator showing warm and cool light levels of 75% and 35% on the touchscreen, with matching PWM outputs on GPIO6 and GPIO7 beside the two analog inputs.](docs/assets/simulator-studio-light.png)](docs/assets/simulator-studio-light.png)

To try it without a board, run `silicts new studio-light --template touch-counter --target uvm-esp32s3-reference`. Replace `studio-light/src/app.tsx` with the [example code](docs/examples/studio-light.tsx), then run `silicts sim` inside `studio-light`.

## Performance on the ESP32-S3

Our goal is to match hand-written C++ and Rust performance on the same hardware.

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

### Install from VS Code

Install [SilicTS for VS Code](https://marketplace.visualstudio.com/items?itemName=silicts.silicts-typescript). On Windows x64, press **Ctrl+Shift+P**, run **SilicTS: Install SilicTS from GitHub Releases** and confirm the download. Then choose **SilicTS: New Project → Desktop simulator → desktop → Touch Counter** and click **Simulate**. See the [VS Code guide](docs/vscode-guide.md) for prerequisites, updates and rollback.

### Install SilicTS from GitHub Releases

**Windows x64 · [SilicTS 0.1.3](https://github.com/Pallob-Gain/SilicTS/releases/tag/v0.1.3)**

Upgrading from `0.1.0`? Run this installer once and keep the earlier version for projects that use it. From `0.1.1`, you can [manage updates in the terminal](docs/portable-preview.md#manage-terminal-installations).

In PowerShell, run the command below. It checks the installer against the SHA-256 of the [Sigstore-verified release](docs/portable-preview.md#verify-the-installer-with-github-cli). Review the download sizes and destination before confirming. If prompted for the [Microsoft Visual C++ x64 runtime](https://aka.ms/vc14/vc_redist.x64.exe), install it and rerun the command.

```powershell
& {
    $ErrorActionPreference = 'Stop'
    $url = 'https://github.com/Pallob-Gain/SilicTS/releases/download/v0.1.3/silicts-init.exe'
    $setup = Join-Path $env:TEMP "silicts-init-$(New-Guid).exe"
    $expected = 'b69df5f11070f1f7cba2233cbe43e6104cbbd85131fac7072e7b2aa9ed46bd71'
    try {
        Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $setup
        if ((Get-FileHash -LiteralPath $setup -Algorithm SHA256).Hash -ne $expected) {
            throw 'Unexpected SilicTS installer checksum.'
        }
        & $setup
        if ($LASTEXITCODE -ne 0) { throw 'SilicTS installation failed.' }
    } finally {
        if (Test-Path -LiteralPath $setup) { Remove-Item -LiteralPath $setup }
    }
}
```

The installer downloads the CLI, SDK and simulator, including the GTK files from [Gvsbuild](https://github.com/wingtk/gvsbuild/releases/tag/2024.12.0). You can run your first touchscreen app without a board or a separate Node.js or Rust installation. Prefer to leave PATH unchanged? [Install a portable copy](docs/portable-preview.md#download-the-portable-zip-from-github-releases).

> [!NOTE]
> You can [build and install SilicTS from source](docs/portable-preview.md#build-the-local-preview-from-source) on Windows x64 today. The guide walks you through cloning the Git repository, building the tools and verifying your installation.

### Run your first app

Open a **new terminal** in the folder where you keep your projects.

```powershell
silicts --version
silicts new my-counter
cd my-counter
silicts check
silicts sim
```

Press **Tap here** twice, then **Reset**. The count should go from 0 to 2 and back to 0. Close the simulator, edit the title in `src/app.tsx` and run `silicts sim` again.

Install [SilicTS for VS Code](https://marketplace.visualstudio.com/items?itemName=silicts.silicts-typescript), [select the toolchain](docs/vscode-guide.md) and open the `my-counter` folder. The project includes SDK completions and a [`silicts.json` file](docs/checkout-guide.md#project-build-settings) for the board, asset packaging and build flags.

## Supported hardware

| Chip | Board | Target ID | Support |
| --- | --- | --- | --- |
| ESP32-S3 | [LCDWIKI ES3C28P](hardware/boards/ES3C28P.json) | `ES3C28P` | 2.8-inch touchscreen, speaker and microphone |
| ESP32-S3 | [Reference development board](hardware/boards/uvm-esp32s3-reference.json) | `uvm-esp32s3-reference` | Example wiring for custom hardware |
| ESP32-S3 | [Waveshare 1.28-inch round LCD](hardware/boards/waveshare-esp32-s3-touch-lcd-1.28/README.md) | `waveshare-esp32-s3-touch-lcd-1.28` | Display confirmed on SKU 25098. Touch testing pending. |
| ESP32, ESP32-S2 | Development boards | `uvm-esp32-reference`, `uvm-esp32s2-reference` | Experimental headless ESP-IDF firmware |
| ESP32-C2, C3, C5, C6 | [Development boards](hardware/boards/) | `esp32c2`, `esp32c3`, `esp32c5`, `esp32c6` | Experimental headless RISC-V firmware |
| ESP32-H2, ESP32-P4 | [Development boards](hardware/boards/) | `esp32h2`, `esp32p4` | Experimental headless RISC-V firmware |
| NXP i.MX RT1062 | [Teensy 4.1](hardware/boards/teensy41.json) | `teensy41` | Experimental native GPIO, ADC1, timers and USB serial |

The [board catalog](hardware/boards/README.md) includes 346 boards from Arduino-ESP32 3.3.0. Run `silicts targets` to see selectable boards. The Hosyond ID `hosyond-esp32s3-2.8cap` is an alias for `ES3C28P`. Check [core support and limitations](docs/chip-cores.md) before choosing a board. The new ports still need physical testing. We plan to support more embedded platforms, including bare-metal targets.

### Start without a display

Choose **Blink** or **Analog Read** when creating a project in VS Code. From the terminal, create an LED project or print a sensor reading every half second.

```powershell
silicts new my-led --template blink --target uvm-esp32s3-reference
silicts new my-sensor --template analog-read --target ES3C28P --pin 2
```

Open either folder and run `silicts sim`. For a device, install its core and run `silicts build` inside the project. Blink and Analog Read require SilicTS 0.1.2 or later.

### Run Touch Counter on a board

For an ES3C28P, check the [device prerequisites](docs/portable-preview.md#build-and-flash-a-device), then run these commands in `my-counter`. Install the chip core once per computer. Replace `COM46` with your board’s port.

```powershell
silicts core install esp32s3
silicts target ES3C28P
silicts build
silicts upload --port COM46
silicts monitor --port COM46
```

Only `upload` writes to the board. For native USB logging, set `build.console` to `"usb"` in `silicts.json` before building. You can also [build and upload in VS Code](docs/vscode-guide.md#select-a-chip-board-or-port).

## How it builds

Run the application package in the desktop simulator or pass it to the firmware builder. By default, the builder uses LLVM to generate native machine code for your board.

```mermaid
flowchart TD
    App["TypeScript / TSX"] --> Compiler["SilicTS compiler"]
    Library["C/C++ or Arduino library"] -.->|FFI bindings| Compiler
    Compiler --> Package["Application package"]
    Package --> Simulator["Desktop simulator"]
    Package --> Builder["Firmware builder"]
    Library -.->|Native code| Builder
    Builder --> Binary["Native binary for the selected platform"]

    classDef output fill:#c3e6b3,stroke:#47773a,color:#183920
    class Simulator,Binary output
```

The optional **foreign function interface (FFI)** lets TypeScript call [C/C++ functions](docs/native-binding-walkthrough.md) and [Arduino libraries](examples/tft-espi). SilicTS generates typed bindings and links the library into your firmware.

[Native callback example](examples/native-callback) · [Manage project and shared libraries](docs/native-libraries-guide.md#manage-libraries-in-a-standalone-app)

## Documentation and examples

[Manage installed versions](docs/portable-preview.md#manage-terminal-installations) · [Look up SDK APIs and share project context](docs/sdk-editor.md) · [Find libraries, boards and chip profiles on GitHub](docs/community-registry.md)

| Build something | Learn how |
| --- | --- |
| [Smart home dashboard](examples/smart-hub) | [Display and touch](docs/display-touch-guide.md) · [Widgets](docs/widgets-guide.md) · [Canvas](docs/canvas-guide.md) |
| [Wi-Fi server](examples/wifi-server) | [Networking](docs/networking-guide.md) · [WebSockets](docs/network-protocols-guide.md) · [Server-rendered JSX](docs/ssr-guide.md) |
| [SD card video player](examples/card-video) | [Storage](docs/filesystem-guide.md) · [Video](docs/video-guide.md) · [Audio](docs/audio-guide.md) |
| [Rotary encoder](examples/encoder) | [GPIO](docs/gpios-guide.md) · [Hardware counters](docs/encoder-guide.md) |

Browse the **[full documentation](docs/README.md)** and [example projects](examples/README.md). Check [language support](docs/feature-status.md) before porting a TypeScript package.

## Contribute

To work on SilicTS itself, [set up a source checkout](CONTRIBUTING.md#set-up-a-checkout) and [run the tests](CONTRIBUTING.md#tests).

A board definition for hardware you own is a useful first contribution. If the chip and drivers are supported, you can add the board in JSON without modifying the compiler.

[Add a board](CONTRIBUTING.md#add-a-board) · [Write a native driver](CONTRIBUTING.md#add-a-native-driver) · [Port a chip core](CONTRIBUTING.md#port-silicts-to-a-new-chip) · [Share a library](CONTRIBUTING.md#share-a-library) · [Improve the guides](CONTRIBUTING.md#improve-examples-and-documentation)

## Provenance and licensing

SilicTS is available under the [MIT License](LICENSE). You can build and sell products with SilicTS and choose a license for your application. Keep the SilicTS copyright and permission notice with copies or substantial portions of SilicTS that you distribute.

The MIT license covers original SilicTS code, examples and documentation. Older comments about a pending license predate this decision. Third-party code, libraries, fonts and other assets retain their own terms. See the [LVGL and font notices](platforms/lvgl/THIRD_PARTY_NOTICES.md) and [desktop audio notices](platforms/desktop-rust/THIRD_PARTY_AUDIO.md).

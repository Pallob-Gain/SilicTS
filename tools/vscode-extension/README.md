# SilicTS for Visual Studio Code

Write embedded applications in TypeScript and build reactive touchscreens in TSX. Run the app in the desktop simulator, then select your board, build native firmware and upload it over USB. ESP32-S3 supports touchscreen projects. See [chip support](https://github.com/Pallob-Gain/SilicTS/blob/main/docs/chip-cores.md#available-cores) for experimental ESP32 and Teensy 4.1 targets.

![SilicTS Widgets demo showing a profile](https://raw.githubusercontent.com/Pallob-Gain/SilicTS/main/docs/assets/widgets-profile.png)
![Touchscreen charts in the SilicTS simulator](https://raw.githubusercontent.com/Pallob-Gain/SilicTS/main/docs/assets/widgets-analytics.png)

[Explore the TSX source for the LVGL Widgets demo](https://github.com/Pallob-Gain/SilicTS/tree/main/examples/widgets)

## Run your first touchscreen

You need Windows x64, the [Microsoft Visual C++ x64 runtime](https://aka.ms/vc14/vc_redist.x64.exe) and VS Code 1.90 or later. A board is optional.

1. Press **Ctrl+Shift+P** in a trusted local window. Run **SilicTS: Install SilicTS from GitHub Releases**. Review the version, size and destination, then confirm. Already installed the tools? Use **SilicTS: Set Up SilicTS** to choose an existing compiler.
2. Run **SilicTS: New Project**. Choose **Desktop simulator**, **desktop** and **Touch Counter**. Select a parent folder and enter a name.
3. Click **Simulate**. Try **Tap here** and **Reset**. Close the simulator, change `taps.value++` in `src/app.tsx` to `taps.value += 2`, save and simulate again.

To start without a display, choose **Blink** or **Analog Read** in **SilicTS: New Project**. Blink can toggle the board LED when the board declares a usable one, or you can choose an output GPIO for an external LED. Analog Read samples the selected ADC input every 500 ms. Open **Monitor** for board output. The installed CLI advertises the available starters and pins for each board.

The installer downloads a verified [Windows release](https://github.com/Pallob-Gain/SilicTS/releases) and GTK simulator dependencies. An existing verified release in the default folder is reused. No separate Node.js or Rust setup is required.

## Simulate hardware

With SilicTS 0.1.3, the simulator shows the circular screen on the Waveshare 1.28-inch board. To try rounded corners in Touch Counter, use `createDisplay({ touch, edge: 'fillet', cornerRadius: 16 })` in `src/main.ts`. The [display outline](https://github.com/Pallob-Gain/SilicTS/blob/main/docs/display-touch-guide.md#simulator-display-edges) clips the picture and touch area in the simulator only.

Create an **Analog Read** project for **desktop**, select pin 1 and click **Simulate**. In **Peripherals**, drag the ADC slider to change the reading in the console. The [Studio Light example](https://github.com/Pallob-Gain/SilicTS/blob/main/readme.md#simulate-the-touchscreen-and-hardware) shows how two inputs can control a touchscreen and PWM outputs together.

![SilicTS Simulator with two ADC controls, a live TSX touchscreen and PWM outputs](https://raw.githubusercontent.com/Pallob-Gain/SilicTS/main/docs/assets/simulator-studio-light.png)

## Work in the editor

- Hover over an SDK symbol or press **Ctrl+Space** for signatures, component props and pin aliases. Try `Slider` from `@silicts/ui` or `target.pins.` from `@silicts/target`.
- See unsupported annotations and literal GPIO, peripheral or display conflicts as you type. Press **Ctrl+.** to replace `number` with a machine type or review board capabilities. Set `silicts.liveDiagnostics` to `false` to disable these checks.
- Save for full offline compiler diagnostics in **Problems**. The compiler checks all files in the selected entry and uses the installed SDK. Set `silicts.checkOnSave` to `false` for manual checks.
- Run **SilicTS: Browse SDK Reference** to explore [signatures, board pins, numeric types and starter code](https://github.com/Pallob-Gain/SilicTS/blob/main/docs/sdk-editor.md) offline.
- Run **SilicTS: Open Project Context for AI** for a read-only summary you can share with a coding assistant. The extension sends nothing to a chat service.
- Run **SilicTS: Browse Community Registry** to find [libraries, boards and chip profiles](https://github.com/Pallob-Gain/SilicTS/blob/main/docs/community-registry.md) from GitHub. Review the source and license before adding a package. Use **SilicTS: Manage Registry Packages** to update, repair or remove it.
- Run **SilicTS: Open Toolchain Terminal** to use `silicts` with the selected tools in a new terminal.

## Change hardware

Open a trusted local folder containing an app’s `silicts.json`. The status bar shows **Build**, **Upload**, **Simulate** and **Monitor** after the chip, board and port selectors. For a desktop target, **Build Flags** and **Simulate** follow the chip and board selectors. When apps are nested, open a source file inside the app to select it.

The status bar lets you change the target. Selecting a chip filters the boards. Only a confirmed board selection updates `silicts.json` and `silicts.lock.json`. The board definition identifies the chip. Keep explicit wiring and your application's hardware requirements in sync when switching.

**SilicTS: Select Upload Port** lists serial devices without opening them. Rescan after connecting a board. The selected port stays in local workspace storage. A custom VS Code task can use `${command:silicts.uploadPort}` as the value after `--port`. It asks again if the port disappeared.

## Build flags and cancellation

Use the arrow beside **Build** or select **Build Flags** for a desktop project. Choose one or more settings, then save.

Choose **Assets → Embedded** to include images, fonts and public resources in the application package. Choose **Assets → External** to build separate files for those resources. The simulator loads them alongside the package. For hardware, the firmware builder packs the resources into `assets.bin`. Rebuild after changing the setting.

**Save** writes `assets` and `warningsAsErrors` at the top level of `silicts.json`. Firmware options such as `console` and `cpuFrequency` go inside `build`. **Reset all to defaults** removes the overrides when you save. **Cancel** or Escape discards pending changes.

While a build or upload is running, click **Cancel Build** or **Cancel Upload** to stop that app’s task. An interrupted upload may leave the board unable to boot. Confirm only if you are ready to upload again.

## Run on a device

1. Select your hardware board and save the project. Run **SilicTS: Install Chip Core** and choose the chip. Confirm the installation and wait for the task to finish. This setup can download development tools. The simulator works without a chip core.
2. Run **SilicTS: Build Firmware**. If the chip core is missing, the command offers to install it. Once that task finishes, run **Build Firmware** again.
3. Connect the board and choose its port. Run **SilicTS: Upload Firmware** and confirm the board and port. This writes the last verified build. Build again after source changes.
4. Use **SilicTS: Serial Monitor** to see output from the selected port. Stop the monitor with **Tasks: Terminate Task** before uploading again.

By default, chip core setup and firmware builds can download missing components. The first build of a project may need dependencies such as LVGL, Arduino or a codec. Turn on **SilicTS: Offline** (`"silicts.offline": true` in User Settings) to use installed tools and cached components only. The setting also applies to **Check Project** and **Run Simulator**. If a component is missing, go online and retry.

The extension checks that the selected port is still available before use. If you have several projects open, focus a file from the project you want to run.

## Updates and recovery

For newer releases the extension uses the GitHub CLI at `%ProgramFiles%\GitHub CLI\gh.exe` to check GitHub attestations for the release metadata, archive and installer. If verification is unavailable during the first install, you can choose the version pinned by the extension. The extension checks the installer digest, verifies the installed files and runs `silicts doctor` before selecting a version. Windows releases live under `%LOCALAPPDATA%\Programs\SilicTS\releases`. Setup leaves your Windows PATH unchanged.

The extension checks for verified toolchain releases on GitHub. By default it asks before updating. Set `silicts.toolchainUpdates` to `automatic` for unattended installation or `off` for manual checks. Use **Check for Toolchain Updates**, **Repair Toolchain** or **Switch Toolchain Version (Rollback)** from the Command Palette. Verified older installations stay available to projects that pin them.

For your own build, run **Set Up SilicTS** and locate `bin/silicts.exe` or choose **Install Local Preview**. Only select a build you trust. [Installation options](https://github.com/Pallob-Gain/SilicTS/blob/main/docs/vscode-guide.md)

To test a local build, run **SilicTS: Set Up SilicTS** and choose **Select Simulator Executable…** or **Select Development Checkout…**. Hover over **Simulate** to see which paths are active. These [development settings](https://github.com/Pallob-Gain/SilicTS/blob/main/docs/vscode-guide.md#choose-a-development-simulator-or-checkout) apply to your local VS Code profile and leave project locks unchanged.

## Help and license

[VS Code guide](https://github.com/Pallob-Gain/SilicTS/blob/main/docs/vscode-guide.md) · [Examples](https://github.com/Pallob-Gain/SilicTS/tree/main/examples) · [Report an issue](https://github.com/Pallob-Gain/SilicTS/issues)

The extension is licensed under MIT. The VSIX includes the license text.

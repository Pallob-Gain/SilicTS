# SilicTS for Visual Studio Code

Write embedded applications in TypeScript and build reactive touchscreens in TSX. Try your UI in the desktop simulator, then select an ESP32-S3 board, build firmware and upload it over USB.

![SilicTS Widgets demo showing a profile](https://raw.githubusercontent.com/Pallob-Gain/SilicTS/main/docs/assets/widgets-profile.png)
![Touchscreen charts in the SilicTS simulator](https://raw.githubusercontent.com/Pallob-Gain/SilicTS/main/docs/assets/widgets-analytics.png)

[Explore the TSX source for the LVGL Widgets demo](https://github.com/Pallob-Gain/SilicTS/tree/main/examples/widgets)

## Requirements

Use a trusted local workspace in VS Code 1.90 or newer. The current standalone tools target Windows x64. The extension connects to a separate SilicTS compiler, SDK and simulator. A board is optional.

If you don't have the tools yet, open **SilicTS: Set Up SilicTS** and choose **Get SilicTS** for the [Windows setup guide](https://github.com/Pallob-Gain/SilicTS/blob/main/docs/portable-preview.md). Until a public download is available, [build the tools from source](https://github.com/Pallob-Gain/SilicTS/blob/main/docs/portable-preview.md#build-the-local-preview-from-source).

## First project

1. Press **Ctrl+Shift+P** and run **SilicTS: Set Up SilicTS**. Choose a detected executable, locate `bin/silicts.exe` or select **Install Local Preview**. For a local install, select the unpacked Windows x64 folder containing `bin`, `engine` and `notices`. Only use a build you trust.
2. Run **SilicTS: New Project**. Pick a chip or Desktop simulator, then choose a compatible board. If a touchscreen is available, choose **Touch Counter** or **Hello**. Boards without default touch and display wiring start with **Hello**.
3. Choose the parent folder, enter a project name and open the new window. Run **SilicTS: Check Project** and **SilicTS: Run Simulator**. Save changes before checking. Stop the simulator from the task terminal or close its window.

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

## Installation scope

Using an existing compiler runs it in place. A local install copies a verified file inventory into a versioned folder under `%LOCALAPPDATA%\Programs\SilicTS\previews`. The selected executable is saved in VS Code on this computer. Setup leaves the system PATH alone. A checksum detects damaged files. Verify the origin of a preview before running it.

This extension uses the CLI to discover boards, create projects and manage target settings. The generated project supplies SDK completion and hover information. The separate numeric diagnostics plugin is currently available in a development checkout only.

## Help and license

[VS Code guide](https://github.com/Pallob-Gain/SilicTS/blob/main/docs/vscode-guide.md) · [Examples](https://github.com/Pallob-Gain/SilicTS/tree/main/examples) · [Report an issue](https://github.com/Pallob-Gain/SilicTS/issues)

The extension is licensed under MIT. The VSIX includes the license text.

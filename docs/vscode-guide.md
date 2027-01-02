<!-- SilicTS developer guide. MIT. -->

# Use SilicTS in VS Code

Install [SilicTS from the Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=silicts.silicts-typescript). In VS Code, press **Ctrl+Shift+X**, search for `@id:silicts.silicts-typescript` and select **Install**. You can also run `code --install-extension silicts.silicts-typescript` in a terminal.

Press **Ctrl+Shift+P** and run **SilicTS: Install SilicTS from GitHub Releases**. On Windows x64, review the version, download size and location and confirm. The installer needs the [Microsoft Visual C++ x64 runtime](https://aka.ms/vc14/vc_redist.x64.exe). If you already have the tools, use **SilicTS: Set Up SilicTS** to choose a trusted copy.

Run **SilicTS: New Project** and choose **Desktop simulator → desktop → Touch Counter**. Select a parent folder, enter a new project name, then click **Simulate**. **SilicTS: Open Toolchain Terminal** starts a terminal with the selected compiler on its PATH. You can also [install from PowerShell](../readme.md#install-silicts-from-github-releases) for use outside VS Code.

You can test the extension locally in two ways. Use **F5** while editing the extension. Use a **VSIX** to try the installable package in a separate profile. Neither route needs a Marketplace account or a published release.

## Run from source with F5

1. Open the **SilicTS repository root** in VS Code. Run `npm ci` in the root. For a fresh Windows x64 development machine, follow [the preview build instructions](portable-preview.md#build-the-local-preview-from-source) to build the compiler and simulator once.
2. Open **Run and Debug**, choose **SilicTS: Run Extension** and press **F5**. A second window called the Extension Development Host loads [tools/vscode-extension](../tools/vscode-extension). The [launch configuration](../.vscode/launch.json) uses an isolated profile under `out/vscode-dev` and adds the local preview to that window's PATH on Windows.
3. In the second window, open the Command Palette with **Ctrl+Shift+P**. Run **SilicTS: Set Up SilicTS** and choose the trusted `out/preview-win32-x64/bin/silicts.exe`. Choose **Use SilicTS** to run it in place. Nothing is installed on the system.
4. Run **SilicTS: New Project**. Choose **Desktop simulator** and **desktop** or **ESP32-S3** and a board such as **ES3C28P**. Select **Touch Counter**, choose a parent folder outside the preview and enter an unused project name. With a board that lacks a built-in touchscreen, the default starter is **Hello**.
5. Run **SilicTS: Check Project**, then **SilicTS: Run Simulator**. Press **Tap here** twice and **Reset**. Save an edit to `src/app.tsx` and run it again. Stop the simulator by closing the window or terminating its task.

For extension changes, save the JavaScript and run **Developer: Reload Window** in the second window. Restart F5 after changing activation or contribution metadata. You can set breakpoints in [extension.cjs](../tools/vscode-extension/extension.cjs). Use the development settings below to test the simulator or compiler from a checkout. Rebuild the preview to test bundled templates and installation changes.

See [VS Code's development workflow](https://code.visualstudio.com/api/get-started/your-first-extension) and [command-line isolation options](https://code.visualstudio.com/docs/configure/command-line).

## Choose a development simulator or checkout

Press **Ctrl+Shift+P** and run **SilicTS: Set Up SilicTS** in the window where you want to test. Each selection is independent. Hover over **Simulate** to check the active paths. Close the current simulator and click **Simulate** to start the next run.

- **Select Simulator Executable…** picks a GUI binary for **Simulate** only. For a local debug build, run `npm run build:simulator` from the checkout and choose `target/debug/uvm-simulator.exe`. Use `target/release/uvm-simulator.exe` for an optimized build. Rebuild in place to test changes without repackaging the toolchain.
- **Select Development Checkout…** picks the SilicTS repository root. Prepare the [development environment](shared-toolchain.md), run `npm ci` and build the launcher with `cargo build --locked -p silicts-cli`. The extension prefers `target/debug/silicts.exe` and can use a matching installed launcher if the local one is absent. The source compiler, SDK and verifier run for **Check**, checks on save, **Simulate**, **Build**, **Upload** and **Monitor** as applicable. The default source simulator is a debug build. Select a separate executable to skip building that GUI.
- **Use Default Simulator** clears the custom executable. **Use Installed Toolchain** clears the checkout. Clear both to restore the original configuration. These commands appear when the corresponding path is set.

These are machine settings in the current VS Code profile. Select only trusted files. The checkout can run code on save. You can also edit **User Settings (JSON)** directly.

```json
{
  "silicts.sourcePath": "E:/Work/SilicTS",
  "silicts.simulatorPath": "E:/Work/SilicTS/target/release/uvm-simulator.exe"
}
```

Source tasks keep their own output and leave the project's release lock unchanged. Build again before uploading after a switch. New projects, target changes, package management and the toolchain terminal continue to use the installed CLI. Live hints and the offline reference come from the extension.

On CLI versions 0.1.0 and 0.1.1, a custom GUI alone can open apps such as Touch Counter using the package verified by `check`. It needs the local GTK dependencies. Apps with native imports also require a checkout or a CLI that supports `sim --simulator` to load the correct native libraries.

## Use a local package

Both local and Marketplace builds render the [SilicTS logo](assets/silicts.svg) as a 256 × 256 PNG. After changing the SVG, run `npm run build:editor -- --update-icon` and commit the refreshed `tools/vscode-extension/icon.png` for the Extension Development Host. CI checks that this copy matches the packaged logo.

Run `npm run build:editor` from the checkout. It uses Microsoft's [VSIX packaging tool](https://code.visualstudio.com/api/working-with-extensions/publishing-extension) via npm. The first run requires an internet connection. The output is `out/silicts-local-0.1.4.vsix`. In a test profile, run **Extensions: Install from VSIX…** and select the file.

The VSIX contains the project commands. It uses a separate installation of the compiler, SDK and simulator. The [VS Code Marketplace workflow](https://github.com/Pallob-Gain/SilicTS/actions/workflows/vscode-marketplace.yml) also produces a `silicts-vscode` artifact on branches that contain the workflow. Download the ZIP from the trusted run and extract the VSIX before installing.

**Set Up SilicTS** offers these choices.

| Choice | What it does |
| --- | --- |
| Install SilicTS from GitHub Releases | Check for a reusable release, then download verified Windows tools if needed. Hidden offline. |
| Switch Toolchain Version | Choose another installed release by version and directory. Works offline. |
| Get SilicTS | Opens the setup guide in your browser. This option is hidden in offline mode. |
| Use installed SilicTS | Find releases in the standard Windows installation folder even when absent from PATH. Verify and reuse a copy offline. |
| Use an existing CLI | Shows the previously selected executable and matches on PATH. Confirms the path before running it. |
| Locate SilicTS | Select the `bin/silicts.exe` inside your trusted portable folder. |
| Select Simulator Executable | Pick a local simulator for the next GUI run. |
| Select Development Checkout | Use a local source tree for checking, simulation and device tasks. |
| Install Local Preview | Choose an unpacked Windows x64 build. Review its size and destination. Confirm to copy the inventoried files into `%LOCALAPPDATA%\Programs\SilicTS\previews\<digest-prefix>`. |

The local installer checks every copied file and refuses to replace an existing version. A checksum detects damage. Only install builds whose origin you trust. Review the [Windows verification instructions](plans/managed/github-delivery.md#verify-a-windows-candidate-with-sigstore) for a signed build. The extension remembers the selected executable, without changing your system PATH. To use the same copy from a terminal, add its `bin` directory to the terminal PATH. For public downloads see [GitHub Releases](https://github.com/Pallob-Gain/SilicTS/releases).

## Update, repair or roll back

SilicTS installs releases side by side in `%LOCALAPPDATA%\Programs\SilicTS\releases`. Extension **0.1.4** includes the Windows **0.1.3** installer checksum and keeps the checksums for **0.1.0**, **0.1.1** and **0.1.2** for older projects. The extension and compiler have independent version numbers. The extension includes trusted checksums for known installers and file inventories. Starting with extension 0.1.2, it checks newer GitHub Releases using [the same verification logic as the CLI](portable-preview.md#manage-terminal-installations). Install GitHub CLI in its default Windows location to verify new releases.

| Command or user setting | Effect |
| --- | --- |
| **Check for Toolchain Updates** | Compare the managed installation with the latest verified stable version. |
| `silicts.toolchainUpdates` | `notify` asks when a newer release is available. `automatic` installs it on activation. `off` leaves checks to you. Offline mode prevents downloads. |
| **Repair Toolchain** | Verify the current release. If it is damaged, install a fresh copy of the same version alongside it. A failed attempt leaves the previous selection in place. |
| **Switch Toolchain Version (Rollback)** | Select an installed release after verifying its complete inventory and running `doctor`. Selecting an older release pauses automatic upgrades until you choose to update. |

Automatic updates apply only to extension-managed releases. Manually selected development builds stay in place. If setup is interrupted, run setup again. It can reuse a completely installed release. The bootstrap digest, package digest and installed inventory must match before activation. [Sigstore provenance](plans/managed/github-delivery.md#verify-a-windows-candidate-with-sigstore) is available for independent verification.

New projects use the selected version. When a project pins a different release in `silicts.lock.json`, the extension looks for a verified local copy with that version and digest. Keep earlier versions for those projects. If the engine is missing, an explicit project command can offer to verify and download that exact release. Background checks on save do not ask to install software. An extension update never rewrites your project lock. Already running terminals keep their environment. The extension leaves the Windows user PATH and installations managed outside VS Code alone.

## Community packages

Open the project and run **SilicTS: Browse Community Registry**. Choose a library, board or chip profile, review its GitHub commit and license and confirm. **Manage Registry Packages** lists installed versions and lets you update, repair or remove a package. **Verify Registry Packages** checks the locked contents. **Restore Registry Packages** retrieves missing packages. See the [registry guide](community-registry.md) for the project layout, CLI compatibility and contribution process.

## Select a chip, board or port

Open a trusted local **application folder** containing `silicts.json`. In a parent folder or multi-root workspace, focus a source file in the app. The closest saved manifest determines which app owns the buttons. A broken manifest or a non-app project hides them. Saving a corrected app manifest restores them.

For a hardware board, the buttons after the port are **Build**, **Upload**, **Simulate** and **Monitor**. Open **Build Flags** with the arrow beside **Build** or run **SilicTS: Configure Build Flags**. Desktop projects show **Build Flags** and **Simulate** next to the target selectors.

Choose **Assets → Embedded** to include images, fonts and public resources in the application package. Choose **Assets → External** to build separate files for those resources. The simulator loads them alongside the package. For hardware, the firmware builder packs the resources into `assets.bin`. Rebuild after changing the setting.

Choose **CPU frequency → Highest supported** to follow the selected board. For a fixed clock, the menu lists the MHz values reported by the selected toolchain or the bundled SDK reference. After switching to a chip with different clock options, open **Build Flags** and choose a compatible clock or reset the default.

**Save** writes `assets` and `warningsAsErrors` at the top level of `silicts.json`. Firmware options such as `console` and `cpuFrequency` go inside `build`. **Reset all to defaults** removes the overrides when you save. **Cancel** or Escape discards pending changes.

Save your source files and click **Build** first. After the build succeeds, click **Upload** and confirm the board and port. **Simulate** opens the desktop simulator. **Monitor** opens the selected serial port. Stop the monitor task before uploading again.

During a build or upload, its button becomes **Cancel Build** or **Cancel Upload**. The command only stops the current app’s task. Confirm before interrupting an upload. If the device cannot boot after an interrupted flash, upload the complete image again.

You can also use the Command Palette to change the chip, board and port.

| Command | Result |
| --- | --- |
| **SilicTS: Select Chip** | Filters the installed board list. Cancel the board picker to leave the project unchanged. |
| **SilicTS: Select Board** | Shows available boards across chips. Confirm to change the target in `silicts.json` and `silicts.lock.json` together. The board determines the chip. |
| **SilicTS: Select Upload Port** | Lists local serial devices without opening them. Choose **Rescan ports** after attaching a board. The selection is local to this workspace and computer. |

A board change leaves the program untouched. Review any explicit pins, wiring and hardware assumptions and run **Check Project** again. **Select Upload Port** does not flash a board. A custom VS Code process task can use `"${command:silicts.uploadPort}"` as the argument following `"--port"`. The command rechecks availability before returning a saved choice.

To use the selected board, run **SilicTS: Install Chip Core** once or accept the installation prompt from **Build Firmware**. After installation, rerun **Build Firmware**. It verifies the output without flashing. **Upload Firmware** asks for confirmation and uses the saved board and port. **Serial Monitor** opens a separate task. Stop that task before the next upload. Enable `silicts.offline` in user settings to require cached components. See [device prerequisites and console settings](portable-preview.md#build-and-flash-a-device).

The CLI has the same target selection. Compare a one-off simulation with a lasting project change.

```sh
silicts targets
silicts sim --target ES3C28P
silicts target ES3C28P
silicts check
```

The `target` command requires a matching project lock. After copying a project without a lock, first run `silicts restore --offline` with its required dependencies available. See [project build settings](checkout-guide.md#project-build-settings) for the firmware options in `silicts.json`.

## Completion and diagnostics

Hover over SDK imports and TSX props for examples. Complete `target.pins.` for the current built-in board. Open **Problems** for live type and hardware checks, press **Ctrl+.** for fixes, and save for full checks from the selected compiler. Use **SilicTS: Browse SDK Reference** for offline lookup or **SilicTS: Open Project Context for AI** to prepare a read-only project summary. See [SDK reference, diagnostics and project context](sdk-editor.md) for examples and privacy details.

Managed apps have generated SDK paths and a local JSON schema. Run `silicts restore` to refresh them after moving an installation. The VSIX uses those declarations for completions and the CLI for project checks.

To link the checkout plugin for the development extension, run `npm install --prefix tools/vscode-extension --offline --ignore-scripts --no-audit --no-fund --package-lock=false` after `npm ci`. This step is optional for the project commands.

Development checkouts also include the [numeric diagnostics plugin](../tools/typescript-plugin/index.cjs). In the checkout, choose **TypeScript: Select TypeScript Version** and **Use Workspace Version**. The TypeScript service needs Node 22.12 or newer for synchronous ESM loading. Try `function check(a: u8[]) { const values: i32[] = a; }`. Diagnostic 98019 indicates that the plugin is active. The nearest `silicts.json` supplies the declared entries. Hover over a numeric variable to see its inferred machine type. The plugin imports the checkout's compiler, so the standalone VSIX omits it.

## Verify locally

Run `npm run test:editor` for project, command, port, installation and build settings checks. On Windows, this [extension-host test](../tests/editor-smoke.cjs) also loads the real extension and checks command registration in a fresh VS Code profile.

```powershell
$test = Join-Path $PWD ("out/vscode-test-" + [guid]::NewGuid())
code --user-data-dir "$test/user" --extensions-dir "$test/extensions" --extensionDevelopmentPath "$PWD/tools/vscode-extension" --extensionTestsPath "$PWD/tests/editor-smoke.cjs" --wait
```

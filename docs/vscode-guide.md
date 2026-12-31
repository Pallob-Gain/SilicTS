<!-- SilicTS developer guide. MIT. -->

# Use SilicTS in VS Code

Install [SilicTS from the Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=silicts.silicts-typescript). In VS Code, press **Ctrl+Shift+X**, search for `@id:silicts.silicts-typescript` and select **Install**. You can also run `code --install-extension silicts.silicts-typescript` in a terminal.

The extension uses a separate [Windows x64 toolchain](../readme.md#install-silicts-from-github-releases). After installation, restart VS Code or select `%LOCALAPPDATA%\Programs\SilicTS\releases\0.1.0\bin\silicts.exe` directly. Open **Get started with SilicTS**, press **Ctrl+Shift+P** and run **SilicTS: Set Up SilicTS**. Choose the installed CLI, then run **SilicTS: New Project** to create Touch Counter.

You can test the extension locally in two ways. Use **F5** while editing the extension. Use a **VSIX** to try the installable package in a separate profile. Neither route needs a Marketplace account or a published release.

## Run from source with F5

1. Open the **SilicTS repository root** in VS Code. Run `npm ci` in the root. For a fresh Windows x64 development machine, follow [the preview build instructions](portable-preview.md#build-the-local-preview-from-source) to build the compiler and simulator once.
2. Open **Run and Debug**, choose **SilicTS: Run Extension** and press **F5**. A second window called the Extension Development Host loads [tools/vscode-extension](../tools/vscode-extension). The [launch configuration](../.vscode/launch.json) uses an isolated profile under `out/vscode-dev` and adds the local preview to that window's PATH on Windows.
3. In the second window, open the Command Palette with **Ctrl+Shift+P**. Run **SilicTS: Set Up SilicTS** and choose the trusted `out/preview-win32-x64/bin/silicts.exe`. Choose **Use SilicTS** to run it in place. Nothing is installed on the system.
4. Run **SilicTS: New Project**. Choose **Desktop simulator** and **desktop** or **ESP32-S3** and a board such as **ES3C28P**. Select **Touch Counter**, choose a parent folder outside the preview and enter an unused project name. With a board that lacks a built-in touchscreen, the default starter is **Hello**.
5. Run **SilicTS: Check Project**, then **SilicTS: Run Simulator**. Press **Tap here** twice and **Reset**. Save an edit to `src/app.tsx` and run it again. Stop the simulator by closing the window or terminating its task.

For extension changes, save the JavaScript and run **Developer: Reload Window** in the second window. Restart F5 after changing activation or contribution metadata. You can set breakpoints in [extension.cjs](../tools/vscode-extension/extension.cjs). Changes to the bundled CLI, compiler, templates or SDK require a new preview build. The project lock pins the exact engine. Use a fresh test project when switching builds.

See [VS Code's development workflow](https://code.visualstudio.com/api/get-started/your-first-extension) and [command-line isolation options](https://code.visualstudio.com/docs/configure/command-line).

## Use a local package

Both local and Marketplace builds render the [SilicTS logo](assets/silicts.svg) as a 256 × 256 PNG. After changing the SVG, run `npm run build:editor -- --update-icon` and commit the refreshed `tools/vscode-extension/icon.png` for the Extension Development Host. CI checks that this copy matches the packaged logo.

Run `npm run build:editor` from the checkout. It uses Microsoft's [VSIX packaging tool](https://code.visualstudio.com/api/working-with-extensions/publishing-extension) via npm. The first run requires an internet connection. The output is `out/silicts-local-0.1.0.vsix`. In a test profile, run **Extensions: Install from VSIX…** and select the file.

The VSIX contains the project commands. It uses a separate installation of the compiler, SDK and simulator. The [VS Code Marketplace workflow](https://github.com/Pallob-Gain/SilicTS/actions/workflows/vscode-marketplace.yml) also produces a `silicts-vscode` artifact on branches that contain the workflow. Download the ZIP from the trusted run and extract the VSIX before installing.

**Set Up SilicTS** offers these choices.

| Choice | What it does |
| --- | --- |
| Get SilicTS | Opens the setup guide in your browser. This option is hidden in offline mode. |
| Use an existing CLI | Shows the previously selected executable and matches on PATH. Confirms the path before running it. |
| Locate SilicTS | Select the `bin/silicts.exe` inside your trusted portable folder. |
| Install Local Preview | Choose an unpacked Windows x64 build. Review its size and destination. Confirm to copy the inventoried files into `%LOCALAPPDATA%\Programs\SilicTS\previews\<digest-prefix>`. |

The local installer checks every copied file and refuses to replace an existing version. A checksum detects damage. Only install builds whose origin you trust. Review the [Windows verification instructions](plans/managed/github-delivery.md#verify-a-windows-candidate-with-sigstore) for a signed build. The extension remembers the selected executable, without changing your system PATH. To use the same copy from a terminal, add its `bin` directory to the terminal PATH. For public downloads see [GitHub Releases](https://github.com/Pallob-Gain/SilicTS/releases).

## Select a chip, board or port

Open a trusted local **application folder** containing `silicts.json`. In a parent folder or multi-root workspace, focus a source file in the app. The closest saved manifest determines which app owns the buttons. A broken manifest or a non-app project hides them. Saving a corrected app manifest restores them.

For a hardware board, the buttons after the port are **Build**, **Upload**, **Simulate** and **Monitor**. Open **Build Flags** with the arrow beside **Build** or run **SilicTS: Configure Build Flags**. Desktop projects show **Build Flags** and **Simulate** next to the target selectors.

Choose **Assets → Embedded** to include images, fonts and public resources in the application package. Choose **Assets → External** to build separate files for those resources. The simulator loads them alongside the package. For hardware, the firmware builder packs the resources into `assets.bin`. Rebuild after changing the setting.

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

Managed apps have generated SDK paths and a local JSON schema. Run `silicts restore` to refresh them after moving an installation. The VSIX uses those declarations for completions and the CLI for project checks.

To link the checkout plugin for the development extension, run `npm install --prefix tools/vscode-extension --offline --ignore-scripts --no-audit --no-fund --package-lock=false` after `npm ci`. This step is optional for the project commands.

Development checkouts also include the [numeric diagnostics plugin](../tools/typescript-plugin/index.cjs). In the checkout, choose **TypeScript: Select TypeScript Version** and **Use Workspace Version**. The TypeScript service needs Node 22.12 or newer for synchronous ESM loading. Try `function check(a: u8[]) { const values: i32[] = a; }`. Diagnostic 98019 indicates that the plugin is active. The nearest `silicts.json` supplies the declared entries. Hover over a numeric variable to see its inferred machine type. The plugin imports the checkout's compiler, so the standalone VSIX omits it.

## Verify locally

Run `npm run test:editor` for project, command, port, installation and build settings checks. On Windows, this [extension-host test](../tests/editor-smoke.cjs) also loads the real extension and checks command registration in a fresh VS Code profile.

```powershell
$test = Join-Path $PWD ("out/vscode-test-" + [guid]::NewGuid())
code --user-data-dir "$test/user" --extensions-dir "$test/extensions" --extensionDevelopmentPath "$PWD/tools/vscode-extension" --extensionTestsPath "$PWD/tests/editor-smoke.cjs" --wait
```

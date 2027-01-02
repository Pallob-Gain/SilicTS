<!-- SilicTS portable preview. -->

# Run a SilicTS project on Windows x64

The installed Windows tools include the SilicTS compiler, SDK, a private Node.js runtime and the GTK simulator. You can try a TSX app without installing development tools or connecting a board. Keep the unpacked folder together. For a physical board, [install the optional ESP32-S3 core](#build-and-flash-a-device).

The [SilicTS MIT license](../LICENSE) is included in `engine/LICENSE`. See `notices/` for bundled dependencies. Run `silicts-init.exe --license` to read the installer license without installing. New projects include `LICENSE-SilicTS.txt` for the starter code. Choose your own application license separately. A firmware build copies the SilicTS notice into `licenses/SilicTS-LICENSE` beside the build outputs.

## Download the portable ZIP from GitHub Releases

For a regular installation, follow the [PowerShell quick start](../readme.md#install-silicts-from-github-releases). It installs to `%LOCALAPPDATA%\Programs\SilicTS\releases\0.1.2` and adds the version’s `bin` folder to your user PATH. Open a new terminal after setup.

For a portable copy, run the following in PowerShell. Choose a **new** folder for `$install`. The installer downloads the exact [0.1.2 ZIP](https://github.com/Pallob-Gain/SilicTS/releases/tag/v0.1.2) and the [GTK 4 kit](https://github.com/wingtk/gvsbuild/releases/tag/2024.12.0), then verifies both downloads and installs only the required files. Extracting the release ZIP alone leaves out the GTK runtime. Both installation modes need the [Visual C++ x64 runtime](https://aka.ms/vc14/vc_redist.x64.exe).

```powershell
$install = Join-Path $HOME 'SilicTS-0.1.2'
& {
    $ErrorActionPreference = 'Stop'
    $url = 'https://github.com/Pallob-Gain/SilicTS/releases/download/v0.1.2/silicts-init.exe'
    $setup = Join-Path $env:TEMP "silicts-init-$(New-Guid).exe"
    $expected = 'a77e029b20827e48bf74e5b35d49556797b9d5862cc1f84c3a7432e4ea7e96e7'
    try {
        Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $setup
        if ((Get-FileHash -LiteralPath $setup -Algorithm SHA256).Hash -ne $expected) {
            throw 'Unexpected SilicTS installer checksum.'
        }
        & $setup --portable $install
        if ($LASTEXITCODE -ne 0) { throw 'SilicTS installation failed.' }
    } finally {
        if (Test-Path -LiteralPath $setup) { Remove-Item -LiteralPath $setup }
    }
}
```

After setup, run `Set-Location -LiteralPath $install` and [try Touch Counter](#try-touch-counter). Portable setup leaves your user PATH unchanged. Keep the installed folder together when moving it. A second install never overwrites an existing destination.

### Verify the installer with GitHub CLI

The release has a detached Sigstore build attestation. Windows may show an unknown publisher because the executable has no Authenticode signature. To check the workflow, branch and exact commit yourself, use a recent [GitHub CLI](https://cli.github.com/manual/gh_attestation_verify) in an empty folder.

```powershell
gh release download v0.1.2 --repo Pallob-Gain/SilicTS --pattern silicts-init.exe
if ($LASTEXITCODE -ne 0) { throw 'Download failed.' }
gh attestation verify .\silicts-init.exe --repo Pallob-Gain/SilicTS --signer-workflow Pallob-Gain/SilicTS/.github/workflows/windows-release.yml --source-ref refs/heads/main --source-digest 98547b3142ccb2e6b8c9f5778802e6cdb8895e17 --deny-self-hosted-runners
if ($LASTEXITCODE -ne 0) { throw 'Installer provenance verification failed.' }
```

Only after verification succeeds, use `.\silicts-init.exe --dry-run` to inspect the installer or `.\silicts-init.exe` to install. The installer contains the release manifest and checks each download before installation. Maintainers can [verify the complete set of assets](plans/managed/github-delivery.md#verify-a-windows-candidate-with-sigstore).

## Manage terminal installations

These commands are available from **0.1.1**. If you use 0.1.0, run the [0.1.2 installer](../readme.md#install-silicts-from-github-releases) once, open a new terminal and check `silicts --version`. The older engine stays available for locked projects. Use the default Windows installation location for version switching. Locally built and portable copies can inspect releases without taking over your terminal.

```powershell
silicts self list
silicts update --check
silicts update --yes
silicts --version
silicts doctor --offline
```

`update` without `--yes` previews the download, destination and release notes. With `--yes`, SilicTS reuses a verified copy or installs the latest stable release alongside the current one. It checks the installed inventory and runs the new CLI's version and doctor checks before changing the default. It keeps the launcher on your PATH. A failed verification leaves the selection unchanged.

For a release newer than the bundled checksums, install [GitHub CLI](https://cli.github.com/) in `%ProgramFiles%\GitHub CLI`. SilicTS checks that the [GitHub attestation](#verify-the-installer-with-github-cli) covers the metadata, ZIP and installer from the same Windows release workflow on `main`. The terminal and extension share verified release files. Their default selections are independent. Use `--offline` to limit operations to locally available versions.

| Task | Command |
| --- | --- |
| Install a specific version without selecting it | `silicts self install <version> --yes` |
| Choose an installed release | `silicts self use <version>` |
| Return to the previous selection | `silicts self rollback` |
| Verify or replace the selected release alongside a damaged copy | `silicts self repair --yes` |
| Restore a missing project engine after reviewing the lock | `silicts restore --locked --yes` |
| Preview removing a single inactive release | `silicts uninstall <version>` |
| Remove that inactive release | `silicts uninstall <version> --yes` |
| Check installed firmware tools without connecting a board | `silicts doctor --device` |

Replace `<version>` with an exact release such as `0.1.0`. Keep the original launcher installed while using it to select other releases. Run `silicts uninstall` for instructions on [removing the launcher with its matching installer](shared-toolchain.md#remove-the-default-windows-release). A damaged launcher that cannot start also requires an external installer. Keep project files outside installation folders.

**Projects keep their own versions.** For example, after a terminal update, `silicts check` in a locked app selects its installed engine by version and inventory digest. If that exact engine is missing, the command stops. Only `restore --yes` can fetch it on the project's behalf. A project cannot name an executable or download location. Keep `silicts.lock.json` under source control.

For device compilers and cached archives, see [Maintain the shared core](shared-toolchain.md#maintain-the-shared-core-from-the-windows-cli). To install libraries, boards and chip profiles, see [Community registry](community-registry.md).

## Build the local preview from source

You can build and install SilicTS directly from the Git repository on **Windows x64**. Skip to [Install from a local ZIP](#start-from-a-local-zip) if you already have the archive.

Install Git, Node.js 22+, Python 3.10+, Rust 1.95+ with Cargo for `x86_64-pc-windows-msvc`, and Visual Studio Build Tools with **Desktop development with C++** and the Windows SDK. Configure the [GTK 4 MSVC kit and pkg-config](../platforms/desktop-rust/README.md#build-and-run) and [LLVM/Clang 20](aot-guide.md#requirements) in the same PowerShell session.

In that PowerShell session, go to the folder where you keep source checkouts. If you already have the repository, start at its root and skip the first two commands.

```powershell
git clone --branch main https://github.com/Pallob-Gain/SilicTS.git
Set-Location -LiteralPath .\SilicTS
npm.cmd ci
npm.cmd run setup:lvgl
cargo fetch --locked --target x86_64-pc-windows-msvc
npm.cmd run build:preview
python -B tools/archive-preview.py
Set-Location -LiteralPath .\out
```

The build creates `out/preview-win32-x64/`. The archive command verifies the files and writes `SilicTS-local-win32-x64-<digest>.zip` alongside it. Continue below to install the ZIP for your Windows account. If you prefer VS Code, choose [Install Local Preview](vscode-guide.md#use-a-local-package) and select the unpacked `out/preview-win32-x64` folder.

## Start from a local ZIP

This option is for a trusted, [locally built preview](#build-the-local-preview-from-source). This development archive includes local runtime files and differs from the public release ZIP. Open PowerShell in the folder containing a single `SilicTS-local-win32-x64-*.zip` and use a fresh destination.

```powershell
$zip = @(Get-ChildItem -File -Path '.\SilicTS-local-win32-x64-*.zip')
if ($zip.Count -ne 1) { throw 'Select one SilicTS preview ZIP.' }
$install = Join-Path $env:LOCALAPPDATA "Programs\SilicTS\$($zip[0].BaseName)"
if (Test-Path -LiteralPath $install) { throw 'This preview folder already exists.' }
Expand-Archive -LiteralPath $zip[0].FullName -DestinationPath $install -ErrorAction Stop
Set-Location -LiteralPath $install
```

The unpacked folder is your local installation. Keep it intact. Follow the next step to check the CLI version and run `silicts doctor` before creating your first app.

## Try Touch Counter

Prefer a graphical workflow? The [VS Code extension](vscode-guide.md) installs the verified Windows release directly. It can also select an existing CLI or install an unpacked preview. Use **SilicTS: Open Toolchain Terminal** to run the selected CLI without editing your PATH.

In PowerShell, start in the unpacked preview folder. These commands affect only this terminal. Choose an empty project directory outside the preview.

```powershell
$env:Path = (Resolve-Path .\bin).Path + [IO.Path]::PathSeparator + $env:Path
Set-Location -LiteralPath $HOME
silicts --version
silicts doctor
silicts new my-counter
Set-Location -LiteralPath .\my-counter
silicts check
silicts sim
```

Click **Tap here** twice, then **Reset**. The count should go from 0 to 2 and back to 0. Close the simulator, change the title in [src/app.tsx](../templates/touch-counter/src/app.tsx) and run `silicts sim` again. To try the built-in ES3C28P board defaults for one run, use `silicts sim --target ES3C28P`. This leaves the project target and lock alone.

List installed boards with `silicts targets`. To change a project permanently, run `silicts target ES3C28P`. This updates the selected board in both project and lock without changing your source. For a console-only app use `silicts new my-console --template hello`. Boards without a default touchscreen use this template automatically.

To start in an existing empty folder, use `silicts init --template touch-counter`. To create a project pinned to a different built-in board, use `silicts new my-board-app --target ES3C28P`.

## Create a project without a display

Run one of these commands from the parent folder where you want the new project. The examples use a board LED, an external LED on GPIO4 and an ADC input on GPIO2.

```powershell
silicts new on-board --target teensy41 --template blink
silicts new external-led --target esp32c3 --template blink --pin 4
silicts new sensor --target ES3C28P --template analog-read --pin 2
silicts new usb-sensor --target teensy41 --template analog-read --pin 14
```

**Blink** toggles the LED every 500 ms. Without `--pin`, it requires a usable, ordinary board LED. On a board with only an addressable RGB LED, select a separate GPIO and connect an external LED with a suitable series resistor. Verify the wiring against your board's pinout before uploading.

**Analog Read** samples the chosen ADC input every 500 ms. Open the serial monitor to see raw counts from 0 to 4095. On Teensy 4.1, select physical GPIO14 for A0 and use the USB serial port. Choose an ADC-capable GPIO and keep the input within the board's specified range. To try the template without a board, use `--target desktop --template analog-read --pin 1` and change the simulated ADC input in the Peripherals panel.

Use the physical GPIO number for `--pin`. SilicTS checks the pin before creating any files. To see the choices in VS Code, run **SilicTS: New Project**, choose a chip and board, then select the starter and pin. From the CLI, `silicts targets --json` includes each board's `starterPins` with available outputs, analog inputs and the board LED when known. The selected pin appears in `src/main.ts`. Recheck it if you switch boards.

## Build and flash a device

The optional ESP32-S3 core provides ESP-IDF, the cross compiler and device tools. The preview includes the matching SilicTS AOT compiler and platform sources. The CLI uses the same firmware generator, optimization defaults, driver selection and verifier as the checkout. There is no additional code on the microcontroller for installation or project management.

On Windows x64, use Python 3.10 or newer, Git and tar for setup. Have Visual Studio Build Tools with **Desktop development with C++** and the Windows SDK available for the host-side build steps. The standalone device path uses its own Node.js and the core's Rust compiler. The simulator works without a chip core.

Run these commands from the Touch Counter project on an ES3C28P. Choose the board that matches your wiring.

```powershell
silicts core list
silicts core install esp32s3
silicts target ES3C28P
silicts build
```

For a board without a display, create a separate project from its parent directory.

```powershell
silicts new hello --template hello --target uvm-esp32s3-reference
silicts build --project hello
```

* `core list` inspects local installations. `core install` checks an existing installation before downloading anything. ESP tools are shared with development checkouts under `%LOCALAPPDATA%\SilicTS`. See [shared tools](shared-toolchain.md) for the cache layout and `SILICTS_HOME`.
* The first build may fetch Cargo dependencies and any required vendor components such as LVGL. Use `--offline` to require local inputs. A verified core alone does not guarantee every optional component is cached.
* `build` checks the selected entry, generates its package, builds firmware and verifies the linked image. It never opens the serial port. The result includes `firmware.bin`, `firmware-merged.bin`, `firmware.elf` and `firmware.json` under `out/fw-…/`. `silicts build --json` reports the exact paths, image hashes and memory estimates. Pass the same `--entry` to build and upload for a multi-entry project.
* The [`build` object](checkout-guide.md#project-build-settings) in `silicts.json` controls firmware flags. The default console is UART. Set `"build": { "console": "usb" }` before building for native USB console output. Serial port selection does not change the firmware configuration.

Replace `COM46` with the connected port. The dry run checks the selected project and existing firmware without opening a port. The second command replaces the firmware on the device.

```powershell
silicts upload --port COM46 --dry-run
silicts upload --port COM46
silicts monitor --port COM46
```

Upload checks the current package hash, target and flash files. Rebuild after changing the program, native bindings, board, engine or build settings. The uploader and serial monitor share a port lock. Close other serial tools and press Ctrl+C to stop monitoring before uploading again. Monitoring defaults to 115200 baud. Use `--baud` to override it. For a timed JSON capture, run `silicts monitor --port COM46 --duration-ms 5000 --json`. The capture is limited to 1 MiB.

## Try an existing example

The [example projects](../examples/README.md) have the same structure as a new app. Export one from the repository and run `silicts restore --offline` inside it. Public resources in the app's `public/` folder are bundled automatically. The preview includes the built-in WebSocket client library. For a C++ or Arduino example, [prepare its bindings](../examples/README.md#check-a-copied-native-app) before running `silicts check`.

## Add a native library

Use `silicts bind` for a local C/C++ header or `silicts add arduino` for an Arduino library. Both install into the selected app by default. To share one version across apps, install it once with `--global` (`-g`). Then select it in each app. For example, in a fresh copy of [TFT_eSPI](../examples/tft-espi/) run the following commands.

```powershell
silicts restore --offline
silicts add arduino TFT_eSPI --global --version 2.5.43
silicts library list -g
silicts library use tft-espi --version 2.5.43
silicts library list
silicts check
```

Arduino extraction needs Python 3. The first install downloads the index and archives unless already cached. Pass `--offline` to use only cached downloads. TFT_eSPI requires a physical device for drawing. C/C++ header discovery and host builds need LLVM Clang 20 and suitable system headers and build tools. See [native library setup, sharing and removal](native-libraries-guide.md#manage-libraries-in-a-standalone-app).

## Open the project in an editor

Open the application folder. VS Code needs the preview's `bin` directory on its own PATH for the generated tasks. Launch it from the configured terminal or make that directory available before starting the editor. Use **Terminal → Run Task → SilicTS: check** or **SilicTS: sim**. Hover over `createDisplay` in `src/main.ts` for the SDK declaration and documentation. The TypeScript language service uses the generated SDK paths. Run `silicts check` for SilicTS-specific checks.

```text
my-counter/
  silicts.json          project name, target, entry files and build options
  silicts.lock.json     exact engine, target and native library identities
  tsconfig.json         shared TypeScript settings
  .vscode/tasks.json    editor commands using the same CLI as the terminal
  src/main.ts           board setup and entry point
  src/app.tsx           interface and state
  assets/               project-owned files
  .silicts/             generated editor paths, schema and local bindings, ignored
  out/                  verified packages and simulator state, ignored
```

Commit the two SilicTS files, source, assets, shared settings and `.gitignore`. The generated folders contain machine-specific paths or build results. A teammate with the same unpacked preview runs `silicts restore --locked --offline` to recreate editor files and missing bindings from local inputs. Install any pinned global libraries on that machine first. Run it again after moving the preview. Existing shared settings and tasks are preserved.

## Select and verify an app

- Commands use the nearest `silicts.json`. From a workspace, pass `--project <folder>` or `--project <path-to-silicts.json>`. An app with multiple entries defaults to the one declared `src/main.ts` or `src/main.tsx`. Use `--entry` to select another declared file. The entry must be listed in the manifest.
- `silicts doctor` checks the inventory and the current project, when present. From a workspace it lists declared members. It never installs components. A digest checks local consistency. Release signing is separate.
- `silicts restore` can create the first lock for an existing v1 app. `--locked` requires that the lock already matches. A different target in the manifest or a different preview build requires an explicit decision. To change the pin, keep a backup of the old lock outside the app, remove the working copy, run `silicts restore` and review the new lock. For a missing release on a managed installation, see [terminal version management](#manage-terminal-installations). Restore can fetch Arduino sources unless you pass `--offline`.
- `silicts check` compiles the selected entry and verifies the resulting package. `sim` recompiles before launching. A failed check leaves any previous successful build in place. Fix the reported source location and retry.
- `silicts sim --headless --click 4 --json` reports the initial and updated states of Touch Counter. `silicts sim --smoke` opens a GTK window, tests a button and reset, then closes it. Use plain `sim` for interactive work.
- `--json` returns a single versioned result with a request ID, status, diagnostics and any generated artifacts. Source ranges use zero-based UTF-16 positions. Process exit zero means success. The Windows launcher supervises owned processes so closing it also closes the simulator.

## Develop the toolchain alongside a project

Use a trusted checkout and a configured [development environment](shared-toolchain.md). The source option runs code from that checkout. It uses live compiler and SDK files and builds the matching desktop hosts locally with Cargo in locked, offline mode. Source and preview output directories are separate. A source comparison leaves the project's release lock unchanged.

```powershell
silicts --from-source 'E:\Work\SilicTS' doctor
silicts --from-source 'E:\Work\SilicTS' check
silicts --from-source 'E:\Work\SilicTS' sim
silicts --from-source 'E:\Work\SilicTS' build --offline
```

To try a prebuilt GUI with a development checkout that supports the option, run `silicts --from-source 'E:\Work\SilicTS' sim --simulator 'E:\Work\SilicTS\target\release\uvm-simulator.exe'`. Supply an absolute executable path. This still builds and runs the matching verifier and prepares native imports. The option works with `--smoke` and requires GUI mode. See [VS Code development settings](vscode-guide.md#choose-a-development-simulator-or-checkout) to save these choices.

To compare two verified AOT builds from the checkout, run `node tools/compare-device-builds.mjs <source-directory> <preview-directory>`. Pass the directories containing `firmware.json`. The tool compares application objects without debug information, package bytes, assets, device configuration and static RAM. It prints the SHA-256 hashes and size difference, and fails if either `firmware.bin` or `firmware-merged.bin` differs.

For a reproducible comparison, keep the SilicTS revision, chip core, toolchain, project sources, dependencies, assets and flags identical. Use the same `SOURCE_DATE_EPOCH` (the default is zero). A custom native library can still embed its own paths or timestamps. See the [Touch Counter comparison](plans/changes.md#reproducible-device-builds).

### Check a local build

After [building from source](#build-the-local-preview-from-source), run these optional contributor checks from the repository root.

```powershell
npm.cmd run test:preview
npm.cmd run test:device
npm.cmd run test:managed-libraries
node tools/test-example-projects.mjs --native-only
node tools/test-example-projects.mjs --simulate-callback
```

The example checks need the [native tools and local inputs](../examples/README.md#develop-in-the-checkout). The callback check runs trusted C++ code on this PC. See [release candidate verification](plans/managed/github-delivery.md#verify-a-local-release-candidate) for offline ZIP checks.

The build writes `out/preview-win32-x64/`. It checks the launcher before replacing an earlier generated preview and refuses to overwrite modified or additional files. Keep applications elsewhere. For custom kit locations pass `-- --gtk <prefix> --crt <x64-CRT-directory>` to the build script.

The integration test opens short-lived GTK windows. It runs portable commands with a restricted PATH, moves the bundle, checks that installation files stay unchanged, and separately compares the checkout using the developer environment. An isolated VS Code session on the development PC verified hover, task discovery and a successful check. A clean PC remains a separate release check.

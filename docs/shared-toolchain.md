<!-- SilicTS shared development tools. Project license not selected. -->

# Shared ESP32-S3 tools for source development

A checkout runs its own compiler, SDK, drivers, simulator and firmware sources. On Windows x64 it can use the same per-user ESP tools as another checkout with the same pins. Edits in either tree take effect on the next local build. The current commands still require a source checkout and the [development prerequisites](../CONTRIBUTING.md#set-up-a-checkout).

## Check the active selection

Run these commands from the repository root in PowerShell.

```powershell
node tools/setup-esp.mjs
npm.cmd run toolchain -- inventory
```

The first command lists resolved paths, including the selected GCC and Python. The read-only inventory also works before setup. It reports the selected layout, local pins and changes, verified archive sizes, destination, free space and override names. It reads the local Git repositories and archives without fetching or selecting a new installation.

On Windows, a new checkout starts in managed mode. A previous checkout with a local ESP-IDF or LVGL installation keeps using its local tools until activation, unless you select a mode explicitly. The saved selection applies to matching checkouts for this user. There is no system PATH edit.

```text
%LOCALAPPDATA%\SilicTS\
  config\<key>.json                   selected version
  data\packages\<key>\                ESP-IDF, Espressif Rust, Clang, optional Arduino
  data\environments\<key>\            IDF tools, Python and Cargo dependencies
  data\vendor\<key>\                  LVGL, USB and codec inputs
  cache\downloads\<key>\              reusable compiler archives
  cache\build\<key>\<checkout>\       Cargo target, temporary files and build lock
```

The key identifies the host, layout and pinned ESP tool versions. Each checkout keeps its host Rust binaries in its own `target/` and application outputs in `out/`. Changing compilers parks the previous CMake tree under that output folder so the bootloader and application pick up the correct tools. Switching back can reuse an identified tree. An older unmarked `build/` is preserved as `.build-legacy`.

For a portable location or CI, set `$env:SILICTS_HOME = 'E:\SilicTS-Home'` **before** setup. Use an absolute path outside the checkout. It supplies `data`, `config` and `cache` and selects managed mode. Pick a short local path and keep it stable because Python environments contain absolute paths. An explicit `SILICTS_TOOLCHAIN` mode takes precedence. Individual `UVM_ESP_*` paths still work when explicitly supplied. Clear them and `UVM_LVGL_SOURCE` when importing or verifying the shared installation.

## Maintain the shared core from the Windows CLI

The [portable CLI](portable-preview.md#build-and-flash-a-device) and managed checkouts share these tools. From the installed Windows CLI, run the following commands to inspect them. You can run them outside a project.

```powershell
silicts doctor --device
silicts core update esp32s3
silicts core remove esp32s3
silicts cache clean
```

Use `silicts core list` for a quick inventory that runs no downloaded tools. `doctor --device` also checks executable versions, the GCC target, Python dependencies, ESP-IDF and ROM symbols. If the core is missing, it lists missing components and looks for Python, Git and tar. Add `--json` to see the resolved setup paths. The check neither installs tools nor connects to a board. A successful check still leaves host C++ build prerequisites, application-specific downloads and the actual device to verify.

The other three commands show a plan by default. Review the location before repeating one with `--yes`. Applying removal or cleanup requires Python for the shared setup lock.

- `silicts core update esp32s3 --yes` installs the exact tool versions required by this engine or verifies them if present. `--offline` requires an existing installation. Moving to an engine with different pins uses a separate version directory and keeps the previous tools.
- `silicts core remove esp32s3 --yes` removes the Rust and Clang compiler directories for this pin. Device builds in **every checkout using this pin** will need the core installed again. Stop builds in all checkouts before removal. The CLI checks for active managed builds, uploads, setup and Cargo locks. A separate source build outside its Cargo step can be invisible to these checks. Removal leaves the ESP-IDF checkout, Python and Cargo environments, vendor files, downloads and project outputs intact. Run `silicts core install esp32s3` to restore the compilers.
- `silicts cache clean --yes` deletes only Rust and Clang archives in this pin's downloads directory that match the expected names and SHA-256 digests. It keeps installed tools, other downloads and build caches. A future installation may need to download those archives again.

A fresh CLI installation records a digest of both compiler directories in `data/packages/<key>/.silicts-compilers.json`. Removal refuses compiler trees with missing or mismatched receipts, modified contents or links. It also preserves imported tools and any version explicitly activated by a development checkout. A previous installation without a receipt remains usable. Verification alone never takes ownership of existing files.

## Remove the default Windows release

Close the CLI and simulator. From outside the installation, use the [verified installer](portable-preview.md#verify-the-installer-with-github-cli) for that exact release. The installer works offline and lists the verified location and size before removal.

```powershell
.\silicts-init.exe --uninstall
.\silicts-init.exe --uninstall --yes
```

Only the second command removes files. It targets `%LOCALAPPDATA%\Programs\SilicTS\releases\<version>` and removes that version's `bin` entry from the user PATH. Add `--no-modify-path` to preserve PATH. Reopen the terminal after a PATH change.

Removal stops if the installer detects missing, altered, linked or unexpected files. Keep any added files and review the reported path before retrying. Other releases, projects, shared chip tools and caches stay in place. This command excludes custom portable directories.

## New development machine

```powershell
npm.cmd install
npm.cmd run setup:lvgl
npm.cmd run setup:firmware
npm.cmd run build:display:package
node tools/silicts.mjs firmware out/display.uvm -o out/display-device --console usb --setup
```

GUI projects need LVGL before compiling their default fonts. For Arduino bindings, pass `--arduino` to `node tools/setup-esp.mjs --install`. The first firmware build with `--setup` permits downloads for Cargo and the selected optional dependencies. The next build can run offline. For a direct Cargo build of the desktop simulator, supply `UVM_LVGL_SOURCE` pointing to the selected `vendorRoot\vendor\lvgl`. The SilicTS CLI and npm simulator and workspace test scripts set it for you.

## Import a trusted existing checkout without downloads

Use the matching Windows base Python (3.11 or newer with `tomllib`), Git and tar. `UVM_PYTHON` can select a specific base Python. Keep enough space for the original and the new copy, plus temporary extraction and build files.

```powershell
npm.cmd run toolchain -- inventory
npm.cmd run toolchain -- import
npm.cmd run toolchain -- verify
```

Import checks Git commits and nested submodules, rejects modified source trees, verifies tool and vendor archives and recreates Python at its final path. It checks installed Python package files against their local records. Those records assume a trusted local installation. Cargo imports the public index entries and checksum-verified archives needed by the platform and Rust standard-library locks. No global Git trust setting, Cargo credentials, local build tree or existing Python launcher is copied. An absent optional component can be installed later with `--setup`. Import leaves a previous checkout selection unchanged.

`verify` probes the managed executables, ESP-IDF Python dependencies and ROM files. A real build also checks application-specific dependencies. Compare both layouts in separate outputs before activating. For example, from a checkout with local tools, use two temporary PowerShell sessions. In the first session set `$env:SILICTS_TOOLCHAIN = 'checkout'` and in the second set `$env:SILICTS_TOOLCHAIN = 'managed'`. Run the following commands in each.

```powershell
$mode = $env:SILICTS_TOOLCHAIN
$env:CARGO_NET_OFFLINE = 'true'
node tools/silicts.mjs build examples/buffer/src/main.ts --target uvm-esp32s3-reference -o out/$mode-buffer.uvm
node tools/silicts.mjs build examples/display/src/main.ts --target ES3C28P -o out/$mode-display.uvm
node tools/silicts.mjs firmware out/$mode-buffer.uvm -o out/$mode-buffer --console usb
node tools/silicts.mjs firmware out/$mode-display.uvm -o out/$mode-display --console usb
node tools/verify-firmware.mjs out/$mode-buffer out/$mode-display
```

Compare `packageSha256`, `driverPackages`, `features` and `sizeReport` in each `firmware.json`. The native application object should match. ESP-IDF embeds the build time, version and ELF digest in the final image, so its file hash can change.

In a fresh terminal, save the selection with `npm.cmd run toolchain -- activate`. To roll back for a session, use `$env:SILICTS_TOOLCHAIN = 'checkout'`. Close that terminal to return to the saved selection. Retain the original cache while you still need this option. Import and activation never flash a device.

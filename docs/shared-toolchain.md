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

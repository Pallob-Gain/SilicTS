<!-- SilicTS product planning. Project license not selected. -->

# Installing and distributing SilicTS

[Product plan](README.md) · [Project and CLI contract](projects.md)

**Proposal.** Ship one native Rust manager per supported host. The standalone installer owns the executable. An optional npm launcher and VS Code can locate it or offer to install the same verified distribution. Each invocation reports its actual manager path, engine version, project root and target through `silicts doctor`. If installations conflict, show the paths and a remedy.

The [GitHub delivery plan](github-delivery.md) covers CI, release assets and contributor packages. Offer prebuilt releases by default. Building SilicTS itself is an opt-in fallback with separate prerequisites and trust checks.

## Where files live

Keep installation files read-only during ordinary use. Resolve platform folders through host APIs. The following locations are proposed defaults.

| Host | Launcher | Installed components and settings | Disposable downloads and temporary builds |
| --- | --- | --- | --- |
| [Windows](https://learn.microsoft.com/en-us/windows/win32/shell/knownfolderid) | Per-user Programs folder under `SilicTS\bin` | `%LOCALAPPDATA%\SilicTS\data` and `config` | `%LOCALAPPDATA%\SilicTS\cache` |
| [Linux](https://specifications.freedesktop.org/basedir/latest/) | `~/.local/bin/silicts` | `$XDG_DATA_HOME/silicts` and `$XDG_CONFIG_HOME/silicts` | `$XDG_CACHE_HOME/silicts` |
| [macOS](https://developer.apple.com/library/archive/documentation/FileManagement/Conceptual/FileSystemProgrammingGuide/FileSystemOverview/FileSystemOverview.html) | Per-user CLI link or explicit path | `~/Library/Application Support/SilicTS` | `~/Library/Caches/SilicTS` |

Honor XDG defaults when variables are absent. For portable or CI use, an absolute `SILICTS_HOME` supplies explicit `data`, `config` and `cache` subdirectories. Never derive executable locations from an untrusted workspace. A read-only portable distribution can use a separate writable home.

- **Install once per version.** Keep immutable components under `data/packages/<key>/`. An installed index maps publisher, kind, name, version, host and digest to a short, collision-checked directory key. Use `any` for host-independent content. Resolve paths from manifest entries rather than filenames guessed by callers. Resolve the Windows per-user Programs directory separately from the user data directory.
- **Separate mutable data.** Keep settings, accepted registries and channel preference in configuration. Keep local port selection and machine-specific paths out of version control. Isolate build caches by toolchain, host, target and relevant feature inputs. Never modify installed source trees to configure a project.
- **Keep user work.** Cleaning the cache leaves installed versions usable. Show scope and bytes before removing packages. Protect active builds and versions referenced by known projects. Uninstall never removes project sources or an unrelated Node, Rust or ESP installation.

### Windows example

```text
%LOCALAPPDATA%\Programs\SilicTS\
  bin\silicts.exe                standalone launcher

%LOCALAPPDATA%\SilicTS\
  config\                        preferences, channel and trusted registries
  data\
    libraries/<id>/<version>/     explicitly installed shared native libraries
    installed.json               installed versions and local paths
    packages\<key>\              one immutable tool, core or engine per key
    environments\<key>\          local environments tied to an exact tool set
  cache\
    downloads\                   reusable verified archives
    build\<workspace-key>\       disposable incremental build state
    temp\                        isolated temporary work
```

For a computer with more space on E:, choosing `SILICTS_HOME=E:\SilicTS-Home` places the three working directories there. The launcher can stay in the per-user Programs folder. An explicit process environment setting takes precedence over the saved user location. Never point the home at a Git checkout. The [development plan](development.md#share-the-tools-keep-builds-separate) covers importing the existing ESP setup.

## What a release contains

| Component | Scope | Download point |
| --- | --- | --- |
| Manager | CLI, project selection, install/restore, device coordination, progress and cancellation | Standalone installation |
| Engine | Private compatible Node runtime, pinned JS dependencies, compiler, SDK, declaration files, docs index, templates, basic board metadata and headless verifier/runtime | Base install or matching release restore |
| GUI simulator | Prebuilt simulator, matching runtime libraries, GTK dependencies and required assets | Touchscreen preview bundle or first GUI use |
| Firmware tools | Matching host AOT generator and shared cross-build support | First native build |
| Chip core | Target definitions, runtime and platform sources, compiler tools, linker, build dependencies, uploader and monitor support | First build for that chip |
| Board and drivers | Hardware facts, pin mapping, memory, requirements and driver packages compatible with the core | Board selection and restore |
| Libraries and optional features | TypeScript sources, native binding recipes, native sources and optional vendor dependencies | When selected or required by a verified build |

Keep small board descriptions available for simulation without downloading the chip toolchain. A managed project compiled for ES3C28P can run in the simulator before installing ESP-IDF. Desktop-native compilation and host C/C++ bindings may need additional host tools. Exclude them from the baseline demo.

### Package and version contract

Model releases as immutable manifests with a schema version, publisher, name, kind, exact version, compatibility constraints, dependencies and host variants. For each artifact record its source, archive size, unpacked size, SHA-256, relative entry points and license/notice inventory. Pin the manifest identity and per-host variants. Validate the host tuple separately from the MCU architecture.

The selected engine declares its package format and native ABI. The current baseline uses [UVM40](../../spec/package-v40.md) and [typed AOT ABI 10](../../../tools/aot-lowering.mjs). Generate these fields from build constants. A matching version label alone cannot establish compatibility. Keep the existing verifier and layout checks. On a mismatch, identify the missing compatible tool or request a rebuild from source.

Use a stable launcher with side-by-side engines, informed by [rustup project overrides](https://rust-lang.github.io/rustup/overrides.html). Prefer locked versions for existing projects. Resolve an explicit choice or a channel default only during creation or an intentional update. A manager upgrade must leave pinned projects on their existing engines. Support stable and preview channels separately.

## Install, update and recover

1. Resolve metadata and show the host, dependencies, expected download, required free space and missing system prerequisites. Ask before installing new executable components. Provide an explicit noninteractive restore for CI.
2. For public distribution, use an established signed update framework with trusted roots, expiry and rollback protection. Evaluate a maintained client against [The Update Framework](https://theupdateframework.io/docs/overview/). Verify archive digests against authenticated metadata. Keep unsigned local development packages distinct from official ones.
3. Lock each installation, stage beside the final destination, validate archive bounds and paths, verify contents and run a version handshake. Publish atomically. A failed or interrupted operation leaves the prior release and project lock intact.
4. Record exact selections only after successful resolution. Show update diffs and retain the prior project lock for rollback. Activate manager updates after the old process exits, especially on Windows. Avoid changing files used by a running IDE or build.
5. Offline mode uses previously verified installed content or an explicit verified export. Never contact a registry in offline mode. Report missing components with a single restore command. An offline export includes notices and is limited to redistributable artifacts.

### Two packaging experiments before a public installer

**Simulator.** [The CLI](../../../tools/silicts.mjs) currently invokes Cargo unless both the runtime and simulator paths are supplied. It inspects packages with the runtime even for GUI launches. Redirect [native metadata writes](../../../tools/native-host.mjs) away from installation-relative caches. Test a read-only install, a non-admin account, paths with spaces and Unicode, no checkout on disk and no developer tools on PATH. Test external assets after moving the project.

**ESP32-S3.** Audit [setup](../../../tools/setup-esp.mjs), [firmware generation](../../../tools/firmware.mjs) and [upload](../../../tools/upload-firmware.mjs) on a clean Windows host. Inventory ESP-IDF, Espressif Rust and its sources, Cargo dependencies, Xtensa tools, Clang, CMake, Ninja, Python and the uploader. Determine whether host build scripts still require MSVC. Check optional LVGL, Arduino, USB and media inputs separately. Publish verified prerequisites, download sizes and licenses before claiming one-click device builds. Preserve compile-time feature pruning, native driver selection and the existing firmware verifier.

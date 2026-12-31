<!-- SilicTS portable preview. Project license not selected. -->

# Run a SilicTS project on Windows x64

The local preview runs a TSX touchscreen application on your computer. It includes the compiler, SDK, a private Node.js runtime and the GTK simulator. You can use the unpacked folder without installing development tools or connecting a board. Keep the whole folder together. The standalone device build and upload commands come in a later stage.

This is an unsigned development preview. Keep it local while the project license, third-party notices and distribution review are open.

## Try Touch Counter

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

To start in an existing empty folder, use `silicts init --template touch-counter`. To create a project pinned to a different built-in board, use `silicts new my-board-app --target ES3C28P`.

## Try an existing example

The [example projects](../examples/README.md) have the same structure as a new app. Export one from the repository and run `silicts restore --offline` inside it. Public resources in the app's `public/` folder are bundled automatically. The preview includes the built-in WebSocket client library. Custom C++ examples still need native bindings generated with the source tools.

## Open the project in an editor

Open the application folder. VS Code needs the preview's `bin` directory on its own PATH for the generated tasks. Launch it from the configured terminal or make that directory available before starting the editor. Use **Terminal → Run Task → SilicTS: check** or **SilicTS: sim**. Hover over `createDisplay` in `src/main.ts` for the SDK declaration and documentation. The TypeScript language service uses the generated SDK paths. Run `silicts check` for SilicTS-specific checks.

```text
my-counter/
  silicts.json          project name, target, entry files and build options
  silicts.lock.json     exact local engine identity and selected board
  tsconfig.json         shared TypeScript settings
  .vscode/tasks.json    editor commands using the same CLI as the terminal
  src/main.ts           board setup and entry point
  src/app.tsx           interface and state
  assets/               project-owned files
  .silicts/             generated editor paths and local schema, ignored
  out/                  verified packages and simulator state, ignored
```

Commit the two SilicTS files, source, assets, shared settings and `.gitignore`. The generated folders contain machine-specific paths or build results. A teammate with the same unpacked preview runs `silicts restore --locked --offline` to recreate the missing editor files. Run it again after moving the preview. Existing shared settings and tasks are preserved.

## Select and verify an app

- Commands use the nearest `silicts.json`. From a workspace, pass `--project <folder>` or `--project <path-to-silicts.json>`. An app with multiple entries defaults to the one declared `src/main.ts` or `src/main.tsx`. Use `--entry` to select another declared file. The entry must be listed in the manifest.
- `silicts doctor` checks the inventory and the current project, when present. From a workspace it lists declared members. It never installs components. A digest checks local consistency. Release signing is separate.
- `silicts restore` can create the first lock for an existing v1 app. `--locked` requires that the lock already matches. A different target in the manifest or a different preview build requires an explicit decision. To change the pin, keep a backup of the old lock outside the app, remove the working copy, run `silicts restore` and review the new lock. Local previews do not fetch other releases or external libraries.
- `silicts check` compiles the selected entry and verifies the resulting package. `sim` recompiles before launching. A failed check leaves any previous successful build in place. Fix the reported source location and retry.
- `silicts sim --headless --click 4 --json` reports the initial and updated states of Touch Counter. `silicts sim --smoke` opens a GTK window, tests a button and reset, then closes it. Use plain `sim` for interactive work.
- `--json` returns a single versioned result with a request ID, status, diagnostics and any generated artifacts. Source ranges use zero-based UTF-16 positions. Process exit zero means success. The Windows launcher supervises owned processes so closing it also closes the simulator.

## Develop the toolchain alongside a project

Use a trusted checkout and a configured [development environment](shared-toolchain.md). The source option runs code from that checkout. It uses live compiler and SDK files and builds the matching desktop hosts locally with Cargo in locked, offline mode. Source and preview output directories are separate. A source comparison leaves the project's release lock unchanged.

```powershell
silicts --from-source 'E:\Work\SilicTS' doctor
silicts --from-source 'E:\Work\SilicTS' check
silicts --from-source 'E:\Work\SilicTS' sim
```

### Build the local preview from source

On a configured Windows x64 MSVC development machine, install the checkout dependencies and prepare the pinned LVGL sources and native simulator first. Packaging uses the local GTK MSVC kit, Visual C++ redistributable directory cached Cargo metadata and LLVM Clang 20 for the desktop SDK library. See [desktop setup](../platforms/desktop-rust/README.md).

```powershell
npm run build:preview
npm run test:preview
```

The build writes `out/preview-win32-x64/`. It checks the launcher before replacing an earlier generated preview and refuses to overwrite modified or additional files. Keep applications elsewhere. For custom kit locations pass `-- --gtk <prefix> --crt <x64-CRT-directory>` to the build script.

The integration test opens short-lived GTK windows. It runs portable commands with a restricted PATH, moves the bundle, checks that installation files stay unchanged, and separately compares the checkout using the developer environment. An isolated VS Code session on the development PC verified hover, task discovery and a successful check. A clean PC remains a separate release check.

<!-- SilicTS product planning. Project license not selected. -->

# Developing and testing SilicTS on the same computer

[Product plan](README.md) · [Project and CLI contract](projects.md)

**Requirement for the first preview.** A maintainer must be able to edit the compiler, SDK, simulator, firmware or extension and test those edits immediately. A normal project open beside that checkout must keep its installed release. Nothing should require uninstalling a release, publishing a work in progress, changing the global PATH or switching the whole machine into development mode.

## Three ways to run the same application

| Mode | How the developer selects it | What runs |
| --- | --- | --- |
| Installed | Plain `silicts` in a user project | The manager and verified release selected by the project's lock |
| Source | Today's checkout commands, or an explicit `--from-source <checkout>` for an external application | The selected working tree, including uncommitted edits on disk, plus matching local native tools |
| Packaged preview | Invoke the staged executable by path with an isolated home | Only files included in the proposed release, with no checkout or system developer-tool fallback |

Keep existing development commands operational from the repository root throughout the migration. For example, in Windows PowerShell, with the current developer prerequisites installed, these commands remain available.

```powershell
npm.cmd run sim:display
npm.cmd run build:display
```

The first command builds a package and opens the GUI simulator. The second builds firmware without flashing. Preserve direct use of [the current CLI](../../../tools/silicts.mjs), focused tests, the native debugger and board validation tools. Developing SilicTS itself can continue to require Node, Cargo and native build tools.

### Compare a checkout with a preview

Open the same external project in two terminals. Put the [local preview](../../portable-preview.md) on the terminal PATH. The following commands use separate output folders.

```powershell
silicts doctor
silicts sim
silicts --from-source "E:\Work\SilicTS" doctor
silicts --from-source "E:\Work\SilicTS" sim
```

The project stays locked to its release. The explicit override replaces the engine for that invocation only. Show **SOURCE** with the checkout path, revision and local changes. Keep the selected application, board and build options visible. Use a local compatibility check and an isolated resolution for any changed source packages. Never rewrite the release lock during a comparison.

For the packaged preview, build a local distribution into an ignored staging directory, copy it to a separate folder with spaces, then run its own executable from the application directory with a process-local home. The example restores the caller's environment on exit.

```powershell
$previousHome = $env:SILICTS_HOME
try {
    $env:SILICTS_HOME = "E:\Test Labs\SilicTS preview home"
    & "E:\Test Labs\SilicTS preview\bin\silicts.exe" doctor
    & "E:\Test Labs\SilicTS preview\bin\silicts.exe" sim
} finally {
    $env:SILICTS_HOME = $previousHome
}
```

Run `npm run test:preview` for the packaged workflow and a source comparison. A preview must never repair a missing bundled program by finding a developer installation. Test once on the development computer and separately on a fresh OS image before release.

## Share the tools, keep builds separate

The default development setup should use the same installed **external tools** as a user project. A working tree still supplies the SilicTS sources it is testing. Nothing in the user's release package depends on the development tree.

| Input | Installed project | SilicTS developer checkout |
| --- | --- | --- |
| ESP-IDF, Xtensa GCC, ESP Clang, Espressif Rust, CMake, Ninja, ROM files | Exact release dependencies | Same installed packages when pins match. Resolve different versions side by side. |
| Compiler, SDK, platform sources and drivers | Pinned release | Working tree and explicit local overrides |
| AOT generator, runtime and simulator | Prebuilt matching binaries | Build local sources when needed. Never silently substitute a release binary. |
| ESP Python environment | Locally provisioned for the exact tool set | Reuse only when path, environment and versions match. Keep mutable scratch private. |
| Cargo output, firmware projects, caches and simulator state | Per project and mode | Per worktree and mode, isolated from released builds |
| Firmware and app outputs | Project `out/` | Existing checkout `out/` or a separate source-mode output for external apps |

### Migration from the current checkout

The [Windows migration guide](../../shared-toolchain.md) covers the implemented checkout commands. This checklist also applies to future distribution changes.

1. **Inventory without moving.** [ESP setup](../../../tools/setup-esp.mjs) already accepts a cache directory, but GCC and Clang can also come from `.cache/llvm/esp`. [Firmware generation](../../../tools/firmware.mjs) separately refers to local LVGL, the Cargo target directory and a lock. Include USB, Arduino and optional codecs. Report selected paths, pinned versions, sizes, available disk space, unverifiable items and local modifications.
2. **Resolve paths once.** Have both the managed launcher and the checkout scripts consume the same versioned tool selection. Pass paths and environment to each child process. Keep an explicit checkout-only escape hatch for testing a new toolchain. Label any override, check it and fail if unavailable.
3. **Reuse only validated inputs.** Import matching archives or verified unmodified packages into a staging area. Preserve modified sources where they are. Recreate [Python environments](https://docs.python.org/3/library/venv.html#how-venvs-work) at their final paths. Do not copy build trees, CMake caches, temporary directories, old locks, probes, credentials or an entire Cargo home.
4. **Compare before switching.** Build a headless app and Display with the same pins and flags using both layouts. Check target, driver selection, package metadata, image verification and memory reports. Confirm offline builds and a second worktree. Switch the default resolver only after the managed path passes.
5. **Keep rollback simple.** Leave the original checkout cache intact until a separate, explicit cleanup. Switching back must work without another download. Never delete a developer's customized toolchain automatically.

## Isolation rules

- **Explicit selection.** Opening a checkout, installing a VS Code extension or changing directories must never replace the global toolchain. Source mode requires a trusted, explicitly chosen checkout. The editor applies it to that workspace session only. Keep the release extension usable beside an Extension Development Host.
- **Provenance.** Show the mode, manager executable, project root, compiler, SDK, runtime, simulator, core, target, package format, ABI, selected libraries, output and cache roots. Include this information in machine-readable diagnostics. Label previews and local packages clearly. Never print secret values.
- **Rebuild what changed.** Read compiler and SDK changes from source on the next invocation. Reload editor metadata when its inputs change. Rebuild affected Rust or C components using the checkout's build tools. Include dirty inputs, relevant features, target and native dependencies in cache invalidation. A Git commit alone cannot identify an edited checkout.
- **Separate writes.** Give each source worktree and preview its own builds, generated declarations, compiler caches, firmware staging and simulator state. Never overwrite an installed binary, mutate a shared SDK, reuse a stale local driver, or write developer paths into a shared project. Reuse verified, immutable downloads where appropriate. Keep the isolated preview independent for install and offline tests.
- **Device ownership.** Coordinate uploads, serial monitoring and [board tests](../../../tools/board-kit.mjs) with the same OS-level port lock across modes and homes. Show the build's origin, board and image identity before flashing. A release invocation must reject a source image selected by accident. Simulating or building never starts an upload.

## Acceptance test on one development machine

1. Record a released project's lock, installed file identities and `doctor` output. Run the display example in the simulator.
2. Make a visible local SDK or compiler change in a disposable worktree. Run that worktree against the same example. Verify the new behavior appears only there, including IDE diagnostics. Repeat with a native renderer change to catch stale binaries.
3. Start a second worktree and an isolated packaged preview. Run the same inputs in parallel. Confirm separate outputs and that a missing component fails with a useful diagnostic.
4. Build the hardware example from an unchanged checkout and its packaged equivalent. Compare target, selected drivers, imports, assets, effective build flags, memory report and performance where relevant. Investigate differences before attributing them to the application.
5. When hardware is available, upload only by explicit command. A competing monitor or uploader must receive a busy result. Release the port and repeat with the other build.
6. Remove the disposable preview and re-run the release. Its lock, installed content and default version must be unchanged. Existing repository commands must still work.

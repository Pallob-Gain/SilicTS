<!-- SilicTS product planning. -->

# SilicTS toolchain and developer experience

**Current status.** M1a provides the [shared ESP toolchain](../../shared-toolchain.md) and [workspace manifests](../../../silicts.json). M1b has a [local Windows x64 preview](../../portable-preview.md) with a standalone launcher and simulator. The [VS Code extension](../../vscode-guide.md) installs verified Windows releases, supports side-by-side updates and rollback, and can reuse a local CLI. Projects can select a chip, board and local upload port and declare [firmware settings](../../checkout-guide.md#project-build-settings). The [Windows installer](github-delivery.md#rehearse-the-windows-installer) has passed a local rehearsal. [Sigstore provenance](github-delivery.md#verify-a-windows-candidate-with-sigstore) covers development builds on `dev` and release candidates on `main`. The [VS Code extension](https://marketplace.visualstudio.com/items?itemName=silicts.silicts-typescript) and [Windows 0.1.0 release](https://github.com/Pallob-Gain/SilicTS/releases/tag/v0.1.0) are public. The development extension includes [offline SDK help, live checks and saved-file diagnostics](../../sdk-editor.md) and a [GitHub community catalog](../../community-registry.md). The user confirmed clean-machine installation of the public release through the terminal and VS Code. The development CLI adds [version management](../../portable-preview.md#manage-terminal-installations) and [device tool maintenance](../../shared-toolchain.md#maintain-the-shared-core-from-the-windows-cli). Authenticode signing remains pending. M2 connects the [standalone device commands](../../portable-preview.md#build-and-flash-a-device) to the existing firmware builder and shared ESP32-S3 installation. [Local device checks](../changes.md#m2-device-builds-from-the-windows-preview) cover two builds, USB startup and physical touch. Validate the next release and a first firmware build on a fresh Windows machine.

**Installation and automation.** Prefer verified prebuilt bundles, with an explicit source-build fallback. The [GitHub delivery plan](github-delivery.md) covers release automation, contributor repositories and the community catalog. Native library scope and locking are available in the [local preview](../../native-libraries-guide.md#manage-libraries-in-a-standalone-app).

**TypeScript for Silicon**

Design a touchscreen in TSX, try it on your computer, then compile the same source to native firmware. Explain the supported TypeScript subset up front. Show the LLVM path and [measured comparisons](../../../readme.md#performance-on-the-esp32-s3) with their workloads and hardware. Avoid a blanket promise of C++ speed.

## What success looks like

A first-time user installs SilicTS, opens **Touch Counter**, presses a button, edits a label and sees the change in a simulator. No board, Git checkout, global Node.js, Rust, Python or development kit is needed for that experience. Aim for a first interaction within five minutes on a documented test connection. Record cold download time separately from startup.

A maker selects **ES3C28P**, sees the required tools and download size, builds, reviews memory use, chooses a port, uploads and opens the serial monitor. A teammate can reproduce that build from the shared project. A board maker can add and share a compatible board without changing the compiler.

## Architecture

```mermaid
flowchart TD
    A[Standalone installer] --> M[SilicTS manager in Rust]
    B[Optional npm launcher] --> M
    C[VS Code and other IDEs] --> M
    D[Terminal and CI] --> M
    M --> R[Project and version resolution]
    M --> P[Install and restore packages]
    G[Reviewed registry and local packages] --> P
    P --> S[Per-user versioned store]
    S --> R
    R --> T[Private Node runtime, compiler and SDK]
    T --> U[Verified .uvm package]
    U --> V[Desktop simulator]
    U --> F[LLVM AOT and selected chip core]
    F --> H[Verified firmware and memory report]
    H --> X[Explicit upload and monitor]
    T --> I[SDK reference and board capabilities]
    I --> C
    I --> W[Website and local documentation]
    I --> Q[AI tools]
```

### One computer, three workflows

Use the [same installed ESP32 tools for source development and released applications](development.md#share-the-tools-keep-builds-separate). Give each checkout its own generated code, build state and simulator data. Test the actual distribution from an isolated preview home before release. A developer can switch workflows without reinstalling SilicTS or editing global settings.

The **standalone distribution** is primary. The terminal, extension and npm launcher use one manager. The extension should be a first-class way to get started without a terminal. Preserve the existing TypeScript compiler, interpreter, LLVM backend and native driver selection. Keep project management, downloads, documentation and editor services entirely on the host.

| Design decision | Where to find it |
| --- | --- |
| 1. Installation layout, portability and cache ownership | [Installation](distribution.md#where-files-live) |
| 2. Toolchain packages, compatibility and version selection | [Release components](distribution.md#what-a-release-contains) |
| 3. Project structure, settings and dependency locking | [Projects](projects.md#shareable-project) |
| 4. Rust manager, compiler, IDE and process boundaries | [CLI and compiler contract](projects.md#manager-and-compiler-contract) |
| 5. Distribution, updates, recovery and offline use | [Release lifecycle](distribution.md#install-update-and-recover) |
| 6. Documentation, completion, diagnostics and AI | [Developer experience](ecosystem.md#one-reference-for-every-interface) |

## Delivery sequence

These are proposed acceptance tests. A milestone stays open until its evidence exists.

| Stage | Work and proof required |
| --- | --- |
| M0 · Design review | Agree on the project contract, Windows preview, release ownership and test matrix below. Record changes to these decisions before writing product code. |
| M1a · Shared tools | Introduce a single path resolver and a read-only inventory of the existing ESP setup. Compare a checkout build with a managed-tools build. Verify isolated worktrees and rollback before retiring any cache. |
| M1b · First working install | Run Touch Counter from an unpacked Windows x64 bundle on a clean machine. Verify project discovery, strict checking, a working edit, an actionable diagnostic, a second offline run and no installation writes. Test a minimal VS Code task and hover against that same project. |
| M2 · First device | Install the ESP32-S3 core separately. Build Hello Serial for a reference board and Touch Counter for ES3C28P. Verify artifacts, explicit upload, monitor handoff and physical interaction. Compare the managed build with the same source checkout. |
| M3 · Reliable distribution | Add signed installer and update metadata, side-by-side versions, interrupted-download recovery, rollback, offline restore and an optional npm launcher. Restore a project on another machine. Verify no second engine is installed by the extension. |
| M4 · Everyday IDE use | Complete the VS Code project wizard, diagnostics, board and library pickers, device actions and versioned local docs. Prove that terminal, editor and AI lookup agree on the selected board and SDK. |
| M5 · Community packages | Have an independent contributor submit a board and library from separate repositories. Validate them, install by name and reproduce the examples. Exercise the new-core interface with a second backend fixture before calling it portable. |
| M6 · Public launch | Review third-party licenses and redistribution, validate each advertised host, publish installation and troubleshooting guides, tag examples and run a first-use pilot. Expand Linux and macOS support as each host passes the same checks. |

### First implementation boundary

M1b needs a **local portable bundle** and a tiny manager that implements version reporting, environment checks, project creation, checking and simulation. Use [Display](../../../examples/display/src/main.ts) as the basis for the TSX starter. Use its board-default wiring and replace model-specific messages. Keep [Counter](../../../examples/counter/src/main.ts) as the custom-wiring tutorial.

Do not build a registry service, graphical installer or new compiler to prove this path. Collect a repeatable clean-machine transcript, component sizes, an editor screenshot and a list of any external programs invoked. A successful run on the development workstation alone cannot close M1.

### Decisions for review

| Question | Recommendation |
| --- | --- |
| Which host and device first? | Windows x64 for the preview, with a simulator first and ESP32-S3 as the first optional core. Design host and target selection independently. |
| What should ship initially? | Portable standalone preview, then a per-user installer. Publish the npm launcher and extension against the same signed release. Confirm package names before advertising them. |
| How will projects share dependencies? | Use `silicts.json` for project identity and settings and `silicts.lock.json` for exact dependencies. Keep native binding identities and support an explicit migration from the current lock. |
| How will community packages be distributed? | Start with a reviewed Git-backed catalog and immutable downloads. Keep local development possible without publishing. |
| Should the first release support CSS? | Keep typed TSX styles for now. Consider a build-time CSS subset later with clear layout, firmware and editor tests. |
| What needs owner approval before launch? | Third-party redistribution, official signing and registry owners, release names and final headline. Original SilicTS work uses [MIT](../../../LICENSE). |

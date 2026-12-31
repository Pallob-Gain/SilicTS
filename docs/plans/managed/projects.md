<!-- SilicTS product planning. Project license not selected. -->

# Projects, commands and the compiler boundary

[Product plan](README.md) · [Testing a checkout alongside a release](development.md)

**Available now.** [The workspace](../../../silicts.json), [Display](../../../examples/display/silicts.json) and [Buffer](../../../examples/buffer/silicts.json) use the [v1 schema](../../spec/silicts.schema.json). The editor uses the nearest manifest for entries, numeric warnings and board-specific diagnostics. A workspace lists members with a literal relative path or a single-directory wildcard. Package roles can point to a local manifest. Discovery reads metadata only. Earlier settings-only files still work.

**Local preview.** The [Windows x64 CLI](../../portable-preview.md) supports `new`, `init`, `doctor`, `version`, `check`, `sim` and local `restore` for apps using the bundled SDK. The lock pins one exact preview and target. Registry dependencies, core installation, release switching and device commands are planned. The checkout CLI still uses explicit source and build flags.

### Example migration proposal

Every runnable example should be a project a user can copy and open independently. The repository stays a workspace. Use the starter structure below for ordinary apps, adding assets, native sources or a public directory only where used. Keep the project-relative schema and portable editor settings. Exclude machine paths, outputs, credentials and local tool caches. During the unsigned preview, create a fresh lock in the copied project with `silicts restore`. A published example should pin a reproducible release.

1. Pilot Display and Buffer. Move entry files and components together, update the board check allowlist, scripts, tests and documentation in the same change, and keep the existing custom-wiring tutorial intact.
2. Copy each pilot without the checkout, restore offline, run check and simulate it, and verify editor completion. Compare target, settings and behavior with the checkout version. Keep device checks separate.
3. Group the remaining examples by requirements. Resolve the desktop import from Counter, the firmware image from Assets and the UDP config from Wi-Fi Server. Give each app local inputs or explicit dependencies. Keep test fixtures, benchmark harnesses and package examples distinct from end-user applications.

The existing flat paths stay valid during the proposal. A manifest declares the entry explicitly.

## Shareable project

```text
counter/
  silicts.json             identity, target and settings for IDE and CLI
  silicts.lock.json        exact resolved versions and content identities
  tsconfig.json            portable editor settings
  src/main.ts              startup and hardware selection
  src/app.tsx              interface
  assets/                  project-owned content
  boards/                  optional local board definitions
  libraries/               optional local sources and binding recipes
  .silicts/                ignored local settings and generated editor files
  out/                     ignored build artifacts
```

A user should be able to start from a folder without a root npm project, the SilicTS source tree or an IDE. This example shows the project after the user selects ES3C28P.

```json
{
	"schemaVersion": 1,
	"kind": "app",
	"name": "counter",
	"entries": ["src/main.ts"],
	"target": "ES3C28P",
	"assets": "external",
	"warningsAsErrors": false,
	"dependencies": {}
}
```

### Developing SilicTS in the same IDE

The repository layout keeps the existing checkout and gives each example its own board selection.

```text
SilicTS/
  silicts.json                 workspace identity
  compiler/   sdk/   tools/    live toolchain sources
  runtime/    aot/             native sources
  hardware/   platforms/      board, chip and driver development
  examples/
    display/
      silicts.json             app manifest selecting ES3C28P
      main.ts
      app.tsx
    buffer/
      silicts.json             app manifest selecting a reference board
      main.ts
  target/     out/             ignored worktree outputs
```

```json
{
	"schemaVersion": 1,
	"kind": "workspace",
	"name": "SilicTS",
	"members": ["examples/*/silicts.json"]
}
```

Expand only declared member paths inside the workspace, skipping generated folders and links outside it. Resolve the active example from the open file. When editing shared SDK code, keep the last explicitly selected example visible instead of guessing a target. With no active example, offer a picker. A single-app project needs no workspace file.

**IDE check.** Open the checkout and a standalone app side by side. Select two examples with different targets. Verify that each file shows the right board, available pins, numeric rules and diagnostics. Rename a manifest and confirm the editor clears stale project information. A settings change in one window must not change the other.

### How the IDE recognizes a project

Use `silicts.json` as a stable marker. Opening a folder first reads metadata only. Name the workspace from `name`, show `kind` and the target in the status bar and select the editor actions below. Resolve each folder independently in a multi-root workspace. When examples are nested, the closest manifest wins. A parent checkout configuration must never overwrite an app's settings.

| Proposed `kind` | What the IDE offers |
| --- | --- |
| `app` | Check, simulate, build, select board, upload and monitor |
| `library` | Test examples, inspect public APIs and validate native bindings |
| `board` | Validate a reference file, preview pin use and compile a smoke example |
| `driver` | Validate a driver manifest, build a test app and inspect linked features |
| `core` | Check the target toolchain and run conformance tests |
| `workspace` | List SilicTS development examples, local build tasks and tool provenance |

For packages, point to the existing board, driver or library manifest through a relative `manifest` path. Do not duplicate pin assignments or native declarations. For `workspace`, index the declared child projects. This role never grants permission to run local code. Use [explicit source selection](development.md) to test a checkout. Without a SilicTS manifest, leave ordinary TypeScript workspaces alone and offer opt-in initialization.

Extend [the existing settings](../../../compiler/numeric-config.mjs) for entries, target and numeric warnings. Interpret pre-existing settings-only files through the legacy settings reader. Offer explicit migration with a preview. Validate each new kind against its own schema. Unknown versions produce a diagnostic with a link to compatible tools. Keep a single entry in starter projects. With several entries, require an explicit selection for a build and let the editor report which entries a diagnostic affects. Preserve relative paths when a project moves. Publish the schema with the engine for offline validation and completion.

**One source of dependency versions.** The proposed managed lock records the engine, package format, native ABI, logical target, board and driver revisions, core, dependencies including transitive libraries, and trusted manifest digests. Pin host-specific archives through the immutable release manifest. Switching computers changes the selected host archive without changing the logical project. Do not commit local ports, global installation paths, credentials or caches.

**Migration.** The current [native library reader](../../../compiler/libraries.mjs) expects `uvm.lock.json`, and [the binding generator](../../../tools/libraries.mjs) writes wrappers under `.uvm/libraries` and declarations under `node_modules`. Preserve the existing reader in checkout mode. For managed projects, factor out the native registry reader so it can consume the validated lock section and regenerated artifacts. Keep ABI, signature and path checks. Provide an explicit import with a dry run, backup and binding comparison. Refuse conflicting lock sources. Never create two editable locks or overwrite user source during a build.

## One project resolution

1. The manager accepts an explicit project file or directory. Otherwise find the closest `silicts.json` from the entry or current directory. Resolve the same root when invoked from a subfolder or an IDE. Diagnose a missing manifest in managed mode.
2. Read the schema and locked engine before invoking the compiler. The engine validates application settings, dependencies, board and hardware capabilities. Keep board and numeric semantics in the compiler. Reject incompatible lock and manifest combinations with a specific repair command.
3. Resolve the active target once. Use the saved project target unless a temporary target override is explicitly requested. Keep override builds separate. Record `desktop` explicitly in new simulator-only projects. Never guess a physical board. A simulated hardware project keeps its board profile, numeric widths and display geometry.
4. Pass the resolved inputs to checking, building, the editor and documentation lookup. Include the selected target in cache keys. Test the same file with `usize` on desktop and ESP32-S3. Today [checking](../../../compiler/source-check.mjs) and [compilation](../../../compiler/index.mjs) can infer different widths if the target is absent.

## Proposed command sequence

```sh
silicts init counter --template touch-counter
cd counter
silicts doctor
silicts check
silicts sim
silicts board use ES3C28P
silicts build
silicts upload --port COM46
silicts monitor --port COM46
```

COM46 is an example Windows port. Port selection is machine-local. Show the board, connected port and firmware identity. Do not infer an exact board from a shared USB identifier. A firmware build cannot flash a device.

| Operation | Contract |
| --- | --- |
| `init`, `doctor`, `version` | Create a starter safely in an empty directory. Report versions. Keep environment diagnosis read-only. |
| `restore --locked`, `restore --locked --offline` | Require the checked-in lock. Install only requested components. Fail clearly on missing artifacts, mismatched versions or unavailable hosts. |
| `check`, `sim`, `build` | Check the strict subset, preview the selected target, or build a verified package. For hardware targets also generate and verify native firmware. Report flash, assets and static RAM separately from unknown runtime peaks. |
| `board search`, `board use`, `core list`, `library add` | Explain compatibility, dependencies, download sizes and requested changes. Apply only explicit selections. Keep local boards and C/C++ binding available. |
| `device list`, `upload`, `monitor` | List candidate devices, verify the selected image and target against current inputs, reject stale builds, coordinate port ownership and release it on exit. |
| `docs search`, `docs show` | Query the installed API index for this project and target without compiling or connecting to hardware. |

## Manager and compiler contract

| Rust manager owns | Existing engine owns |
| --- | --- |
| Resolve project location, select locked release, install components, choose writable directories and orchestrate child processes | Parse project semantics, resolve SDK imports and board resources, enforce strict types and produce diagnostics |
| Provide resolved inputs, stream progress, enforce explicit device actions and report artifact location | Compile TypeScript/TSX to verified `.uvm`, run the interpreter or invoke LLVM AOT and selected native drivers |
| Match host executables to the selected engine, preserve cancellation and return stable exit status | Validate native ABI, firmware layout and hardware requirements with the existing builders and verifiers |

Start with process invocation and a versioned data contract. Do not duplicate compiler rules in Rust or ship a new always-running daemon. Invoke the private runtime by absolute path with separate argument values, a scoped environment and explicit project, SDK, output, tool and cache paths. No terminal-text parsing. Existing source commands remain supported during migration.

For IDE and CI use, `--json` returns one result object. Long operations may request `--json-lines` for ordered progress and one terminal result. Keep text logs off structured stdout. Include a protocol version, request ID, command, status, resolved versions, diagnostics and optional artifacts. Use stable diagnostic codes, severity, project-relative paths, entry, zero-based UTF-16 ranges and a recovery hint. Cancellation must stop owned subprocesses and release locks. Fail incompatible protocol versions before starting a build.

**Proof before M1 closes.** Run the same example from the root, a nested folder, a separate drive and the IDE. Verify identical diagnostics and target resolution. Verify a syntax error, incompatible version and canceled operation each produce a distinct actionable result. Add the missing-core case in M2. Closing VS Code must leave no orphaned simulator or serial process.

The design borrows project reproducibility from [Arduino build profiles](https://docs.arduino.cc/arduino-cli/sketch-project-file/) and a shared machine-readable interface from [Arduino CLI integration](https://docs.arduino.cc/arduino-cli/integration-options/).

# Community registry

Use the registry to add a TypeScript library, a board definition or a chip profile to one SilicTS application. Authors keep their sources in public GitHub repositories. The CLI and the VS Code extension ship a reviewed snapshot of [the catalog](../registry/catalog.json). Browsing works offline. Updating your tools brings in new catalog entries.

## Add a package from VS Code

1. Open the application folder containing `silicts.json`. Run **SilicTS: Browse Community Registry** from the Command Palette.
2. Search by name, kind or description. Choose an entry and review the repository, commit and license.
3. Choose **Add to Project**. For libraries, use the relative import shown by the extension. For a board, select it as the project target. For a chip profile, allow the separate toolchain setup when you need a firmware build.

Try **Byte protocol**. In `src/main.ts`, use the installed module to compute the standard CRC-16/CCITT-FALSE check value.

```ts
import { crc16 } from '../vendor/silicts/libraries/pallob-gain.protocol/index';

console.log(crc16([49, 50, 51, 52, 53, 54, 55, 56, 57])); // 10673
```

The original 0.1.0 CLI can compile these relative imports and already includes the ES3C28P and ESP32-S3. Use the extension to manage packages with that CLI. The extension verifies the package lock before starting a check, simulation, build or upload. Terminal-side registry checks, custom board selection and the following terminal commands require a CLI that lists `registry` in `silicts --help`.

## Use the terminal

Search from any folder. Run the remaining commands from an application directory, or add `--project <folder>`. If several versions match, specify the version explicitly.

```sh
silicts registry search crc-16
silicts registry install library pallob-gain.protocol 0.1.0
silicts registry verify
```

For an ES3C28P application, these commands pin the two hardware descriptions, select the board and install the matching development tools.

```sh
silicts registry install board ES3C28P 0.1.0
silicts registry install core esp32s3 0.1.0
silicts targets
silicts target ES3C28P
silicts core install esp32s3
```

| Entry | Project files | What it provides |
| --- | --- | --- |
| Library | `vendor/silicts/libraries/<publisher.package>/index.ts` | Source code compiled when imported. The [native library guide](native-libraries-guide.md) covers C/C++ and Arduino bindings separately. |
| Board | `hardware/boards/<id>/board.json` | A project-local board selectable by ID, using drivers available in the selected engine. |
| Core | `hardware/chips/<id>/chip.json` | Pin and peripheral capabilities. The installed CLI supplies the compiler backend and provisions the vendor tools separately. |

A board can use an existing chip profile. A chip profile alone cannot add support for a new CPU or provide an executable backend. The managed firmware toolchain currently supports ESP32-S3. For a new architecture, see [Contributing](../CONTRIBUTING.md).

## Share and restore a project

Commit `silicts.registry.lock.json` alongside `silicts.json` and `silicts.lock.json`. The separate registry lock records the exact source commit, version and file inventory digest. The engine lock and native bindings keep their existing formats. Use a tool release containing those pins.

- Run **SilicTS: Verify Registry Packages** or `silicts registry verify` to check every file against the bundled snapshot.
- Run **SilicTS: Restore Registry Packages** or `silicts registry restore` to fetch missing package directories. A registry-aware `silicts restore --locked` also restores these packages.
- Use `silicts registry restore --offline` to check that every package is present without contacting GitHub. To work offline on another machine, copy the pinned directories unchanged. If checking them into Git, disable line-ending conversion for those paths. Verification compares exact bytes.
- If an installed file differs, back up your edits and move that package directory aside before restoring. The installer preserves edited files and refuses to replace an existing pin with another version.
- After an interrupted install, check that no other install is running, move any leftover `.silicts-registry-install` folder aside, then run restore. A published pin can recover its missing package.

## Contribute a package through GitHub

1. Put the package in a public GitHub repository. Include a license, API documentation, a working example and tests. For a board include a schematic or pin reference and board revision. Follow the [board and driver guide](board-and-driver-guide.md). For a chip include the capability table and identify its supported backend.
2. Choose a release commit and get its full 40-character SHA with `git rev-parse HEAD`. Copy a matching entry in [registry/catalog.json](../registry/catalog.json). Follow the [schema](../registry/catalog.schema.json) and use a new version for every change. Give a library the ID `<lowercase-github-owner>.<name>`. Hardware IDs must match their descriptors.
3. Declare a complete, flat file list with `LICENSE` and the entry file in the table above. You may also add `README.md` and supporting TypeScript or TSX files for a library. Source paths are relative to the GitHub repository root. Destination paths are single filenames. Keep each package within 64 files and 8 MiB. Packages must be self-contained and may use the SilicTS SDK. There are no install hooks or transitive package downloads.
4. Record exact byte counts and SHA-256 values from the committed blobs. Run this example in the package repository once per file, changing `src/index.ts` to the source path.

```sh
node -e "const b=require('node:child_process').execFileSync('git',['show','HEAD:src/index.ts'],{maxBuffer:8388608}); console.log(b.length,require('node:crypto').createHash('sha256').update(b).digest('hex'))"
```

5. In the SilicTS checkout, install development dependencies and check the catalog.

```sh
npm ci --ignore-scripts
node tools/check-registry.mjs --online
node --test tests/registry.test.mjs
```

6. Open a pull request with the catalog entry, source revision, example and test results. [Read-only CI](../.github/workflows/community-registry.yml) checks prior pins, fetches the listed bytes at immutable commits and parses the TS syntax and hardware descriptions. It never installs or executes the downloaded modules. Maintainers review ownership, licensing, imports, compatibility and hardware evidence before accepting the entry. The approved snapshot reaches users with a subsequent CLI or extension release.

The trust boundary is the installed release and its reviewed catalog. Packages have integrity checks against that snapshot. They do not carry separate publisher signatures. Review a library before importing it and verify hardware pin assignments before flashing.

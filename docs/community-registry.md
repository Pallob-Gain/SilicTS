# Community registry

Use the registry to add a TypeScript library, a board definition or a chip profile to a SilicTS application. Authors keep their sources in public GitHub repositories. The CLI and VS Code extension ship a reviewed snapshot of [the catalog](../registry/catalog.json). Browsing and checking for package updates work offline. Update your tools to receive newer snapshots.

## Add a package from VS Code

1. Open the application folder containing `silicts.json`. Run **SilicTS: Browse Community Registry** from the Command Palette.
2. Search by name, kind or description. Choose an entry and review its repository, commit and license.
3. Choose **Add to Project**. For libraries, use the relative import shown by the extension. For a board, select it as the project target. For ESP32-S3 firmware builds, set up the toolchain separately.

Try **Byte protocol**. In `src/main.ts`, use the installed module to compute the standard CRC-16/CCITT-FALSE check value.

```ts
import { crc16 } from '../vendor/silicts/libraries/pallob-gain.protocol/index';

console.log(crc16([49, 50, 51, 52, 53, 54, 55, 56, 57])); // 10673
```

Run **SilicTS: Manage Registry Packages** to inspect each project's pins and available updates. Select a package, choose a reviewed version and confirm the revision. For an edited or missing package, choose **Repair Package**. To remove a verified package, choose **Remove from Project**. Remove your application's imports separately.

The original 0.1.0 CLI can compile relative imports and includes the ES3C28P and ESP32-S3. Use the extension to manage packages with that CLI. The extension verifies the registry lock before starting a check, simulation, build or upload. Custom board selection and the terminal commands below require a CLI release listing those commands in `silicts --help`.

## Use the terminal

Search from any folder. Run the remaining commands from an application directory, or add `--project <folder>`. If several versions match an install, specify one explicitly.

```sh
silicts registry search crc-16
silicts registry install library pallob-gain.protocol 0.1.0
silicts registry list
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
| Core | `hardware/chips/<id>/chip.json` | Pin and peripheral capabilities. The CLI supplies the compiler backend and provisions the vendor tools separately. |

Registry board submissions must target a chip definition bundled with the engine. You can submit and pin additional chip profiles independently. A chip profile alone cannot add support for a new CPU or provide an executable backend. The managed firmware toolchain currently supports ESP32-S3. For a new architecture, see [Contributing](../CONTRIBUTING.md).

## Manage versions

`silicts registry list` reports each pin's version, file state and any newer reviewed version. Add `--json` for the structured inventory. These examples use Byte protocol. Substitute the kind and ID of any installed package.

| Goal | Command |
| --- | --- |
| Update to the newest reviewed version | `silicts registry update library pallob-gain.protocol` |
| Return to a specific published version | `silicts registry update library pallob-gain.protocol 0.1.0` |
| Download the pinned version again, preserving local edits | `silicts registry repair library pallob-gain.protocol` |
| Remove the verified directory and pin | `silicts registry remove library pallob-gain.protocol` |

Updates are explicit. An install never replaces another version. A version change checks the currently installed files, downloads the selected release and verifies every file before replacing the old version. An invalid download leaves the original files and lock unchanged. Choose a different project target before removing a selected board. Remove boards that use a pinned chip before removing the chip profile.

## Share and restore a project

Commit `silicts.registry.lock.json` alongside `silicts.json` and `silicts.lock.json`. The separate registry lock records the exact source commit, version and file inventory digest. Use a tool release containing those pins.

- Run **SilicTS: Verify Registry Packages** or `silicts registry verify` to check every file against the bundled snapshot.
- Run **SilicTS: Restore Registry Packages** or `silicts registry restore` to fetch missing package directories. A registry-aware `silicts restore --locked` also restores them.
- Use `silicts registry restore --offline` to check all packages without contacting GitHub. To work offline on another machine, copy the pinned directories unchanged. If checking them into Git, disable line-ending conversion for those paths. Verification compares exact bytes.
- Restore and update stop if a file differs. Repair moves the previous directory into a unique `.silicts-registry-backup-*` folder under the project. Review and save your edits from the reported backup before deleting it.
- After an interrupted operation, check that no other installation is running, then move any leftover `.silicts-registry-install` directory aside. Its `previous` subdirectory may contain the prior package. Use `registry list` to identify missing or mismatched pins and restore or repair them. Recover a damaged lock from version control.

## Submit a package from your own GitHub repository

### 1. Prepare the files

Copy the contents of one template directory to the root of a new repository. These are examples for authors. They are absent from the published catalog.

| Starter | What to customize |
| --- | --- |
| [BME280 TypeScript library](../registry/templates/library) | Use a publisher-prefixed ID, document the public API and include a tested example. The sample decodes raw counts and includes a desktop test vector. |
| [ESP32-S3 board](../registry/templates/board) | Identify the board revision, cite its schematic and check memory, GPIO reservations and pin aliases. Follow the [board and driver guide](board-and-driver-guide.md). |
| [Chip capability profile](../registry/templates/core) | Cite the device reference, describe the capabilities and state which backend is available. The sample profile is illustrative and has no firmware backend. |

Edit [`silicts.package.json`](../registry/templates/library/silicts.package.json) using the [author schema](../registry/package.schema.json). Replace `example` with your GitHub owner, set `repository` to `Owner/Repo`, choose a three-part version such as `1.0.0` and retain applicable license notices. Use `<lowercase-github-owner>.<name>` for a library. Hardware IDs must match the descriptor.

The `files` object maps installed filenames to paths from your repository root. Include `LICENSE` and the entry file for your package kind. You may include `README.md` and library helpers ending in `.ts` or `.tsx`. Use a flat installed directory and keep each package within 64 files and 8 MiB. Use static imports from listed sibling modules or the SilicTS SDK. There are no install hooks or transitive downloads.

### 2. Generate a review entry

Commit the files in your own repository. From a separate SilicTS development checkout with Node 24 and Git, run the following commands. Replace `../my-package` with your package repository.

```sh
npm ci --ignore-scripts
node tools/prepare-registry.mjs ../my-package
```

The generator reads the manifest and files from the committed Git objects. It ignores working-tree edits and uses the bytes GitHub will serve, including line endings. To select a different commit, append its full 40-character SHA. The tool validates the ID, version, inventory, imports and hardware data, calculates byte counts and SHA-256 values, and prints one JSON entry. It leaves both repositories unchanged.

### 3. Request review

Make the release commit available in your public repository. Append the generated entry to the `packages` array in [registry/catalog.json](../registry/catalog.json) following the [catalog schema](../registry/catalog.schema.json). Leave existing entries unchanged. Check your proposed catalog from the SilicTS checkout.

```sh
node tools/check-registry.mjs --online
node --test tests/registry.test.mjs
```

Open a pull request with the catalog entry, source revision, example, supported targets and test results. Include a maintainer contact and distinguish desktop, firmware build and physical device tests. [Read-only CI](../.github/workflows/community-registry.yml) checks previous pins, fetches the listed bytes at immutable commits and repeats the static validation. It never installs or executes downloaded modules. Maintainers review ownership, licensing, imports, compatibility and hardware evidence. Approved entries reach users with a subsequent CLI or extension release.

For an update, keep the existing ID and GitHub owner, increment the version, commit the changes and repeat steps 2 and 3. Existing projects keep their previous pin until the user explicitly chooses another version.

The installed release and its reviewed catalog are the trust boundary. Checksums verify package contents against that snapshot. There are no separate publisher signatures. Review libraries before importing them and verify board wiring before flashing.

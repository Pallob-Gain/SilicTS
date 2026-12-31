<!-- SilicTS delivery plan. -->

# GitHub delivery and contributor libraries

## Status and decision

Ship prebuilt SilicTS bundles by default. Keep compiling SilicTS from source as an explicit fallback for contributors, unsupported hosts and people auditing a build. Never install Rust in the background. A failed download, signature or checksum check stops installation. It cannot trigger a source build.

The [Windows preview](../../portable-preview.md) currently runs from a local folder. Its developer build uses `npm run build:preview` on a configured source machine. The [library workflow](../../../.github/workflows/managed-libraries.yml) runs read-only checks on GitHub. The [Windows workflow](#verify-a-windows-candidate-with-sigstore) attests development builds on `dev` and release candidates on `main`. The [Windows release](https://github.com/Pallob-Gain/SilicTS/releases/tag/v0.1.0) and [VS Code extension](https://marketplace.visualstudio.com/items?itemName=silicts.silicts-typescript) are public. Authenticode signing and the community catalog remain planned. The commands below for downloading community libraries are design examples.

## Verify a local release candidate

Run these steps on the configured Windows x64 development host. Keep the generated files in `out/`.

```powershell
npm.cmd run build:preview
npm.cmd run test:preview
npm.cmd run test:editor
npm.cmd run build:editor
python -B tools/archive-preview.py --output out/candidate
```

The last step writes the local ZIP in `out/` and two files in a **new** report directory. To check the same archive on a second machine without a checkout build or extraction, pass `--check` and the original archive filename. This example expects a single local ZIP.

```powershell
$zip = @(Get-ChildItem -Path 'out/SilicTS-local-win32-x64-*.zip')
if ($zip.Count -ne 1) { throw 'Select the exact ZIP printed by the build.' }
python -B tools/archive-preview.py --check $zip[0].FullName --output out/recheck
```

- `SHA256SUMS` records the archive digest. Compare it with the original build report.
- `release-candidate.json` records the host, engine, package and ABI versions, inventory digest, size, expanded bytes and entry count. These reports always set `signed` and `publishable` to `false`. They cover the ZIP alone. The separate VSIX needs its own release review.
- The verifier checks names, file types, byte counts, required components and per-file hashes against the embedded inventory. These checks detect corruption. Authenticating the publisher requires a trusted signature.
- The [CI workflow](../../../.github/workflows/managed-libraries.yml) exercises synthetic archives, installation and editor flows. Local builds still need clean-machine validation, license review and release signing. Local files stay on the development machine.

## Rehearse the Windows installer

On Windows x64 with the MSVC Rust toolchain, use the verified ZIP from the previous step. Choose an empty output location that does not exist yet.

```powershell
python -B tools/archive-preview.py --check $zip[0].FullName --installer out/installer-rc
.\out\installer-rc\silicts-init.exe --dry-run
```

The [packager](../../../tools/installer/package.py) creates `silicts-init.exe`, `release.json` and `SilicTS-X.Y.Z-win32-x64.zip`. The executable embeds the manifest, including the package hash and inventory digest. The rehearsal installs the local archive into a temporary directory, checks the CLI identity and installation, creates Touch Counter and runs a simulator smoke test. It leaves the user PATH alone.

For a release, the installer fetches that exact ZIP from the GitHub release tagged `vX.Y.Z`. It verifies the archive, extracts it to staging and runs `silicts --version --json` and `silicts doctor --json` before moving it into `%LOCALAPPDATA%\Programs\SilicTS\releases\X.Y.Z`. Existing versions stay in place. By default the installer adds the new version’s `bin` directory to the user PATH for new terminals. Use `--no-modify-path` to skip that step or `--dry-run` to inspect the URL, sizes and destination without installing.

**Keep rehearsal artifacts local.** Before publication, approve redistribution and the signing identity, sign the installer with its final manifest embedded, publish the matching signed metadata and verify the expected publisher in the terminal instructions. Check a fresh installation and an update on clean Windows systems. The rehearsal does not exercise the live download, persistent PATH changes or rollback.

## Verify a Windows candidate with Sigstore

`main` is the release source. The [Windows workflow](../../../.github/workflows/windows-release.yml) signs each push to `dev` and `main` in `Pallob-Gain/SilicTS`. Manual runs use the same branch restrictions. Promote the tested commit from `dev` to `main` for a separate release build. A GitHub-hosted Windows runner builds the CLI, tests the installer with its actual ZIP and runs Touch Counter. A separate job with no checkout signs [GitHub build provenance](https://docs.github.com/en/actions/concepts/security/artifact-attestations) using Sigstore. Only that job can request a signing identity. The workflow has no permission to publish a GitHub Release.

One attestation covers the ZIP, `release.json`, `silicts-init.exe` and five files read directly from the ZIP. Those files are `silicts.exe`, `uvm-runtime.exe`, `uvm-simulator.exe`, `uvm-aot.exe` and `silicts-native.dll`. The ZIP includes Node.js and its license. For a public build the installer retrieves GTK directly from Gvsbuild, verifies the archive and checks each selected file. The manifest binds both downloads to the installer. Sigstore provides detached verification. The quick start pins the published installer digest.

For the public package, select **Sign Windows candidate** on `main` and provide the exact `release_version`. The job checks the version, bundles the notices and corresponding MPL sources, omits GTK and Microsoft runtime files from the ZIP and rehearses the installation offline. Download `windows-installation` and `windows-provenance` from the same successful run. Merge their contents in one folder and verify all eight subjects before promotion. A regular push or a blank input creates a development rehearsal only.

Publish the verified Windows installer, ZIP, `release.json`, `SHA256SUMS` and `provenance.sigstore.json` from that folder under `vX.Y.Z` at the exact source commit. Check the public installer against the expected digest and test the download, installation and simulator in an isolated profile. Update the version, installer hash and verification commit together in the README and [Windows guide](../../portable-preview.md).

For a candidate you have received, put the ZIP, installer and `release.json` together in a fresh directory. Get the branch and full commit SHA independently from the [reviewed workflow run](https://github.com/Pallob-Gain/SilicTS/actions/workflows/windows-release.yml). In a trusted checkout with Python 3.10+ and a current, authenticated GitHub CLI, run the following before starting any program in the download.

```powershell
$commit = Read-Host 'Reviewed main commit (40 hexadecimal characters)'
python -B tools/installer/verify.py .\out\candidate --commit $commit
```

The default verification requires `main`. For a development build, supply its reviewed commit and add `--branch dev`. Each branch has its own attestation, even when both point to the same commit. A failed release check never falls back to a development signature.

The verifier asks [GitHub CLI](https://cli.github.com/manual/gh_attestation_verify) to check the signature, repository, exact workflow, hosted runner, source branch and commit. It compares all eight file hashes with one verified statement. A successful run prints the commit and each verified file. Stop if the command fails. To check a saved attestation, add `--bundle .\out\candidate\provenance.sigstore.json`. Keep the attestation and the exact files together. A local rebuild can have different bytes.

### Transfer a development candidate

By default, GitHub stores the checksums and detached Sigstore bundle as `windows-provenance`. The runner discards the development binaries. To retain a private review copy, set the repository Actions variable `SILICTS_PREVIEW_RECIPIENT` to a tester's **public** PEM encryption certificate before the run. Use a dedicated RSA certificate for this transfer. Keep the corresponding private key on the tester's machine. This certificate only controls who can decrypt the copy. Sigstore signs the build independently.

With that variable set, the Windows job encrypts a TAR archive with OpenSSL CMS and uploads only `candidate.cms` as `windows-test-copy` with one-day retention. Remove the variable after the test. Download both artifacts from the same successful run. With the tester's certificate and private key in a secure directory, decrypt to a new file with OpenSSL 3 and extract into an empty directory. Verify the resulting candidate as above before running it.

```powershell
openssl cms -decrypt -binary -inform DER -in candidate.cms -recip recipient.pem -inkey private.pem -out candidate.tar
if ($LASTEXITCODE -eq 0) { tar.exe -xf candidate.tar -C .\out\candidate }
```

A successful attestation records build origin. The [MIT license](../../../LICENSE) covers SilicTS. Third-party distribution review and approval to publish are still required. Any later change to the binaries, including Authenticode signing, requires regenerating the affected inventory, ZIP, installer and attestations.

## VS Code and the terminal

The [development extension](../../vscode-guide.md) can reuse an existing CLI or copy a trusted unpacked Windows x64 preview into the per-user Programs folder. Keep each preview version independent. Selecting a board or port does not install a toolchain or start an upload.

For release, publish a small extension and a separate signed installer. On the first SilicTS command, discover a compatible manager. If absent, offer **Install SilicTS**, showing publisher, version, size and destination. On approval, verify the bootstrap against the trusted release identity and run the same per-user installer as the terminal. Activate the selection only after `--version --json` and `doctor` succeed. Leave the previous working selection and project lock intact on failure. Do not download anything in an untrusted workspace. No unsigned local fallback may occur automatically.

### Publish the VS Code extension

The [Marketplace workflow](../../../.github/workflows/vscode-marketplace.yml) builds a small VSIX that contains the extension, walkthrough and MIT license. The Windows compiler bundle follows its own release process. The extension works with a separately installed toolchain. Keep the setup guide accessible before inviting new users.

1. Sign in to [Manage publishers](https://marketplace.visualstudio.com/manage). Use a publisher you control with ID `silicts` and display name **SilicTS**. Check the ID carefully before creating it. If unavailable, change the publisher in the manifest, validation and installation instructions together.
2. Protect the GitHub environment `vscode-marketplace` so only `main` can deploy. Enable reviewer approval when available. In the Microsoft publisher's **Trusted Publishing** settings, create a [GitHub Actions policy](https://code.visualstudio.com/api/working-with-extensions/publishing-extension#_publish-with-github-actions-and-trusted-publishing) for owner `Pallob-Gain`, repository `SilicTS`, workflow filename `vscode-marketplace.yml` and environment `vscode-marketplace`. No personal access token is required.
3. Before a new version, update `tools/vscode-extension/package.json` and `CHANGELOG.md`. Run `npm run build:editor -- --marketplace` to package it locally. Test the VSIX in a separate profile and confirm the walkthrough, setup and project commands.
4. In **Actions → VS Code Marketplace**, run on `main`. Leave the version field empty for a rehearsal. Enter the exact extension version to publish. The workflow tests the extension, checks its packaged files and verifies the VSIX digest in a separate publishing job. Only that job can request a GitHub identity token. A push alone cannot publish.
5. After Microsoft accepts the submission, check the [listing](https://marketplace.visualstudio.com/items?itemName=silicts.silicts-typescript). Install the listed version in a fresh profile by searching for `@id:silicts.silicts-typescript`. Verify the setup guide, create Touch Counter, run the simulator and update the first-publication status in the [guide](../../vscode-guide.md).

## A first installation

1. Publish the installer, the release manifest, its signature and the versioned host packages as assets of a GitHub Release. Use a public repository with anonymous downloads. If the development repository stays private, use a separate public distribution repository. Keep project sources and local configuration out of the distribution.
2. Link the download page to one stable installer filename per supported host. A Windows user may run the installer from a terminal or open it from Downloads. Linux and macOS get a terminal bootstrap when their bundles exist. The bootstrap verifies the selected installer before launching it. No npm, system Node.js or Rust setup for the starter.
3. The trusted installer verifies the signed manifest, selects the user's OS and CPU, shows download and installed sizes and fetches the exact versioned assets. Use [GitHub's latest release link](https://docs.github.com/en/repositories/releasing-projects-on-github/linking-to-releases) for discovery only. Installation and locked restore use the version-specific release. Keep each file below [GitHub's per-asset limit](https://docs.github.com/en/repositories/releasing-projects-on-github/about-releases). Split large cores into independently verified components.
4. Install the CLI, SDK and simulator first. Fetch a chip core on request. The SDK, native development tools and Arduino archives are separate components. Honor upstream redistribution terms. Store accepted versions and verified downloads in the [per-user locations](distribution.md#where-files-live). Preserve the last working installation until the new one passes a version and startup check.

### Opt-in source build

Offer source instructions if a compatible prebuilt host is unavailable. Also make them discoverable independently of an install failure. Require an explicit choice, an exact trusted revision, a supported build recipe and an inventory of the host prerequisites. Show the installation footprint and obtain consent before installing any missing tools. Reuse compatible installed tools. A build may require Rust and Cargo, a native linker, Node.js, LLVM, LVGL and GTK. Building just the Rust launcher does not produce the distribution.

Run the build in a separate directory with pinned dependencies. [Cargo build scripts](https://doc.rust-lang.org/cargo/reference/build-scripts.html) can execute code. Never treat a local build as a substitute for verifying its source. Record the revision and tool versions and identify the result as locally built in `doctor`. Keep it separate from official releases and project locks. Require the same simulator and native checks. A local build does not grant redistribution rights or an official signature.

## A community library

Contributors keep ownership of their GitHub repositories. Each publishes a versioned release containing a library manifest, sources, API declarations, documentation, examples, license and tests. A release for native code also declares its supported hosts, chips, build inputs and ABI. Library names include a publisher to prevent name collisions.

1. A maintainer tags a release in the library repository. Its CI validates the package and its sample app, produces a deterministic archive with an inventory, and attaches it to the versioned release.
2. The maintainer proposes a catalog entry by pull request in a separate index repository. The entry records publisher, package, version, exact commit, release asset URL and digest, platform requirements and dependency versions. Check ownership and license before accepting it. Community libraries never need write access to the SilicTS engine.
3. Validate pull requests with read-only permissions and no publishing credentials. Treat native builds and tests as untrusted. Use disposable runners. Keep publishing in a separate protected job that signs only the reviewed catalog and validated artifacts. Never run a contributor's scripts with registry credentials.
4. After approval, publish an immutable index snapshot and signed catalog metadata. An IDE or CLI can cache it for search and completion. A package installed by name must resolve against a trusted index. Direct, unreviewed GitHub imports need an explicit trust decision and an immutable revision.
5. Resolve dependencies once and check every archive before extraction. Record the commit, content digest and complete dependency graph in `silicts.lock.json`. Prefer explicitly uploaded release assets. GitHub's [generated source archives](https://docs.github.com/en/repositories/working-with-files/using-files/downloading-source-code-archives#stability-of-source-code-archives) may be recompressed. Never treat a mutable branch or tag as a lock.
6. Apply the same scopes as [native libraries](../../native-libraries-guide.md#manage-libraries-in-a-standalone-app). Install locally unless `--global` is explicit. Select shared versions per application. Keep machine paths out of project locks. An offline restore must identify missing packages without making a network request.

Proposed developer experience, pending the registry stage:

```text
silicts library search environment
silicts add @maker/environment --version 1.2.0
silicts restore --locked --offline
```

## Release automation gates

| Event | Checks and output | Access |
| --- | --- | --- |
| Current managed library changes | Windows CLI tests, local and global dependency checks, offline Arduino fixtures and header snapshots | Read-only CI |
| Extension changes | Test commands and inspect the installable VSIX | Read-only source access |
| Manual Marketplace publication | Publish the checked VSIX from `main` for an exact version | Isolated `vscode-marketplace` environment with GitHub OIDC |
| Windows build on `dev` or `main` | Build, stage, test and sign the Windows preview with Sigstore | Build has read access only. The isolated signing job can write attestations. |
| Proposed release candidate | Build each supported host, create an inventory and archive, verify offline relocation, restore, simulation and native examples on clean machines | Isolated builds without release secrets |
| Proposed device release | Compare firmware built with installed and source tools. Exercise an explicitly assigned board and verify memory reports, upload and monitor | Trusted device lab |
| Proposed promotion | Confirm licenses, notices, signing authority, version and approvals. Sign and promote the tested bytes once. Verify a fresh install, update and rollback | Protected release environment |
| Proposed library submission | Validate metadata and examples in isolated CI, review publisher and code, then sign and publish the approved catalog snapshot | Separate untrusted checks and protected publishing |

Do not expose release signing on pull requests. A normal development push must never publish binaries, change the stable channel or flash a board.

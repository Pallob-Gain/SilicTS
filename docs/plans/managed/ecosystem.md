<!-- SilicTS product planning. Project license not selected. -->

# Editor, documentation and community packages

[Product plan](README.md) · [Installation](distribution.md) · [Projects](projects.md)

**Proposal.** Start with a small VS Code experience alongside the CLI. Discover [the project kind and settings](projects.md#how-the-ide-recognizes-a-project) from `silicts.json`. A user should be able to edit a project, understand an error and find a working example before installing a chip core.

## One reference for every interface

| Source of truth | What we generate or expose |
| --- | --- |
| Public SDK exports, declarations and JSDoc | Signatures, overloads, types, descriptions, defaults, units, constraints, errors, deprecations and examples |
| Compiler settings, language rules and diagnostics | Project schemas, allowed options, numeric widths, stable error IDs and suggested corrections |
| Board, core, driver and binding manifests | Available aliases and capabilities, simulator differences, target support and required hardware resources |
| Tested examples and authored guides | Task-based walkthroughs with prerequisites, expected output and a link back to source |

Generate versioned Markdown, searchable JSON and editor metadata from the same release inputs. Include public `@silicts/*` aliases, global numeric types, TSX attributes, component events and installed library declarations. [SDK bindings](../../../sdk/catalog.mjs) alone do not cover ambient declarations such as [UI](../../../sdk/ui.d.ts). Preserve declaration identity for the compiler. Filter private APIs and attach availability to the selected version.

Start the documentation site with **Get started**, **Build an app**, **API reference**, **Boards and drivers**, **Libraries and FFI**, **Troubleshooting** and **Contribute**. Keep internal performance plans and ABI history under contributor material. Migrate existing [guides](../../README.md) incrementally, redirect old links and show a version selector. Include the offline reference with the engine.

### A test case for the complete experience

1. In a TSX project, type `<Slider `. Suggest supported props and provide the callback type and value constraints on hover. Open a tested example without internet access.
2. Type `target.pins.` in a hardware project. Offer the selected board's aliases. After changing boards, invalidate stale suggestions and explain unavailable resources. Let the compiler decide whether a particular use is valid.
3. Introduce an unsupported numeric assignment. Require matching diagnostic codes and positions in the saved file, terminal and editor. The editor must also check unsaved buffer content.
4. Query the same API from the CLI and a coding assistant. Verify the same import, signature, board availability, version and example. Add an intentionally unavailable symbol and check that lookup explains its absence.

### IDE and AI integration

- Extend [the current TypeScript plugin](../../../tools/typescript-plugin/index.cjs) and [extension](../../../tools/vscode-extension/README.md). Replace checkout-relative imports with a version-matched compiler service. Preserve strict numeric checking, unsaved edits, completions and type hints. Generate editor settings from the active SDK, including `noLib`, the primitive and base declarations, and TSX aliases. Plain `tsc` cannot replace SilicTS checking.
- Use [VS Code task discovery](https://code.visualstudio.com/api/extension-guides/task-provider) for run, build and upload. Add board and port selectors, device logs, diagnostics and explicit cancellation. Honor [Workspace Trust](https://code.visualstudio.com/api/extension-guides/workspace-trust). A restricted project may expose static documentation but cannot start project code, downloads or device actions.
- Offer local version-aware queries for symbol search, board capabilities, examples and diagnostic explanations. Start with structured CLI output. Consider a read-only Model Context Protocol adapter after these queries stabilize. Return relevant excerpts and source links. Do not send project files, keys, serial output or credentials to an external model automatically. No build, installation or flash authority is required for lookup.
- Test the installed project on a clean machine. Compile public snippets with the pinned engine. Check links, unknown exports, outdated signatures and example prerequisites in CI. Check device-only examples against their actual target. Label simulator, build and physical verification separately.

## Contributing without maintaining a compiler fork

| Contribution | Minimum submission | Review |
| --- | --- | --- |
| Board for a supported chip | Board JSON, pin provenance, memory, defaults and a starter | Validate pin conflicts, driver compatibility, example build and declared hardware evidence |
| Driver | Existing driver contract, native sources, dependencies and test example | Review resource ownership, release and error paths, target compatibility and omission from unrelated firmware |
| TypeScript library | Public exports, version, license, documentation and example | Check supported language subset, minimum SDK, dependency lock and offline restore |
| C/C++ or Arduino library | Pinned source, bindings or recipe, platform needs and a supported API list | Validate ABI and widths, compile and link for the advertised targets, test callbacks where used |
| Chip core | Target ABI and tool manifest, runtime and hardware port, build, verify, upload and monitor integration | Exercise compiler and runtime conformance, minimal board bring-up and physical I/O. New CPU backends may require compiler work. |

Start with local packages and the existing [board guide](../../board-and-driver-guide.md) and [binding workflow](../../native-libraries-guide.md). Offer templates, a local validator and a package preview that runs the same checks as the registry. A board using supported components should require no compiler patch. A chip core is executable platform support. A board file alone cannot add a new CPU.

Use a reviewed Git registry for discovery. Authors own their repositories and submit a release with a namespaced ID, immutable source, checksums, host and target support, dependency constraints, notices and a maintainer contact. Validate metadata before fetching executable components. Run untrusted submissions in isolated CI without publishing credentials or connected devices. Require maintainer review for executable packages. Retain old releases for locked projects and display withdrawn or incompatible versions clearly.

Label Arduino results **verified on device**, **build tested**, **adapter required** or **unsupported**. Demonstrate the existing TFT_eSPI recipe. Do not promise arbitrary Arduino APIs will bind automatically. Keep the catalog independent of the firmware, and link only selected features into the application.

This approach draws on [Arduino's board index](https://docs.arduino.cc/arduino-cli/package_index_json-specification/), [library registration by pull request](https://github.com/arduino/library-registry) and [PlatformIO package management](https://docs.platformio.org/en/latest/core/userguide/pkg/index.html).

## Public launch checklist

- Pair the GitHub headline with a short walkthrough of the simulator and the same TSX app on hardware. Offer a no-board quick start, one purchase-independent hardware tutorial and a compatibility matrix.
- Include examples for a headless sensor, a touchscreen and a networked device. State prerequisites and tested versions. Use the existing logo and make the first action obvious.
- Publish contribution guides, starter issues for boards, examples and docs, review expectations, license and notices, support routes and a release policy.
- Pilot with first-time users and one independent package author. Record install failures, first interaction time, successful rebuilds and time to a first package submission. Use opt-in feedback. Fix the largest observed obstacles before wider promotion.

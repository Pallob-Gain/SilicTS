# Moddable reference

The intact source tree in `moddable/` comes from the repository's original checkout:

- Upstream: https://github.com/Moddable-OpenSource/moddable
- Commit: `61c84af99c4f6b4ee191862fa1d07cb284caaf50`
- Reported SDK version: 10.1.1

SilicTS starts with a fresh Git history as of 2026-11-28. The inherited history was saved in a verified local Git bundle before replacing the `public` branch; it is not part of the new published history. The existing `upstream` remote remains available locally for reference. This history migration does not alter the contents of the original files. All 8,543 original tracked files were checked against the baseline Git blob hashes after relocation. The root `.gitattributes` preserves 36 upstream files whose committed content intentionally includes CRLF, preventing automatic normalization when those files are staged at new paths.

The reference is not a dependency of the SilicTS project. Its license headers, license texts, contributor instructions, and build configuration remain with it. When using its tools, set `MODDABLE` to the absolute `reference/moddable` directory, not the SilicTS repository root.

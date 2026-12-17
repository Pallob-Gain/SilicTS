# SilicTS TypeScript diagnostics

In this checkout, `npm install` links `@silicts/typescript-plugin` next to the pinned TypeScript package. In VS Code, run **TypeScript: Select TypeScript Version** and choose **Use Workspace Version**. The language service must run on Node 22.12 or newer for synchronous ESM loading.

Open a project file and try `function check(a: u8[]) { const values: i32[] = a; }`. Diagnostic 98019 confirms the plugin is active. Hover over an inferred numeric variable to see its machine type. The plugin also supplies numeric types in local completion details and type hints.

The open file is the entry unless the nearest `silicts.json` lists `entries`. Each entry and its imports use the target and warning settings found from that entry. Shared diagnostics appear once. Related information names an entry when a diagnostic applies to only part of the project.

The extension manifest in this folder contributes the plugin through the VS Code TypeScript service. To use this source checkout as a development extension, link the local dependency with `npm install --offline --ignore-scripts --no-audit --no-fund` **in this folder**, then launch VS Code with `--extensionDevelopmentPath=<absolute path to tools/vscode-extension>`. Keep the plugin linked to this checkout so it can load the matching compiler. Enable it in another workspace with a `silicts.json` at the root or an `@silicts/typescript-plugin` entry in the project's `compilerOptions.plugins`.

Run `node tools/typecheck.mjs --project tsconfig.json` for the command-line check. Ordinary `tsc` does not load language-service plugins.

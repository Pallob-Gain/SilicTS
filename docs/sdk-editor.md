# SDK reference and project checks in VS Code

Open a [SilicTS application](vscode-guide.md) in a trusted local VS Code window. Use **Ctrl+Shift+P** to run these commands.

| Command | What you get |
| --- | --- |
| **SilicTS: Browse SDK Reference** | Search public imports, symbols, built-in boards, numeric types and starter code. The reference works offline, even before you install a toolchain. |
| **SilicTS: Open Project Context for AI** | A read-only Markdown summary of this project’s board, the bundled SDK, global number types, public exports and a starter. |
| **SilicTS: Check Project** | Run a complete check in a terminal with the selected toolchain. Use this to investigate setup errors. |

## Find a control and its callback

Run **Browse SDK Reference** and search for `Slider`. The `@silicts/ui` result shows the allowed range, direction and `onChange` type. Search for `@silicts/ui` to open all its exports. **Starter projects** includes both files for Touch Counter.

The [reference generator](../tools/editor-reference.mjs) uses TypeScript to follow re-exports, preserve overloads and include SDK comments. It reads the [board catalog](../hardware/boards), [numeric guide](numeric-types.md) and [starter sources](../templates) when packaging the extension. The reference displays its own SDK version. The project lock may select another version. Check **Go to Definition** in your application to inspect the installed declarations for that version.

## Check saved files

After **SilicTS: Set Up SilicTS**, save a TypeScript, TSX or JavaScript file in the app. Saving `silicts.json` or `silicts.lock.json` also triggers a check. The extension waits briefly to group saves. It checks the nearest app and runs `silicts check --offline --json`. In an app with several entries, saving an entry checks that entry. For a shared file the CLI selects its usual default.

Open **View → Problems** and filter for `SilicTS`. Select an error or warning to jump to the reported location. In a scratch Hello app, try saving `const count: number = 1;`. Diagnostic 98017 highlights `number`. Change it to `int` and save to clear the error.

Checks read saved files. The TypeScript language service continues to provide editing feedback between saves. An edit cancels an outdated SilicTS check. Save all relevant files after an active SilicTS task finishes. Checks use cached dependencies, verify the generated package and may refresh files under `out/`. They do not flash a device, launch the simulator or install libraries. Turn off **SilicTS › Check On Save** in settings if you prefer manual checks.

## Share only the context you choose

Open a project file, run **Open Project Context for AI** and review the resulting Markdown tab. For a built-in board, it includes the chip, pin aliases, reserved pins, default drivers and drive names where available. For an unfamiliar board, consult its installed definition. A version warning means you should confirm the lock and installed declarations before using the example.

Copy the relevant section into your chat or use **Save As** to save a copy explicitly. A useful combination for a UI question is the board summary and the specific widget declaration from **Browse SDK Reference**. The extension uses the selected built-in board and a version comparison to compose the summary. It excludes application source, dependency settings, machine paths, logs and credentials. It writes no project instructions and sends nothing to a chat service.

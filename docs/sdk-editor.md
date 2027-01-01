# SDK reference and project checks in VS Code

Open a [SilicTS application](vscode-guide.md) in a trusted local VS Code window. The extension uses the nearest saved `silicts.json` to identify the app and board.

## Get help as you type

Import `Slider` from `@silicts/ui` in a TSX component. Hover over `Slider` for a complete component example, or press **Ctrl+Space** inside the opening tag to see the remaining props. The same reference works with imports such as `Slider as Volume` and namespace imports such as `import * as controls from '@silicts/ui'`.

A slider displays an integer percentage from 0 to 100. Assign the new value from `onChange` to the same state used for `value`. To make the slider vertical, make its height greater than its width. Hover over `style` for the default dimensions and colors.

For hardware, import `target` from `@silicts/target` and type `target.pins.` to see the selected board’s aliases. Each suggestion shows its GPIO and any reservation. Two aliases may name the same physical pin. Hover over `gpio.output` or `adc.open` from `@silicts/hardware` for setup help.

Press **Ctrl+Shift+P** and run **SilicTS: Browse SDK Reference** to look up a symbol, module, board, numeric type or starter project offline. The reference shows the SDK version packaged with the extension. If your project pins another version, use **Go to Definition** for its installed declarations.

## Check an unsaved file

In a TypeScript file, try `const count: number = 1;`. The editor highlights `number` with SilicTS diagnostic 98017. Press **Ctrl+.** and choose `int` for this counter. Use `f32` for a single-precision fraction or `f64` for double precision. No code changes until you choose an edit.

| What the editor finds | What to check |
| --- | --- |
| Unsupported `any`, `unknown` or `number` annotation | Choose a concrete type, closed union or an appropriate numeric type. |
| Unknown alias, reserved GPIO or unavailable pin | Open the board reference from **Quick Fix**. Match the wiring and pin capabilities before changing the source. |
| Conflicting pins or controllers | Follow the line number to the earlier claim. Share a handle for the same bus or choose a separate resource. |
| ADC, LEDC, UART, I²C, SPI or encoder configuration | Check the board’s ADC1 pins, LEDC channels, available ports and required pin capabilities. |
| Display driver or connection | Check the onboard driver and transport. A local driver may be absent from the bundled catalog. |
| Argument mismatch on an imported `@silicts-libs/` function | For TypeScript errors 2345, 2554 or 2769, **Quick Fix** opens guidance on checking the generated binding and C header. |
| Missing chip core reported as SIL1501 | **Quick Fix** opens the chip core picker. Review the core and confirm installation explicitly. |

The live checker parses open source buffers in memory and reads the bundled SDK reference. It runs without a CLI installation. It handles direct SDK imports, simple scalar constants and literal configuration objects within that file. Board checks use built-in profiles. Use the full compiler for installed custom boards, dynamic expressions, shared resources across files, default device wiring and native bindings. Declaration files, generated output and buffers over 1,048,576 characters are skipped. Turn off `silicts.liveDiagnostics` to keep reference lookups and disable the live checks.

## Check saved files

After **SilicTS: Set Up SilicTS**, save a TypeScript, TSX or JavaScript file in the app. Saving `silicts.json` or `silicts.lock.json` also triggers a check. The extension groups nearby saves and runs `silicts check --offline --json`. In an app with several entries, saving an entry checks that entry. For a shared file the CLI selects its usual default.

Open **View → Problems** and filter for `SilicTS`. Select a diagnostic to jump to its location. An edit cancels an outdated check. Save all relevant files after an active SilicTS task finishes. The offline compiler checks cached dependencies, verifies the generated package and may refresh files under `out/`. It never flashes a device, launches the simulator or installs libraries. Turn off `silicts.checkOnSave` for manual checks with **SilicTS: Check Project**.

## Share only the context you choose

Run **SilicTS: Open Project Context for AI** from a project file and review the read-only Markdown tab. It includes built-in board capabilities, pin aliases, reservations, default drivers, numeric types, native binding guidance, public exports and a starter. For an unfamiliar board, consult its installed definition. A version warning means you should verify the lock and installed declarations before using the example.

Copy the relevant section into your chat or use **Save As** to save a copy explicitly. The extension excludes application source, dependency settings, machine paths, logs and credentials. It writes no project instructions and sends nothing to a chat service.

## Generate the reference from a checkout

Run `npm run docs:sdk` to create `out/sdk-reference/README.md`, linked Markdown pages and `sdk-reference.json` for a documentation site or local tools. The [generator](../tools/editor-reference.mjs) follows TypeScript re-exports and overloads, reads JSDoc, options, component props and examples, and combines them with [board and chip profiles](../hardware), [numeric guidance](numeric-types.md) and [starters](../templates). The VSIX uses the same snapshot format. Regenerate the pages after editing SDK declarations.

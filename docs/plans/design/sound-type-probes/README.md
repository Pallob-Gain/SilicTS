<!-- SilicTS planning document. Project license not selected. -->

# Sound-type probes

These are the probe programs of the strict-typing study (2026-12-11 night). They show that each counterexample in [sound-types-study.md](../sound-types-study.md) (C1-C9) gets past today's compiler, and what happens when the program runs. Stage S1a turns every one of them into a rejection fixture in `tests/sound-types.test.mjs` (see [roadmap.md](../../roadmap.md#62-s1a-sound-rules-as-compile-errors)).

They were copied from the scratch folder `sound-types/adv/`. The compiled `.uvm` probe packages (`pkg/`, `pkg2/`, `pkg3/`) were not copied.

Two changes were made so the copies run from any checkout:
- The import of the compiler is now relative: `../../../../compiler/index.mjs`.
- The output folder is now `out/sound-type-probes/<pkg>` under the current directory. It was a scratch path.

`widen.mjs` also finds the repository root from its own location. The probe bodies are unchanged.

## Files

| File | What it is |
|---|---|
| `adv.mjs` | First probe set (46 programs; accepted ones written to `pkg/`): numeric kinds flowing into `number` (C1), optional parameters, thenables (C3), `void` (C4), generators (C5), implicit index signatures (C7), arrays, enums. |
| `adv2.mjs` | Second set (21 programs, `pkg2/`): `void` narrowing, TDZ (C9), thenable resolve/return, `typeof` on kinds, destructuring past the end, index-signature and `Map` variance (C8), getter/setter splits, JSON.stringify results (C6). |
| `adv3.mjs` | Third set (5 programs, `pkg3/`): kind arithmetic through inference, generics, objects and packed arrays. |
| `harness.mjs` | `run(probes, sub)`: compiles each probe with `compileSource(body, { fileName, target: 'desktop' })` and prints `ACCEPT name` or `REJECT name: message`. `adv2.mjs` and `adv3.mjs` use it; `adv.mjs` has the same loop inline. |
| `compile.txt` | The compiler's verdicts for the `adv.mjs` set as it stood that night: 36 accepted, 10 rejected. |
| `run-decoded.txt` | What the accepted `adv.mjs` probes printed on the desktop runtime: console lines and fatal traps (36 packages). |
| `run2-decoded.txt` | The same for `adv2.mjs` (18 packages). Its raw capture was damaged in transit (CRC mismatches), so only the printable bytes of each frame are shown. They are still enough to read each probe's `typeof` result. |
| `widen.mjs` | A TypeScript-API scan of `examples/` and `sdk/` that counts sites where a numeric-kind expression (`u8`, `i32`, `f32`, ...) flows into a plain `number` context. It never reads `examples/*/config.ts`; it substitutes `config.example.ts`. |
| `widen.txt` | Its output: 29 sites, all in `examples/music`. S1a's migration list uses it. |

## How they were run

1. **Compile.** From any working directory, run `node <this folder>/adv.mjs`. Optional probe names restrict the run. `adv2.mjs` and `adv3.mjs` take no arguments.
   - Each accepted probe is written as `<cwd>/out/sound-type-probes/<pkg>/<name>.uvm`.
   - The ACCEPT/REJECT lines go to standard output; that night they were saved as `compile.txt`.
2. **Run.** Each accepted package was run headless on the desktop runtime, `target/release/uvm-runtime.exe <package>` (build it with `cargo build --release -p uvm-runtime`). Then each output was appended to one capture file under a `== <name>.uvm` heading.
   - The runtime writes binary host-protocol frames ([host protocol v1](../../../spec/host-protocol-v1.md)).
   - The exact shell loop was not preserved.
   - The `*-decoded.txt` files were produced from the raw captures with `decodeOutput` from `tools/protocol.mjs`.
3. **Scan.** `node <this folder>/widen.mjs > widen.txt`. It only reads the repository.

Run them from a scratch directory, not from the repository root, so the packages land outside the tree. Results change as the compiler changes. After S1a, every probe that demonstrates a hole must print `REJECT` with the rule's message.

A smoke run of the copies on 2026-12-11 worked against the main checkout's compiler, which then had phases 1 and 2 applied. `adv3.mjs` compiled and `widen.mjs` reported the same 29 sites.

## Reading the results

- **A `failure` line** such as "primitive integer cannot cross a number boundary without precision loss" means the hole reached run time, and a runtime check caught it. The design's aim is that the compiler rejects the program instead, so native code can trust the type and drop the check.
- **A `log` line** whose `typeof` contradicts the static type (for example `voidToNever string`, or `arrayLengthGrow undefined` for a `number`) means the hole is silent today.

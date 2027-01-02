# Desktop prototype

The initial Python/Tk host described here is now archived. [Decision 0006](0006-rust-desktop-host.md) documents the native Rust replacement; the original VM/compiler boundaries continue to apply.

Status: implementation choice for the first milestone, not a final production architecture.

> **Historical scope:** This record describes the original direct-TSX/UVM1 desktop milestone. [Decision 0002](0002-entry-and-hardware.md) extends it with explicit `main.ts` startup, optional GUI, local imports, compile-time target and SPI/I²C/display declarations, bounded logging, and simulated GPIO under [UVM2](../spec/package-v2.md). Legacy direct `App.tsx` compilation and UVM1 loading remain supported. References below to hardware/native capabilities as future work describe the original milestone: the bounded desktop log/GPIO subset now exists, while general native calls, physical drivers and ESP32-S3 execution remain future work. The original choices and acceptance criteria are retained here as history.

## Objective

Compile the real TSX counter into a binary package, load it through a verifier, execute its handlers, and update retained native widgets without a microcontroller. Establish the entire source-to-execution path before expanding the language or writing a large device integration layer.

## Choices

- TypeScript 5.9.3 supplies the desktop parser and semantic checker through a stable, pinned compiler API. A uVM-specific lowering pass rejects syntax the runtime cannot support. Neither `eval` nor generated JavaScript executes the application.
- A small Rust register interpreter uses tagged scalar values. It is deliberately independent of XS, Tk, LVGL, and ESP-IDF. The standard library is acceptable for this desktop milestone; an embedded allocation/platform interface is not yet implemented.
- Fixed 8-byte prototype instructions keep decoding and validation straightforward. This differs from the vision document's possible 32-bit encoding. The format is experimental; compare instruction density and dispatch costs before choosing a production encoding.
- Widget metadata and binding/event function references are package sections. No LVGL handles or pointers are embedded in bytecode. General native-call instructions and hardware capabilities are future extensions.
- Component state is statically allocated per mount. The compiler lowers handler references to those state IDs. This supports the counter's captures without pretending to implement arbitrary closures or an object garbage collector.
- Scalar signals use dynamic dependency collection. An event completes before a deduplicated binding flush. Read-only bindings cannot mutate state. Component disposal currently means disposal of the entire application; dynamic component scopes and keyed lists are later work.
- Python/Tk supplies an initial native desktop renderer because it is available in the development environment and lets us validate real interaction immediately. All application computation remains in Rust. The transport uses bounded commands and line-oriented JSON replies; this diagnostic host protocol is separate from the portable binary format.
- The prototype used the [Moddable SDK](https://github.com/Moddable-OpenSource/moddable/tree/61c84af99c4f6b4ee191862fa1d07cb284caaf50) as a reference. SilicTS builds and runs independently. The original checkout remains in Git history.

## Acceptance checks

- Compile the example and execute the emitted package with its source unavailable to the runtime.
- Clicking Increase changes the counter and double text properties while preserving widget IDs and native widget objects.
- Multiple state writes within a handler cause one binding flush. Conditional reads replace dependencies so inactive states do not trigger a binding.
- Reset/dispose/remount do not accumulate subscriptions or event registrations.
- Reject incompatible/truncated/corrupt packages, invalid references and jumps, and uninitialized register reads.
- Exhaust an instruction budget for cyclic bytecode, report the fault, and recover through reset.
- Close the simulator cleanly and reap its child process.

## Remaining architecture decisions

The production ISA (including custom bytecode versus a WebAssembly-based runtime), embedded memory manager, native ABI expansion, renderer backend, and scheduling model are not settled by this prototype. A representative benchmark and a small ESP32-S3 Rust/LVGL build should precede a substantial hardware implementation. The exact board, display controller, touch controller, memory capacities, and target latency are needed for that milestone.

The simulator verifies application behavior. It provides no evidence of real-time deadlines, physical display bandwidth, or microcontroller memory fit.

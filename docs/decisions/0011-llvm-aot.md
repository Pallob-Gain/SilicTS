# 0011: LLVM ahead-of-time compilation and shared runtime services

Status: accepted; initial implementation targets native desktop executables. ESP32-S3 firmware and LVGL integration remain subsequent milestones.

## Context

uVM packages contain verified executable instructions and static application metadata. The interpreter provides useful portability and a reference for testing language behavior, but the application should also be able to execute as native machine code. The user selected LLVM as the first AOT backend; generating C is a possible later backend, not an intermediate stage of this implementation.

Ordinary function calls, reference-counted Error/buffer/GPIO identities, application exceptions, and resource limits already have defined behavior. Native compilation must preserve these contracts. It must not rename an interpreter executable or embed a bytecode dispatch loop and describe that as AOT.

## Decision

Keep the existing TypeScript/TSX frontend and UVM1-9 formats. A separate Rust `uvm-aot` crate consumes packages through the runtime's existing verifier, creates a backend-independent representation, and emits textual LLVM IR. The LLVM toolchain compiles that IR to target object code; the native linker combines it with runtime support and a platform entry point.

Generated application functions use native branches and direct function calls. Dynamic values and operations use named runtime helpers. Those helpers share semantics with the interpreter, including exact instruction accounting, type checks, state dependencies, hardware identities, console output, and bounded value storage. AOT does not add unsupported TypeScript syntax or enlarge the set of native imports accepted by a package.

The native interface uses an opaque execution context and fixed-width C-compatible arguments and status values. Rust enums, `String`, `Rc`, and `Result` layouts do not cross that interface. C-compatible calling conventions allow native libraries to connect without translating the application to C. Reference-counted identities remain runtime-owned; a tracing garbage collector is not required for this milestone.

Explicit application throws propagate through generated control flow and run compiler-lowered `finally` blocks in the same order as interpreted execution. Fatal type, instruction, stack-depth, and allocation traps bypass application handlers. No Rust or C++ exception unwinds through generated application frames. Runtime cleanup, panic reporting, and reset remain independent of application cleanup.

Use a pinned LLVM toolchain for the first supported native host. Compile textual IR rather than exchanging LLVM bitcode between unrelated toolchain releases. Check the host ABI against Rust's target before linking. For ESP32-S3, an explicitly selected Espressif Xtensa compiler and linker can perform an early object/link compatibility probe. Such a probe is not a firmware build or a claim about an embedded runtime port.

## Validation

Run matching packages and command sequences through interpreted and AOT execution and compare observable snapshots, logs, state, GPIO changes, serial bytes, exception locations, cleanup, and resource-limit behavior. Exercise all supported instructions, helper calls, reactive callbacks, reset, and disposal. Benchmark optimized builds separately from compilation and process startup, report the workload and toolchain, and do not interpret desktop measurements as MCU performance.

## Consequences and remaining work

Implementation update: [0012](0012-firmware-lvgl-and-native-libraries.md) extends this first milestone with reference ESP-IDF firmware, shared LVGL rendering and generated third-party bindings. The original scope discussion below records the order in which these features were introduced.

LLVM is a build dependency for AOT, not for ordinary bytecode execution or every SDK user. AOT applications retain runtime support for dynamic values and hardware operations. Native compilation alone does not guarantee smaller binaries or faster execution; measurements must establish the effect for each workload.

The default simulator still uses its GTK4 shell and Cairo/Pango canvas. LVGL is the selected future standard display implementation. Additional graphics and other native libraries can use the binding interface, but automatic C++ wrapping, package recipes, and `add arduino TFT_eSPI` are separate work; this decision does not claim those features exist.

Physical peripheral drivers, the Rust runtime's embedded platform port, ESP-IDF integration, final firmware linking, and device deployment remain required before native ESP32-S3 applications can run. A future C backend can consume the same backend-independent representation without changing the public SDK.

See the [AOT guide](../aot-guide.md) for commands, supported behavior, and toolchain probes.

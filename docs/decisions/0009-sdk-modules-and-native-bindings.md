# 0009: Executable SDK modules and versioned native bindings

Status: accepted; first milestone implemented for ordinary source functions and GPIO. [Decision 0010](0010-sdk-resource-definitions.md) extends module ownership to the remaining static resource setup and UART operation/callback definitions.

## Context

The original compiler recognizes SDK calls and implements most configuration behavior itself. Declaration files supply types but cannot supply reusable runtime logic. Adding a simple GPIO helper should not require another compiler special case.

## Decision

Resolve registered SDK source modules through the same TypeScript program and function linker as application modules. Compile reachable named synchronous functions to ordinary bytecode calls. Keep language operations in the compiler, reusable logic in source modules, and hardware access behind exact, versioned native declarations.

The SDK catalog records trusted source paths, declaration identities, native signatures/effects, and static resource configuration descriptors. GPIO schemas and defaults move into its build descriptor. Build descriptors process inert configuration; application source is never evaluated in the build host. Hardware capability/conflict checks remain in the hardware catalog. Native read/write implementations remain in Rust.

UVM9 appends callable signatures and native imports to the existing package tables. Explicit bounded VM frames support arguments, returns, recursion, and cross-call exception propagation without host recursion. The compiler and verifier enforce transitive binding purity. GPIO values are opaque, mount-owned identities rather than arbitrary objects or pointers.

## Consequences and migration

Adding helpers composed of supported language operations and existing bindings needs only TypeScript source and exports. Adding a native operation requires coordinated SDK metadata, Rust registry/implementation, and tests. Static resource setup remains an explicit build-time facility; this milestone does not introduce general objects, closures, or dynamic resource creation.

GPIO is the first complete source-module/native-binding path. The subsequent resource-binding migration moves SPI/I2C/UART/display configuration and UART static operations into SDK definitions. UI retains its dedicated lowering. Direct static GPIO operations can retain their old encodings, and older packages remain supported. The first runnable proof is the modules example, with an ordinary application helper calling the SDK's ordinary `toggle` helper and the native GPIO bridge.

See the [modules guide](../modules-guide.md) for supported source syntax and the [UVM9 contract](../spec/package-v9.md) for binary details and bounds.

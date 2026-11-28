# 0010: SDK-owned resource definitions and static native bindings

Status: accepted; implemented for GPIO, SPI, I2C, UART, and display setup, plus UART operations and callbacks.

## Context

The first source-module milestone moved GPIO helpers and setup rules into the SDK, but left SPI/I2C/UART/display option lists, port parsing, and dispatch in the compiler. That still made the compiler responsible for library behavior. A source helper pipeline alone did not resolve this separation.

## Decision

Each SDK module contributes a source entry, exact declaration identities, and trusted build definitions. The SDK catalog aggregates these contributions. The compiler's binding registry resolves declarations by TypeScript symbol identity, issues immutable resource handles, and registers resources in declared collections or singleton slots.

Resource configuration functions own field validation, defaults, and normalization. They receive statically evaluated data and a narrow resource-resolution context; application source is not evaluated by the compiler host. Display connection setup can inspect registered bus metadata through that context without knowing the compiler's private handle representation. Selected-target capability and conflict validation remains in the hardware catalog.

UART method descriptors bind exact interface members to existing VM instructions and argument signatures. Callback descriptors define typed parameters, event-context instructions, exclusive registration groups, and package destinations. The compiler retains shared syntax/type checks and generic lowering for these operations. It does not dispatch UART behavior by method-name strings.

## Consequences

Changing an SDK resource default or adding an alias to a registered constructor requires no compiler branch. Adding supported helper logic still uses ordinary TypeScript bytecode compilation. New hardware capabilities or new VM operations require corresponding hardware/runtime support; metadata cannot manufacture a missing backend.

Static setup remains a build stage. Resource constructors cannot run inside helpers or callbacks, and this change does not add general runtime objects or bus/UART/display handle parameters. GPIO runtime handles and ordinary functions continue using UVM9. UART native methods continue using their existing static-resource instructions, so existing package versions, callback semantics, and binary encodings remain compatible.

The TSX renderer, reactive state, console, Error, and buffer operations retain dedicated lowering. Their separation from resource schemas is explicit; this decision does not claim every language or UI primitive is a source-library implementation.

See the [modules guide](../modules-guide.md) for concrete source and descriptor locations.

# uVM native library ABI v1

The C declaration is [uvm_native.h](../../native/include/uvm_native.h). The Rust declaration is `uvm_runtime::native::{Call, AbiValue, Binding, Type}`. Both use the platform C ABI and pointer width; native objects must match the target of the Rust runtime. This ABI does not change UVM9 package bytes.

A host supplies a trusted static `Binding` array before decoding through `Package::from_bytes_with_registry` or `Package::from_reader_with_registry`. Legacy readers supply an empty external registry and continue recognizing built-in GPIO imports. Unknown name/version pairs fail package validation before application startup. Registries are limited to 256 descriptors; packages retain UVM9's 64-import limit. Names and library identifiers are at most 128 bytes, versions are nonzero, and built-in `uvm.` names cannot be replaced. Duplicate descriptors or conflicting per-library cleanup functions are rejected.

Each binding contains a name, version, library identity, at most 32 parameter types, one result type, synchronous function pointer, and optional cleanup pointer. Type signatures and identities contribute to the compiled-program identity. Bindings supplied to the package loader are trusted host capabilities, never inferred from an application type assertion.

`Call` fields, in declaration order:

| Field | C type | Meaning |
| --- | --- | --- |
| `abi_version` | `uint32_t` | Exactly 1 |
| `arguments` | `const uvm_native_value*` | Borrowed array for this synchronous call |
| `argument_count` | `size_t` | Validated count, at most 32 |
| `result` | `uvm_native_value` | Callee-written result |
| `state` | `void**` | Per-library, per-mount state slot, initially null |
| `error` | `const uint8_t*` | Borrowed diagnostic bytes on failure |
| `error_len` | `size_t` | Diagnostic byte count, at most 64 KiB |

Values contain `kind: uint32_t`, `number: double`, `data: const uint8_t*`, and `len: size_t`. Tags are 0 void/null, 1 number, 2 Boolean, 3 UTF-8 string, and 4 immutable buffer. Boolean numbers must be exactly 0 or 1. String/buffer arguments are borrowed and cannot be retained or mutated. Returned bytes and diagnostics must remain valid until control returns to the runtime and it copies them; strings require valid UTF-8 and returned byte payloads are limited to 64 KiB. Null data is valid only for zero length. Application values cannot contain pointers.

UVM11 ArrayBuffers and binary views also satisfy the buffer parameter type without changing this ABI. A view exposes only its byte offset/length, not the entire backing store. The runtime holds a read borrow of mutable backing memory until the synchronous call returns. Native code must not retain or mutate that memory or reenter the VM. Aliased arguments share storage without a copy for each alias. Results remain copied immutable SerialBuffers; applications can call `Buffer.from(result)` for writable storage.

The function returns status 0 for success and nonzero for a fatal native error. The runtime checks the declared result type and bounds after success. All errors become fatal VM traps, bypassing application handlers/finalizers while preserving runtime and platform cleanup. Native functions must not unwind across the ABI. Generated C++ wrappers catch C++ exceptions when exception support is enabled and return an error status.

The runtime owns at most 64 per-library state slots. All bindings with the same library identity share one slot in one mount. When that mount is released, the registered destructor runs once for each nonnull slot. The destructor must neither unwind nor reenter the disposed VM. Hardware shutdown remains a separate platform responsibility. Native memory allocations and wall-clock call duration are outside the managed-value and instruction budget; native implementations are trusted, bounded host code.

Build tools generate registry TSV rows as `name<TAB>version<TAB>library<TAB>comma-separated-parameter-types<TAB>result-type`. This is build metadata consumed before emitting AOT; it is not accepted from an executing application. Generated Rust registries export `BINDINGS`, and generated wrappers use `uvm_library_NAME_SYMBOL` C symbols. Libraries are selected from verified package imports before target-specific compilation and linking.

# Collections and asynchronous native imports: package v14

Status: experimental implemented contract. UVM14 extends [UVM13](package-v13.md) with bounded Map/Set/iterator values and a separate trusted asynchronous native registry. UVM1–13 remain loadable without changing their encodings or behavior.

## Encoding and verification

The 16-byte header uses magic **`UVME`**, numeric format and package ABI version **14**, payload length and CRC-32. The payload layout is unchanged from UVM13. Collections are runtime values and cannot appear in the constant pool. Packages using new collection operations or asynchronous native descriptors select this version; a scalar switch alone need not raise the package version.

Opcode 55, `VALUE_OP`, gains the operations below. Its existing register/argument-vector encoding remains unchanged. The verifier rejects these operation IDs in older packages, invalid arities, bad registers and invalid call vectors. Unknown operation IDs remain invalid.

| ID | Operation | Argument count |
| --- | --- | --- |
| 160 | New Map | 0 |
| 161 | Map get | 2 |
| 162 | Map set | 3 |
| 163–164 | Map has / delete | 2 |
| 165–166 | Map clear / size | 1 |
| 167 | New Set | 0 |
| 168–170 | Set add / has / delete | 2 |
| 171–172 | Set clear / size | 1 |
| 173 | Create/reuse iterator: source, mode | 2 |
| 174 | Iterator next | 1 |
| 175–177 | Is Map / Set / iterator | 1 |
| 178 | Require an object/array entry for Map construction | 1 |
| 179 | Require a callable for collection forEach, even when empty | 1 |

Iterator modes are 0 default, 1 keys, 2 values, 3 entries, and 4 for-in. Unsupported source/mode combinations fail. A next result is an ordinary `{ value, done }` record. Map entries and Set entry pairs are fresh arrays. An exhausted iterator releases its source and stays exhausted.

Brand checks 175–177 are pure. Other collection operations, including mutable reads and iteration, are effects and are rejected in reactive bindings, directly or through a helper. `switch` and loop exits lower into existing branches and completion handling; AOT uses native branches and the shared value-operation ABI rather than interpretation.

## Collection semantics and bounds

Map/Set keys use SameValueZero, with reference identity for managed objects. Tables preserve insertion order. The current runtime can index larger tables within the managed memory budget. Existing-value updates preserve entry order; reinsertion after deletion appends. Live iterators skip deletions and observe additions until exhaustion. Monotonic entry identities avoid retaining deleted entries as tombstones.

Array iteration observes current length and yields undefined for holes. Strings iterate Unicode code points. Numeric typed-array and Buffer views iterate their visible elements. For-in snapshots own names at each prototype level, rechecks descriptors when visited, suppresses inherited names shadowed by non-enumerable properties and does not invoke getters. Prototype traversal retains its 64-level bound. Custom Symbol protocols and async iterators are not defined by this format.

Maps, sets and iterators participate in the same weak registry, cycle cleanup, 1,024-container limit and 4 MiB managed payload budget as objects/arrays. There is a 65,536-live-entry limit per table; capacity and contained data count against the byte budget. Iterator sources, pending keys and result records remain charged. Reference counting handles acyclic lifetimes; the current runtime also reclaims unreachable cycles through [bounded owner-thread collection](../memory-stability.md). Reset/dispose/panic still severs graphs deferred by the collector.

## Asynchronous native imports

The native import table retains its name/version/arity encoding. The loader resolves an import against separate trusted synchronous and asynchronous registries and rejects ambiguous identities. An asynchronous binding's result describes the Promise's fulfilled value. It cannot be loaded by an older package, nor forged by an application type assertion. The compiled fingerprint distinguishes synchronous and asynchronous import signatures.

`NATIVE_CALL` to an asynchronous binding returns a managed Promise. The provider receives a mount-specific operation ID, versioned operation name and owned copies of scalar/string/buffer arguments. It queues an owned result, rejection or fatal trap. Managed references and callbacks do not cross the provider boundary. No thread is created by this mechanism.

The runtime consumes at most 16 completions per host poll, validates the expected result type, settles the Promise on its owning thread and uses existing microtasks/compiled continuations to resume code. Recoverable rejection follows normal catch/finally semantics; provider invariant traps retain the fatal cleanup policy.

Limits are 64 pending operations and 512 KiB pending request bytes, with at most 64 KiB total arguments per operation. The completion queue holds at most 64 entries and 512 KiB, with at most 64 KiB per outcome. Payload accounting also participates in the shared managed budget. A full queue returns ownership to the provider for bounded retry; it does not silently drop a completion. Duplicate, stale, closed and oversized sends are explicit failures.

Owner-thread cancellation rejects an outstanding Promise only if no completion has been accepted into the queue. An accepted queued completion wins over a later cancellation and retains ownership of its result until owner polling; cancellation returns false without cancelling the provider. This race is decided atomically at the queue. Reset, disposal, panic and runtime drop close the old completion queue before cancelling unfinished provider work and closing all provider resources. Old-generation completions cannot settle a new application's Promise. Providers must clean partial startup failures and keep start/cancel nonblocking. See [native async integration](../native-async-guide.md) for the Rust and descriptor contracts.

The synchronous external C-library ABI v1 is unchanged; its borrowed arguments must still not escape a call. A trusted async provider must copy data and use this separate protocol. This contract does not expose TCP, Wi-Fi or a thread SDK by itself.

## Evidence

- [Runtime collection bounds, mutation and cleanup](../../runtime/src/collections.rs)
- [Control-flow and collection source comparisons](../../tests/collections.test.mjs)
- [Actual LLVM collection comparisons](../../tests/collections-aot.test.mjs)
- [Native async lifetime, queue and ownership tests](../../runtime/src/native_async.rs)
- [Source → package → LLVM native completion comparison](../../tests/native-async-aot.test.mjs)

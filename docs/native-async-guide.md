# Asynchronous native operations

SilicTS supports trusted native operations that return application Promises. A platform starts an operation, keeps its own request data, and later queues a completion. The runtime owner settles the Promise and resumes the application through the existing interpreter or LLVM AOT scheduler.

This is the implemented runtime and SDK integration foundation used by the [Wi-Fi/TCP/HTTP SDK](networking-guide.md). Dynamic network handles and raw resources use [UVM15](spec/package-v15.md); ordinary flat async bindings remain available in UVM14. A general public TypeScript cancellation-token API remains future work; networking exposes explicit socket/server close.

The external C/C++ [native library ABI v2](spec/native-library-abi-v2.md) and compatible ABI1 remain synchronous. Their borrowed arguments cannot be retained after a call, and adding a Promise return type to a generated declaration does not make either ABI asynchronous. The bridge uses a separate trusted registry and platform methods.

## Execution and ownership

```mermaid
sequenceDiagram
    participant App as Compiled application
    participant Runtime as Runtime owner
    participant Native as Platform provider
    App->>Runtime: Call a registered asynchronous import
    Runtime->>Runtime: Copy bounded arguments; create Promise and operation identity
    Runtime->>Native: native_async_start(owned request, completion sender)
    Native-->>Runtime: Start accepted; return immediately
    Runtime-->>App: Promise
    App->>Runtime: await Promise; retain continuation
    Native->>Runtime: Queue owned completion
    Runtime->>Runtime: Poll, validate identity/type, settle Promise
    Runtime-->>App: Resume native or interpreted continuation
```

The bridge creates no threads. A provider may use an existing platform task, event loop, or worker. `CompletionSender::complete` only queues data; it cannot execute application callbacks. Promise reactions and resumed application functions run on the runtime owner thread.

The completion channel uses a mutex and is intended for ordinary thread or task context, not interrupt handlers. An ESP32 ISR must hand data to an ISR-safe platform queue first; a platform task can then call `complete`.

`complete` also publishes the queued-completion count, under the same lock, before it returns. Each owner turn reads that count with one plain load and locks the queue only when it is nonzero, so an idle turn takes no lock and, because a provider wakes the owner only after `complete` returns, never misses a completion. Fixed ESP32-S3 firmware for a package that resolves no asynchronous or thread import, and links no native library, omits the bridge altogether: the builder selects `fixed-no-native-async` from the verified package (`firmware.json` `ownerTurn.nativeAsync: false`), the loader then rejects any asynchronous import, owner turns poll neither the queue nor the provider, and `PlatformHardware` has no `native_async_start`, `native_async_cancel` or `native_async_poll` method, so the platform vtable links none. Mount identities for canvas and video capabilities remain.

`Request`, `CompletionSender`, and completion data can cross threads. Managed application `Value`, `Rc`, callback closures, and borrowed VM buffers cannot. String and buffer arguments are copied before the provider starts; a typed view copies only its visible byte range. Application mutations after the call do not alter the submitted request.

An `await` retains managed locals and a continuation position, then releases the native call stack. When a completion is polled, LLVM execution resumes in its generated native function. It does not switch to interpreting the application. Optimized scalar locals are materialized before suspension and guarded when restored; a guard failure resumes the general native implementation at the saved position. See [async support](async-guide.md) and [AOT ABI v7](spec/aot-abi-v7.md).

## Declaring an SDK operation

The following example illustrates a new trusted SDK module. `test.async.read` is also exercised by the regression fixture; it is not a shipped device-reading API.

The declaration describes what application code receives:

```ts
// native.d.ts
export function read(value: number): Promise<number>;
```

The SDK descriptor connects that exact exported declaration to a native import:

```js
// bindings.mjs
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('./native.d.ts', import.meta.url));

export const SDK_MODULES = {
	'@uvm/example-async': source,
};

export const NATIVE_BINDINGS = [{
	source,
	export: 'read',
	id: 'test.async.read',
	version: 1,
	parameters: ['number'],
	result: 'number',
	asynchronous: true,
	effect: 'hardware',
}];
```

Register this module through the [SDK catalog](../sdk/catalog.mjs), as with other trusted SDK modules. The catalog adds the public `@silicts/example-async` alias from the `@uvm/example-async` registration. The declaration alone does not authorize an import. Application objects or assertions cannot manufacture a native binding by using the same method name or type shape.

`asynchronous: true` selects UVM14 when the operation is compiled. `result` describes the Promise's **fulfilled value**, while the TypeScript declaration returns `Promise<T>`. The compiler uses the existing native-call instruction and ordinary `await` lowering; it needs no branch for an individual operation's name.

The host supplies the matching Rust descriptor:

```rust
use uvm_runtime::{native::Type, native_async::Binding};

pub static BINDINGS: &[Binding] = &[
    Binding {
        name: "test.async.read",
        version: 1,
        parameters: &[Type::Number],
        result: Type::Number,
    },
];
```

Names, versions, argument types, and fulfilled result types must agree. UVM14 supports number, Boolean, string, and buffer arguments; fulfilled results also support void. A void result uses `OwnedValue::Null` at the provider boundary and becomes `undefined` in the application. UVM15 additionally supports owned opaque `NativeHandle { kind, id, generation }` tokens, wrapped by the runtime with the mount identity. Trusted `handles` descriptors register exact SDK type declarations; application casts cannot forge tokens. Providers validate kind/lifetime and close invalidates the resource. External C-library ABI v1 remains synchronous and rejects Handle descriptors. Async imports participate in the AOT program identity; older package loaders do not silently accept newer capabilities.

Ordinary SDK wrappers can then expose higher-level source APIs:

```ts
import { read } from '@silicts/example-async';

try {
	console.log('Result:', await read(21));
} catch (error) {
	if (error instanceof Error) console.error(error.message);
}
```

This metadata support is for trusted SDK integration. The current `bind` command and installed C/C++ library manifests still use their synchronous ABI; they do not automatically generate asynchronous providers.

## Implementing the platform provider

[PlatformHardware](../runtime/src/platform.rs) has two additive methods:

```rust
fn native_async_start(
    &mut self,
    request: Request,
    completion: CompletionSender,
) -> Result<(), StartError>;

fn native_async_cancel(&mut self, id: OperationId);
```

`Request` contains an opaque operation identity, operation name, version, and owned argument values. `OwnedValue` supports null, number, Boolean, string, buffer and opaque capabilities; bounded data trees are additionally supported for replies only. The provider selects its implementation using the trusted operation name/version and submits exactly one terminal outcome:

```rust
completion.complete(Outcome::Resolved(OwnedValue::Number(42.0)))?;
// Or: Outcome::Rejected("connection timed out".into())
// Or: Outcome::Trap("provider invariant failed".into())
```

That snippet returns a `SendError` on failure; callers must handle it as described below. It does not settle the application Promise immediately.

Provider rules:

- `native_async_start` returns promptly. It must not wait for network/device completion or reenter the application.
- Returning `Ok(())` accepts responsibility for the operation until completion or cancellation. Retain only owned data and the completion sender.
- Returning `StartError::Rejected(message)` rejects the Promise. Returning `StartError::Trap(message)` triggers the fatal runtime policy. A failed start must release any partially acquired work before returning; the runtime does not subsequently cancel that rejected start.
- A provider must handle a failed completion send. Dropping a completion after `Full` would leave the operation pending.
- Cancellation must release retained request data and platform work. It must tolerate work that already finished externally but whose queued completion has not yet been processed by the runtime.

The default platform implementation rejects unsupported async starts. Implementing the descriptor without a provider therefore does not fabricate successful device operations.

The [test provider](../tests/fixtures/native-async-host.rs) is a complete deterministic implementation. It demonstrates queueing requests, completing them outside application execution, and cancelling by identity. It does not perform real I/O.

## Typed metadata replies

Trusted metadata bindings can return an owned tree instead of JSON text. Current SDK declarations use a typed `Promise<T>`, their binding metadata uses `result: 'value'` with version 2, and the corresponding Rust async registry declares `Type::Data`. The trusted registry supplies this contract; an application interface or type assertion cannot create it. `Type::Data` is accepted only as an asynchronous result, not an argument or a synchronous C/C++ library signature.

A provider returns `OwnedValue::Data(OwnedData::Object(...))`, or another supported `OwnedData` tree. The tree contains null, finite binary64 numbers, Booleans, strings, arrays and ordered named fields. It contains no managed `Rc`, callbacks, getters, pointers or shared mutable application storage. Duplicate field names and nonfinite numbers are invalid. This is a bounded data contract, not arbitrary JavaScript serialization or a claim that an interface has a C struct layout.

The runtime validates and constructs fresh owner-local arrays and null-prototype records before settling the Promise. Application code receives ordinary values without a JSON stringify/parse roundtrip or a reviver. The provider thread never runs application code. The version 1 JSON-string metadata imports were removed with [UVM37](spec/package-v37.md#native-bindings-shipped-with-v37), so packages that import them are rejected at load; recompile source to select the typed bindings. external network protocols and explicitly JSON-valued APIs are unchanged.

| Owned metadata bound | Limit |
| --- | --- |
| Nesting depth, with root at zero | 32 |
| Total tree nodes | 4,096 |
| Fields in one object | 64 |
| One field name | Within the total owned-data charge; native descriptor length is u16 |
| Structural and owned-data charge per reply | 64 KiB |

The charge includes tree nodes, fields and text, not just a serialized byte length. Ordinary managed-container and total-storage limits still apply during construction. Invalid data, a result-kind mismatch, or allocation failure follows the fatal provider/resource policy. Queue ownership, payload charging, backpressure and stale-completion handling remain unchanged.

The synchronous construction scope starts from the registry's conservative managed-value storage bound (scanning only when none is current) and maintains it as a growth bound. It rescans exactly near pressure or quota boundaries, retaining existing failure behavior when old values are released. Active/runtime storage outside this registry is accounted separately without traversing the value registry merely to subtract it again. This is local builder accounting, not a persistent heap cache: no application callbacks or native completion polls occur inside the scope. Existing completion-queue and post-operation budget checks still run.

On ESP32, audio, networking or filesystem capabilities select the `native-data` feature. Firmware without it rejects a typed metadata import rather than attempting an unavailable operation. Host builds retain support even with `--no-default-features`.

## Completion queues, cancellation, and failures

`CompletionSender` is cloneable and bound to one `OperationId`. Its `complete(outcome)` method returns `Result<(), SendError>`. `SendError` contains both its `kind` and the original owned `outcome`, allowing a retry without copying that payload.

| Send result | Meaning and provider action |
| --- | --- |
| `Ok(())` | Accepted into the completion queue; application settlement happens on a later owner poll |
| `Full` | Queue capacity is exhausted; retain the returned outcome and retry after progress |
| `TooLarge` | Payload exceeds the per-completion limit; correct the result or report a bounded failure |
| `Duplicate` | This operation already has an accepted queued completion; discard the duplicate |
| `Stale` | The operation has already completed or been cancelled; release remaining provider state |
| `Closed` | Its application mount has stopped; release remaining provider state |

Only accepted completions consume queue capacity. Runtime polling checks the fulfilled value against its descriptor. A mismatched type is a fatal provider invariant failure.

The host can call `Runtime::cancel_native_operation(id)` on the runtime owner thread. It returns `true` when it cancels a pending operation and rejects its Promise with `Error("native operation cancelled")`. Repeated cancellation, completed operations, and identities from previous mounts return `false`. An accepted queued completion counts as completed: cancellation returns `false` without notifying the provider and the owner later delivers that result. This preserves ownership of results such as newly created socket handles. Cancellation and completion race atomically at the completion queue; if cancellation wins first, a later sender receives `Stale` and releases its provider state.

Reset, disposal, panic, and direct runtime drop close the old completion channel and cancel each operation still pending in the owner registry once. Cleanup runs before physical platform shutdown. Old senders cannot deliver into the new mount, even if native work finishes after reset. Disposal releases pending application continuations rather than running their handlers during shutdown.

Expected failures use rejected Promises and can be handled with application `catch`/`finally`. Provider traps, invalid result types, and resource-limit failures retain the existing fatal policy and bypass application handlers; runtime/platform cleanup still runs. An unhandled rejection follows the normal application panic policy.

## Limits

These are implemented bounds, not claims about available RAM on a particular board:

| Resource | Limit |
| --- | --- |
| Pending operations per mount | 64 |
| Arguments per descriptor | 32 |
| One request's total string/buffer bytes | 64 KiB |
| Retained request payloads across pending operations | 512 KiB |
| Queued completions | 64 |
| One completion result or diagnostic payload | 64 KiB |
| Queued completion payloads | 512 KiB |
| Completions consumed in one host poll | 16 |

The bridge accounts for retained request and completion payloads alongside managed runtime storage. Existing Promise, frame, and overall allocation limits also apply. Trusted providers must separately bound their own allocations, queueing, and operation duration.

Pending native operations keep the host alive after application startup. The host must continue polling `Runtime::poll_events()`; native completion messages do not invoke callbacks themselves. Network progress, Promise settlement, and polling do not implicitly feed an application watchdog.

## Loading and LLVM AOT integration

Hosts load packages with independent synchronous and asynchronous registries:

```rust
let package = Package::from_bytes_with_registries(
    &bytes,
    synchronous_bindings,
    asynchronous_bindings,
)?;
```

`Package::from_reader_with_registries` provides the equivalent reader-based API. Existing single-registry loaders remain available and supply an empty async registry.

Mount through `Runtime::new_platform` or `new_platform_controlled` to supply the provider. Pass `Some(compiled_program)` for AOT execution or `None` for interpreter execution. The same provider and Promise semantics serve both modes.

The low-level AOT compiler accepts these new options:

```text
--async-native-registry SIGNATURES.tsv
--async-native-module BINDINGS.rs
```

The metadata file has exactly four tab-separated fields per record: **name, version, comma-separated argument types, fulfilled result type**. There is no library-name column in this async format. For example:

```tsv
test.async.read	1	number	number
test.async.exchange	1	buffer	buffer
test.async.fail	1		void
```

The Rust module exports `BINDINGS: &[uvm_runtime::native_async::Binding]`. Host or registration output using async metadata also requires the async module. The compiler reads signature metadata without executing provider code.

For an existing trusted provider host, the low-level command is:

```sh
target/debug/uvm-aot out/application.uvm --emit-llvm out/application.ll --emit-host out/application.rs --host-module path/to/provider-host.rs --async-native-registry out/async.tsv --async-native-module path/to/async-bindings.rs
```

`--emit-registration` can emit a reusable firmware/host factory instead. The Rust emitter exposes `emit_host_with_registries` and `emit_registration_with_registries`; the existing single-registry functions remain supported. These low-level options are not yet forwarded by `node tools/silicts.mjs aot` or the standard firmware assembly command. A custom host/build integration supplies the provider and its async registry explicitly.

## ESP native transport

The ESP networking and filesystem providers pass bounded typed descriptors from Rust to C. Argument construction uses a fixed stack array of at most eight descriptors. Submission copies descriptors, NUL-terminated text and one optional binary chunk into a single C-owned allocation; the worker never retains a pointer into Rust's request. Binary chunks remain limited to 4096 bytes, filesystem text to 256 bytes per value, and network text to 16 KiB in total. Embedded NUL in text is rejected; use a Buffer for binary data.

Handles cross this internal boundary as exact kind, identity and generation fields. Completions encode the same fields in a fixed 17-byte record, preserving both 64-bit values without decimal formatting or JSON parsing. The internal layout does not change the `.uvm` package format or native-library ABI. Version 2 metadata bindings use bounded owned data; explicitly JSON-valued configuration and version 1 results retain their JSON contracts.

Selected metadata producers use the bounded internal `UMD\x01` descriptor, decoded into an owned tree before delivery. The current C descriptor builder permits at most 16 KiB. Decoder status instead uses a fixed 180-byte native record for its frequently sampled fields. These are same-process C/Rust transport layouts, not portable package or network formats; no borrowed pointer survives completion acknowledgement.

The C allocation stays alive until completion acknowledgement or cancellation cleanup. A full runtime completion queue retains the owned outcome for retry; cancellation interrupts native I/O and waits for its current owner before freeing its buffer. TLS retries therefore keep the same buffer address. Ordinary application callbacks still resume only on their runtime owner.

The [native transport tests](../tests/native-transport.test.mjs) check C/Rust layouts, deep-copy lifetime, full-width handles, bounded input, allocation failure, completion backpressure and cancellation. Their allocation comparison excludes network I/O and reports host-only timing; firmware and device measurements are separate.

## Validation and current boundaries

- [Runtime tests](../runtime/src/native_async.rs) exercise cross-thread owned completions, owner-only resumption, cancellation, stale identities, partial-start rejection, panic/reset/drop cleanup, bounded queues, and copied mutable buffer views. They compare interpreter execution with an independent native ABI continuation fixture.
- [Generated LLVM regression](../tests/native-async-aot.test.mjs) compiles source through trusted SDK metadata and executes real LLVM output at O0 and O2. It compares full interpreter/native snapshots, checks normal output against Node.js, and covers rejection/finally, cancellation, reset, and fatal provider errors.
- [Metadata tests](../runtime/src/native_data.rs) cover malformed descriptors, structural/byte bounds, duplicate fields, nonfinite numbers and managed allocation limits. [Snapshot tests](../runtime/src/values_snapshot.rs) exercise the shared builder scope, exact budgets and isolation separately from provider replies.
- [Trusted binding fixture](../tests/fixtures/native-async-bindings.rs) and [provider fixture](../tests/fixtures/native-async-host.rs) show the executable integration contract.

Run the focused checks with:

```sh
cargo test -p uvm-runtime native_async::
cargo test -p uvm-aot
node --test tests/native-async-aot.test.mjs
```

Set `UVM_REQUIRE_LLVM=1` when validating native output so a missing LLVM installation cannot silently skip the generated-code test.

The shared runtime and concrete networking adapters compile and link into ESP32-S3 firmware. That establishes toolchain compatibility; a firmware build does not validate physical radio/network behavior. The [networking guide](networking-guide.md) documents dynamic socket/request APIs, Wi-Fi state events, and HTTP. Generic source subscriptions and automatic asynchronous C++ binding generation remain future work.

# Application exceptions and error logs: package v4

Status: experimental uVM desktop contract. This extends [package v3](package-v3.md) with restricted Error values, explicit throw/catch control flow, and error-level logging. Source `finally` uses the same handler table and instructions; no format or native ABI change is needed. An uncaught exception or fatal runtime trap panics the application while preserving a diagnostic snapshot and a reset path. This is application failure handling, not a Rust process panic.

[Package v7](package-v7.md) adds `serial.onData(buffer => { ... })` and immutable byte buffers while retaining this format unchanged for applications without the new API. Legacy `onReadable`/`read()` FIFO semantics remain supported.

[Package v5](package-v5.md) retains this payload as its application prefix and appends embedded Image assets; [package v6](package-v6.md) then adds retained visibility/Progress bindings. Applications without those later features retain the encoding described here. The current protocol additionally exposes immutable asset metadata and a read-only assets command; arrays are empty for v1 through v4. Invalid v6 property results use the same uncatchable runtime-panic lifecycle with failure phase `binding`.

## Header, compatibility, and payload

The 16-byte header retains the length, CRC-32/ISO-HDLC, little-endian encoding, and 1 MiB package limit from [v1](package-v1.md). V4 uses ASCII `UVM4`, format version `4`, and native ABI `4`; all three must agree.

The compiler selects UVM4 for a bootstrap `.ts`/`.tsx` entry using exception/Error features or `console.error` when no features require a later format. An imported TSX component can use these features in its handlers when compiled through that entry. Legacy direct TSX with an exported `App` remains UVM1 and rejects the new features. Existing UVM1/UVM2/UVM3 package encodings remain unchanged.

The v4 payload contains the complete v3 payload, including its u16 UART count even when zero. Append a u16 exception-handler count, at most 4096, then the records below. A v4 package with only error logging may have no handlers. Reject trailing bytes.

Each handler record occupies 16 bytes, in this order:

| Field | Encoding and meaning |
| --- | --- |
| Function | u16 valid function index |
| Protected start | u32 instruction index, inclusive |
| Protected end | u32 instruction index, exclusive |
| Catch PC | u32 instruction index of the handler entry |
| Catch register | u16 register receiving the thrown value |

The protected interval `[start, end)` must be nonempty and within its function. Catch PC must identify an instruction outside that handler's own protected interval; the catch register must exist in the same function. Within one function, intervals must be disjoint or properly nested: duplicate/equal ranges and crossing overlaps are invalid. Nesting depth is at most 32. PCs count 8-byte instructions, not byte offsets.

On explicit THROW, select the innermost handler protecting that instruction in the current function, copy the thrown value into its catch register, and continue at catch PC. A rethrow from a catch body can reach an outer protecting handler; it does not reenter that same catch. Without a matching handler, the throw becomes an application panic. Returning from a protected block returns normally rather than invoking catch.

## Instructions and values

V4 adds these instructions to the shared register ISA:

| Opcode | Name | Operands and behavior |
| --- | --- | --- |
| 23 | NEW_ERROR | r[a] becomes a new Error with string message r[b]; c must be 0 |
| 24 | ERROR_MESSAGE | r[a] becomes the message string of Error r[b]; c must be 0 |
| 25 | ERROR_NAME | r[a] becomes the name string of Error r[b]; c must be 0 |
| 26 | IS_ERROR | r[a] becomes whether r[b] is an Error; c must be 0 |
| 27 | THROW | Throw r[a]; b and c must be 0 |
| 28 | LOG_ERROR | Append the display conversion of r[a] as an error-level log; b and c must be 0 |

Operand shapes, register bounds, references, and binding purity are verified even for unreachable instructions. Definite initialization is checked along reachable normal and exception paths, including initialization of the catch register. Reactive bindings reject NEW_ERROR, THROW, and LOG_ERROR; the pure ERROR_MESSAGE/ERROR_NAME/IS_ERROR operations remain available. Existing restrictions on binding state writes and native operations still apply.

Error is an additional runtime value, not a general object facility. It has immutable `name` = `"Error"` and a message of at most 65,536 UTF-8 bytes. Each construction creates distinct identity; copying or catching an Error preserves that identity. Equality compares identities rather than message text. Display conversion returns `"Error"` for an empty message or `"Error: "` followed by its message. Errors are not allowed in state cells or the package constant pool. General properties, property mutation, prototypes, subclasses, causes, and stacks are unsupported.

THROW accepts an existing scalar or Error. ERROR_MESSAGE and ERROR_NAME require an Error at runtime; incorrect operand types remain fatal runtime traps. IS_ERROR returns false for other values. `new Error()` lowers an empty message; `new Error(message)` requires a string. A caught throw does not roll back state writes, GPIO writes, consumed serial bytes, pending TX, or logs from earlier in the same command. Normal handler completion still performs the usual batched binding flush.

## Catchable throws and fatal traps

Only explicit THROW instructions use exception handlers. VM type errors, invalid native-operation values, instruction exhaustion, string/log/TX limits, and other runtime traps panic the application even inside `try`, bypassing application catch and finally blocks. Neither catch nor finally extends or resets the per-command instruction budget. Compilation errors, unsupported syntax, invalid static resource declarations, and package verification failures happen before application execution and are not catchable.

Source supports nested `try/catch`, `try/finally`, `try/catch/finally`, an optional catch binding, and rethrow in startup, click handlers, and UART data/readable callbacks. Callback bodies may return from protected blocks and finalizers; top-level startup source cannot use `return`. Unlabelled `break` and `continue` are supported in classic `for` and `while` loops. Catch binding patterns/destructuring and labelled loop exits remain unsupported and must be rejected explicitly. There is no implicit application cleanup callback during fatal traps, reset, or disposal; runtime/host resource cleanup remains outside application code.

TypeScript catch variables are `unknown`. The supported intrinsic `value instanceof Error` narrows them for `.name`/`.message`, and caught values can be passed directly to `console.error` or `console.log`. Construction and narrowing require the global Error symbol; constructor aliases and type assertions are unsupported. This does not introduce arbitrary constructors, object inspection, or general JavaScript coercion.

## Compiler lowering for finally

Finalizers run on normal completion, explicit throw/rethrow, and callback return. A normally completing finalizer preserves the pending result; a return or throw from the finalizer replaces it. The return expression is evaluated once before cleanup, and nested finalizers execute from the innermost outward. Catch/try locals do not leak into the finalizer. This ordering follows [ECMAScript TryStatement evaluation](https://tc39.es/ecma262/multipage/ecmascript-language-statements-and-declarations.html#sec-try-statement-runtime-semantics-evaluation) for uVM's supported completions; fatal VM traps remain outside that mechanism.

The compiler emits one shared finalizer body per source block. It initializes completion-kind and payload registers before entering the protected region, including on every loop iteration. An outer synthetic handler covers the try and optional catch body; the user catch protects only the try. Normal completion and pending returns jump to the finalizer, while the synthetic handler records an explicit throw and then reaches the same body. A pending return copies its evaluated value before any cleanup instructions run.

The shared finalizer and completion dispatch lie outside their own synthetic protected interval. The compiler removes that finalizer from its active completion stack while lowering its body, so an abrupt completion there targets only enclosing finalizers or handlers. Normal finalizer completion dispatches the saved throw through THROW, sends a pending return through any enclosing finalizer before RETURN, or continues execution. No new opcodes or handler-record fields are introduced; older UVM4 runtimes execute the resulting instructions, and UVM5 through UVM7 keep their existing exception prefixes.

Loop control also uses existing instructions. Each active loop records its enclosing finalizer depth and pending break/continue jump sites. Completion tags 0, 1, and 2 represent normal, throw, and return; tags 3 and above identify a loop target and exit kind within that finalizer. An exit first runs only the finalizers entered inside its target loop, from inner to outer, then jumps to the loop end or continuation point. For `for`, continuation evaluates the incrementor before testing the condition; for `while`, it returns to the condition. A finalizer's abrupt completion replaces the pending completion. Loops nested inside a protected block do not prematurely execute that block's finalizer. These are compiler conventions, not new package fields or VM operations; LLVM AOT uses the same generated branches and instruction charges.

Handler intervals retain all validation rules above. The 32-region nesting limit counts emitted protected regions, so a `try/catch/finally` can contribute two regions at once. Generated completion registers count toward the existing 256-register function limit, and cleanup instructions share the ordinary per-command execution budget. Fatal traps bypass this dispatch and go straight to runtime panic cleanup.

## Logging and normal snapshots

`console.error(...values)` uses the existing bounded text conversion and joining behavior, then LOG_ERROR. Both console methods accept scalars, Errors, and caught `unknown` values from this supported value set; `any`, undefined, and general objects are rejected. Error printing uses the conversion above, not object inspection. Logging records a message without throwing or panicking. Log and error messages share the existing limit of 256 entries and 65,536 aggregate UTF-8 bytes per command; severity does not create a second quota.

Normal snapshots from the current runtime, including for older package versions, add:

```json
{
	"faulted": false,
	"failure": null,
	"logs": ["Ready", "A recoverable problem"],
	"logLevels": ["log", "error"]
}
```

`logLevels` contains one `"log"` or `"error"` for every entry in `logs`, in the same order. Message strings are unchanged; severity is metadata. Existing `console.log` entries use `"log"`. Messages remain JSON protocol data and never appear as raw stdout text.

## Panic snapshots and lifecycle

An execution panic returns `type: "snapshot"` with `faulted: true` and `disposed: true`. Active state, widgets, subscriptions, GPIO values, UART queues, unsent serial TX, and updates are released. Immutable package/application metadata remains available for reset. The snapshot retains bounded log messages already produced by the failed command, with their aligned levels, and a separate `failure` record.

The failure record contains:

| Field | Meaning |
| --- | --- |
| `kind` | `"exception"` for an uncaught explicit throw; `"runtime"` for a fatal VM trap |
| `name` | `"Error"` for an Error value, `"ThrownValue"` for a scalar throw, or `"RuntimeError"` for a trap |
| `message` | Diagnostic message, independently bounded to 65,536 UTF-8 bytes |
| `function` | Function name string identifying the failure location |
| `pc` | Numeric instruction index identifying the failure location |
| `phase` | `"startup"`, `"click"`, `"serial"`, or `"binding"` |

Failure diagnostics are independent of the application log quota, so log exhaustion cannot suppress the panic reason. Function names retain the existing bounded package-string limit. A panic is not appended to the runtime's application `logs`; the GUI creates a separate visible diagnostic from `failure`.

Mount failures before instruction execution use function `"<mount>"`, PC 0, and phase `"startup"`. Instruction failures identify the executing instruction; budget exhaustion identifies the next instruction that could not execute. Post-return binding formatting/storage failures identify the executed RETURN instruction, including early returns. These locations describe VM instructions, not TypeScript source lines or stack traces.

After package verification succeeds, startup execution may produce a panic snapshot instead of a healthy initial snapshot. The runtime remains available for reset, allowing a GUI to open and show the failure. An invalid package still fails before execution. Invalid protocol commands remain command errors rather than application exceptions.

While faulted, application events and hardware input cannot resume execution. Reset clears the failure, recreates resources, and reruns startup; it may panic again if startup throws unconditionally. Disposal releases resources without executing application code. The runtime/CLI exits unsuccessfully if the application remains faulted; a successful reset restores healthy status.

The GUI renders `console.error` messages in red while retaining their original strings. On panic it adds a red diagnostic with the error/throw/runtime reason and function/phase context, closes serial endpoints, disables application/GPIO/serial interaction, and keeps Console and Reset available. A display-free package still follows the existing GUI/headless selection rules; `--gui` requests the visible inspector when needed. See the [error-handling guide](../error-handling.md) for the source subset and user workflow.

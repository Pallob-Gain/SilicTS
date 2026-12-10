# Prototype package format and desktop protocol

Status: experimental v1, not a promise of production ABI stability. All integers and f64 values use little-endian encoding. Strings are strict UTF-8. No application source or host-executable code is stored or evaluated.

Legacy direct `App.tsx` builds retain this format. TypeScript entry builds use [UVM2](package-v2.md) for optional UI/startup/hardware, [UVM3](package-v3.md) for UARTs, [UVM4](package-v4.md) for exceptions/Error values/error logging, [UVM5](package-v5.md) for bundled images, [UVM6](package-v6.md) for retained View visibility and Progress bindings, [UVM7](package-v7.md) for serial data events and immutable buffers, [UVM8](package-v8.md) for external images, [UVM9](package-v9.md) for source-function calls and native bindings, [UVM10](package-v10.md) for async execution, closures, timers, and Date, [UVM11](package-v11.md) for managed binary storage/views, [UVM12](package-v12.md) for peripheral resources and GPIO edge callbacks, [UVM13](package-v13.md) for ordinary values/classes/Promise reactions, [UVM14](package-v14.md) for collections and asynchronous native imports, or [UVM15](package-v15.md) for network capabilities and raw web resources. The host accepts all fifteen formats without changing older binary encodings. Snapshots add `application`, `gpio`, `logs`, `logLevels`, `serial`, `serialTx`, `faulted`, `failure`, and `assets`; UVM1 has null application metadata and no native resource/log/asset output. The current panic-snapshot lifecycle is defined in v4 and applies to execution of all versions; v5 adds a read-only assets command. V6 introduces typed Boolean/numeric property updates and VM-enforced hidden-click rejection without changing older widget record shapes.

## Binary package

Header (16 bytes): ASCII `UVM1`, u16 format version = 1, u16 native ABI = 1, u32 payload byte length, u32 CRC-32/ISO-HDLC of the payload (polynomial 0xEDB88320, initial/final XOR 0xFFFFFFFF). CRC detects accidental corruption; it is not authentication. Reject trailing bytes, unsupported versions, malformed UTF-8, or mismatched lengths/checksum. Maximum entire package: 1 MiB.

Payload fields in this exact order:

1. u16 constant count. Each constant: u8 tag, then value. Tags: 0 = null (no bytes), 1 = f64 number (8 bytes, finite literals only), 2 = boolean (u8 exactly 0 or 1), 3 = string (u32 byte length followed by UTF-8, maximum 65536 bytes).
2. u16 state count. Each state: u16 name constant index (string), u16 initial-value constant index. State IDs are implicit zero-based indices. Maximum 1024 states.
3. u16 function count. Each function: u16 name constant index (string), u16 register count (1..256), u32 instruction count (1..65536), then 8-byte instructions. Maximum 4096 functions.
4. u16 widget count. Each widget: u8 kind (0 View, 1 Text, 2 Button), u16 parent ID (65535 for root), u16 text constant index (string), u16 style constant index (string containing a static JSON object). Widget IDs are implicit indices. Exactly one root View at index 0; every other widget has an earlier View parent. Maximum 4096 widgets.
5. u16 binding count. Each binding: u16 widget ID (Text or Button), u16 function ID. At most one text binding per widget. Maximum 4096 bindings. Functions compute the complete text value and must not write state.
6. u16 event count. Each event: u16 widget ID (Button), u16 function ID. At most one click handler per widget. Maximum 4096 events.

Constant count must be nonzero. Reference validation applies throughout. The bounded file size additionally limits aggregate allocation. Zero state/function/binding/event counts are valid.

The prototype additionally limits decoded string storage to 4 MiB, counting copies of names, styles, and initial values. A separate 4 MiB limit covers live state/widget/update/register string contents. These are coarse content limits, not a total heap quota: collection overhead, serialized snapshots, and temporary allocations are additional. Style JSON objects have a maximum nesting depth of 32. The renderer validates the actual supported style names and values.

## Register instructions

Each instruction is `[u8 opcode, u8 a, u16 b, u32 c]`. Register IDs in b/c must fit the function's register count. Unused operands must be zero. Jump targets are absolute instruction indices within the same function.

| Opcode | Name | Operands and behavior |
| --- | --- | --- |
| 0 | CONST | r[a] = constants[b] |
| 1 | LOAD_STATE | r[a] = state[b], record dependency |
| 2 | STORE_STATE | state[b] = r[a], mark changed state |
| 3 | MOVE | r[a] = r[b] |
| 4 | ADD | r[a] = r[b] + r[c]; numbers add, if either operand is string concatenate display values |
| 5 | SUB | r[a] = r[b] - r[c], numeric |
| 6 | MUL | r[a] = r[b] * r[c], numeric |
| 7 | DIV | r[a] = r[b] / r[c], f64 numeric |
| 8 | MOD | r[a] = r[b] % r[c], numeric |
| 9 | EQ | r[a] = strict scalar equality of r[b], r[c] |
| 10 | LT | r[a] = r[b] < r[c], numeric |
| 11 | LE | r[a] = r[b] <= r[c], numeric |
| 12 | NOT | r[a] = !r[b], boolean only |
| 13 | NEG | r[a] = -r[b], numeric |
| 14 | JUMP | pc = c |
| 15 | JUMP_FALSE | if boolean r[a] is false, pc = c |
| 16 | RETURN | return r[a] |
| 17 | TEXT | r[a] = display string of r[b] |

Verifier checks instruction encodings, references, jumps, reachable fallthrough, register initialization along every reachable path, and disallows STORE_STATE in binding functions. Operand value tags are checked at execution. State assignments retain their initial scalar type. Uninitialized reads and invalid types are faults, never unchecked memory access. The runtime supports an optional per-command instruction budget, shared by event execution and dependent binding reevaluations, plus a 65536-byte maximum produced string. There is no instruction cap by default (`budget = 0`); a host can request a positive budget for bounded testing even when bytecode is structurally valid. Host cancellation remains independent of the budget.

Prototype source semantics: numbers are f64, strings/booleans/null are scalar values; no implicit boolean coercion. Component state is allocated at mount, handler captures of these state cells are resolved to IDs, and expressions become binding functions. General objects, arrays, closures, user function calls, async, and structural JSX changes are not part of v1. Text formatting follows the prototype's documented display conversion; it is not full ECMAScript number-to-string conformance.

Display conversion renders null as `null`, booleans as `true`/`false`, negative zero as `0`, finite numbers with Rust's f64 Display formatter, and non-finite results as `NaN`, `Infinity`, or `-Infinity`. State-change detection uses SameValue semantics: repeated NaN is unchanged, while positive and negative zero are distinct (their reciprocals differ). The EQ opcode still uses strict scalar equality, where NaN is unequal to itself and positive/negative zero compare equal. No JavaScript truthiness or implicit numeric conversion is implemented.

Bindings collect LOAD_STATE dependencies on evaluation. Events run before a single deduplicated binding flush. Bindings that read unaffected states are not evaluated; evaluated bindings only send changed text properties. Widget IDs remain stable until reset. Execution traps fault the application; reset recreates its initial state, bindings, and widgets. Invalid protocol commands remain command errors. Native resources never appear as raw pointers in bytecode.

## Desktop process protocol

Rust binary: `uvm-runtime PACKAGE [--budget N]`. It verifies and mounts the package, writes one snapshot (originally a JSON line, now a binary frame) to stdout, then accepts line-oriented commands on stdin. Diagnostics go to stderr. No prompts or logging on stdout. Flush each reply. Command lines have a bounded length. EOF exits. An invalid package exits nonzero without a success snapshot.

Commands: `click WIDGET_ID`, `snapshot`, `reset`, `dispose`, `quit`. Each command except quit emits exactly one reply (originally a JSON line; current runtimes write binary frames, see [host protocol v1](host-protocol-v1.md)). Invalid commands reply with an error but do not execute application code. click on a non-Button or Button without a handler is an error. After dispose, snapshot works with an empty widget list; click fails; reset remounts. quit exits normally without a reply.

Snapshot shape (initial reply and every successful command):

```json
{"type":"snapshot","states":[{"id":0,"name":"count","value":0}],"widgets":[{"id":0,"kind":"View","parent":null,"text":"","style":"{}"}],"updates":[{"id":1,"property":"text","value":"Counter: 0"}],"metrics":{"instructions":12,"bindingsEvaluated":2,"subscriptions":2,"widgetCount":6},"disposed":false}
```

`updates` contains only changes in the last command, and is empty for snapshot/dispose. `instructions` and `bindingsEvaluated` are per-command, not cumulative. `subscriptions` is the current total count of binding-state edges. Mount/reset returns evaluated binding text in widgets and updates. Number values that become non-finite serialize as strings (`NaN`, `Infinity`, `-Infinity`) in diagnostic snapshots, not invalid JSON. GUI rendering must use widget text as literal data. Command errors use `{"type":"error","message":"..."}`. Execution failures use the current [panic snapshot](package-v4.md#panic-snapshots-and-lifecycle): `faulted: true`, `disposed: true`, a structured failure, and no active application resources. Reset is required before further execution; partial changes must not appear as healthy state.

The native Rust frontend is a desktop renderer/transport adapter around the portable VM. It never imports application TypeScript or executes application expressions. Hardware emulation, LVGL parity, heap isolation, and ESP32 timing are outside this prototype.

# Firmware size investigation

Investigated on 2026-11-29 against source commit `7edf50c51` and existing ESP-IDF 5.5.1 firmware artifacts.

**SilicTS can reduce firmware size further by selecting individual drivers, controls and runtime capabilities.** Whole GUI, network and filesystem groups are already optional. Several dispatchers inside those groups still reference implementations the application does not use, which keeps them in the linked firmware.

The initial audit below records retained code and the remaining implementation
sequence. The follow-up section records implemented changes and controlled
before/after measurements separately from historical artifacts.

## Checking reachability in the linked image

The compiler starts at module effects and follows resolved references through
functions, classes, overrides and captures. Unreachable pure literal tables
and closures can disappear with their contents. A getter read, a computed
call, a decorator or an initializer with effects can make a member necessary
even if its name never appears in a direct call. The simulator and native
compiler consume this same pruned package.

An `if` with a Boolean literal or a preceding inert Boolean module constant
in the same statement list can lose the disabled branch. Negation and
parentheses are supported. Type flow, class reachability and emission share
that decision. Mutable flags, calls with effects and captured bindings are
ineligible. The inheritance fixture deliberately mentions dead methods,
a getter and a whole leaf class inside disabled branches. Adding those calls
left the 6,541-byte package byte-for-byte identical.

For fixed AOT firmware, verified operations select the required conversion,
reflection, prototype and class paths. The builder also specializes the
platform for the application's GPIO, UART, SPI and I²C needs. A display or
touch driver may still need pins and buses independently. Unknown native
library dependencies keep conservative platform support. The Xtensa build
uses `-ffunction-sections` and `-fdata-sections`. ESP-IDF links with
`--gc-sections` so it can discard sections that have no live references. A function reached through
a registration table remains live, which is why selection happens before
linking.

For fixed ABI v9 firmware the [host proof](../runtime/src/aot.rs) can
remove a second source of references. If every entry into a function is
a direct synchronous call, its registration slot points to a shared cold
trap. There is no need for an indirect scalar adapter. A direct call keeps
the body live. When all calls are replaced or inlined, section collection
can discard the body. A closure, startup, event, binding, hardware callback,
async call or generator entry keeps a real pointer even if other callers
are direct. This applies equally to inherited methods and overrides.

The [firmware checker](../tools/firmware-package-policy.mjs) compares
the slots with the checked package and rejects a linked direct-only body
with no LLVM callers. Count actual symbols and application bytes. A count
of direct-only slots alone cannot tell you the number of discarded bodies.

The [image verifier](../tools/verify-firmware.mjs) also reports
`aotReachability` for ABI v9. It starts with the registration table,
scalar adapters and global references. It then follows function and
address references in LLVM and checks the resulting set against linked
symbols. A disconnected cycle of callers cannot keep itself alive.
A redundant symbol folded onto a live entry address adds no body.

- `registeredBodies` counts application bodies in the entry table.
- `reachableBodies` includes transitively reachable LLVM bodies.
- `linkedBodies` counts application body symbols in the ELF.
- `foldedAliases` counts otherwise unmatched symbols sharing a live address.

The checks also cover scalar adapters, generated kernels and selected
record and class helpers. Native libraries can have their own internal
callers. Anonymous data and paths that depend on external input require
separate size and behavior checks.

Reproduce the class and inheritance checks from the repository root in
PowerShell with the ESP32 toolchain installed. This builds local files only.

```powershell
foreach ($case in 'pruning', 'inheritance', 'exact-receivers') {
    $name = "firmware-$case"
    node tools/silicts.mjs build "tests/fixtures/$name.ts" --target ES3C28P -o "out/$name.uvm"
    node tools/silicts.mjs firmware "out/$name.uvm" -o "out/$name" --console usb --performance-profile speed
    node tools/verify-firmware.mjs "out/$name"
}
$env:SILICTS_PRUNING_FIRMWARE = 'out/firmware-pruning'
$env:SILICTS_INHERITANCE_FIRMWARE = 'out/firmware-inheritance'
$env:SILICTS_RECEIVERS_FIRMWARE = 'out/firmware-exact-receivers'
node --test tests/firmware-pruning.test.mjs
Remove-Item Env:SILICTS_PRUNING_FIRMWARE, Env:SILICTS_INHERITANCE_FIRMWARE, Env:SILICTS_RECEIVERS_FIRMWARE
```

The [test](../tests/firmware-pruning.test.mjs) checks live and dead markers
in the application package, ELF and flashable binary, compares the LLVM entry
count with the compiled function list and runs the hierarchy on both execution
paths. The positive markers catch stale or unrelated images. The
[reference I/O fixture](../tests/fixtures/firmware-io.ts) is a build-only
positive control for all four application bridges on `uvm-esp32s3-reference`.

The [two live siblings](../tests/fixtures/firmware-exact-receivers.ts)
exercise different read and write paths. The receiver reaching the getter
is the source. The setter invokes the sink override, whose `super.send()`
must dispatch back to the sink writer. Construction also has a visible
side effect. On ES3C28P the package, ELF and 561,744-byte application
retained all three live markers and excluded the four unreachable hooks.
The compiler emitted 14 function entries in LLVM IR. The unpruned package
contains all seven markers. This check covers these specific receivers
and does not establish universal dead-code removal.

The same 1,717-byte [two-method package](../tests/fixtures/firmware-pruning.ts)
was linked twice for ES3C28P at 240 MHz with the speed profile and USB console.
The first build included the generic application I/O paths. The second applied
the narrower platform and operation selection. Both had zero external assets.

| Link report | Before | After | Saved |
|---|---:|---:|---:|
| Application flash | 629,520 B | 549,424 B | 80,096 B |
| Static internal RAM | 87,443 B | 76,239 B | 11,204 B |

The [inheritance fixture](../tests/fixtures/firmware-inheritance.ts) also ran
on the ES3C28P. Its two concrete readers produced different results through
the same base type. The inherited getter, instance and static `super` calls
and final child values were present. The original two-level field case
linked at 569,088 B. Extending that case to three levels produced a
570,720 B image with 76,239 B of static RAM. Neither the base nor the
intermediate overwritten strings appeared in any of the three artifacts.
The unreachable constructor and unused subclass markers were absent too.

With the same three-level source, sharing base initializers removed three
forwarding-only constructor bodies. The package fell from 7,402 to 6,541 B,
the native body count from 25 to 22 and the linked application from 570,720
to 568,976 B. Static RAM stayed at 76,239 B. The ES3C28P printed the same
four lines, including the two overrides and the final child data.

A second ES3C28P control selected a method by key through a root-typed
parameter. Both `ping` overrides in a three-level chain called `super.ping()`.
The getter returned the same root-to-leaf result as the computed call.
`Object.keys` and `JSON.stringify` kept the inherited `id` before the leaf's
`state`. An unused sibling's distinct method string was absent from the
package, ELF and binary.

These numbers measure the linked images. Heap and stack peaks require
separate measurements. The checks prove absence for the tested markers and
symbols. They cannot establish that every byte in every application is
necessary. In particular, a runtime-selected method name can require keeping
several implementations.

## Collector selection and native transforms on ES3C28P

On 2026-12-13 each comparison used identical TypeScript inputs,
equal-length build paths, the same installed ESP tools, UVM38, the speed
profile and USB console. The published control used `51223acf0`. The
local emitter and runtime were built from `a5fd895cd`. The compiler fix
in `ff3b462c6` left telemetry byte-identical and changed the combined
program, which was relinked alongside a fresh control. Cache paths in
the exported setup scripts pointed to the shared installation. All four
builds passed `tools/verify-firmware.mjs` with valid checksums and hashes.
External assets occupied zero bytes.

| Input | Published application (B) | Local application (B) | Change (B) | Static internal RAM in both (B) |
| --- | ---: | ---: | ---: | ---: |
| Scalar telemetry | 656,256 | 647,648 | −8,608 | 76,239 |
| Combined native paths | 799,392 | 799,920 | +528 | 76,419 |

The [telemetry case](../tests/language-v33.test.mjs) reads one nested
number from typed JSON, reads a scalar Map entry and indexes an array.
Both compilers produced the same package hash. The newer build omitted
the collector, which the older image retained. The delta covers all
changes between the two revisions, including the decoder.

The combined case used the [two-input packed loops](../tests/view-mix-aot.test.mjs),
[conditional reference reads](../tests/reference-calls.test.mjs),
[switch and guard factories](../tests/class-native-plans.test.mjs),
the same telemetry and [alternating awaits](../tests/iterator-inline-async.test.mjs).
The newer compiler emitted four packed mix sites. The linked application
function count fell from 28 to 27, and generic method call sites in IR
fell from eight to three. The image grew by 0.07%. Both images retained
the collector. The [separate timing program](plans/es3c28p-typed-checks.md#paired-native-paths-on-es3c28p)
measures execution on the device. The table covers linked size only.

For a repeat comparison use the same input source in both revisions and
the same relative paths. Rebuild the package and the firmware for each.

```powershell
node tools/silicts.mjs build probe.ts --target ES3C28P --package-version 38 -o probe.uvm
node tools/silicts.mjs firmware probe.uvm --console usb --performance-profile speed -o out/probe
node tools/verify-firmware.mjs out/probe --output out/probe-report.json
```

## Implemented follow-up: whole-program class pruning (2026-12-11)

`silicts build` omits classes and class members that the whole-program type
flow in [compiler/typeflow.mjs](../compiler/typeflow.mjs) proves unreachable
(see [unused classes and members](classes-guide.md#unused-classes-and-members)).
It replaces the thread SDK's `PURE_CLASSES` allow-list.

The initial implementation used TypeScript literal/number types to narrow
dynamic property keys. Erased assertions can contradict those types and make
that pruning incorrect. The corrected pass retains members reachable through
unproved keys, preserves constructor object replacements and tracks inherited
construction, field initializer and computed delete-key effects. Native-call
projection does not by itself make a dynamically reachable method dead.
The analysis reports `proofComplete: false`: it is not the future strict-typing
proof needed to remove runtime guards or select native layouts.

Current package-only measurements from the corrected S1 worktree:

| Example | `--no-prune` bytes | Pruned bytes | Saved bytes |
| --- | ---: | ---: | ---: |
| Audio | 15,673 | 14,675 | 998 |
| Echo bot | 137,989 | 124,710 | 13,279 |
| Filesystem | 36,012 | 35,367 | 645 |
| Music | 229,461 | 221,325 | 8,136 |
| Thread | 32,487 | 31,711 | 776 |
| Voice assistant | 216,350 | 212,608 | 3,742 |
| Wi-Fi server | 164,912 | 164,099 | 813 |

All 42 examples compile; no pruned package grows. Their current no-prune
lengths match the preserved earlier no-prune results, and the preserved
voice-assistant no-prune binary is byte-identical. Other historical binaries
were not retained, so this rerun establishes equal sizes for those examples,
not a fresh byte-for-byte comparison. Full current binaries and hashes are
saved under ignored `out/codex-handoff/` for subsequent comparisons.

Removing the old thread-only allow-list intentionally changes echo-bot's
no-prune package from 127,045 to 137,989 bytes. The current pruned package is
124,710 bytes.

The earlier voice-assistant result (188,813-byte package and 254,672-byte
firmware reduction) predates the correctness fixes and is superseded as a
current claim. Firmware size, RAM use and MCU performance have not been
remeasured for the corrected pass; package reduction alone establishes none
of those outcomes. No board was flashed for this follow-up.

The focused typeflow tests pass 20/20 and existing application/snapshot tests
pass 10/10. Integration and AOT stage validation remain pending. Evidence:
`out/codex-handoff/typeflow-review.md`, `stage-p-tests.log`,
`stage-p-packages.json`, and the saved `noprune/` and `pruned/` packages.

## Implemented follow-up: PC-only position stores and ADD/EQ kernels (2026-12-11)

Fast native code now stores only the PC before each effectful helper. The
runtime keeps the position record's function naming the running frame: a call,
property kernel or caught exception that completes on the same Machine gives
the function back, and a callback scalar kernel restores the caller's whole
position (see
[AOT ABI v8](spec/aot-abi-v8.md#unlimited-budget-execution-stored-positions-and-deferred-charges)).
Scalar kernel proofs again require Number on both ADD/EQ operands (a kernel's
arguments are checked before any charge, so a mismatch keeps the managed call),
while a caller guards such an argument only with numeric evidence, so
`add(a, b) { return a + b; }`, three-operand sums and `a === b` helpers stay
kernels inlined by numeric loops without guarding string callers.

Same packages, board, `--console usb`, `-O2` and sdkconfig:

| Measure | Before | After | Change |
| --- | ---: | ---: | ---: |
| Voice assistant application image (`out/voice-assistant-p2c` → `out/voice-assistant-p2`) | 3,730,032 | 3,658,528 (87.23%) | −71,504 bytes |
| Voice assistant function-ID stores in `application.ll` | 18,515 | 0 | −18,515 |
| Voice assistant fast `uvm_aot_fn_N` bytes in the ELF | 987,867 | 916,046 | −71,821 bytes |
| Wi-Fi server application image (`out/p2c/wifi-server` → `out/p2/wifi-server`) | 2,912,928 | 2,852,128 | −60,800 bytes |
| Static internal RAM (both) | unchanged | unchanged | 0 |

Against the phase-1 builds (`out/p1`, recompiled packages differ only in
register numbers; voice assistant against `out/voice-assistant-stripped`), with
every phase-2 change (fast-only code, per-value guards, HTTP server selection
and the changes above):

| Example | Phase 1 application image | Phase 2 application image | Change | Static internal RAM |
| --- | ---: | ---: | ---: | --- |
| benchmark | 955,136 | 925,392 | −29,744 (−3.1%) | 87,403, unchanged |
| widgets (`--test-mode`) | 1,109,888 | 1,103,264 | −6,624 (−0.6%) | 93,471, unchanged |
| smart-hub (`--test-mode`) | 1,172,176 | 1,111,952 | −60,224 (−5.1%) | 93,383, unchanged |
| music | 4,210,336 | 3,844,528 | −365,808 (−8.7%) | 168,035 → 166,179 |
| wifi-server | 2,995,920 | 2,852,128 | −143,792 (−4.8%) | 155,011, unchanged |
| timers | 745,264 | 744,528 | −736 (−0.1%) | 87,403, unchanged |
| voice assistant | 3,958,304 | 3,658,528 | −299,776 (−7.6%) | 167,243 → 165,395 |

All builds pass `tools/verify-firmware.mjs`. No device was flashed; execution
speed on hardware is not measured here.

## Implemented follow-up: HTTP server selection (2026-12-11)

The ESP-IDF HTTP server is now its own network group (see
[firmware feature selection](firmware-features.md#current-granularity)). The
builder defines `UVM_WITH_HTTP_SERVER` and adds `esp_http_server`,
`http_parser`, `uvm_network_http.c`, `uvm_network_request.c` and
`sdkconfig.http-server.defaults` only when linked imports include an HTTP server
operation, a WebSocket upgrade or an HTTPS listener (`silicts.tls.httpListen`);
`esp_https_server` and `sdkconfig.https-server.defaults` additionally need TLS
with that listener. Without the group, `uvm_network.c` compiles no server
handler, request/WebSocket state, HTTP wakeup or HTTPS listener, the resource
table drops its per-request fields, and an operation of the absent group fails as
an unknown network operation. `firmware.json` records
`networkSelection: { version: 2, tcp, httpServer }`, and `verify-firmware`
rejects any `httpd_*` symbol in firmware without the server (unless a project
native library may link it) and requires `httpd_start` with it. Version-1
manifests remain valid and always linked the server.

Voice assistant (TLS, UDP and Wi-Fi clients; WebSocket client in TypeScript), same
package (`out/voice-assistant-p2b.uvm`, SHA-256 `db81859e...`), board,
`--console usb`, `-O2` and remaining sdkconfig as `out/voice-assistant-p2b`:

| Measure | `out/voice-assistant-p2b` | `out/voice-assistant-p2c` | Change |
| --- | ---: | ---: | ---: |
| Application image | 3,769,392 (89.87%) | 3,730,032 (88.93%) | −39,360 bytes (−1.0%) |
| Static internal RAM | 167,243 / 358,144 | 165,395 / 358,144 | −1,848 bytes |
| Defined `httpd_*` / `http_parser*` symbols | 63 / 6 | 0 / 0 | all removed |
| `libhttp_parser.a` + `libesp_http_server.a` + `libesp_https_server.a` | 10,908 + 9,750 + 1,929 | 0 | −22,587 bytes |
| `uvm_network.c.obj` flash text / rodata / internal `.bss` | 18,650 / 284 / 16,683 | 13,814 / 32 / 15,136 | −4,836 / −252 / −1,547 bytes |
| `uvm_network_http.c.obj` + `uvm_network_request.c.obj` | 1,297 | 0 | −1,297 bytes |
| Fast / strict `uvm_aot_fn_N` bytes in the ELF | 987,867 / 710,563 | 987,867 / 710,563 | unchanged |

idf_size also attributes 8,492 fewer bytes to `libesp_timer.a`
(`system_time.c.obj`) and 918 fewer to FreeRTOS; those are linker-attribution and
server-task helper changes, not separate features. The resolved sdkconfig differs
only by the removed `HTTPD_*` and `ESP_HTTPS_SERVER_*` options.

The Wi-Fi server example (`http`, `wifi`, `ws`), rebuilt into
`out/p2c/wifi-server` with the phase-1 command, still links the server
(`networkSelection` `{ version: 2, tcp: false, httpServer: true }`, 62 `httpd_*`
symbols including `httpd_start`). Its `uvm_network.c.obj` (28,769 bytes, 12,075
bytes `.bss`), static internal RAM (155,011 bytes) and resolved sdkconfig match
`out/p1/wifi-server`; its 82,992-byte smaller application image comes from the
phase-1/2 AOT changes in its recompiled package, not from this selection. Both
builds pass `tools/verify-firmware.mjs`. No device was flashed.

## Implemented follow-up: per-value specialization guards (2026-12-11)

Fast bodies no longer guard a parameter or completed read on a use that cannot
make it a Number (see
[AOT ABI v8](spec/aot-abi-v8.md#specialization-guards-per-value-requirements-and-default-parameters)).
A string, null, undefined or Boolean operand of ADD/EQ/LT/LE imposes no Number
requirement on the other operand, ADD and EQ speculate only from an operand
that is itself a number or required to be one, requirements belong to values
rather than registers (class setup reuses a temporary that held `1` for the
receiver, which used to guard every constructor call as a Number), and a
default-parameter prologue with a literal accepts an omitted argument natively.
The allocator keeps a prologue's `p === undefined` result in its own register.

Voice assistant, same source, board, `--console usb`, `-O2` and sdkconfig as
`out/voice-assistant-p2`. The package differs only in register numbers
(`out/voice-assistant-p2b.uvm`, 216,350 bytes, same functions and PCs):

| Measure | Fast-only (`out/voice-assistant-p2`) | Per-value guards (`out/voice-assistant-p2b`) | Change |
| --- | ---: | ---: | ---: |
| Application image | 3,827,088 (91.24%) | 3,769,392 (89.87%) | −57,696 bytes (−1.5%) |
| Functions whose fast body always falls back at entry | 27 | 0 | −27 |
| Functions with an always-failing read guard partway | 25 | 1, which does not fail (see below) | −24 |
| Strict copies in `application.ll` | 167 | 142 | −25 |
| Strict symbols / bytes in the ELF | 120 / 724,947 | 109 / 710,563 | −14,384 bytes |
| Fast `uvm_aot_fn_N` bytes in the ELF | 1,026,270 | 987,867 | −38,403 bytes |
| Entry guards (number/Boolean) | 151 | 92 (5 also accept `undefined`) | −59 |
| Read guards after properties/buffers | 329 | 248 | −81 |
| Static internal RAM | 167,243 / 358,144 | 167,243 / 358,144 | unchanged |

"Always" counts functions with a guard on a parameter declared as a
non-number (string, object, Buffer, callback); "partway" counts functions with
a read guard on a field declared as a non-number or on an unresolved
class-machinery value. The one read guard left in that class reads
`this.values` in `++this.values > 256` in the JSON parser; that field is a
number counter, so the guard does not fail. Both builds pass
`tools/verify-firmware.mjs`. No device was flashed; execution speed on
hardware is not measured here.

## Implemented follow-up: fast-only fixed AOT native code (2026-12-11)

Fixed AOT firmware always runs with an unlimited instruction budget, so its
native code is now fast-only (see
[AOT ABI v8](spec/aot-abi-v8.md#unlimited-budget-execution-stored-positions-and-deferred-charges)).
Each exported function is its unlimited-budget body: no `uvm_aot_fast_enabled`
dispatch wrapper and no per-instruction `uvm_aot_tick` call. Fast code stores the
exact function/PC in a plain position record before each effectful helper,
counts completed instructions natively and charges them at compiler-placed
checkpoints (one per loop instead of one per pure group, plus at most every 256
instructions), at returns (`uvm_aot_return_counted`) and on exits
(`uvm_aot_account`). Functions that previously had no specialized body now
also get an unspecialized fast body. A per-instruction strict copy remains only
where the fast body can still enter it: a failed parameter guard or a failed
register guard when a suspended async or generator frame resumes (both before
any charge), a failed result guard after a completed property/buffer read, or a
pure call at the depth limit. The runtime rejects mounting fast-only code with a
nonzero budget. (This build still stored the function ID with every PC; the
review follow-up at the top removed those stores.)

Voice assistant, same package (`out/voice-assistant-stripped/application.uvm`,
SHA-256 `fe3bbc1f...`, 216,350 bytes), board, `--console usb`, `-O2` and
sdkconfig as the stripped-image build:

| Measure | Stripped image (`out/voice-assistant-stripped`) | Fast-only (`out/voice-assistant-p2`) | Change |
| --- | ---: | ---: | ---: |
| Application image | 3,958,304 (94.37% of 4,194,304) | 3,827,088 (91.24%) | −131,216 bytes (−3.3%) |
| Free application partition | 236,000 | 367,216 | +131,216 bytes |
| `uvm_aot_fn_*` symbol bytes | 1,865,888 (674 symbols) | 1,751,217 (397 symbols) | −114,671 bytes |
| Exported native functions | 277 (225 dual-dispatch wrappers) | 277 (no wrappers) | −225 wrappers |
| Strict per-instruction copies | 225 internal + 52 strict-only exported | 167 internal, entered only from fast code | −58 copies; the 52 strict-only functions now run fast bodies |
| `uvm_aot_tick` calls in fast code | 17,404 (+736 in strict-only exported functions) | 0 | −18,140 |
| `uvm_aot_checkpoint` calls in fast code | 5,768 | 137 | −5,631 |
| `uvm_aot_tick` calls in strict copies | 23,167 | 20,056 | −3,111 |
| Static internal RAM | 167,243 / 358,144 | 167,243 / 358,144 | unchanged |

The remaining strict copies are kept by parameter guards (56 functions), result
guards after completed reads (42) or both (69). The fast code adds one
`uvm_aot_enter` per call, one `uvm_aot_return_counted` per return and an
`uvm_aot_account` call on each exit path; `uvm_aot_fast_enabled` is no longer
linked. Both builds pass `tools/verify-firmware.mjs`, the new one with its
`nativeDispatch: "fast-only"` checks. No device was flashed; execution speed on
hardware is not measured here.

On the benchmark example (`examples/benchmark`, same package as
`out/p1/benchmark`), the application image shrinks from 955,136 to 930,880
bytes. Per loop iteration on the hot path, `class-field-read` goes from 14
helper calls (5 ticks, 1 effect checkpoint, 3 scalar write-backs, 4 managed
moves/constants, 1 property read) to 8, `method-call` from 26 to 13 in the loop
plus 8 to 5 in the called method, and `empty-loop` stays fully native with one
conditional checkpoint about every 19 iterations.

## Implemented follow-up: stripped fixed AOT image (2026-12-11)

Fixed AOT firmware no longer links the `.uvm` package. The builder fully verifies
the package as before, then links a stripped image (`application.fixed`, magic
`SFXI`) without bytecode instruction bytes or exception records, which native code
and the generated execution descriptor already replace. The device parses it
within bounds and runs no package checksum: no whole-file CRC32, no body checksum
and no CRC of embedded payloads. The ESP-IDF bootloader verifies the application
image, which contains the fixed image, against its appended SHA-256 on every
boot; the builder and `tools/verify-firmware.mjs` reject
`BOOTLOADER_SKIP_VALIDATE_*` and require `hash_appended`. The registration
asserts at compile time that the linked image has the length and header it was
generated with, and the builder parses the image once with the fixed loader
before publishing it; neither adds a byte to the device. External assets, fonts
and resources keep their length/CRC checks, so `crc32_update` stays linked. See
[fixed execution descriptor version 4](spec/aot-abi-v5.md#fixed-execution-descriptor-version-4).

Voice assistant (`out/voice-assistant.uvm`, 216,350 bytes, ES3C28P, `--console
usb`), same package, board, options and sdkconfig:

| Measure | Before (`out/voice-assistant-device`) | Stripped image (`out/voice-assistant-stripped`) | Change |
| --- | ---: | ---: | ---: |
| Application image | 4,155,168 (99.07% of 4,194,304) | 3,958,304 (94.37%) | −196,864 bytes (−4.74%) |
| Free application partition | 39,136 | 236,000 | +196,864 bytes |
| Linked package data | 216,350 (`.uvm`) | 24,596 (`.fixed`) | −191,754 bytes (−88.6%) |
| Defined code/data symbols | — | — | −4,166 bytes |
| Static internal RAM | 167,243 / 358,144 (46.70%) | 167,243 / 358,144 (46.70%) | unchanged |
| External assets | 865,852 | 865,852 | unchanged |

The symbol delta is the fixed loader: `from_execution_source::<false, false>`
−3,058 bytes, the removed packed-instruction reader and decoder −320, the loader
entry −131, the per-function handler-count check −186, scalar RETURN re-check −24
and the descriptor's version fields −8, offset by the bounded payload `skip`
(+142) and +16 bytes of small changes. The asset, font and resource parsers take
the fixed-image choice as a const generic, so fixed firmware links only their
stripped-image variants: −1,144 bytes in those parsers and −151 for the omitted
embedded-payload checksum routine (`Reader::pixel_checksum`, which
`tools/verify-firmware.mjs` now requires to be absent), partly offset by three
path/route validators the smaller parsers no longer inline (+698). The remaining
944 bytes are removed error strings and alignment. IRAM remains 16,384 / 16,384
and DIRAM 150,859 / 341,760. `crc32_update` remains linked for external storage
checks. Both builds pass `tools/verify-firmware.mjs` (the earlier one as a
version 2 plan). No device was flashed; boot and execution on hardware are not
re-measured here.

## Implemented follow-up: peripheral driver selection

ADC, LEDC, MCPWM, PCNT, RMT and GPIO-interrupt adapters now have independent build
guards, selected from verified resource metadata and linked onboard brightness
operations. Quadrature input selects PCNT; synchronized generation selects RMT.
The Rust bridge retains small unsupported-operation stubs for omitted adapters.
The builder requests direct ESP-IDF components, and artifact verification checks
that unselected peripheral factory symbols are absent from the final ELF.
Independent native libraries retain their existing component access.

The following regression builds passed image/manifest/ELF verification on
2026-11-29 with ESP-IDF 5.5.1 and LLVM AOT:

| Program | Application bytes | Selected peripheral adapters |
| --- | ---: | --- |
| Minimal console-only reference application | 812,528 | None |
| `examples/encoder` | 845,008 | GPIO interrupt, PCNT, RMT |
| `examples/gpios` | 886,688 | ADC, GPIO interrupt, LEDC, MCPWM, PCNT, RMT |
| `examples/display` on Hosyond | 1,969,904 | LEDC; ILI9341/FT6336G GUI separately selected |

These are different programs and are not a controlled before/after comparison.
Networking and filesystem support were absent from all four. Verification data
is generated in `out/encoder-firmware-regression.json`; build logs use
`out/encoder-{empty,gpios,display,final}-build.log`. No device was flashed.

GPIO/UART/SPI/I2C remain common platform capabilities. ESP-IDF may compile
transitive dependency archives that the linker subsequently discards; the checks
prove linked-driver selection rather than zero compilation of unrelated SDK
source. Runtime operation families and diagnostics remain further size work.
The historical findings below describe the earlier, unpruned peripheral build.

## Implemented follow-up: selected GUI drivers and controls

Firmware now selects the effective panel and touch driver from verified package
metadata, including legacy onboard-touch rules. ILI9341 and ST7789 factory
references are mutually exclusive; display-only packages omit the FT6336G source
and Rust touch lifecycle. LVGL refresh/event processing remains active without
physical touch.

`Package::description_json()` now exposes the complete widget inventory and
validated control configuration without running startup. The builder selects
advanced LVGL controls and their implicit dependencies from that inventory,
including hidden tabs and optional keyboards. Matching C guards remove unused
constructors, update paths and event handlers. Basic controls and fonts remain
shared. GUI applications importing native libraries conservatively retain all
controls until recipes describe their private LVGL requirements; the manifest
records that fallback.

The following controlled comparison used the same basic View/Text/Button package
(`df4a2e862b518435a07ac351d43e34c9ebcc034777afd5dd9a7c553dcbaae074`),
Hosyond board, USB console, `info` logging, 240 MHz CPU, Rust archive, sdkconfig and
generated build directory. Only the generated control header and then the old
panel factory source were changed. External resources were zero in every case.

| Linked configuration | Application bytes | Static data + BSS/noinit |
| --- | ---: | ---: |
| All controls, old factory referencing both panels | 2,221,456 | 19,056 |
| All controls, selected ILI9341 only | 2,219,408 | 19,056 |
| Basic controls, selected ILI9341 only | 2,159,808 | 18,968 |

This removes **59,600 bytes** through advanced-control selection and **2,048 bytes**
through the extra-panel factory: **61,648 bytes (2.78%)** together for this app.
Both configurations retain the selected FT6336G. These figures do not estimate
touch-driver removal or font subsetting, and are not a performance benchmark.

`firmware.json` records `features.displayDriver`, `features.touchDriver` and
`guiWidgets`. The verifier checks actual linked factories and advanced-control
constructors against those plans. It continues accepting older manifest schemas;
their historical extra drivers do not trigger the new absence checks. See
[feature selection](firmware-features.md) for the native-library fallback and
remaining shared dependencies. Controlled build evidence is saved under ignored
`out/size-gui-comparison/`.

## Implemented follow-up: smaller Rust diagnostics

Firmware builds now use the pinned Rust standard-library feature combination
`backtrace,panic-unwind,backtrace-trace-only` with the existing aborting panic
runtime. Panic messages and available raw stack addresses remain; resolving Rust
function names happens on the host using the matching `firmware.elf`. This removes
on-device DWARF/symbol lookup machinery without changing TypeScript exceptions,
application instructions, logging level, watchdog policy or optimization level.
Host simulator builds keep their usual standard library.

| Controlled app | Before | Trace-only | Reduction |
| --- | ---: | ---: | ---: |
| Filesystem, no GUI/network | 1,363,392 | 1,205,936 | 157,456 bytes (11.55%) |
| Complete Widgets demo, after driver selection | 2,243,360 | 2,085,056 | 158,304 bytes (7.06%) |

Each pair used the same package, build directory, board, console, build options
and sdkconfig. The Widgets pair retained 111,104 external asset bytes in both
builds. The filesystem pair retained all 41 AOT functions with the same total
148,498 function bytes and the unchanged 1,012-byte panic hook; backtrace and
symbolization function text fell from 130,559 to 1,091 bytes. These symbol sums
are evidence, not quantities to add to the image savings.

The final Widgets image was uploaded to Hosyond on COM46. Device-console checks
passed for all three tab selections, text changes, slider changes, reset restoring
state and 30 seconds idle without reported renderer faults or watchdog resets.
This tests native execution and renderer setup; physical finger gestures and an
intentional Rust panic were not tested. Trace-only behavior was checked against
the pinned Rust source and linked symbols. Keep the exact ELF when deploying so
addresses can be decoded later; see [firmware diagnostics](firmware-guide.md#rust-panic-diagnostics).

Validation completed with `UVM_REQUIRE_LLVM=1 npm.cmd test`: TypeScript checking,
workspace builds, 360 Rust tests and 585 Node tests passed with no failures or
skips. Firmware verification covered basic and complete GUI apps, both ILI9341
and ST7789 without touch while reusing one output directory, older manifests,
and a new headless interpreter build. That headless VM image was 857,344 bytes
and linked no panel/touch/LVGL or SilicTS networking/filesystem adapters; its
different execution mode means it is not a size comparison with the AOT images.

Evidence is saved in ignored `out/size-runtime-result.json`,
`out/size-runtime-symbol-result.json`,
`out/size-widgets-diagnostics-comparison.json` and
`out/size-widgets-device-probe.json`. Font subsetting, per-peripheral selection,
individual-drive selection, AOT-only dispatch and finer network grouping remain
unfinished. `optimize_for_size` standard-library algorithms and LTO were not
changed by this experiment.

## Implemented follow-up: owner-turn gates (2026-12-13)

Fixed AOT firmware now selects the owner-turn paths from the verified package (see
[owner-turn paths](firmware-features.md#owner-turn-paths)). `uvm-aot --describe`
counts reactive bindings, external callbacks (widget events, UART `onData` and
`onReadable`, GPIO interrupts) and asynchronous or thread imports. The builder
derives `firmware.json` `ownerTurn` from those counts and links only the paths with
a nonzero count. It also drops the instruction count when no console reader exists.
The fixed loader rejects a package that needs an omitted path.
`verify-firmware` re-derives the selection, checks the gated symbols and inspects
the hot functions' disassembly.

Four other changes apply to all fixed firmware:

- Cancellation and watchdog expiry share one 32-bit control word. Each checkpoint
  reads it once with an inline `l32i` plus `memw`. Firmware Rust is built with
  `-s32c1i`, which turns every Rust atomic into an `__atomic_*` call, loads
  included. The earlier checkpoint therefore made two `__atomic_load_1` calls, and
  a plain `AtomicU32` acquire load would still be a call. An aligned 32-bit load is
  single-copy atomic in internal RAM and PSRAM, so only the writers keep an
  atomic helper. The cold writers (cancel, reset, watchdog expiry) use a
  compare-exchange loop on `__atomic_compare_exchange_4`, which every image
  already links, so they add no `__atomic_fetch_or_4`/`__atomic_fetch_and_4`
  IRAM helpers. Worker-failure and completion-count flags use the
  same load. The minimal headless image calls `__atomic_load_1`/`__atomic_load_4`
  from 9/38 sites, down from 17/53.
- Fixed checkpoints and counted returns omit the budget, 256-charge and invalid-PC
  traps. Mount and the trusted builder already exclude those conditions. The
  checkpoint still stores the position, charges the instructions and observes
  thread failure, watchdog expiry and cancellation in that order.
  `Machine::checkpoint` fell from 229 to 90 bytes.
- The owner sleeps for a whole number of microseconds computed in `u64`, and
  native integers print without 128-bit formatting. This removed `u128`
  formatting (2,001 bytes) from every image. Where nothing else divides 128-bit
  values, it also removed `__udivti3` and its 2,341-byte helper. An image that
  links `fmod` keeps that helper. `fmod` is linked by `%` on `number` in native
  code and by the runtime's 32-bit integer conversions.
- An application with asynchronous imports checks its completion queue with one
  load of a published count. The owner locks the queue only when that count is
  nonzero.

Application image bytes. The baselines are the audit's HEAD builds, and the new
builds use the same packages and commands. The gates are listed as native async /
bindings / events / instruction count, where "off" means the path is omitted.

| Image | Audit | Now | Change | Gates |
| --- | ---: | ---: | ---: | --- |
| minimal-headless | 446,208 | 408,272 | -37,936 (-8.50%) | off/off/off/off |
| minimal-headless, speed | 468,928 | 429,808 | -39,120 (-8.34%) | off/off/off/off |
| timers | 514,368 | 476,544 | -37,824 (-7.35%) | off/off/off/off |
| benchmark-extended | 694,320 | 658,832 | -35,488 (-5.11%) | off/off/off/off |
| benchmark-extended, speed | 752,544 | 712,976 | -39,568 (-5.26%) | off/off/off/off |
| minimal-gui | 823,488 | 784,240 | -39,248 (-4.77%) | off/off/off/off |
| widgets | 914,512 | 891,904 | -22,608 (-2.47%) | off/on/on/off |
| smart-hub | 928,064 | 907,600 | -20,464 (-2.21%) | off/on/on/off |
| wifi-server | 1,750,640 | 1,732,336 | -18,304 (-1.05%) | on/off/off/off |
| music | 2,602,800 | 2,598,832 | -3,968 (-0.15%) | on/on/on/off |
| voice-assistant | 2,479,136 | 2,475,104 | -4,032 (-0.16%) | on/on/on/off |

To attribute the savings, the Rust runtime was rebuilt with gates removed and the
same generated ESP-IDF project was relinked. The table shows the bytes each gate
saves:

| Gate | minimal-headless | minimal-gui | widgets | wifi-server |
| --- | ---: | ---: | ---: | ---: |
| Native async bridge | 17,152 | 16,608 | 18,080 | kept |
| Binding flush | 14,208 | | kept | |
| Event path alone | 336 | | kept | |
| Bindings and events | 14,528 | 16,592 | kept | 14,336 |
| Instruction count | 128 | 176 | | 352 |
| All four gates | 31,840 | | | |

On minimal-headless the changes that apply to every build save the remaining
6,096 bytes, about 4,800 of them from the 128-bit removal. Rust symbol renames
were matched before the sizes were compared. Evidence is in ignored
`out/s2d-quick/` (`images/*/verify*.json`, `logs/A-relink.log` and the
`nm-*.txt` symbol lists). These are link measurements. The checkpoint and
owner-turn changes remove calls and locks from per-iteration paths, but their
speed on the board has not been measured.

## Implemented follow-up: configuration, GUI and data layout (2026-12-14)

The builder now also selects these from the verified package and the linked
native libraries. `verify-firmware` re-derives each selection, compares it with
`firmware.json`, checks the resolved `sdkconfig.json` and checks the linked
symbols (see [firmware feature selection](firmware-features.md)):

- lwIP without IPv6 (`sdkconfig.ipv4-only.defaults`). The SDK network API is
  IPv4-only, so the device no longer answers IPv6 neighbour discovery or ping.
- LVGL without L8, AL88 and I1 blending and without grid layout. SilicTS draws
  only RGB565, RGB565A8, ARGB8888, XRGB8888 and A8, and lays out with flex. The
  desktop renderer built with the same omissions produced byte-identical frames
  for the firmware, widgets, smart-hub, round-display, display, counter and
  music-cover fixtures in RGB565 and BGRA8888.
- A native library that uses lwIP IPv6, LVGL grid or those color formats keeps
  them by declaring `platformNeeds` (see
  [platform needs](native-libraries-guide.md#platform-needs)). A library that
  declares nothing keeps all of them. `nativeLibraryNeeds`,
  `networkSelection.ipv6NeededBy` and `guiWidgets.lvglNeededBy` record the
  decision and the libraries behind it.
- The Gauge label is joined without `lv_label_set_text_fmt`. Where nothing else
  formats into a string, this also drops `lv_vsnprintf`, `vsnprintf` and
  newlib's `_svfprintf_r`. `_vfprintf_r`, `_vfiprintf_r` and `_svfiprintf_r`
  stay for ESP-IDF logging (`vprintf`, `printf`): `_svfiprintf_r` shares one
  read-only section, the format state tables, with the code `_vfprintf_r`
  reads, so `--gc-sections` keeps its 9.9 KB. Only a newlib built with
  `-ffunction-sections` can drop it (M4.3).
- `lv_arc`, `lv_bar` and `lv_slider` are linked only for the widgets that use
  them. The renderer's control decoder (`uvm-lvgl` feature `native-controls`) is
  linked only when the package has a native control.
- The built-in panel and touch drivers have only C sources, from which the
  builder derives that they need no C++ exceptions or RTTI, so GUI firmware
  without Canvas2D, Arduino or project native libraries builds without them.
  Their manifests are unchanged, so driver identities and compiled packages
  stay valid.
- mbedTLS is client-only unless `tls.listen`, `tls.accept` or `tls.httpListen`
  is linked.
- The Wi-Fi event queue stores one-byte state codes instead of 256-byte strings.

Application image bytes, against the owner-turn builds above (GUI packages
recompiled with the same command):

| Image | Before | Now | Change |
| --- | ---: | ---: | ---: |
| minimal-gui | 784,240 | 706,688 | -77,552 (-9.89%) |
| smart-hub | 907,600 | 838,624 | -68,976 (-7.60%) |
| widgets | 891,904 | 851,616 | -40,288 (-4.52%) |
| voice-assistant | 2,475,104 | 2,405,680 | -69,424 (-2.80%) |
| music | 2,598,832 | 2,546,784 | -52,048 (-2.00%) |
| wifi-server | 1,732,336 | 1,707,424 | -24,912 (-1.44%) |

Linker-map input sections by component (bytes in the image; `.bss` RAM in
parentheses). Music and voice-assistant use Canvas2D, whose ThorVG rasterizer
keeps C++ exceptions and RTTI; wifi-server already had them off.

| Change | minimal-gui | smart-hub | widgets | voice-assistant | music | wifi-server |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| lwIP IPv6 | | | | -27,756 (-2,193) | -25,567 (-2,193) | -24,503 (-2,193) |
| LVGL L8/AL88/I1 blending | -18,580 | -18,576 | -18,584 | -18,968 | -18,960 | |
| LVGL grid | -2,651 | -2,651 | -2,651 | -2,719 | -2,719 | |
| Arc, bar, slider (with theme styles) | -9,005 | -2,480 | used | -9,978 | -5,266 | |
| Gauge label and printf | -13,400 | -13,208 | -173 | -177 | -177 | |
| C++ exceptions and RTTI | -20,074 (-57) | -20,102 (-57) | -20,098 (-57) | kept | kept | already off |
| Renderer control decoder | -10,885 | -11,065 | used | used | used | |
| TLS server role | | | | -7,612 (-1,536) | no TLS | no TLS |
| Wi-Fi event queue | | | | (-4,080) | (-4,080) | (-4,080) |

The printf row counts `lv_label_set_text_fmt`, `lv_vsnprintf`, `vsnprintf`
and newlib's `_svfprintf_r`, which go only where nothing else formats into a
string (minimal-gui and smart-hub, where the C++ runtime is off too);
`_vfprintf_r`, `_vfiprintf_r` and `_svfiprintf_r` remain in every GUI image. The TLS row's RAM is
the server configuration that each network resource no longer carries. Images
with native controls also show about 1.9 KB of growth in the Rust runtime from
unrelated runtime edits made after the owner-turn builds. Evidence is in ignored
`out/s2d-quick/` (`images-B/*/verify.json`, `logs/B-map-attribution.log`,
`logs/B-attribution.log`, `logs/B-pixel-parity.log` and `notes-B.md`). These are
link measurements; board speed was not measured.

## Implemented follow-up: math groups, absent sections, build paths and font faces (2026-12-14)

Four more selections come from the verified package (see
[firmware feature selection](firmware-features.md#math-helpers)):

- Each group of `Math` and number-parsing helpers (rounding, `sqrt`, `sin`/`cos`,
  `tan`, `log`, `exp`, `parseInt`, `parseFloat`) is its own out-of-line Rust
  function behind its own Cargo feature. A package that calls only `Math.floor`
  no longer links the trigonometric, logarithm and exponential code from newlib's
  libm.
- A configuration section that the package leaves empty (image assets, web
  resources, drives, fonts, audio configuration, peripherals, widgets, touch,
  display orientation) gets a stub that accepts only the empty encoding instead
  of the full reader (`firmware.json` `fixedSections`).
- Firmware strings no longer contain build-machine directories. Rust panic
  locations use the virtual roots `silicts`, `cargo` and `rust`, and SilicTS C
  files use `silicts` in `__FILE__`. `verify-firmware` rejects an image that still
  names the repository, Cargo, Rust or toolchain directory, and `silicts debug`
  maps the roots back.
- A font family's bold face is packaged only when a style can select bold. For
  applications with no bold text this drops the default Montserrat Bold face
  (109,780 bytes) from the external asset partition. The loader also no longer
  maps that face or checks its CRC at startup.

Application image bytes. The baselines are the configuration builds above for
the GUI images and wifi-server, and the owner-turn builds for the rest; both use
the same packages and command. minimal-gui and voice-assistant were recompiled
for the font selection, and their asset partitions shrank from 865,852 to
756,072 bytes. Static internal RAM is unchanged in every image.

| Image | Before | Now | Change | Math groups | Absent sections | Build paths (estimate) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| minimal-headless | 408,272 | 376,704 | -31,568 (-7.73%) | no math | -22,160 (9) | -9,720 |
| minimal-headless, speed | 429,808 | 394,896 | -34,912 (-8.12%) | no math | not relinked (9) | -8,704 |
| timers | 476,544 | 444,544 | -32,000 (-6.72%) | no math | -22,016 (9) | -9,788 |
| benchmark-extended | 658,832 | 616,208 | -42,624 (-6.47%) | -11,456 | -21,456 (9) | -10,048 |
| benchmark-extended, speed | 712,976 | 666,704 | -46,272 (-6.49%) | not relinked | not relinked (9) | -9,032 |
| wifi-server | 1,707,424 | 1,667,040 | -40,384 (-2.37%) | -11,344 | -19,136 (8) | -10,420 |
| minimal-gui | 706,688 | 686,064 | -20,624 (-2.92%) | no math | -10,368 (6) | -10,264 |
| smart-hub | 838,624 | 821,776 | -16,848 (-2.01%) | no math | -6,800 (4) | -10,264 |
| widgets | 851,616 | 834,656 | -16,960 (-1.99%) | no math | -6,560 (4) | -10,264 |
| voice-assistant | 2,405,680 | 2,377,360 | -28,320 (-1.18%) | -9,664 | -9,808 (4) | -10,816 |
| music | 2,546,784 | 2,532,240 | -14,544 (-0.57%) | -3,392 | -992 (1) | -10,664 |

The math and section columns come from relinking the same generated project with
those Cargo features removed. The number in parentheses is the count of omitted
sections. "No math" images already omitted the whole math helper. The build-path
column multiplies each virtual root left in the image by the length of the
directory it replaced. In each relinked image the three columns match the
measured change to within 516 bytes, except in voice-assistant. There, the attributed savings exceed
the change by 1,968 bytes, because every retained math group and section reader
is now a separate out-of-line function. Most of the math savings are libm:
`__kernel_rem_pio2`, `__kernel_tan`, `__ieee754_rem_pio2`, `__ieee754_log` and
`__ieee754_exp` are 5,607 bytes in benchmark-extended. The headless section
savings are mainly the asset, font, resource, storage, audio, peripheral and
widget-record readers plus the loader code that called them. Evidence is in
ignored `out/s2d-quick/` (`images-C/*/verify.json`, `logs/C-relink.log`,
`images-C/*/nm-*.txt` and `notes-C.md`). These are link measurements; board
speed was not measured.

Three review corrections were then rebuilt with the same packages and command.
The native async gate also omits the platform provider methods, the owned
completion data and the loader's asynchronous binding lookup. The flag writers
use compare-exchange in place of `fetch_or`/`fetch_and`. The built-in driver
manifests are unchanged, so packages compiled before these changes still load.
Every image with the gate off shrank by another 1,200 to 1,408 bytes
(minimal-headless 376,704 to 375,344). The headless, timers and benchmark images
also lost 104 bytes of static internal RAM, the `__atomic_fetch_and_4` IRAM
helper. wifi-server lost 208 bytes of IRAM and 176 application bytes. music and
voice-assistant link both helpers for other code, so they grew by 80 and 16
bytes for the 48-byte out-of-line writer. Gated images keep only the mount
counter and the `ManagedHandle` release (31 bytes of code), plus, with a GUI,
the video capability's drop glue (57 bytes). Evidence is in
`out/s2d-quick/images-F/` and `notes-F.md`.

## S2d final verification: audit totals and board results (2026-12-14)

All 11 audit images were rebuilt from the final tree with the audit's packages
and command, and each passed `verify-firmware`. minimal-gui and voice-assistant
were recompiled for the font selection. The application images are byte-identical
to the review-correction builds above. The table compares them with the original
audit (`out/size-audit` totals). Static RAM is the builder's static internal RAM from the linker regions (`esp_idf_size`); heap and stacks are not included.

| Image | Audit app.bin | Final app.bin | Change | Static RAM audit | Static RAM final | External assets audit / final |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| minimal-headless | 446,208 | 375,344 | -70,864 (-15.88%) | 75,591 | 75,591 | 0 / 0 |
| minimal-headless, speed | 468,928 | 393,536 | -75,392 (-16.08%) | 76,239 | 76,239 | 0 / 0 |
| benchmark-extended | 694,320 | 614,816 | -79,504 (-11.45%) | 75,803 | 75,803 | 0 / 0 |
| benchmark-extended, speed | 752,544 | 665,456 | -87,088 (-11.57%) | 76,451 | 76,451 | 0 / 0 |
| timers | 514,368 | 443,136 | -71,232 (-13.85%) | 75,803 | 75,803 | 0 / 0 |
| minimal-gui | 823,488 | 684,800 | -138,688 (-16.84%) | 90,299 | 90,075 | 865,852 / 756,072 |
| widgets | 914,512 | 833,456 | -81,056 (-8.86%) | 91,963 | 91,747 | 949,180 / 949,180 |
| smart-hub | 928,064 | 820,464 | -107,600 (-11.59%) | 91,883 | 91,659 | 1,274,644 / 1,274,644 |
| wifi-server | 1,750,640 | 1,666,864 | -83,776 (-4.79%) | 145,199 | 138,839 | 13,050 / 13,050 |
| music | 2,602,800 | 2,532,320 | -70,480 (-2.71%) | 165,083 | 158,747 | 1,810,920 / 1,810,920 |
| voice-assistant | 2,479,136 | 2,377,376 | -101,760 (-4.10%) | 165,559 | 157,687 | 865,852 / 756,072 |

The board speed that the sections above left unmeasured was measured on the
ES3C28P on COM46. The three benchmark speed images were built from the control's
packages. They were compared with the same-day HEAD control in
`out/native-gap/board/`, using medians of rounds 2 to 26.

- Main: the geometric mean of candidate/control is 0.945, and round time fell from
  1,405.8 to 1,385.7 ms.
- Extended: 0.948, and round time fell from 101.4 to 96.6 ms.
- Async: 0.901. The async-steady case fell from 2.72 to 2.22 µs.

The empty loop with its checkpoint fell from 0.649 to 0.618 µs. This run did not
measure how much each mechanism contributed. Over all 59 cases the geometric mean against optimized C moved from
18.3x to 17.3x. The A/B tables and the device checks are in the
[change log](plans/changes.md#s2d-linked-image-removals).

## What is already excluded

- Bluetooth is absent from the inspected filesystem, Widgets and Wi-Fi dashboard builds: no `bt` component, enabled Bluetooth stack, controller archive or initialization symbol was found. Chip capability flags and Bluetooth ROM linker-script names do not mean a Bluetooth stack is included in the flash image.
- Applications without display integration omit the SilicTS LVGL renderer and its embedded fonts.
- Applications without network or filesystem native calls omit those SilicTS platform adapters. UDP, TLS and WebSocket adapter branches already have separate family guards.
- Generated projects use `set(COMPONENTS main)`, which limits ESP-IDF component discovery to the application's dependency graph.
- The linker already removes genuinely unreachable sections. For example, ESP-IDF compiles additional LCD drivers, but the NT35510 and SSD1306 factories are absent from the inspected GUI ELF.

Compilation, configuration and final inclusion are different measurements. In the filesystem build, transitive dependencies expose mbedTLS configuration defaults, yet the linked archive report contains no mbedTLS, mbedcrypto or mbedx509 contribution. Source-list or sdkconfig searches alone therefore cannot establish binary cost. Espressif documents function/data section removal and map-based analysis in its [ESP-IDF 5.5.1 size guide](https://docs.espressif.com/projects/esp-idf/en/v5.5.1/esp32s3/api-guides/performance/size.html).

## Artifact baseline

These are application `.bin` sizes from saved build manifests, excluding external assets, bootloader and partition table. ELF file size includes debug information; merged-image size also includes address gaps. Neither is a good substitute for application flash usage.

| Saved build | Board / console | Application bytes | Separate assets |
| --- | --- | ---: | ---: |
| `out/feature-check/headless-device` | ESP32-S3 reference / UART | 984,096 | 0 |
| `out/widgets-device` | Hosyond / USB | 2,236,192 | 111,104 |
| `out/wifi-server-hosyond-device` | Hosyond / USB | 2,594,176 | 10,394 |
| `out/filesystem-device` | Hosyond / USB | 1,363,392 | 0 |

These builds contain different programs and some predate the filesystem milestone. They demonstrate retained code and payloads, but are **not a controlled comparison** of feature costs. Future size comparisons must use the same source, board, compiler versions, console, logging and optimization settings, changing one feature at a time.

## Original audit findings and remaining opportunities

The following table records the original binary audit. Font selection is now implemented through [UVM27 font assets](font-assets-guide.md): new GUI firmware packages referenced faces and omits legacy builtin arrays. External fonts reduce the application image but retain their storage cost in the asset partition; smaller selected faces reduce total flash usage. Automatic glyph subsetting remains unimplemented.

| Area | Original evidence | Required change |
| --- | --- | --- |
| Display driver | An ILI9341 application also links `esp_lcd_new_panel_st7789`. Its object contributes 2,001 bytes of mapped flash sections in the Widgets build. | Compile the selected panel adapter and factory branch only. |
| Touch driver | GUI selection adds FT6336G source, bridge, polling and cleanup regardless of whether touch is selected. | Make touch an independent capability derived from the effective display/touch configuration. |
| LVGL controls | A View/Text/Button-only application still links calendar, chart, keyboard, dropdown, textarea, tabview, checkbox and switch constructors. | Generate widget configuration and guard the generic renderer dispatcher with the same selections. |
| Fonts | GUI firmware embeds both complete font files, totaling 865,852 bytes. | Select used faces and define explicit glyph coverage or subsetting. |
| Hardware peripherals | A GPIO-only package retains ADC, LEDC, MCPWM, PCNT and RMT functions: approximately 29,315 bytes of function text. | Select peripheral families in both Rust platform methods and C adapters. |
| Networking | Any network binding selects the shared Wi-Fi/TCP/HTTP adapter group. TLS selects client and server support together. | Split Wi-Fi, sockets/DNS, HTTP server, TLS client/server, UDP and WebSocket requirements. |
| Storage | The flash-only example still includes the board's SDMMC backend: 22,677 bytes of SDMMC archive text/rodata, plus glue elsewhere. | Allow individual drive selection while handling dynamic drive names conservatively. |
| AOT runtime | AOT images still contain an interpreter fallback and broad operation dispatch. | Add an AOT-only firmware runtime configuration while retaining the shared operation semantics actually needed. |
| Runtime diagnostics | Both inspected headless and filesystem images contain 130,559 bytes of Rust backtrace/symbolization-related function text. | Evaluate trace-only diagnostics and smaller standard-library configurations. |

The byte counts above describe retained sections or symbols, **not guaranteed removable bytes**. Shared dependencies, alignment and linker behavior affect actual savings; the rows must not be added into a promised reduction.

### GUI details

`out/touch-calibration-device/application.uvm` contains only View, Text and Button widgets, with ILI9341 and FT6336G. Its ELF nevertheless contains the advanced constructors listed above and the ST7789 factory. This confirms retention beyond the application's widget tree.

The causes are visible in [firmware component selection](../tools/firmware-features.mjs), the panel factory in [uvm_platform.c](../platforms/esp32s3/main/uvm_platform.c), GUI-gated touch calls in the [ESP32 Rust host](../platforms/esp32s3/src/lib.rs), and the generic dispatch in [uvm_lvgl.c](../platforms/lvgl/native/uvm_lvgl.c) / [uvm_lvgl_controls.inc](../platforms/lvgl/native/uvm_lvgl_controls.inc). The shared [lv_conf.h](../platforms/lvgl/native/lv_conf.h) enables advanced controls globally.

The [Rust renderer](../platforms/lvgl/src/native.rs) embeds:

| Font | Bytes |
| --- | ---: |
| DejaVuSans.ttf | 756,072 |
| Montserrat-Bold.ttf | 109,780 |
| Total | **865,852 (845.6 KiB)** |

Both full byte sequences occur in the inspected display and Widgets binaries. They account for about 39% of the Widgets application image. Fonts are therefore a larger measured payload than the extra panel driver. We still need glyph coverage: static-label subsetting must not silently remove characters accepted by text inputs or supplied dynamically. A small explicit character-set profile, additional language ranges and a full-coverage option would make the tradeoff visible. Unused font weights can be omitted independently.

Widget dependency selection must include all pages, including currently hidden tabs. It must also include implicit helpers, such as keyboard/buttonmatrix, dropdown/list/label and chart drawing support. Merely changing `LV_USE_*` flags while leaving unconditional constructor references would break linking.

### Runtime and system details

The [shared execution path](../runtime/src/execution.rs) chooses compiled or interpreted execution through an `Option<CompiledProgram>`. Native execution does use generated machine-code functions, but the alternative interpreter remains reachable in the binary. Separating firmware execution modes at compile time can remove this fallback and then allow unused operation families to be pruned. Generated callbacks, reactive bindings and async continuations must continue to use the compiled path.

Further candidates:

- Compile the desktop watchdog-thread fallback out of ESP32 builds; the board supplies a physical watchdog.
- Drain typed logs/errors directly. The firmware currently creates a full JSON snapshot and reparses it to print logs, retaining serialization, parsing and description code. Keep detailed JSON snapshots as an explicit diagnostics capability.
- Evaluate the pinned Rust toolchain's `backtrace-trace-only` and `optimize_for_size` standard-library features. Preserve panic messages and usable addresses for offline decoding.
- Measure Rust LTO after splitting broad dispatchers. [Firmware Rust configuration](../platforms/esp32s3/Cargo.toml) already uses size optimization and one codegen unit, but has `lto = false`. LTO is not a substitute for declaring which runtime capabilities the application needs.
- Make C++ exceptions/RTTI dependent on native-library requirements. They are currently enabled in [sdkconfig.defaults](../platforms/esp32s3/sdkconfig.defaults); TypeScript exceptions use SilicTS runtime handling and do not themselves require C++ exceptions. Third-party libraries still need their declared behavior preserved.

FreeRTOS, allocator, required libc/Rust services, board PSRAM setup, and active console/watchdog support remain real dependencies. This investigation does not propose disabling them indiscriminately, changing the default `info` logging level, or weakening TLS verification.

## Proposed build architecture

Generate one explicit capability plan from the verified package and trusted native-library requirements:

```mermaid
flowchart LR
    A[Verified package + native library requirements] --> B[Capability plan]
    B --> C[Selected C/C++ sources + IDF components]
    B --> D[Rust features and generated configuration]
    B --> E[LVGL controls, fonts and driver configuration]
    C --> F[Linked firmware]
    D --> F
    E --> F
    F --> G[Size report + unexpected-symbol checks]
```

The plan should record selected capabilities and their reasons, for example:

- ILI9341 -> SPI + selected pins; FT6336G -> I2C; brightness control -> LEDC.
- A used native widget -> its LVGL control and internal helpers.
- TLS client -> transport + trust/certificate verification, without an unused HTTPS listener.
- Selected flash volume -> FATFS + wear levelling, without an unused SD backend.
- UART console -> UART driver even if the application has no UART API calls.
- An installed native library -> every driver/system capability declared by its recipe.

Use effective hardware configuration after board defaults and legacy-package rules are resolved. Board descriptions are available hardware, not a reason to include every device. Dynamic names or opaque native libraries need explicit requirements or a documented conservative fallback; they cannot safely be pruned solely by searching application import text.

## Suggested implementation milestones

1. **Capability plan and exact display/touch selection.** Generate matching C/Rust guards and preserve older package behavior. This directly addresses the unwanted-panel/touch issue.
2. **LVGL controls and font selection.** Include complete widget dependencies and explicit text coverage; measure font changes separately because they offer the largest confirmed GUI payload reduction.
3. **Peripheral, networking and drive selection.** Remove broad driver requirements and dispatcher branches together. Support explicit drive allowlists where static analysis cannot safely determine runtime names.
4. **AOT-only runtime and diagnostics.** Remove interpreter/desktop fallbacks, avoid log snapshot round trips, then evaluate standard-library features and LTO with semantic regression checks.

Each milestone should be a separate validated commit with before/after application bytes, external-resource bytes, static RAM and build-time measurements. Moving data to an asset partition must be reported as relocation rather than a reduction in total flash use.

## Acceptance checks

- No renderer requirement -> no LVGL or SilicTS font payload. No display/touch requirement, including native-library requirements -> no panel/touch adapters.
- ILI9341-only -> no ST7789 factory; ST7789-only -> no ILI9341 adapter.
- No touch -> no touch adapter, polling, allocation or pin claims.
- Basic widgets -> no calendar/chart/keyboard constructors unless a selected control requires them.
- GPIO-only -> no ADC/MCPWM/PCNT/RMT implementations; retain LEDC if selected backlight or a native library needs it.
- No network -> no SilicTS network adapter or Wi-Fi stack. Plain TCP -> no HTTP server; TLS client-only -> no HTTPS server.
- Flash-only -> no SD backend. Unused filesystem -> no filesystem adapter.
- Bluetooth remains absent unless a supported application/native requirement explicitly selects it.
- AOT-only firmware preserves async, exceptions/finally, callbacks, cleanup and diagnostics without relying on interpreter fallback.

Inspect final ELF symbols and map contributions, not only generated flags. Rebuild the same output directory with a different capability set to test stale-configuration handling. Include native-library fixtures so automatic pruning cannot discard a library's dependencies.

## Reproducing the size evidence

The initial investigation saved reports under ignored `out/firmware-size-audit/`.
Follow-up controlled builds use the separate locations recorded above. Use the
installed ESP-IDF Python environment to inspect any existing build:

```powershell
& .cache/esp/tools/python_env/idf5.5_py3.12_env/Scripts/python.exe `
  .cache/esp/esp-idf/tools/idf_size.py --archives --format json2 `
  out/widgets-device/build/uvm_firmware.map -o out/widgets-size.json
```

The pinned Xtensa `nm -S -C` tool verifies retained symbols in `build/uvm_firmware.elf`.
Match those results with `firmware.json`, `application.uvm`, generated
`project/main/CMakeLists.txt`, `build/project_description.json`, and resolved
sdkconfig. The initial audit was read-only; the follow-up measurements rebuild
firmware. None of these size experiments formats storage.

## Runtime overhead follow-up (2026-12-03)

This pass follows the broader performance/size proposal, starting with typed host
communication and compact native execution metadata. The compilation architecture
is unchanged: TypeScript/TSX produces `.uvm`; the simulator interprets it, while
LLVM emits native firmware. Changes are uncommitted for the project owner to review.

Implemented changes:

- Ordinary MCU log, failure, asset-index and retained-widget updates use borrowed
  typed views instead of encoding and parsing full diagnostic snapshots. Static
  scene metadata is validated once per mount; changed values remain validated,
  and native focus, scrolling and input state remain retained. Explicit `snapshot`
  commands and the simulator JSON protocol remain available.
- Network/filesystem requests use bounded C-compatible argument descriptors and
  one native-owned copy. Handles keep exact 64-bit identities in a fixed binary
  completion record. Worker ownership, payload limits, backpressure and cancellation
  remain enforced. Application JSON and the SDK's explicit JSON configuration
  strings retain their existing formats.
- Fixed AOT builds borrow packed instructions and precomputed sparse exception
  tables from immutable flash. The builder performs bytecode/purity proof and
  exception preparation once. The MCU retains independent package length/CRC,
  compiled identity/ABI checks and live bounds, budgets, cancellation and cleanup.
  See [AOT ABI v5](spec/aot-abi-v5.md) for the trusted loader contract. (Later
  replaced by the stripped fixed image; see the follow-up at the top.)
- `fixed-aot` removes the interpreter dispatch only from ESP-IDF AOT firmware.
  Scalar guard fallback remains native compiled code. Simulator and VM firmware
  retain interpreted execution and ordinary package validation.
- Owned call arguments move into callee registers instead of cloning their owned
  strings at the call boundary. Existing argument/capture/receiver semantics and
  ownership checks remain enforced.
- The direct TCP SDK adapter is linked only when a compiled TCP import needs it;
  HTTP and WebSocket still retain their own required TCP/IP transport.
- Headless builds without native-library, Arduino or driver packages omit C++
  exceptions/RTTI. Existing native integrations conservatively retain both until
  they can declare narrower requirements. TypeScript catch/finally uses its own
  runtime and remains available in either configuration.

The firmware manifest records package validation, runtime execution, C++ runtime
and selected-network policies. Verification checks resolved Kconfig and rejects
retained static proof functions, interpreter dispatch and unused direct-TCP code
where the new policy requires omission. Older firmware manifests remain supported.

### Measurement method

The ignored `out/performance-milestone/before/` directory preserves original
firmware, package, asset and link-map snapshots. Rebuilds use the identical package
bytes, 240 MHz CPU, info logging, USB console and LLVM `-O2` on Hosyond COM46.
Firmware application bytes and external asset bytes are counted separately; moving
fonts to another flash partition is not counted as a flash reduction. Ordinary
networking measurements have function profiling disabled.

Focused transport tests measured 14 allocations/482 bytes for the old C JSON
argument envelope versus one allocation/104 bytes for the typed representation on
the 64-bit host. These figures exclude the removed Rust JSON allocations and are
not MCU timings. An actual Xtensa GCC/Rust compile checks matching 32-bit ABI
layout, including 8-byte alignment of 64-bit handle fields.

Serial command timing includes USB and explicit diagnostic snapshot overhead;
the isolated text benchmark excludes SPI and creates a second scene beside the
live application. Neither is a physical touch-to-photon or FPS measurement. Heap
placement must be considered when comparing the second scene.

### Measured firmware size

| Application image | Before (bytes) | After (bytes) | Reduction |
| --- | ---: | ---: | ---: |
| Widgets, profiling disabled | 1,222,064 | 1,108,896 | 113,168 bytes / 9.26% |
| Widgets, profiling enabled | 1,235,264 | 1,121,584 | 113,680 bytes / 9.20% |
| Wi-Fi server, profiling disabled | 3,503,824 | 3,404,272 | 99,552 bytes / 2.84% |
| Board headless, AOT | 887,648 | 762,096 | 125,552 bytes / 14.14% |
| Board headless, VM | 889,488 | 847,680 | 41,808 bytes / 4.70% |

The Widgets comparison uses identical `.uvm` bytes (SHA-256
`11f984af6eb2f5d4cafee5d484c7f75e8b58cdb1198ca8fb5b987695e3771b86`). Its
976,956-byte external asset image remains unchanged and is additional to the
application sizes above. These are application-image sizes, not total flash usage.

### Live Widgets control measurements

The same script exercised each action ten times on the original and final optimized
profiling firmware. Every action's two snapshots checked all application states
and the corresponding control values. Tests covered button17, text23, dropdown27,
calendar29, slider33, switches36/39, tab1 selections 1/2/0, retained values across
tabs, and reset. All checks passed without a reported firmware error.

The first response measures command submission to the first snapshot byte, after
application callback and retained native-widget update. A second snapshot is sent
only after the first is received; its response provides a main-loop barrier after
the preceding display presentation/flush. The full barrier includes two diagnostic
snapshot transfers of approximately 120 ms each. It must not be reported as pure
render time or physical input latency.

| Action | First response before → after (ms) | Presentation barrier before → after (ms) |
| --- | ---: | ---: |
| Button | 107.0 → 34.1 | 364.0 → 291.3 |
| Text input | 117.7 → 48.0 | 377.4 → 306.5 |
| Dropdown | 101.3 → 31.0 | 352.5 → 282.1 |
| Calendar | 110.4 → 39.8 | 361.9 → 291.4 |
| Slider | 105.6 → 35.2 | 356.9 → 286.4 |
| Switches | 101.5 → 30.4–30.9 | 352.0–352.3 → 281.2–282.5 |
| Tab selections | 146.6–148.8 → 75.7–76.8 | 503.6–508.4 → 430.8–433.9 |
| Reset | 1,350.9 → 1,364.1 | 1,784.3 → 1,795.2 |
| Snapshot-only control | 6.3 → 6.5 | 256.9 → 257.3 |

Control first responses improved approximately **48–70%**, and complete barriers
improved **14–20%**. Reset's complete barrier increased **0.6%** (10.9 ms). The
snapshot-only control was essentially unchanged. These results support faster live
application updates; they do not establish higher FPS or faster physical touch
sampling.

The reproducible script, serial traces and results are saved under ignored
`out/performance-milestone/widget-controls.py`,
`before/widgets-controls.json`, `after/widgets-controls.json`, and
`widgets-device-comparison.json`.

### GUI memory tradeoff and isolated raster regression

After ten reset/control cycles, the physical memory reports were:

| Metric | Before (bytes) | After (bytes) |
| --- | ---: | ---: |
| Free internal RAM | 149,959 | 126,107 |
| Minimum free internal RAM observed | 64,307 | 27,875 |
| Free PSRAM | 8,110,628 | 8,171,268 |

The optimized run uses **23,852 more internal-RAM bytes** and **60,640 fewer PSRAM
bytes** at this boundary. Its observed internal-RAM minimum is also materially
lower. This is a memory-placement/headroom tradeoff, not an unqualified RAM
reduction. Repeated control/reset correctness passed, but this test is not a
long-duration memory-stability or maximum-load test.

The separate text benchmark did regress:

| Isolated text measurement | Before (µs) | Final after (µs) | Change |
| --- | ---: | ---: | ---: |
| Cold scene/frame | 198,311 | 227,151 | +14.5% |
| Three redraws | 145,683 | 157,071 | +7.8% |
| Three text updates/redraws | 181,902 | 194,027 | +6.7% |

Both measured 1,075,200 flushed bytes. The final run used one warmup and three
samples; the original saved run used one warmup and five samples. Results are in
`before/widgets-text.json` and `after/widgets-final-text.json`.

This benchmark constructs a second native scene beside the mounted application
and does not exercise the typed host-update path directly. The old host retained
a temporary parsed snapshot during native scene creation; the new path frees its
mount metadata before native creation, changing allocation order. More live
application allocations in internal RAM can leave less fast memory for a second
scene. CPU/cache/allocator configuration matches, and both binaries contain the
bitmap-cache implementation. **Heap placement is a plausible explanation, not a
proven cause**: allocation locations were not instrumented. The measured isolated
regression remains recorded alongside the live-control improvement.

### Final network comparison

The before/final-build HTTP comparison collected five sequential requests per route
on the same station-mode device, with connection reuse after the first request.
All responses were HTTP 200. Median measurements include Wi-Fi/client transport:

| Route | Time to first byte before → after (ms) | Total before → after (ms) |
| --- | ---: | ---: |
| `/api/status` | 393.5 → 355.1 | 436.1 → 402.0 |
| `/` (SSR) | 434.7 → 404.4 | 3,512.9 → 3,216.1 |
| `/styles.css` | 486.1 → 427.1 | 543.7 → 482.4 |

The final samples show lower medians, but SSR still takes approximately 3.22 s;
this pass does not resolve all server/rendering overhead. The five-request sample
is too small to characterize tail latency or throughput. Evidence is saved as
`before/network-web.json` and `after/network-final-web.json`. An earlier after-run
is retained as `after/network-web.json`; it also showed lower medians and is not
the final-build measurement in the table.

The network physical-memory checkpoints were:

| Metric | Before (bytes) | Final after (bytes) |
| --- | ---: | ---: |
| Free internal RAM | 69,539 | 82,539 |
| Largest free internal block | 34,816 | 47,104 |
| Minimum free internal RAM observed | 45,351 | 59,203 |
| Free PSRAM | 7,748,112 | 8,199,884 |
| Minimum free main-task stack observed | 42,708 | 43,028 |

At these checkpoints, the network application has 13,000 more free internal-RAM
bytes and 451,772 more free PSRAM bytes. These are observed workload boundaries,
not peak-load guarantees or a long-duration leak test. The final report is
`after/network-final-memory.json`.

### Validation status

The ten-repetition profiling-firmware control/state/reset comparison, final
isolated text rerun, and final-build HTTP/memory measurements are complete. The
normal Widgets firmware built from the latest source also passed two full
control/state/reset cycles (`after/widgets-normal-controls.json`). A controlled
real-thread device run passed reboot and two resets, producing the expected
producer count, consumer sum, shared signal/protected value and worker-local async
completion each time (`after/thread-device.json`).

The final WebSocket device test passed 37 command acknowledgements, five periodic
pushes and five reconnects, restoring the original LED state. A concurrent serial
capture recorded no socket-error warnings, runtime errors or watchdog faults.
See `after/network-final-ws.json` and `after/network-final-serial.json`. The board
is left running normal, profiling-disabled Wi-Fi-server firmware; COM46 is released.

The final Rust workspace tests pass. Required-LLVM async regressions were rerun
after the owned-argument change and pass at O0/O2. All 17 focused firmware policy
and stack-analysis tests pass. Artifact verification passes for headless AOT and
VM, normal and profiling Widgets, threads and networking. AOT images omit the
interpreter/static execution proof symbols; VM retains them. See
`after/firmware-verification-final.json` and `comparison-final.json`.

The full `npm test` run with `UVM_REQUIRE_LLVM=1` passed: TypeScript checking,
workspace build/tests and all **804 Node tests**, with zero failures or skips.
The post-change `cargo test --workspace` and focused async/policy reruns also
passed. Logs are retained as `full-test.log`, `workspace-final-test.log`,
`async-final-test.log` and `policy-final-test.log` under the measurement directory.
`git diff --check` passes. No changes were committed.

Physical TLS, UDP and storage were not benchmarked in this pass; host/native
transport tests do not establish their MCU throughput or long-duration behavior.
The remaining proposal areas below are follow-up work, not completed optimizations.

### Remaining proposal areas

- Broader function specialization/inlining requires path-dependent instruction
  charging, call-depth and exception proofs. Existing proven scalar leaf kernels
  remain enabled; unrestricted inlining is not an interchangeable optimization.
- Immutable string sharing and fixed object layouts need quota, collection,
  Unicode, worker-transfer and native-boundary measurements. Existing records and
  arrays already share reference-counted storage; a blanket representation change
  is not included in this pass.
- Deadline/notification-driven owner waits are now implemented (see the
  firmware guide's async section): they keep wakeups from being lost, preserve
  timer/microtask ordering and UART/touch service, and still block for a tick
  for the idle watchdog.
- The toolchains use different compiler families/versions for Rust, LLVM AOT and
  ESP-IDF C. Cross-language LTO is not a single compatible switch. Rust-only ThinLTO
  remains a separate controlled size/speed/stack experiment.
- Transitive FATFS SD dependencies can be split further. Direct TCP and HTTP
  server pruning (see the HTTP server follow-up at the top) leave Wi-Fi, lwIP and
  the mbedTLS stack as shared groups; this is not a claim that all network/storage
  dependencies are minimal.

## GUI performance follow-up (2026-12-03)

This follow-up resolves the isolated text-raster regression recorded above while
retaining the faster typed GUI updates. The earlier measurements remain historical
evidence; the results below supersede their GUI timings and image sizes.

Retained renderer styles now use compact typed fields instead of JSON property
lookups. Mount-time validation, fractional geometry, absent-versus-zero dimensions,
color inheritance and native control state are preserved. Explicitly sized text
avoids discarded intrinsic measurement, while font resolution remains eager so
font ownership and limits are unchanged. The pinned tinyTTF translation unit uses
O3 without fast-math, avoids a repeated glyph lookup and uses float floor/ceil for
already-float operands. No additional cache, dummy reservation or allocator-policy
change was introduced; bitmap caches remain 8,192 bytes per instance.

### Controlled performance comparison

The original and candidate use the identical frozen `.uvm` SHA-256 recorded above,
240 MHz CPU, O2 application AOT and identical external assets. These builds retain
the original frozen display/touch driver sources, isolating the GUI changes from
the concurrent audio/shared-I2C work. The benchmark workload itself is unchanged.

| Isolated text measurement | Original (µs) | Candidate (µs) | Improvement |
| --- | ---: | ---: | ---: |
| Cold scene/frame | 198,311 | 187,103 | 5.65% |
| Three redraws | 145,683 | 119,929 | 17.68% |
| Three text updates/redraws | 181,902 | 165,307 | 9.12% |

Both runs flush 1,075,200 bytes. These are medians after one warmup: five original
samples and seven candidate samples. This second-scene CPU/layout/raster benchmark
excludes SPI transfer and physical touch latency; it does not establish every
application's performance.

The same ten-cycle control script verified state and native widget values after
button, text, dropdown, calendar, slider, switch, tab and reset actions. All checks
passed. The timing includes USB, diagnostic JSON snapshots and scheduler overhead,
using the same first-response and presentation-barrier definitions as above.

| Action | First response original → candidate (ms) | Presentation barrier original → candidate (ms) |
| --- | ---: | ---: |
| Button | 107.0 → 24.8 | 364.0 → 284.4 |
| Text input | 117.7 → 34.9 | 377.4 → 298.6 |
| Dropdown | 101.3 → 21.3 | 352.5 → 277.8 |
| Calendar | 110.4 → 29.7 | 361.9 → 284.7 |
| Slider | 105.6 → 25.8 | 356.9 → 281.3 |
| Switches | 101.5 → 22.0 | 352.0–352.3 → 277.3–278.8 |
| Tab selections | 146.6–148.8 → 51.4–52.4 | 503.6–508.4 → 407.2–414.1 |
| Reset | 1,350.9 → 1,265.2 | 1,784.3 → 1,692.3 |
| Snapshot-only control | 6.3 → 7.0 | 256.9 → 262.9 |

Control first responses improve approximately 64–79%; their complete barriers
improve 18–22%. Reset also improves. The diagnostic-only barrier increases 6.0 ms
(2.3%); this is not a rendering operation. These measurements are not FPS or
physical touch-to-photon measurements.

### Space and memory placement

| Application image | Original (bytes) | Candidate (bytes) | Reduction |
| --- | ---: | ---: | ---: |
| Widgets, profiling disabled | 1,222,064 | 1,119,568 | 102,496 / 8.39% |
| Widgets, profiling enabled | 1,235,264 | 1,132,208 | 103,056 / 8.34% |

External assets remain 976,956 bytes and are additional to those application-image
sizes. The speed-oriented font code costs approximately 10 KiB versus the earlier
optimized candidate, while the complete images remain smaller than the original.

| After ten control/reset cycles | Original (bytes) | Candidate (bytes) |
| --- | ---: | ---: |
| Free internal RAM | 149,959 | 126,107 |
| Largest free internal block | 63,488 | 63,488 |
| Minimum free internal RAM observed | 64,307 | 27,875 |
| Free PSRAM | 8,110,628 | 8,207,480 |
| Minimum free main-task stack observed | 49,608 | 48,768 |

Compact retained styles recover **36,212 bytes** versus the previous candidate.
Compared with the original, total free internal RAM plus PSRAM improves **73,000
bytes**, but **23,852 fewer internal-RAM bytes** remain free and the observed
internal-RAM minimum remains lower. PSRAM improves by 96,852 bytes. This is still a
material placement/headroom tradeoff, not an internal-RAM improvement. Temporary
allocation diagnostics confirmed second-scene font descriptors in PSRAM; the exact
allocation responsibility for the internal-RAM difference is not fully established.
Those diagnostics are removed. Ten successful cycles do not establish long-duration
memory stability or peak-load headroom.

### Verification and artifacts

All **51 focused LVGL tests** pass, including font ownership/limits, native controls,
focus/scroll preservation, fractional/zero geometry, and inherited/default colors.
Exact framebuffer comparisons cover font families, sizes 8–256, missing/accented
glyphs and oversized-glyph fallback. Isolated Xtensa object inspection confirms
float rounding no longer introduces the former double-conversion helpers. The
normal image omits profiling and unused audio, network, filesystem and threading
features; forbidden audio/codec/profiling ELF symbols were absent.

Evidence is under ignored `out/performance-milestone/`: original
`before/widgets-text.json` and `before/widgets-controls.json`; candidate
`gui-raster/compact-style-text.json`, `compact-style-controls.json`,
`compact-style-controls.serial.log`, `final-comparison.json`,
`typed-style-tests.log`, and `normal-omission.json`. The candidate frozen-package
artifacts are `out/widgets-device` (normal) and `out/widgets-fonts-cache-profile`.

The separate final-source integration build includes the shared-I2C lifecycle
changes and canonical ES3C28P board. `out/widgets-current-device` is 1,119,776 bytes
plus the same 976,956 external-asset bytes. Its verifier confirms only the selected
ILI9341/FT6336G drivers, with audio, network, filesystem, threading and profiling
omitted. Two complete button/text/dropdown/calendar/slider/switch/tab/reset cycles
passed on COM46 without faults or watchdog errors. Final free internal RAM was
129,779 bytes and free PSRAM 8,207,460 bytes; these two-cycle readings are not the
controlled ten-cycle comparison above. This normal image is left installed with
the Profile screen reset and profiling disabled. Evidence is
`out/widgets-current-verification.json` and `out/widgets-current-controls.json`.
It is not the frozen artifact used for the isolated timings. The full-suite
results in the prior section belong to that earlier milestone.
No changes were committed.

# Native-library ABI v2

ABI2 preserves integer widths and IEEE floating bits across synchronous trusted
C/C++ calls. It is separate from the LLVM generated-program ABI. ABI1 descriptors
and wrappers remain supported; new `silicts bind` output defaults to ABI2.
`--abi 1` explicitly generates the older Number-based interface.

## Machine numeric preview

In the [UVM40 host preview](package-v40.md#native-interfaces), a C `float` takes an `f32` and a C `double` takes an `f64`. A call such as `send(Math.pow(x, 2))` uses the destination precision when `x` is an `f32`. The bridge copies the binary64 register bits into ABI2 tag 26 and back. Both ordinary and direct native calls preserve integer widths, signed zero and NaN payloads. ABI1 uses binary64 and the preview exposes its numeric declarations as `f64`. A potentially lossy 64-bit integer conversion can produce diagnostic 98108.

Bind each target separately for signatures containing `size_t`, `ptrdiff_t` or pointer-sized integers. The machine declarations use `usize` and `isize`. The manifest and C++ wrapper use concrete widths, for example `u32` for ESP32-S3 and `u64` on a 64-bit desktop. The checker projects generated declarations in memory. The files used by the public compiler stay unchanged.

## Wire format

The C declarations are in `native/include/uvm_native.h`. `uvm_native_value_v2`
contains `uint32_t kind`, `uint64_t bits`, `const uint8_t *data`, and `size_t len`.
`uvm_native_call_v2` contains the ABI version (2), argument pointer/count, result,
per-mount state slot and error pointer/length. C ABI padding follows the selected
target; the runtime uses matching `repr(C)` declarations. No Rust object layout
or pointer is exposed to application code.

| Kind | Payload |
| --- | --- |
| 0 | void |
| 1 | ordinary Number, binary64 bits |
| 2 | Boolean, bits exactly 0 or 1 |
| 3, 4 | UTF-8 string / immutable borrowed bytes, data and len |
| 17, 18 | u8 / i8 |
| 19, 20 | u16 / i16 |
| 21, 22 | u32 / i32 |
| 23, 24 | u64 / i64 |
| 25, 26 | f32 / f64 |
| 32, 33 | borrowed callback taking i32 and returning i32 / void |

Integers use their exact low-width two's-complement representation; unused upper
bits must be zero. Floats use IEEE bits, including signed zero and NaN payloads.
Wrappers use width-checked `memcpy` transfers rather than conversion through
double. Incoming arguments must match the declared kind. Source-language numeric
conversions occur before crossing this boundary and retain checked conversion
semantics. C++ arithmetic inside the library keeps that library's C++ rules.

The manifest retains the `uvm-native-binding-v1` container schema and adds
`abiVersion: 2`; absence means ABI1. Primitive signature names are `u8`, `i8`,
`u16`, `i16`, `u32`, `i32`, `u64`, `i64`, `f32`, and `f64`. The six-field registry
TSV appends ABI version after the existing five fields; older five-field rows
mean ABI1. Generated Rust descriptors use distinct typed V1/V2 function pointers.
ABI and signature are part of compiled identity. Primitive signatures require
at least UVM24. The separate async provider ABI has not gained these signatures.

ABI1 lifetime and disposal rules still apply: bounded inputs are borrowed only
during the synchronous call; results and diagnostics are validated/copied before
return; state is disposed once per mount. Pointers and callbacks require explicit
ownership recipes. A library remains trusted native code, not a sandbox.

## Borrowed callbacks

The final ABI2 argument can be `callback_i32_i32` (32) or
`callback_i32_void` (33) for an explicitly selected free function. The
remaining parameters and result use exact numeric or boolean tags, or void
for the result. There is no per-mount state slot for this call.

The C/C++ declaration may end in `R (*fn)(int32_t)` or in the pair
`R (*fn)(int32_t, void*), void* context`, where `R` is `int32_t` or `void`.
Both forms consume one ABI2 argument and require `--sync-callback NAME`.
The wrapper preserves the declared C types and rejects mismatched pairs.
The C++ library itself needs only the ordinary function pointer and, for
the pair form, the original context passed back unchanged.

`bits` is zero. `data` addresses a `uvm_native_callback_i32_v2` descriptor
with `len` equal to its native size. It contains an opaque context and
`int32_t (*invoke)(void*, int32_t, int32_t*)`. Both pointers must be valid
throughout the call. Supply a writable output slot even for a void callback.
Zero status indicates success. On failure the adapter latches the error,
suppresses further invocations and supplies zero to the native caller for
a value-returning callback. The original callback failure wins when the
export returns. No exception crosses the C boundary.

For the plain form, the generated wrapper scopes a thread-local pointer
to a stack record for the duration of the native call. It suspends the
pointer during reentry into SilicTS and restores it on exit. Only wrappers
that use this adapter declare the pointer. The pair form passes the stack
record through the explicit context.

In uncounted fixed firmware the emitter may prove that every use of a
plain transform passes the same noncapturing, straight-line `i32` scalar
function. This requires a bounded caller depth and excludes profiling,
interactive execution, asynchronous imports, threading and watchdog
starts. The wrapper still validates the descriptor at the ABI boundary
and gives C++ a direct function pointer for the proven body. The manifest
lists these import indices in `directNativeCallbacks`. Firmware verification
repeats the proof and checks the linked symbols. Other cases keep the
normal callback invocation and error handling.

The descriptor, callback and context are borrowed only on the calling owner
thread, without concurrent or nested callback registration. Retaining them,
using them in an interrupt or invoking them from a different thread violates
the ABI. This is a trust contract with the library. The runtime keeps the
callable alive while the export runs and passes copied scalars across the
boundary. See the [binding example](../native-libraries-guide.md#synchronous-callbacks).

## Generator buffer conventions

`silicts bind` maps two C++ byte forms onto the existing kind 3 and kind 4
values. They are conventions of the wrapper generator for ABI2 only; the value
layout, kinds, registry rows and runtime behavior do not change, and ABI1
discovery keeps rejecting both forms.

- A `const uint8_t *`, `const unsigned char *` or `const void *` parameter
  immediately followed by an unsigned integer length parameter (`size_t`,
  `uint8_t`, `uint16_t`, `uint32_t`, `uint64_t`, `unsigned int`,
  `unsigned long`, `unsigned long long` or a typedef of one) is one `buffer`
  signature entry, so the application passes one kind 4 argument. The
  manifest parameter is `{name, type: "buffer", cType, lengthName,
  lengthCType}` with `cType` set to the canonical pointer type. The wrapper
  requires kind 4, rejects a nonzero `len` with null `data`, fails with
  `Native buffer length exceeds its C type` unless `len` survives conversion
  to `lengthCType`, and calls the function with
  `reinterpret_cast<cType>(data)` and `static_cast<lengthCType>(len)`. The
  bytes are borrowed read-only argument bytes, valid only during the call. A
  zero-length argument may carry any `data` pointer, which must not be read.
- A function returning `std::vector<uint8_t>` (or `std::vector<unsigned
  char>`) has result `{type: "buffer", cType: "std::vector<uint8_t>"}`, and
  one returning `std::string` has `{type: "string", cType: "std::string"}`.
  The wrapper assigns the returned object to function-local `thread_local`
  storage that it keeps until the next call of that export on the same thread,
  then sets `result` to kind 4 or 3 pointing at that storage. Above 65,536
  bytes it releases the storage and fails with `Native buffer result exceeds
  65536 bytes` or `Native string result exceeds 65536 bytes`. The runtime
  copies the result as soon as `invoke` returns and applies its own 64 KiB
  limit; string results must be valid UTF-8.

The length type is checked where the wrapper is compiled, so it is excluded
from the target-sized signature check that separates host and ESP32-S3
bindings. A dangling byte pointer, a signed length, mutable pointers and
pointer results remain rejected. Wrapper output for signatures without these
forms is unchanged.

A length typedef declared inside a namespace or class is recorded qualified
from that scope (`codec::length_t`), following C++ lookup outwards from the
function, because the wrapper is compiled at global scope. A parameter named
with a JavaScript or TypeScript reserved word becomes `argument<index>` in the
manifest and declarations. These forms never take an export away from a header
bound before them: when a name has exactly one signature without them, that
signature keeps its export and identity and the newer overloads are rejected;
and when the newer forms would exceed the 64-export limit, they are rejected
instead of failing the bind.

`long` and pointer-sized aliases use the declared binding target; generated C++
size assertions catch incompatible cross-builds. Bind target-sized signatures
separately for host and ESP32-S3 when sizes differ. Fixed-width C types are the
recommended portable interface. Unsupported types such as `long double` and
unowned pointer results remain rejected.

# Native-library ABI v2

ABI2 preserves integer widths and IEEE floating bits across synchronous trusted
C/C++ calls. It is separate from the LLVM generated-program ABI. ABI1 descriptors
and wrappers remain supported; new `silicts bind` output defaults to ABI2.
`--abi 1` explicitly generates the older Number-based interface.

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

`long` and pointer-sized aliases use the declared binding target; generated C++
size assertions catch incompatible cross-builds. Bind target-sized signatures
separately for host and ESP32-S3 when sizes differ. Fixed-width C types are the
recommended portable interface. Unsupported types such as `long double` and
unowned pointer results remain rejected.

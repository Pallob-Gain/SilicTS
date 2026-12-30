// uVM native library ABI. Project license not yet selected.
#ifndef UVM_NATIVE_LIBRARY_H
#define UVM_NATIVE_LIBRARY_H
#include <stdint.h>
#include <stddef.h>
#ifdef __cplusplus
extern "C" {
#endif
typedef struct {
    uint32_t kind;
    double number;
    const uint8_t *data;
    size_t len;
} uvm_native_value;
typedef struct {
    uint32_t abi_version;
    const uvm_native_value *arguments;
    size_t argument_count;
    uvm_native_value result;
    void **state;
    const uint8_t *error;
    size_t error_len;
} uvm_native_call;

/* ABI 2 preserves scalar bits. Kinds 0..4 retain void/number/bool/string/buffer;
 * kinds 17..26 represent u8,i8,u16,i16,u32,i32,u64,i64,f32,f64. Number uses
 * IEEE binary64 bits, bool uses 0/1, and narrow payload upper bits are zero. */
typedef struct {
    uint32_t kind;
    uint64_t bits;
    const uint8_t *data;
    size_t len;
} uvm_native_value_v2;

/* ABI 2 argument kinds 32 (i32 -> i32) and 33 (i32 -> void).
 * bits is zero, data points to this descriptor, len is its size in bytes.
 * The descriptor, callback and context are borrowed for this synchronous
 * call on its owner thread only. Never retain them or pass them to another
 * thread. A nonzero invoke result ends callback delivery for this call.
 * Supply an output pointer for both kinds; kind 33 ignores the value. */
typedef struct {
    void *context;
    int32_t (*invoke)(void *context, int32_t input, int32_t *output);
} uvm_native_callback_i32_v2;

typedef struct {
    uint32_t abi_version;
    const uvm_native_value_v2 *arguments;
    size_t argument_count;
    uvm_native_value_v2 result;
    void **state;
    const uint8_t *error;
    size_t error_len;
} uvm_native_call_v2;
#ifdef __cplusplus
}
#endif
#endif

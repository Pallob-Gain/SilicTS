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

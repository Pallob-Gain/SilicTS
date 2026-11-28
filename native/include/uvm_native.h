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
#ifdef __cplusplus
}
#endif
#endif

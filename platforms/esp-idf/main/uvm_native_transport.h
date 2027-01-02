/* SilicTS bounded owned native transport. Project license not yet selected. */
#pragma once
#include <stdint.h>
#include <stddef.h>
#include <stdbool.h>
#include <stdlib.h>
#include <string.h>
#include <math.h>

#define UVM_NATIVE_MAX_ARGUMENTS 8
#define UVM_NATIVE_MAX_BUFFER 4096
#define UVM_NATIVE_MAX_TEXT 16384
#define UVM_NATIVE_HANDLE_BYTES 17
/* Internal same-process ABI, independent of the package/native-library ABI.
 * Borrowed descriptors exist only during submit; workers use one owned copy. */
enum { UVM_NATIVE_NULL, UVM_NATIVE_NUMBER, UVM_NATIVE_BOOLEAN,
       UVM_NATIVE_STRING, UVM_NATIVE_BUFFER, UVM_NATIVE_HANDLE };
typedef struct { uint64_t id, generation; uint32_t kind; } uvm_native_handle;
typedef union {
    double number;
    uint32_t boolean;
    const uint8_t *bytes;
    uvm_native_handle handle;
} uvm_native_value;
typedef struct { uint32_t tag, length; uvm_native_value value; } uvm_native_argument;
typedef struct { uint32_t count; uvm_native_argument values[]; } uvm_native_arguments;

static inline const uvm_native_argument *uvm_native_arg(const uvm_native_arguments *args,int index) {
    return args && index>=0 && (uint32_t)index<args->count ? &args->values[index] : NULL;
}
static inline const char *uvm_native_text(const uvm_native_argument *arg) {
    return arg && arg->tag==UVM_NATIVE_STRING ? (const char *)arg->value.bytes : NULL;
}
static inline double uvm_native_number(const uvm_native_argument *arg) {
    return arg && arg->tag==UVM_NATIVE_NUMBER ? arg->value.number : NAN;
}
static inline const uvm_native_handle *uvm_native_handle_arg(const uvm_native_argument *arg) {
    return arg && arg->tag==UVM_NATIVE_HANDLE ? &arg->value.handle : NULL;
}
/* The buffer aliases this allocation: free only the returned owner. Text gets
 * a terminator for native APIs; embedded NUL is rejected instead of truncated.
 * Validate before allocation/copy; no managed memory survives submit. */
static inline uvm_native_arguments *uvm_native_copy_arguments(
    const uvm_native_argument *source,uint32_t count,size_t text_limit,
    size_t total_text_limit,void *(*allocate)(size_t),uint8_t **buffer,size_t *buffer_length) {
    *buffer=NULL;*buffer_length=0;
    if(count>UVM_NATIVE_MAX_ARGUMENTS || (count && !source) ||
       text_limit>UVM_NATIVE_MAX_TEXT || total_text_limit>UVM_NATIVE_MAX_TEXT)return NULL;
    size_t payload=0,text_bytes=0;bool has_buffer=false;
    for(uint32_t n=0;n<count;n++) {
        const uvm_native_argument *arg=&source[n];
        switch(arg->tag) {
        case UVM_NATIVE_NULL: case UVM_NATIVE_NUMBER: case UVM_NATIVE_HANDLE:
            if(arg->length)return NULL;
            break;
        case UVM_NATIVE_BOOLEAN:
            if(arg->length || arg->value.boolean>1)return NULL;
            break;
        case UVM_NATIVE_STRING:
            if(arg->length>text_limit || text_bytes>total_text_limit || arg->length>total_text_limit-text_bytes ||
               (arg->length && (!arg->value.bytes || memchr(arg->value.bytes,0,arg->length))))return NULL;
            text_bytes+=arg->length;payload+=(size_t)arg->length+1;
            break;
        case UVM_NATIVE_BUFFER:
            if(has_buffer || arg->length>UVM_NATIVE_MAX_BUFFER || (arg->length&&!arg->value.bytes))return NULL;
            has_buffer=true;payload+=arg->length;
            break;
        default:return NULL;
        }
    }
    /* Callers supply constant bounded limits; reject overflow defensively. */
    size_t header=sizeof(uvm_native_arguments)+(size_t)count*sizeof(uvm_native_argument);
    if(payload>SIZE_MAX-header)return NULL;
    uvm_native_arguments *copy=allocate(header+payload);if(!copy)return NULL;
    copy->count=count;uint8_t *bytes=(uint8_t *)copy+header;
    for(uint32_t n=0;n<count;n++) {
        const uvm_native_argument *arg=&source[n];copy->values[n]=*arg;
        if(arg->tag!=UVM_NATIVE_STRING && arg->tag!=UVM_NATIVE_BUFFER)continue;
        if(arg->length)memcpy(bytes,arg->value.bytes,arg->length);
        copy->values[n].value.bytes=bytes;
        if(arg->tag==UVM_NATIVE_STRING)bytes[arg->length]=0;
        else {*buffer=bytes;*buffer_length=arg->length;}
        bytes+=arg->length+(arg->tag==UVM_NATIVE_STRING);
    }
    return copy;
}
/* Fixed binary completion record avoids decimal formatting/parsing and keeps
 * full 64-bit identities. Explicit bytes avoid padding/alignment/endianness. */
static inline void uvm_native_encode_handle(uint8_t output[UVM_NATIVE_HANDLE_BYTES],uint8_t kind,uint64_t id,uint64_t generation) {
    output[0]=kind;
    for(unsigned n=0;n<8;n++){output[1+n]=(uint8_t)(id>>(n*8));output[9+n]=(uint8_t)(generation>>(n*8));}
}

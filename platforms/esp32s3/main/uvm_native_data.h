/* SilicTS bounded native metadata descriptors. Project license not selected.
 * No managed values or JSON formatting cross this worker boundary. */
#pragma once
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <math.h>

typedef struct {
    uint8_t *bytes;
    size_t length, capacity;
    bool failed;
} uvm_data_writer;

static inline void uvm_data_raw(uvm_data_writer *w, const void *p, size_t n) {
    if (w->failed) {
        return;
    }
    if (n > 16384 - w->length) {
        w->failed = true;
        return;
    }
    size_t needed = w->length + n;
    if (needed > w->capacity) {
        size_t capacity = w->capacity ? w->capacity : 128;
        while (capacity < needed) {
            capacity *= 2;
        }
        uint8_t *bytes = realloc(w->bytes, capacity);
        if (!bytes) {
            w->failed = true;
            return;
        }
        w->bytes = bytes;
        w->capacity = capacity;
    }
    if (n) {
        memcpy(w->bytes + w->length, p, n);
    }
    w->length = needed;
}
static inline void uvm_data_u8(uvm_data_writer *w, uint8_t n) {
    uvm_data_raw(w, &n, 1);
}
static inline void uvm_data_u16(uvm_data_writer *w, uint16_t n) {
    uvm_data_raw(w, &n, 2);
}
static inline uvm_data_writer uvm_data_begin(void) {
    uvm_data_writer w = {0};
    uvm_data_raw(&w, "UMD\1", 4);
    return w;
}
static inline void uvm_data_text(uvm_data_writer *w, const char *text) {
    size_t n = strlen(text);
    if (n > 65535) {
        w->failed = true;
        return;
    }
    uvm_data_u16(w, (uint16_t)n);
    uvm_data_raw(w, text, n);
}
static inline void uvm_data_string(uvm_data_writer *w, const char *text) {
    uvm_data_u8(w, 4);
    uvm_data_text(w, text);
}
static inline void uvm_data_number(uvm_data_writer *w, double n) {
    if (!isfinite(n)) {
        w->failed = true;
        return;
    }
    uvm_data_u8(w, 3);
    uvm_data_raw(w, &n, 8);
}
static inline void uvm_data_bool(uvm_data_writer *w, bool n) {
    uvm_data_u8(w, n ? 2 : 1);
}
static inline void uvm_data_null(uvm_data_writer *w) {
    uvm_data_u8(w, 0);
}
static inline void uvm_data_object(uvm_data_writer *w, uint16_t count) {
    uvm_data_u8(w, 6);
    uvm_data_u16(w, count);
}
static inline void uvm_data_array(uvm_data_writer *w, uint16_t count) {
    uvm_data_u8(w, 5);
    uvm_data_u16(w, count);
}
static inline void uvm_data_field_string(uvm_data_writer *w, const char *k, const char *v) {
    uvm_data_text(w, k);
    uvm_data_string(w, v);
}
static inline void uvm_data_field_number(uvm_data_writer *w, const char *k, double v) {
    uvm_data_text(w, k);
    uvm_data_number(w, v);
}
/* Native-only scalar tags consumed by runtime/src/native_data.rs. */
static inline void uvm_data_field_u16(uvm_data_writer *w, const char *k, uint16_t v) {
    uvm_data_text(w, k);
    uvm_data_u8(w, 7);
    uvm_data_u16(w, v);
}
static inline void uvm_data_field_i64(uvm_data_writer *w, const char *k, int64_t v) {
    uvm_data_text(w, k);
    uvm_data_u8(w, 8);
    uvm_data_raw(w, &v, sizeof(v));
}
static inline void uvm_data_field_bool(uvm_data_writer *w, const char *k, bool v) {
    uvm_data_text(w, k);
    uvm_data_bool(w, v);
}

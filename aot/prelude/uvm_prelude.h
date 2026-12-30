// SilicTS AOT ABI v10, freestanding integer and string primitives. Project license not selected.
#ifndef UVM_PRELUDE_H
#define UVM_PRELUDE_H

// Espressif's standalone Clang distribution has no system headers. Use its
// target types when compiling bitcode, including for a 32-bit target on a 64-bit host.
#if __STDC_HOSTED__
#include <stdint.h>
#else
typedef __UINTPTR_TYPE__ uintptr_t;
typedef __UINT8_TYPE__ uint8_t;
typedef __UINT16_TYPE__ uint16_t;
typedef __UINT32_TYPE__ uint32_t;
typedef __UINT64_TYPE__ uint64_t;
typedef __INT32_TYPE__ int32_t;
typedef __INT64_TYPE__ int64_t;
#endif

#ifndef UVM_IMMORTAL
#define UVM_IMMORTAL 0x80000000u
#endif
#ifndef UVM_HASH_PENDING
#define UVM_HASH_PENDING 1u
#endif
#ifndef UVM_JSON_PLAIN
#define UVM_JSON_PLAIN 2u
#endif

typedef struct uvm_header {
	uint32_t rc;
	uint16_t kind;
	uint16_t flags;
} uvm_header;

typedef struct uvm_str {
	uvm_header header;
	uint32_t len;
	uint32_t units;
	uint32_t hash;
	uint8_t bytes[];
} uvm_str;

// Bit 1 certifies a validated unescaped JSON body until the next write.
// Bits 2..15 count the entire heap allocation in units
// of eight bytes. The count does not change on a shrinking rebuild.
static inline uint32_t uvm_str_capacity(uint16_t flags) {
	return ((uint32_t)flags >> 2) * 8u;
}

typedef struct uvm_sref {
	uintptr_t word;
	uint8_t extra[8];
} uvm_sref;

typedef struct uvm_sview {
	const uint8_t *bytes;
	uint32_t len;
	uint32_t units;
	uint32_t hash;
	uint16_t flags;
} uvm_sview;

// Called once on the 1 -> 0 transition. Allocation and freeing stay in the kernel.
void uvm_kernel_free(void *ptr, uint16_t kind, uint16_t flags);
void uvm_retain(uvm_header *ptr);
void uvm_release(uvm_header *ptr);
void uvm_sref_retain(const uvm_sref *ref);
void uvm_sref_release(const uvm_sref *ref);

// A view borrows the original slot (including the inline bytes) until that
// slot changes or is released. Pointer arguments avoid target aggregate ABIs.
void uvm_sview_of(uvm_sview *out, const uvm_sref *ref);
uint32_t uvm_sview_eq_bytes(const uvm_sview *a, const uint8_t *bytes, uint32_t len);
uint32_t uvm_str_eq(const uvm_sref *a, const uvm_sref *b);
uint32_t uvm_str_eq_lit(const uvm_sref *a, const uvm_str *literal);
uint32_t uvm_fnv1a(uint32_t seed, const uint8_t *bytes, uint32_t len);
uint32_t uvm_units(const uint8_t *bytes, uint32_t len);

// Growth succeeds before publication or returns the negated trap code.
int64_t uvm_aot_strings_grow(void *ctx, uintptr_t next);
int32_t uvm_aot_cell_get(void *ctx, uint32_t destination, uint32_t cell, uint32_t unused);
int32_t uvm_aot_cell_set(void *ctx, uint32_t cell, uint32_t source, uint32_t unused);
uvm_str *uvm_kernel_alloc_str(void *ctx, uint32_t len, uint32_t spare);
int32_t uvm_str_store(void *ctx, uintptr_t *charge, uint8_t *dst,
	const uvm_sref *src, uint32_t len, uint32_t fresh);
// Replace the string of a heap slot by one that is not longer. Returns 0
// without any effect if it is longer.
uint32_t uvm_str_assign(uint8_t *dst, const uvm_sref *src);
// mode: bits 0 and 1 select numeric left or right, bit 2 checks a
// dynamic destination. Bits 3..6 select numeric kind (0 for Number, 1..10 for primitives).
int32_t uvm_str_add(void *ctx, uintptr_t *charge, uint8_t *dst,
	const uint8_t *left, const uint8_t *right, uint32_t mode);

// TEXT conversion of a proven numeric slot to a permanent string slot.
int32_t uvm_str_integer(void *ctx, uintptr_t *charge, uint8_t *dst,
	const uint8_t *src, uint32_t kind);

// One character of a proven string into a permanent string slot. `at` reads
// a UTF-16 index of ASCII text, `code` takes a character code, and `next`
// takes the byte offset of a character boundary in any text.
int32_t uvm_str_at(void *ctx, uintptr_t *charge, uint8_t *dst,
	const uvm_sref *src, uint32_t index);
int32_t uvm_str_code(void *ctx, uintptr_t *charge, uint8_t *dst, uint32_t unit);
int32_t uvm_str_next(void *ctx, uintptr_t *charge, uint8_t *dst,
	const uvm_sref *src, uint32_t offset);

// Comparisons with a literal, with its inline form and first eight bytes, and
// with one ASCII character.
uint32_t uvm_str_is(const uvm_sref *a, const uvm_sref *literal, uint32_t len,
	uint32_t first, uint32_t second);
uint32_t uvm_str_is_byte(const uvm_sref *a, uint32_t byte);
// UTF-8 bytes or UTF-16 units.
uint32_t uvm_str_count(const uvm_sref *a, uint32_t bytes);

// The first fields of the runtime's Position.
typedef struct uvm_invocation {
	uint32_t function;
	uint32_t pc;
	uint8_t *slots;
	uint32_t base;
	void *control;
	uintptr_t charge;
} uvm_invocation;

// Registers whose text only native code reads. `held` is the length of what
// the slot holds. It owns nothing, or the length is -1. `want` is the length
// that the frame has to account for. A longer text than an inline one needs
// the immortal `record`. `pending` says that some lengths differ. With `room`
// the numbers in `covered` are valid, and with UVM_TEXT_ROOM the storage also
// has space for UVM_TEXT_WAIT bytes in each row.
#define UVM_TEXT_ROWS 8
#define UVM_TEXT_WAIT 64
#define UVM_TEXT_VARIABLES 4
#define UVM_TEXT_COVERED 1u
#define UVM_TEXT_ROOM 2u
typedef struct uvm_text_row {
	int32_t held;
	int32_t want;
	const uvm_str *record;
} uvm_text_row;
typedef struct uvm_text_rows {
	uint32_t pending;
	uint32_t room;
	uint32_t count;
	uint8_t registers[UVM_TEXT_ROWS];
	uint32_t covered[UVM_TEXT_VARIABLES];
	uvm_text_row rows[];
} uvm_text_rows;
int32_t uvm_str_light(const uvm_sref *a);
int32_t uvm_str_ascii(const uvm_sref *a);
void uvm_str_follow(uvm_invocation *at, uvm_text_rows *rows);
int32_t uvm_str_hold(void *ctx, uvm_invocation *at, uvm_text_rows *rows, uint32_t index, const uvm_sref *src);
int32_t uvm_str_get(void *ctx, uvm_invocation *at, uvm_text_rows *rows, uint32_t operands);
int32_t uvm_str_set(void *ctx, uvm_invocation *at, uvm_text_rows *rows, uint32_t operands, const uvm_sref *src);
void uvm_str_put(uint8_t *dst, uint32_t byte);
int32_t uvm_str_find(const uvm_sref *a, const uvm_sref *needle, int32_t from);
int32_t uvm_str_fits(const uvm_sref *a, const uvm_sref *needle, int32_t from, uint32_t ends);
int32_t uvm_str_whole(const uvm_sref *a);
int32_t uvm_str_cut(void *ctx, uintptr_t *charge, uint8_t *dst, const uvm_sref *src, int32_t from, int32_t end, uint32_t relative);
// Write ASCII digits and an optional leading minus. No NUL. Return the byte
// count. The caller supplies at least 10, 11, 20 or 20 bytes respectively.
uint32_t uvm_fmt_u32(uint8_t *out, uint32_t value);
uint32_t uvm_fmt_i32(uint8_t *out, int32_t value);
uint32_t uvm_fmt_u64(uint8_t *out, uint64_t value);
uint32_t uvm_fmt_i64(uint8_t *out, int64_t value);
#endif

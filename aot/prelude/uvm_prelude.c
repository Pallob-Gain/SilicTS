// SilicTS AOT ABI v10. Linked as target bitcode before optimization. Project license not selected.
#include "uvm_prelude.h"

#define UVM_INLINE __attribute__((always_inline))
#define OFFSET(type, field) __builtin_offsetof(type, field)
_Static_assert(__BYTE_ORDER__ == __ORDER_LITTLE_ENDIAN__, "inline strings require little endian");
_Static_assert(sizeof(uvm_header) == 8 && _Alignof(uvm_header) == 4, "uvm_header layout");
_Static_assert(OFFSET(uvm_header, rc) == 0 && OFFSET(uvm_header, kind) == 4 &&
	OFFSET(uvm_header, flags) == 6, "uvm_header fields");
_Static_assert(sizeof(uvm_str) == 20 && _Alignof(uvm_str) == 4, "uvm_str layout");
_Static_assert(OFFSET(uvm_str, header) == 0 && OFFSET(uvm_str, bytes) == 20, "uvm_str fields");
_Static_assert(OFFSET(uvm_sref, word) == 0 && OFFSET(uvm_sref, extra) == sizeof(uintptr_t) &&
	sizeof(uvm_sref) == sizeof(uintptr_t) + 8, "uvm_sref fields");
_Static_assert(UVM_IMMORTAL == 0x80000000u && UVM_HASH_PENDING == 1u, "v10 flags");
#ifdef UVM_POINTER_BYTES
_Static_assert(sizeof(void *) == UVM_POINTER_BYTES, "target pointer width");
_Static_assert(sizeof(uvm_header) == UVM_HEADER_SIZE, "uvm_header size");
_Static_assert(sizeof(uvm_str) == UVM_STR_SIZE, "uvm_str size");
_Static_assert(sizeof(uvm_sref) == UVM_SREF_SIZE, "uvm_sref size");
_Static_assert(OFFSET(uvm_str, len) == UVM_STR_LEN, "uvm_str.len offset");
_Static_assert(OFFSET(uvm_str, units) == UVM_STR_UNITS, "uvm_str.units offset");
_Static_assert(OFFSET(uvm_str, hash) == UVM_STR_HASH, "uvm_str.hash offset");
#endif

// Live references are owner-local. Slot and container quotas keep the count
// below the immortal bit. Read-only flash headers never receive even a same-value store.
UVM_INLINE void uvm_retain(uvm_header *ptr) {
	uint32_t rc = ptr->rc;
	if (!(rc & UVM_IMMORTAL)) ptr->rc = rc + 1;
}

UVM_INLINE void uvm_release(uvm_header *ptr) {
	uint32_t rc = ptr->rc;
	if (rc & UVM_IMMORTAL) return;
	ptr->rc = rc - 1;
	if (rc == 1) uvm_kernel_free(ptr, ptr->kind, ptr->flags);
}

UVM_INLINE void uvm_sref_retain(const uvm_sref *ref) {
	if (!(ref->word & 1u)) uvm_retain((uvm_header *)ref->word);
}

UVM_INLINE void uvm_sref_release(const uvm_sref *ref) {
	if (!(ref->word & 1u)) uvm_release((uvm_header *)ref->word);
}

UVM_INLINE uint32_t uvm_fnv1a(uint32_t seed, const uint8_t *bytes, uint32_t len) {
	for (uint32_t i = 0; i < len; ++i) seed = (seed ^ bytes[i]) * 16777619u;
	return seed;
}

// Input is valid UTF-8. Count one unit on each lead byte, two on astral leads.
UVM_INLINE uint32_t uvm_units(const uint8_t *bytes, uint32_t len) {
	uint32_t units = 0;
	for (uint32_t i = 0; i < len; ++i) {
		uint8_t b = bytes[i];
		units += ((b & 0xc0u) != 0x80u) + (b >= 0xf0u);
	}
	return units;
}

static inline void record_view(uvm_sview *out, const uvm_str *str) {
	out->bytes = str->bytes;
	out->len = str->len;
	out->units = str->units;
	out->flags = str->header.flags;
	out->hash = (out->flags & UVM_HASH_PENDING) ? 0 : str->hash;
}

UVM_INLINE void uvm_sview_of(uvm_sview *out, const uvm_sref *ref) {
	if (!(ref->word & 1u)) {
		record_view(out, (const uvm_str *)ref->word);
		return;
	}
	const uint8_t *slot = (const uint8_t *)ref;
	out->bytes = slot + 1;
	out->len = (slot[0] >> 1) & 7u;
	out->units = slot[0] >> 4;
	out->flags = 0;
	__builtin_memcpy(&out->hash, slot + 8, sizeof(out->hash));
}

// Switch keys are slices of the constant table. Always compare all bytes,
// including embedded NULs, even if the lookup selects a unique candidate.
UVM_INLINE uint32_t uvm_sview_eq_bytes(const uvm_sview *a, const uint8_t *bytes, uint32_t len) {
	if (a->len != len) return 0;
	for (uint32_t i = 0; i < len; ++i) {
		if (a->bytes[i] != bytes[i]) return 0;
	}
	return 1;
}

static inline uint32_t equal_bytes(const uvm_sview *a, const uvm_sview *b) {
	if (!((a->flags | b->flags) & UVM_HASH_PENDING) && a->hash != b->hash) return 0;
	return uvm_sview_eq_bytes(a, b->bytes, b->len);
}

UVM_INLINE uint32_t uvm_str_eq(const uvm_sref *a, const uvm_sref *b) {
	if (a == b || (!(a->word & 1u) && a->word == b->word)) return 1;
	uvm_sview x, y;
	uvm_sview_of(&x, a);
	uvm_sview_of(&y, b);
	return equal_bytes(&x, &y);
}

UVM_INLINE uint32_t uvm_str_eq_lit(const uvm_sref *a, const uvm_str *literal) {
	if (a->word == (uintptr_t)literal) return 1;
	uvm_sview x, y;
	uvm_sview_of(&x, a);
	record_view(&y, literal);
	return equal_bytes(&x, &y);
}

// The common case needs only 32-bit arithmetic. Decimal chunks beyond
// 32 bits use at most two wide divisions, not one per digit.
static inline void digits(uint8_t *out, uint32_t value, uint32_t width) {
	do {
		uint32_t quotient = value / 10;
		out[--width] = (uint8_t)('0' + (value - quotient * 10));
		value = quotient;
	} while (width);
}

UVM_INLINE uint32_t uvm_fmt_u32(uint8_t *out, uint32_t value) {
	uint32_t width;
	if (value < 10000u) {
		width = value < 100u ? 1u + (value >= 10u) : 3u + (value >= 1000u);
	} else if (value < 100000000u) {
		width = value < 1000000u ? 5u + (value >= 100000u) : 7u + (value >= 10000000u);
	} else {
		width = 9u + (value >= 1000000000u);
	}
	digits(out, value, width);
	return width;
}

UVM_INLINE uint32_t uvm_fmt_i32(uint8_t *out, int32_t value) {
	if (value >= 0) return uvm_fmt_u32(out, (uint32_t)value);
	out[0] = '-';
	return 1 + uvm_fmt_u32(out + 1, 0u - (uint32_t)value);
}

UVM_INLINE uint32_t uvm_fmt_u64(uint8_t *out, uint64_t value) {
	if (value <= 0xffffffffu) return uvm_fmt_u32(out, (uint32_t)value);
	const uint32_t base = 1000000000u;
	uint64_t hi = value / base;
	uint32_t n;
	if (hi > 0xffffffffu) {
		uint32_t top = (uint32_t)(hi / base);
		n = uvm_fmt_u32(out, top);
		digits(out + n, (uint32_t)hi - top * base, 9);
		n += 9;
	} else {
		n = uvm_fmt_u32(out, (uint32_t)hi);
	}
	digits(out + n, (uint32_t)value - (uint32_t)hi * base, 9);
	return n + 9;
}

UVM_INLINE uint32_t uvm_fmt_i64(uint8_t *out, int64_t value) {
	if (value >= 0) return uvm_fmt_u64(out, (uint64_t)value);
	out[0] = '-';
	return 1 + uvm_fmt_u64(out + 1, 0u - (uint64_t)value);
}

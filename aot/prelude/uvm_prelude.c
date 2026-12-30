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
_Static_assert(UVM_IMMORTAL == 0x80000000u && UVM_HASH_PENDING == 1u && UVM_JSON_PLAIN == 2u, "v10 flags");
#ifdef UVM_POINTER_BYTES
_Static_assert(sizeof(void *) == UVM_POINTER_BYTES, "target pointer width");
_Static_assert(sizeof(uvm_header) == UVM_HEADER_SIZE, "uvm_header size");
_Static_assert(sizeof(uvm_str) == UVM_STR_SIZE, "uvm_str size");
_Static_assert(sizeof(uvm_sref) == UVM_SREF_SIZE, "uvm_sref size");
_Static_assert(UVM_PRIMITIVE_BITS == 4, "primitive payload offset");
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
	// Pending records hold a resumable prefix hash. Consumers must check
	// the flag before using it as a fingerprint of the whole string.
	out->hash = str->hash;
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

// A healthy input that needs the general formatter or another destination
// representation declines before touching the frame. Positive status is a
// terminal runtime failure and must never be retried.
#define UVM_ADD_DECLINE (-1)
#define UVM_STRING_LIMIT 65536u
#define FNV_SEED 2166136261u
#define UVM_FIND_DECLINE (-2)
#define UVM_PARSE_DECLINE (-2147483647 - 1)
// The first byte of an inline text with one ASCII character.
#define UVM_ONE_BYTE 0x13u
#ifndef UVM_STRIDE
#define UVM_STRIDE (sizeof(uintptr_t) == 8 ? 32u : 16u)
#define UVM_CELL_OFFSET sizeof(uintptr_t)
#define UVM_CELL_VALUE 0u
#endif

static inline const uvm_sref *payload(const uint8_t *slot) {
	return (const uvm_sref *)(slot + sizeof(uintptr_t));
}

static inline uint32_t byte_count(const uvm_sref *ref) {
	return (ref->word & 1u) ? (uint32_t)(ref->word >> 1) & 7u : ((const uvm_str *)ref->word)->len;
}

static inline void copy_string(uint8_t *dst, const uvm_sref *src, int live) {
	uvm_sref *target = (uvm_sref *)(dst + sizeof(uintptr_t));
	// src and dst are disjoint slots but can refer to the same record.
	// Only a pointer word or the twelve used inline bytes are initialized.
	uvm_sref_retain(src);
	if (live) uvm_sref_release(target);
	if (src->word & 1u) __builtin_memcpy(target, src, 12);
	else target->word = src->word;
	dst[0] = 3;
}

// Keep one copy of the full overwrite path per image. Only the same record
// keeps its owner. Comparing the text costs more than replacing a reference.
static __attribute__((noinline)) int32_t replace_string(void *ctx, uintptr_t *charge, uint8_t *dst,
	const uvm_sref *src, uint32_t len) {
	int live = dst[0] == 3;
	const uvm_sref *target = payload(dst);
	if (live && !(src->word & 1u) && src->word == target->word) return 0;
	if (len == ~0u) len = byte_count(src);
	uintptr_t before = *charge;
	uintptr_t next = before - (live ? byte_count(target) : 0) + len;
	if (next > before) {
		int64_t room = uvm_aot_strings_grow(ctx, next);
		if (room < 0) return (int32_t)-room;
	} else *charge = next;
	copy_string(dst, src, live);
	return 0;
}

// Both operands are verified. Freshness and literal length are constants
// at each use. The growth check cannot move the arena or collect an owner.
// Never retain or release before a possible quota trap has been resolved.
UVM_INLINE int32_t uvm_str_store(void *ctx, uintptr_t *charge, uint8_t *dst,
	const uvm_sref *src, uint32_t len, uint32_t fresh) {
	if (!fresh) return replace_string(ctx, charge, dst, src, len);
	if (len == ~0u) len = byte_count(src);
	if (len) {
		int64_t room = uvm_aot_strings_grow(ctx, *charge + len);
		if (room < 0) return (int32_t)-room;
	}
	copy_string(dst, src, 0);
	return 0;
}

// The storage bounds of a heap slot already cover its old text. A text that is
// not longer keeps them valid, so only growth needs the runtime.
static __attribute__((noinline)) uint32_t assign_string(uint8_t *dst, const uvm_sref *src) {
	if (dst[0] != 3 || byte_count(src) > byte_count(payload(dst))) return 0;
	copy_string(dst, src, 1);
	return 1;
}

UVM_INLINE uint32_t uvm_str_assign(uint8_t *dst, const uvm_sref *src) {
	return assign_string(dst, src);
}

// Keep the allocation and ownership transitions shared across ADD sites.
// The two views are immutable until all bytes have been consumed. No reference
// count or payload changes on a declined operation.
static __attribute__((noinline)) int32_t join_views(void *ctx, uintptr_t *charge, uint8_t *dst,
	const uvm_sview *a, const uvm_sview *b, int append, int independent) {
	uint32_t len = a->len + b->len;
	if (len > UVM_STRING_LIMIT) return UVM_ADD_DECLINE;
	uvm_sref *target = (uvm_sref *)(dst + sizeof(uintptr_t));
	int live = dst[0] == 3;
	uvm_str *old = live && !(target->word & 1u) ? (uvm_str *)target->word : (uvm_str *)0;
	// For an in-place append into unique storage the old prefix is
	// already in place. An aliased suffix would require a second owner.
	// Resolve quota failures before publishing bytes or metadata.
	if (append && old && old->header.rc == 1 &&
		uvm_str_capacity(old->header.flags) >= sizeof(uvm_str) + len) {
		int64_t room = uvm_aot_strings_grow(ctx, *charge + b->len);
		if (room < 0) return (int32_t)-room;
		if (!(old->header.flags & UVM_HASH_PENDING))
			old->hash = uvm_fnv1a(old->hash, b->bytes, b->len);
		__builtin_memcpy(old->bytes + old->len, b->bytes, b->len);
		old->len = len;
		old->units += b->units;
		old->header.flags &= (uint16_t)~UVM_JSON_PLAIN;
		return 0;
	}
	uint32_t previous = !live ? 0 : old ? old->len : ((target->word >> 1) & 7u);
	// Inline results already fit in the slot. Comparing both fragments
	// before publishing would add two comparisons on each changing label.
	if (old && previous == len) {
		const uint8_t *bytes = old->bytes;
		if (!__builtin_memcmp(bytes, a->bytes, a->len) &&
			!__builtin_memcmp(bytes + a->len, b->bytes, b->len)) return 0;
	}
	uintptr_t before = *charge;
	uintptr_t next = before - previous + len;
	if (next > before) {
		// This check cannot change the register allocation or collect owners.
		int64_t room = uvm_aot_strings_grow(ctx, next);
		if (room < 0) return (int32_t)-room;
	}
	// Appending never alters a pending left prefix. Carry it across the
	// join so hashing the entire suffix can wait until a key is needed.
	// Inline values always have complete hashes.
	uint16_t pending = a->flags & UVM_HASH_PENDING;
	uint32_t hash = pending ? a->hash : uvm_fnv1a(a->hash, b->bytes, b->len);
	uint32_t units = a->units + b->units;
	uvm_sref result = {0};
	if (len <= 6) {
		uint8_t *p = (uint8_t *)&result;
		p[0] = (uint8_t)(1u | (len << 1) | (units << 4));
		__builtin_memcpy(p + 1, a->bytes, a->len);
		__builtin_memcpy(p + 1 + a->len, b->bytes, b->len);
		__builtin_memcpy(p + 8, &hash, sizeof(hash));
	} else {
		uint32_t capacity = old ? uvm_str_capacity(old->header.flags) : 0;
		uint32_t wanted = (uint32_t)sizeof(uvm_str) + len;
		int reuse = old && independent && old->header.rc == 1 && capacity >= wanted;
		uvm_str *record = old;
		if (!reuse) {
			// A builder crossing the inline limit gets a small initial
			// reserve. Grow small blocks geometrically, keep the previous
			// 1.5x policy for larger blocks. Allocation retries exact size.
			uint32_t grow = capacity < 48u ? 48u :
				capacity < 128u ? capacity * 2u : capacity + capacity / 2u;
			record = uvm_kernel_alloc_str(ctx, len, append && grow > wanted ? grow - wanted : 0);
			if (!record) {
				*charge = before;
				return UVM_ADD_DECLINE;
			}
		}
		__builtin_memcpy(record->bytes, a->bytes, a->len);
		__builtin_memcpy(record->bytes + a->len, b->bytes, b->len);
		record->len = len;
		record->units = units;
		record->hash = hash;
		record->header.flags = (uint16_t)((record->header.flags & ~(UVM_HASH_PENDING | UVM_JSON_PLAIN)) | pending);
		if (reuse) {
			*charge = next;
			return 0;
		}
		result.word = (uintptr_t)record;
	}
	if (live) uvm_sref_release(target);
	*target = result;
	dst[0] = 3;
	*charge = next;
	return 0;
}

// A formatter runs at most four passes for one group of digits. The count of
// a hardware loop takes about ten instructions here and each pass saves only
// three cycles, so these functions keep their branches.
#ifdef __XTENSA__
#define UVM_SHORT_LOOPS __attribute__((target("no-loop")))
#else
#define UVM_SHORT_LOOPS
#endif

// One formatter per used width group, shared across the image. Narrow
// conversions never reference the wide divisions used by decimal64.
static __attribute__((noinline)) UVM_SHORT_LOOPS uint32_t decimal32(uint8_t *buf,
	uint32_t magnitude, uint32_t negative) {
	if (negative) buf[0] = '-';
	uint32_t len = negative + uvm_fmt_u32(buf + negative, magnitude);
	return len;
}

static __attribute__((noinline)) UVM_SHORT_LOOPS uint32_t decimal64(uint8_t *buf,
	uint64_t magnitude, uint32_t negative) {
	if (negative) buf[0] = '-';
	uint32_t len = negative + uvm_fmt_u64(buf + negative, magnitude);
	return len;
}

static inline UVM_SHORT_LOOPS void digits(uint8_t *out, uint32_t value, uint32_t width);

// A finite dyadic with denominator <= 64 has at most six fractional
// places. Remove powers of two, then multiply by 5^places. Limit the
// complete decimal to 7 (f32) or 15 (f64) digits: one last-place step
// exceeds half an ulp, so no shorter decimal can round to this value.
// Other fractions use the ordinary shortest-roundtrip formatter.
static __attribute__((noinline)) UVM_SHORT_LOOPS uint32_t fraction_digits(uint8_t *buf,
	uint32_t whole, uint32_t negative, uint32_t fraction64, int narrow) {
	static const uint16_t pow5[] = {1, 5, 25, 125, 625, 3125, 15625};
	static const uint32_t limit[] = {10000000, 1000000, 100000, 10000, 1000, 100, 10};
	uint32_t zeros = __builtin_ctz(fraction64); // nonzero, less than 64
	uint32_t places = 6u - zeros;
	if (narrow && whole >= limit[places]) return 0;
	uint32_t len = decimal32(buf, whole, negative);
	buf[len++] = '.';
	digits(buf + len, (fraction64 >> zeros) * pow5[places], places);
	return len + places;
}

// Work directly on binary32 bits. Never promote to double on the MCU.
// Do not format wider integers here: above 2^24 the shortest decimal
// can differ from the mathematical integer.
static __attribute__((noinline)) uint32_t binary32_digits(uint8_t *buf, const uint8_t *slot) {
	uint32_t bits;
	__builtin_memcpy(&bits, slot + 4, sizeof(bits));
	if (!(bits << 1)) { buf[0] = '0'; return 1; }
	uint32_t e = (bits >> 23) & 255u;
	if (e < 121u || e > 150u) return 0;
	uint32_t shift = 150u - e;
	uint32_t sig = (bits & 0x7fffffu) | 0x800000u;
	uint32_t n = sig >> shift;
	if ((n << shift) == sig) return decimal32(buf, n, bits >> 31);
	if (shift > 6u && (sig & ((1u << (shift - 6u)) - 1u))) return 0;
	uint32_t scaled = shift > 6u ? sig >> (shift - 6u) : sig << (6u - shift);
	return fraction_digits(buf, n, bits >> 31, scaled & 63u, 1);
}

static __attribute__((noinline)) uint32_t binary64_digits(uint8_t *buf, const uint8_t *payload) {
	uint64_t bits;
	__builtin_memcpy(&bits, payload, sizeof(bits));
	if (!(bits << 1)) { buf[0] = '0'; return 1; }
	uint32_t e = (uint32_t)(bits >> 52) & 2047u;
	if (e < 1017u || e > 1075u) return 0;
	uint32_t shift = 1075u - e;
	uint64_t sig = (bits & ((1ull << 52) - 1u)) | (1ull << 52);
	uint64_t n = sig >> shift;
	if ((n << shift) == sig) return decimal64(buf, n, bits >> 63);
	if (n >= 1000000000u || (shift > 6u && (sig & ((1ull << (shift - 6u)) - 1u)))) return 0;
	uint32_t scaled = shift > 6u ? (uint32_t)(sig >> (shift - 6u)) : (uint32_t)sig << (6u - shift);
	return fraction_digits(buf, (uint32_t)n, bits >> 63, scaled & 63u, 0);
}

// kind is a verifier-derived compile-time constant. The selector is always
// inlined, so an image links only the formatters of the kinds it joins.
// Narrow slots are masked before formatting. Use unsigned negation even
// for MIN values.
static UVM_INLINE uint32_t numeric_digits(uint8_t *buf, const uint8_t *src, uint32_t kind) {
	if (!kind) return binary64_digits(buf, src + 8);
	if (kind == 9u) return binary32_digits(buf, src);
	if (kind == 10u) return binary64_digits(buf, src + 4);
	if (kind >= 1u && kind <= 6u) {
		uint32_t raw;
		__builtin_memcpy(&raw, src + 4, sizeof(raw));
		uint32_t width = 8u << ((kind - 1u) >> 1);
		uint32_t negative = (kind & 1u) ? 0 : (raw >> (width - 1u)) & 1u;
		uint32_t magnitude = (negative ? 0u - raw : raw) & (~0u >> (32u - width));
		return decimal32(buf, magnitude, negative);
	}
	if (kind == 7u || kind == 8u) {
		uint64_t raw;
		__builtin_memcpy(&raw, src + 4, sizeof(raw));
		uint32_t negative = kind == 8u && (raw >> 63);
		return decimal64(buf, negative ? 0ull - raw : raw, negative);
	}
	return 0;
}

// The digits live only until this join. No intermediate Value, heap string
// or register charge is needed. Hash a numeric prefix exactly once.
static UVM_INLINE int numeric_view(uvm_sview *v, uint8_t *buf, const uint8_t *slot, uint32_t kind, int prefix) {
	uint32_t len = numeric_digits(buf, slot, kind);
	if (!len) return 0;
	*v = (uvm_sview){buf, len, len, prefix ? uvm_fnv1a(FNV_SEED, buf, len) : 0, 0};
	return 1;
}

// The compiler supplies the verified operand modes. A dynamic destination
// can only be overwritten here if its current owner is a string.
UVM_INLINE int32_t uvm_str_add(void *ctx, uintptr_t *charge, uint8_t *dst,
	const uint8_t *left, const uint8_t *right, uint32_t mode) {
	if ((mode & 4u) && dst[0] != 3) return UVM_ADD_DECLINE;
	// One side is always text, so both sides never share the digit buffer.
	if ((mode & 3u) == 3u) return UVM_ADD_DECLINE;
	uvm_sview a, b;
	uint8_t buf[20];
	if (mode & 1u) {
		if (!numeric_view(&a, buf, left, mode >> 3, 1)) return UVM_ADD_DECLINE;
	} else uvm_sview_of(&a, payload(left));
	if (mode & 2u) {
		if (!numeric_view(&b, buf, right, mode >> 3, 0)) return UVM_ADD_DECLINE;
	} else uvm_sview_of(&b, payload(right));
	// An empty contribution only needs another owner. This also keeps
	// pending hashes lazy and avoids copying large constant payloads.
	if (!a.len && !(mode & 2u))
		return uvm_str_store(ctx, charge, dst, payload(right), b.len, 0);
	if (!b.len && !(mode & 1u))
		return uvm_str_store(ctx, charge, dst, payload(left), a.len, 0);
	return join_views(ctx, charge, dst, &a, &b, dst == left && dst != right, dst != left && dst != right);
}

// Reuse the exact quota, inline storage and unique-owner rules of ADD.
// The empty view points inside the buffer even for zero-byte copies.
static inline int32_t store_digits(void *ctx, uintptr_t *charge, uint8_t *dst,
	const uint8_t *buf, uint32_t len) {
	const uvm_sview empty = {buf, 0, 0, FNV_SEED, 0};
	const uvm_sview digits = {buf, len, len, 0, 0};
	return join_views(ctx, charge, dst, &empty, &digits, 0, 1);
}

UVM_INLINE int32_t uvm_str_integer(void *ctx, uintptr_t *charge, uint8_t *dst,
	const uint8_t *src, uint32_t kind) {
	uint8_t buf[20];
	uint32_t len = numeric_digits(buf, src, kind);
	if (!len) return UVM_ADD_DECLINE;
	return store_digits(ctx, charge, dst, buf, len);
}

// Every character fits in the slot. An inline value of one byte owns nothing
// and has the same charge, so the usual loop step replaces it in place. All
// writers keep the unused inline bytes zero.
UVM_INLINE int32_t store_ascii(void *ctx, uintptr_t *charge, uint8_t *dst, uint32_t byte) {
	const uint32_t lengths = UVM_ONE_BYTE;
	uint32_t hash = (FNV_SEED ^ byte) * 16777619u;
	uint8_t *target = dst + sizeof(uintptr_t);
	if (dst[0] == 3 && target[0] == lengths) {
		target[1] = (uint8_t)byte;
		__builtin_memcpy(target + 8, &hash, sizeof(hash));
		return 0;
	}
	uvm_sref value = {0};
	uint8_t *p = (uint8_t *)&value;
	p[0] = (uint8_t)lengths;
	p[1] = (uint8_t)byte;
	__builtin_memcpy(p + 8, &hash, sizeof(hash));
	return replace_string(ctx, charge, dst, &value, 1);
}

UVM_INLINE int32_t uvm_str_at(void *ctx, uintptr_t *charge, uint8_t *dst,
	const uvm_sref *src, uint32_t index) {
	uvm_sview text;
	uvm_sview_of(&text, src);
	if (text.len != text.units || index >= text.len) return UVM_ADD_DECLINE;
	return store_ascii(ctx, charge, dst, text.bytes[index]);
}

UVM_INLINE int32_t uvm_str_code(void *ctx, uintptr_t *charge, uint8_t *dst, uint32_t unit) {
	if (unit > 127) return UVM_ADD_DECLINE;
	return store_ascii(ctx, charge, dst, unit);
}

// The text is valid UTF-8, so a lead byte names a complete character.
static __attribute__((noinline)) int32_t store_wide(void *ctx, uintptr_t *charge, uint8_t *dst,
	const uint8_t *bytes) {
	uint32_t lead = bytes[0];
	if (lead < 0xc0) return UVM_ADD_DECLINE;
	uint32_t len = lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4;
	uint32_t hash = uvm_fnv1a(FNV_SEED, bytes, len);
	uvm_sref value = {0};
	uint8_t *p = (uint8_t *)&value;
	p[0] = (uint8_t)(1u | len << 1 | (len == 4 ? 2u : 1u) << 4);
	for (uint32_t i = 0; i < len; ++i) p[1 + i] = bytes[i];
	__builtin_memcpy(p + 8, &hash, sizeof(hash));
	return replace_string(ctx, charge, dst, &value, len);
}

UVM_INLINE int32_t uvm_str_next(void *ctx, uintptr_t *charge, uint8_t *dst,
	const uvm_sref *src, uint32_t offset) {
	uvm_sview text;
	uvm_sview_of(&text, src);
	if (offset >= text.len) return UVM_ADD_DECLINE;
	if (text.bytes[offset] > 127) return store_wide(ctx, charge, dst, text.bytes + offset);
	return store_ascii(ctx, charge, dst, text.bytes[offset]);
}

static inline uint32_t first_word(const void *at) {
	uint32_t word;
	__builtin_memcpy(&word, __builtin_assume_aligned(at, 4), sizeof(word));
	return word;
}

static __attribute__((noinline)) uint32_t same_record(const uvm_str *a, const uvm_sref *literal) {
	uvm_sview x, y;
	record_view(&x, a);
	uvm_sview_of(&y, literal);
	return equal_bytes(&x, &y);
}

// The length and the words are constants of the literal, so each use keeps
// only the tests for its length. `first` and `second` are the inline form of
// a literal of at most six bytes, and the first eight bytes of a longer one.
UVM_INLINE uint32_t uvm_str_is(const uvm_sref *a, const uvm_sref *literal, uint32_t len,
	uint32_t first, uint32_t second) {
	if (a->word & 1u) {
		return len <= 6 && first_word(a) == first && (len < 4 || first_word((const uint8_t *)a + 4) == second);
	}
	const uvm_str *text = (const uvm_str *)a->word;
	if (len > 8 && a->word == literal->word) return 1;
	if (text->len != len) return 0;
	if (len > 8) return same_record(text, literal);
	if (len <= 6) {
		first = first >> 8 | second << 24;
		second >>= 8;
	}
	if (len >= 4 && first_word(text->bytes) != first) return 0;
	if (len == 8) return first_word(text->bytes + 4) == second;
	uint32_t at = len & 4u, rest = at ? second : first;
	if ((len & 3u) > 0 && text->bytes[at] != (uint8_t)rest) return 0;
	if ((len & 3u) > 1 && text->bytes[at + 1] != (uint8_t)(rest >> 8)) return 0;
	return (len & 3u) < 3 || text->bytes[at + 2] == (uint8_t)(rest >> 16);
}

UVM_INLINE uint32_t uvm_str_is_byte(const uvm_sref *a, uint32_t byte) {
	if (a->word & 1u) return first_word(a) == (UVM_ONE_BYTE | byte << 8);
	const uvm_str *text = (const uvm_str *)a->word;
	return text->len == 1 && text->bytes[0] == byte;
}

UVM_INLINE uint32_t uvm_str_count(const uvm_sref *a, uint32_t bytes) {
	if (bytes) return byte_count(a);
	return (a->word & 1u) ? (uint32_t)(a->word >> 4) & 15u : ((const uvm_str *)a->word)->units;
}

// The byte offset of a UTF-16 index, which a search limits to the text. It is
// unknown in the middle of a text with other characters than ASCII.
static inline int32_t place_of(const uvm_sview *text, int32_t from) {
	uint32_t at = from < 0 ? 0 : (uint32_t)from;
	if (at >= text->units) return (int32_t)text->len;
	return at && text->len != text->units ? UVM_FIND_DECLINE : (int32_t)at;
}

// The first place of `needle` at or behind `from`, or -1. A complete UTF-8
// character never matches inside of another one.
__attribute__((noinline)) int32_t uvm_str_find(const uvm_sref *a, const uvm_sref *needle, int32_t from) {
	uvm_sview text, word;
	uvm_sview_of(&text, a);
	uvm_sview_of(&word, needle);
	int32_t at = place_of(&text, from);
	if (at < 0) return at;
	const uint8_t *place = text.bytes + at;
	if (word.len > text.len - (uint32_t)at) return -1;
	if (word.len) {
		uint32_t rest = word.len - 1;
		const uint8_t *end = text.bytes + text.len - rest;
		while (*place != *word.bytes || (rest && __builtin_memcmp(place + 1, word.bytes + 1, rest)))
			if (++place == end) return -1;
	}
	at = (int32_t)(place - text.bytes);
	return text.len == text.units ? at : (int32_t)uvm_units(text.bytes, (uint32_t)at);
}

// Does `needle` start at this place, or end there?
__attribute__((noinline)) int32_t uvm_str_fits(const uvm_sref *a, const uvm_sref *needle, int32_t from, uint32_t ends) {
	uvm_sview text, word;
	uvm_sview_of(&text, a);
	uvm_sview_of(&word, needle);
	int32_t at = place_of(&text, from);
	if (at < 0) return at;
	if (word.len > (ends ? (uint32_t)at : text.len - (uint32_t)at)) return 0;
	return !__builtin_memcmp(text.bytes + at - (ends ? word.len : 0), word.bytes, word.len);
}

// The value of a decimal integer in front of a text. A sign other than minus,
// a space, a hexadecimal number, negative zero, no digit and more than nine
// digits need the checked conversion.
__attribute__((noinline)) int32_t uvm_str_whole(const uvm_sref *a) {
	uvm_sview text;
	uvm_sview_of(&text, a);
	const uint8_t *at = text.bytes, *end = at + text.len;
	int negative = at != end && *at == '-';
	at += negative;
	if (end - at > 1 && *at == '0' && (at[1] | 32) == 'x') return UVM_PARSE_DECLINE;
	uint32_t value = 0, count = 0;
	for (; at != end && (uint8_t)(*at - '0') < 10; ++at) {
		if (++count > 9) return UVM_PARSE_DECLINE;
		value = value * 10 + (*at - '0');
	}
	if (!count || (negative && !value)) return UVM_PARSE_DECLINE;
	return negative ? -(int32_t)value : (int32_t)value;
}

// The piece of an ASCII text between two places. `relative` counts a negative
// place from the end, otherwise the smaller place comes first.
__attribute__((noinline)) int32_t uvm_str_cut(void *ctx, uintptr_t *charge, uint8_t *dst, const uvm_sref *src,
	int32_t from, int32_t end, uint32_t relative) {
	uvm_sview text;
	uvm_sview_of(&text, src);
	if (text.len != text.units) return UVM_ADD_DECLINE;
	int32_t size = (int32_t)text.len;
	if (relative && from < 0) from += size;
	if (relative && end < 0) end += size;
	from = from < 0 ? 0 : from > size ? size : from;
	end = end < 0 ? 0 : end > size ? size : end;
	if (from > end) {
		int32_t first = end;
		if (!relative) end = from;
		from = first;
	}
	uint32_t len = (uint32_t)(end - from);
	if (len == text.len) return replace_string(ctx, charge, dst, src, len);
	const uint8_t *bytes = text.bytes + from;
	if (len > 6) {
		const uvm_sview empty = {bytes, 0, 0, FNV_SEED, 0};
		const uvm_sview piece = {bytes, len, len, 0, 0};
		// The slot can have the only owner of the whole text.
		return join_views(ctx, charge, dst, &empty, &piece, 0, payload(dst)->word != src->word);
	}
	uvm_sref value = {0};
	uint8_t *p = (uint8_t *)&value;
	uint32_t hash = FNV_SEED;
	p[0] = (uint8_t)(1u | len << 1 | len << 4);
	for (uint32_t i = 0; i < len; ++i) {
		p[i + 1] = bytes[i];
		hash = (hash ^ bytes[i]) * 16777619u;
	}
	__builtin_memcpy(p + 8, &hash, sizeof(hash));
	return replace_string(ctx, charge, dst, &value, len);
}

// The code of a text with one ASCII character, else -1.
UVM_INLINE int32_t uvm_str_ascii(const uvm_sref *a) {
	uint32_t word = first_word(a);
	if (a->word & 1u) return (word & 0xffu) == UVM_ONE_BYTE ? (int32_t)(word >> 8 & 0xffu) : -1;
	const uvm_str *text = (const uvm_str *)a->word;
	return text->len == 1 ? text->bytes[0] : -1;
}

// The length of a short text that nothing has to release, else -1.
UVM_INLINE int32_t uvm_str_light(const uvm_sref *a) {
	if (a->word & 1u) return (int32_t)byte_count(a);
	const uvm_str *text = (const uvm_str *)a->word;
	return (text->header.rc & UVM_IMMORTAL) && text->len <= UVM_TEXT_WAIT ? (int32_t)text->len : -1;
}

// Nobody reads the text of such a slot. It only gets the length that the
// frame has to account for.
static void settle_row(uvm_invocation *at, uvm_text_row *row, uint8_t *dst) {
	uint32_t len = (uint32_t)row->want;
	at->charge += (uintptr_t)len - (uint32_t)row->held;
	row->held = row->want;
	uvm_sref *target = (uvm_sref *)(dst + sizeof(uintptr_t));
	uint64_t zeros = 1u | len << 1 | len << 4;
	if (len > 6) target->word = (uintptr_t)row->record;
	else __builtin_memcpy(target, &zeros, sizeof(zeros));
	dst[0] = 3;
}

static inline uint8_t *slot_at(const uvm_invocation *at, uint32_t reg) {
	return at->slots + (uintptr_t)(at->base + reg) * UVM_STRIDE;
}

static inline uint8_t *variable_at(const uvm_invocation *at, uint32_t reg) {
	return *(uint8_t **)(slot_at(at, reg) + UVM_CELL_OFFSET) + UVM_CELL_VALUE;
}

__attribute__((noinline)) void uvm_str_follow(uvm_invocation *at, uvm_text_rows *rows) {
	for (uint32_t i = 0; i < rows->count; ++i) {
		uvm_text_row *row = &rows->rows[i];
		if (row->want != row->held) settle_row(at, row, slot_at(at, rows->registers[i]));
	}
	rows->pending = 0;
}

static inline void forget_covered(uvm_text_rows *rows) {
	for (uint32_t i = 0; i < UVM_TEXT_VARIABLES; ++i) rows->covered[i] = 0;
}

// Give the slot of this row the text `src`, or any text of one byte for null.
// Returns 0 or the status of a storage error.
__attribute__((noinline)) int32_t uvm_str_hold(void *ctx, uvm_invocation *at, uvm_text_rows *rows,
	uint32_t index, const uvm_sref *src) {
	uvm_str_follow(at, rows);
	uvm_text_row *row = &rows->rows[index];
	uint8_t *dst = slot_at(at, rows->registers[index]);
	int32_t len = src ? uvm_str_light(src) : 1;
	if (row->held < 0) row->held = row->want = dst[0] == 3 ? uvm_str_light(payload(dst)) : 0;
	if (row->held >= 0 && len >= 0) {
		int64_t more = len - row->held;
		if (more > 0) {
			// The check can also find lower bounds for the variables.
			int64_t left = uvm_aot_strings_grow(ctx, at->charge);
			if (left < 0) return (int32_t)-left;
			forget_covered(rows);
			rows->room = left >= UVM_TEXT_ROWS * UVM_TEXT_WAIT ? UVM_TEXT_ROOM : UVM_TEXT_COVERED;
			if (left < more) goto exact;
		}
		row->want = len;
		if (len > 6) row->record = (const uvm_str *)src->word;
		settle_row(at, row, dst);
		return 0;
	}
exact:;
	uvm_sref one = {0};
	*(uint8_t *)&one = UVM_ONE_BYTE;
	rows->room = 0;
	int32_t status = replace_string(ctx, &at->charge, dst, src ? src : &one, ~0u);
	row->held = row->want = uvm_str_light(payload(dst));
	return status;
}

static __attribute__((noinline)) int32_t get_any(void *ctx, uvm_invocation *at, uvm_text_rows *rows, uint32_t operands) {
	uint32_t cell = operands >> 16;
	uvm_text_row *row = &rows->rows[operands & 0xffu];
	const uint8_t *value = variable_at(at, cell);
	if (value[0] != 3) {
		uvm_str_follow(at, rows);
		rows->room = 0;
		row->held = row->want = -1;
		return uvm_aot_cell_get(ctx, rows->registers[operands & 0xffu], cell, 0);
	}
	const uvm_sref *src = payload(value);
	int32_t len = uvm_str_light(src);
	if (len < 0 || (len != row->held && (row->held < 0 || rows->room != UVM_TEXT_ROOM)))
		return uvm_str_hold(ctx, at, rows, operands & 0xffu, src);
	row->want = len;
	if (len > 6) row->record = (const uvm_str *)src->word;
	if (len != row->held) rows->pending = 1;
	return 0;
}

// The register of this row gets the text of a captured variable. All of its
// readers look at the variable itself. `operands` has the row and the
// register of the variable.
UVM_INLINE int32_t uvm_str_get(void *ctx, uvm_invocation *at, uvm_text_rows *rows, uint32_t operands) {
	uvm_text_row *row = &rows->rows[operands & 0xffu];
	const uint8_t *value = variable_at(at, operands >> 16);
	if (value[0] == 3 && row->want >= 0 && rows->room == UVM_TEXT_ROOM) {
		const uvm_sref *src = payload(value);
		int32_t len = uvm_str_light(src);
		if (len >= 0) {
			row->want = len;
			if (len > 6) row->record = (const uvm_str *)src->word;
			if (len != row->held) rows->pending = 1;
			return 0;
		}
	}
	return get_any(ctx, at, rows, operands);
}

static __attribute__((noinline)) int32_t set_any(void *ctx, uvm_invocation *at, uvm_text_rows *rows,
	uint32_t operands, const uvm_sref *src) {
	uint32_t cell = operands >> 16 & 0xffu, from = operands >> 24, index = operands & 0xffu, len = byte_count(src);
	uint32_t *covered = &rows->covered[operands >> 8 & 0xffu];
	uint8_t *dst = variable_at(at, cell);
	if (!rows->room) {
		forget_covered(rows);
		rows->room = UVM_TEXT_COVERED;
	}
	if (dst[0] == 3) {
		uint32_t old = byte_count(payload(dst));
		if (old > *covered) *covered = old;
		if (len <= *covered) {
			copy_string(dst, src, 1);
			return 0;
		}
	}
	// The register already has the length of the literal.
	uvm_str_follow(at, rows);
	int32_t status;
	if (index < UVM_TEXT_ROWS) {
		uint8_t *slot = slot_at(at, from);
		status = replace_string(ctx, &at->charge, slot, src, len);
		if (status) return status;
		rows->rows[index].held = rows->rows[index].want = uvm_str_light(payload(slot));
	}
	status = uvm_aot_cell_set(ctx, cell, from, 0);
	forget_covered(rows);
	*covered = len;
	rows->room = UVM_TEXT_COVERED;
	return status;
}

// Assign a literal to a captured variable. The storage bounds cover `covered`
// bytes for it, and at least its present text. Only a longer text needs the
// checked store, which reads the slot of the literal. `operands` has its row or
// UVM_TEXT_ROWS, the number and the register of the variable, and its register.
UVM_INLINE int32_t uvm_str_set(void *ctx, uvm_invocation *at, uvm_text_rows *rows,
	uint32_t operands, const uvm_sref *src) {
	uint32_t *covered = &rows->covered[operands >> 8 & 0xffu];
	uint8_t *dst = variable_at(at, operands >> 16 & 0xffu);
	if (rows->room && dst[0] == 3) {
		uvm_sref *target = (uvm_sref *)(dst + sizeof(uintptr_t));
		int32_t old = uvm_str_light(target), len = uvm_str_light(src);
		// Neither text has an owner to count.
		if (old >= 0 && len >= 0 && ((uint32_t)len <= *covered || len <= old)) {
			if ((uint32_t)old > *covered) *covered = (uint32_t)old;
			__builtin_memcpy(target, src, 12);
			return 0;
		}
	}
	return set_any(ctx, at, rows, operands, src);
}

// Give a slot of one byte that owns nothing this character.
UVM_INLINE void uvm_str_put(uint8_t *dst, uint32_t byte) {
	uint64_t text = UVM_ONE_BYTE | byte << 8;
	uint32_t hash = (FNV_SEED ^ byte) * 16777619u;
	__builtin_memcpy(dst + sizeof(uintptr_t), &text, sizeof(text));
	__builtin_memcpy(dst + sizeof(uintptr_t) + 8, &hash, sizeof(hash));
}

// The common case needs only 32-bit arithmetic. Decimal chunks beyond
// 32 bits use at most two wide divisions, not one per digit.
static inline UVM_SHORT_LOOPS void digits(uint8_t *out, uint32_t value, uint32_t width) {
	// width is positive and includes any required zero padding. Emit
	// two digits per quotient, and the final one or two without division.
	static const uint8_t pairs[] =
		"0001020304050607080910111213141516171819202122232425262728293031323334353637383940414243444546474849"
		"5051525354555657585960616263646566676869707172737475767778798081828384858687888990919293949596979899";
	while (width > 2) {
		uint32_t quotient = value / 100u;
		width -= 2;
		__builtin_memcpy(out + width, pairs + 2 * (value - quotient * 100u), 2);
		value = quotient;
	}
	if (width == 2) __builtin_memcpy(out, pairs + 2 * value, 2);
	else *out = (uint8_t)('0' + value);
}

UVM_INLINE UVM_SHORT_LOOPS uint32_t uvm_fmt_u32(uint8_t *out, uint32_t value) {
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

UVM_INLINE UVM_SHORT_LOOPS uint32_t uvm_fmt_u64(uint8_t *out, uint64_t value) {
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

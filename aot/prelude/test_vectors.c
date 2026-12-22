// SilicTS AOT ABI v10 host-only vectors. Project license not selected.
#include "uvm_prelude.h"
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define SEED 2166136261u
static const uvm_str literal = {{UVM_IMMORTAL, 1, 0}, 5, 5, 3492353034u, "gamma"};
static void *expected_free;
static uint16_t expected_flags;

void uvm_kernel_free(void *ptr, uint16_t kind, uint16_t flags) {
	assert(expected_free && ptr == expected_free);
	assert(((uvm_header *)ptr)->rc == 0 && kind == 1 && flags == expected_flags);
	expected_free = NULL;
	free(ptr);
}

static void drop(uvm_sref *slot) {
	uvm_str *value = (uvm_str *)slot->word;
	assert(value->header.rc == 1);
	expected_free = value;
	expected_flags = value->header.flags;
	uvm_sref_release(slot);
	assert(!expected_free);
}

static uvm_sref record(const uint8_t *bytes, uint32_t len, uint32_t units, uint32_t hash, uint16_t pending) {
	uint32_t capacity = (sizeof(uvm_str) + len + 7u) & ~7u;
	uvm_str *str = malloc(capacity);
	assert(str);
	str->header = (uvm_header){1, 1, (uint16_t)((capacity / 8u << 2) | pending)};
	assert(uvm_str_capacity(str->header.flags) == capacity);
	str->len = len;
	str->units = units;
	str->hash = hash;
	memcpy(str->bytes, bytes, len);
	return (uvm_sref){(uintptr_t)str, {0}};
}

static uvm_sref small(const uint8_t *bytes, uint32_t len, uint32_t units, uint32_t hash) {
	uvm_sref ref = {0};
	uint8_t *slot = (uint8_t *)&ref;
	slot[0] = (uint8_t)(1 | (len << 1) | (units << 4));
	memcpy(slot + 1, bytes, len);
	memcpy(slot + 8, &hash, 4);
	return ref;
}

static void strings(void) {
	const uvm_sref fixed = {(uintptr_t)&literal, {0}};
	uvm_sref_retain(&fixed);
	uvm_sref_release(&fixed);
	assert(literal.header.rc == UVM_IMMORTAL && !expected_free);
	assert(uvm_str_eq_lit(&fixed, &literal));
	const char *samples[] = {"", "a", "gamma", "Gamma", "ab\0cd", "ab\0ce",
		"\xc3\xa9", "\xe2\x82\xac", "\xf0\x9f\x98\x80", "\xc3\xa9\xf0\x9f\x98\x80",
		"dsmmekes", "vamkpxtr"};
	enum { count = sizeof(samples) / sizeof(*samples) };
	uvm_sref full[count], pending[count], compact[count];
	for (uint32_t i = 0; i < count; i++) {
		const uint8_t *bytes = (const uint8_t *)samples[i];
		uint32_t n = (i == 4 || i == 5) ? 5u : (uint32_t)strlen(samples[i]);
		uint32_t units = uvm_units(bytes, n);
		uint32_t hash = uvm_fnv1a(SEED, bytes, n);
		uint32_t half = n / 2;
		assert(uvm_fnv1a(uvm_fnv1a(SEED, bytes, half), bytes + half, n - half) == hash);
		full[i] = record(bytes, n, units, hash, 0);
		pending[i] = record(bytes, n, units, ~hash, UVM_HASH_PENDING);
		compact[i] = n <= 6 ? small(bytes, n, units, hash) : full[i];
		uvm_retain((uvm_header *)full[i].word);
		assert(((uvm_header *)full[i].word)->rc == 2);
		uvm_release((uvm_header *)full[i].word);
		uvm_sref_retain(&compact[i]);
		uvm_sref_release(&compact[i]);
		uvm_sview v;
		uvm_sview_of(&v, &compact[i]);
		assert(v.len == n && v.units == units && v.hash == hash && !memcmp(v.bytes, bytes, n));
		if (n <= 6) assert(v.bytes == (const uint8_t *)&compact[i] + 1);
		uvm_sview_of(&v, &pending[i]);
		assert((v.flags & UVM_HASH_PENDING) && v.len == n && v.units == units);
		assert(uvm_str_eq(&full[i], &pending[i]) && uvm_str_eq(&pending[i], &full[i]));
		assert(uvm_str_eq(&compact[i], &full[i]));
		printf("%u %u %u %u\n", n, units, hash, uvm_str_eq_lit(&compact[i], &literal));
	}
	for (uint32_t i = 0; i < count; i++) {
		for (uint32_t j = 0; j < count; j++) {
			uint32_t eq = uvm_str_eq(&compact[i], &compact[j]);
			uvm_sview v;
			uvm_sview_of(&v, &compact[i]);
			const uvm_str *candidate = (const uvm_str *)full[j].word;
			assert(eq == uvm_sview_eq_bytes(&v, candidate->bytes, candidate->len));
			assert(eq == uvm_str_eq(&pending[i], &full[j]));
			assert(eq == uvm_str_eq_lit(&full[i], (const uvm_str *)full[j].word));
			assert(eq == (i == j));
		}
	}
	for (uint32_t i = 0; i < count; i++) {
		drop(&full[i]);
		drop(&pending[i]);
	}
	uint8_t *long_text = malloc(65536);
	assert(long_text);
	memset(long_text, 'x', 65536);
	uint32_t units = uvm_units(long_text, 65536), hash = uvm_fnv1a(SEED, long_text, 65536);
	uvm_sref largest = record(long_text, 65536, units, hash, 0);
	printf("65536 %u %u %u\n", units, hash, uvm_str_eq_lit(&largest, &literal));
	drop(&largest);
	free(long_text);
}

typedef struct test_slot {
	uintptr_t tag;
	uvm_sref payload;
} test_slot;
static int reject_growth, fail_allocation;
static unsigned allocations;
int64_t uvm_aot_strings_grow(void *ctx, uintptr_t next) {
	if (reject_growth) return -2;
	*(uintptr_t *)ctx = next;
	return 0;
}

uvm_str *uvm_kernel_alloc_str(void *ctx, uint32_t len, uint32_t spare) {
	(void)ctx;
	if (fail_allocation) return NULL;
	uint32_t cap = (sizeof(uvm_str) + len + spare + 7u) & ~7u;
	uvm_str *str = malloc(cap);
	assert(str);
	++allocations;
	str->header = (uvm_header){1, 1, (uint16_t)(cap / 8u << 2)};
	return str;
}

static void check_join(const test_slot *slot, const char *expected, uint32_t units) {
	assert(slot->tag == 3);
	uvm_sview v;
	uvm_sview_of(&v, &slot->payload);
	assert(v.len == strlen(expected) && !memcmp(v.bytes, expected, v.len));
	assert(v.units == units && v.hash == uvm_fnv1a(SEED, v.bytes, v.len));
}

static void integer_text(void) {
	const char *expected[] = {"255", "-128", "65535", "-32768", "4294967295", "-2147483648",
		"18446744073709551615", "-9223372036854775808"};
	const uint64_t bits[] = {255u, 128u, 65535u, 32768u, 0xffffffffu, 0x80000000u,
		~0ull, 1ull << 63};
	uint8_t src[16] = {6, 0};
	for (uint32_t i = 0; i < 8; ++i) {
		test_slot dst = {0};
		uintptr_t charge = 0;
		src[1] = (uint8_t)(i + 1);
		memcpy(src + 4, &bits[i], 8);
		uint32_t len = (uint32_t)strlen(expected[i]);
		unsigned before = allocations;
		reject_growth = 1;
		assert(uvm_str_integer(&charge, &charge, (uint8_t *)&dst, src, i + 1) == 2);
		assert(!charge && !dst.tag && allocations == before);
		reject_growth = 0;
		if (len > 6) {
			fail_allocation = 1;
			assert(uvm_str_integer(&charge, &charge, (uint8_t *)&dst, src, i + 1) == -1);
			assert(!charge && !dst.tag && allocations == before);
			fail_allocation = 0;
		}
		assert(uvm_str_integer(&charge, &charge, (uint8_t *)&dst, src, i + 1) == 0);
		assert(charge == len && allocations == before + (len > 6));
		check_join(&dst, expected[i], len);
		if (len > 6) drop(&dst.payload);

		const test_slot marker = {3, {(uintptr_t)&literal, {0}}};
		const uint8_t *base = (const uint8_t *)&marker;
		for (uint32_t side = 1; side <= 2; ++side) {
			uint32_t mode = ((i + 1) << 3) | side;
			const uint8_t *left = side == 1 ? src : base;
			const uint8_t *right = side == 1 ? base : src;
			dst = (test_slot){0};
			charge = 5;
			before = allocations;
			reject_growth = 1;
			assert(uvm_str_add(&charge, &charge, (uint8_t *)&dst, left, right, mode) == 2);
			assert(charge == 5 && !dst.tag && allocations == before);
			reject_growth = 0;
			fail_allocation = 1;
			assert(uvm_str_add(&charge, &charge, (uint8_t *)&dst, left, right, mode) == -1);
			assert(charge == 5 && !dst.tag && allocations == before);
			fail_allocation = 0;
			assert(!uvm_str_add(&charge, &charge, (uint8_t *)&dst, left, right, mode));
			assert(charge == len + 10 && allocations == before + 1);
			char label[26];
			snprintf(label, sizeof(label), side == 1 ? "%sgamma" : "gamma%s", expected[i]);
			check_join(&dst, label, len + 5);
			drop(&dst.payload);
		}
	}
}

static void stores(void) {
	const uint8_t *text = (const uint8_t *)"hello";
	const uint32_t hash = uvm_fnv1a(SEED, text, 5);
	const uvm_sref fixed = {(uintptr_t)&literal, {0}};
	uvm_sref heap = record(text, 5, 5, hash, 0);
	uvm_str *owner = (uvm_str *)heap.word;
	test_slot out = {0};
	uintptr_t charge = 5;
#define STORE(s, n, fresh) uvm_str_store(&charge, &charge, (uint8_t *)&out, &(s), n, fresh)
	reject_growth = 1;
	assert(STORE(heap, ~0u, 1) == 2 && !out.tag && charge == 5 && owner->header.rc == 1);
	reject_growth = 0;
	assert(STORE(heap, ~0u, 1) == 0 && charge == 10 && owner->header.rc == 2);
	check_join(&out, "hello", 5);
	const uvm_sref same = small(text, 5, 5, hash);
	assert(STORE(heap, ~0u, 0) == 0 && charge == 10 && owner->header.rc == 2);
	// An equal text in another place replaces the reference at no charge.
	reject_growth = 1;
	assert(STORE(same, ~0u, 0) == 0 && charge == 10 && owner->header.rc == 1);
	check_join(&out, "hello", 5);
	reject_growth = 0;
	const uvm_sref short_ref = small(text, 2, 2, uvm_fnv1a(SEED, text, 2));
	reject_growth = 1;
	assert(STORE(short_ref, ~0u, 0) == 0 && charge == 7 && owner->header.rc == 1);
	assert(STORE(heap, ~0u, 0) == 2 && charge == 7 && owner->header.rc == 1);
	check_join(&out, "he", 2);
	// A text needs the runtime only if it is longer than the one it replaces.
	const uvm_sref other = small(text + 3, 2, 2, uvm_fnv1a(SEED, text + 3, 2));
	const uvm_sref empty = small(text, 0, 0, SEED);
	const uvm_sref longer = small(text, 3, 3, uvm_fnv1a(SEED, text, 3));
	assert(STORE(other, 2, 0) == 0 && charge == 7);
	check_join(&out, "lo", 2);
	assert(STORE(longer, 3, 0) == 2 && charge == 7);
	check_join(&out, "lo", 2);
	assert(uvm_str_store(&charge, &charge, (uint8_t *)&out, &out.payload, ~0u, 0) == 0 && charge == 7);
	assert(STORE(empty, 0, 0) == 0 && charge == 5);
	check_join(&out, "", 0);
	reject_growth = 0;
	assert(STORE(longer, ~0u, 0) == 0 && charge == 8);
	check_join(&out, "hel", 3);
	assert(STORE(short_ref, ~0u, 0) == 0 && charge == 7);
	assert(STORE(heap, ~0u, 0) == 0 && charge == 10 && owner->header.rc == 2);
	uvm_sref_release(&heap);
	charge -= 5;
	expected_free = owner;
	expected_flags = owner->header.flags;
	assert(STORE(fixed, 5, 0) == 0 && charge == 5 && !expected_free);
	check_join(&out, "gamma", 5);
	assert(literal.header.rc == UVM_IMMORTAL);
#undef STORE
	uvm_sref second = record(text, 5, 5, hash, 0);
	owner = (uvm_str *)second.word;
	assert(uvm_str_assign((uint8_t *)&out, &second) == 1 && owner->header.rc == 2);
	check_join(&out, "hello", 5);
	assert(uvm_str_assign((uint8_t *)&out, &out.payload) == 1 && owner->header.rc == 2);
	assert(uvm_str_assign((uint8_t *)&out, &short_ref) == 1 && owner->header.rc == 1);
	check_join(&out, "he", 2);
	assert(uvm_str_assign((uint8_t *)&out, &second) == 0 && owner->header.rc == 1);
	check_join(&out, "he", 2);
	expected_free = owner;
	expected_flags = owner->header.flags;
	uvm_sref_release(&second);
	assert(!expected_free);
	out.tag = 16;
	assert(uvm_str_assign((uint8_t *)&out, &short_ref) == 0 && out.tag == 16);
}

static void additions(void) {
	const uint8_t *abc = (const uint8_t *)"abc";
	test_slot x = {3, small(abc, 3, 3, uvm_fnv1a(SEED, abc, 3))};
	test_slot y = {3, {(uintptr_t)&literal, {0}}};
	test_slot z = {0};
	uintptr_t charge = 8;
#define ADD(d, a, b, mode) uvm_str_add(&charge, &charge, (uint8_t *)&(d), (const uint8_t *)&(a), (const uint8_t *)&(b), mode)
	assert(ADD(z, x, x, 0) == 0 && charge == 14 && !allocations);
	check_join(&z, "abcabc", 6);
	reject_growth = 1;
	assert(ADD(z, x, y, 0) == 2 && charge == 14);
	reject_growth = 0;
	fail_allocation = 1;
	assert(ADD(z, x, y, 0) == -1 && charge == 14);
	fail_allocation = 0;
	check_join(&z, "abcabc", 6);
	// Two numeric sides never form a string addition. Decline unchanged.
	test_slot digits = {11, {42, {0}}};
	for (uint32_t kind = 0; kind <= 10; ++kind)
		assert(ADD(z, digits, digits, (kind << 3) | 3u) == -1 && charge == 14 && !allocations);
	check_join(&z, "abcabc", 6);
	assert(ADD(z, x, y, 0) == 0 && charge == 16 && allocations == 1);
	check_join(&z, "abcgamma", 8);
	uintptr_t first = z.payload.word;
	assert(ADD(z, x, y, 0) == 0 && z.payload.word == first && allocations == 1);
	assert(ADD(z, y, x, 0) == 0 && z.payload.word == first && allocations == 1);
	check_join(&z, "gammaabc", 8);
	assert(ADD(z, z, x, 0) == 0 && z.payload.word == first && charge == 19);
	check_join(&z, "gammaabcabc", 11);
	test_slot alias = z;
	uvm_sref_retain(&alias.payload);
	charge += 11;
	assert(ADD(z, z, x, 0) == 0 && z.payload.word != first && charge == 33);
	check_join(&z, "gammaabcabcabc", 14);
	check_join(&alias, "gammaabcabc", 11);
	drop(&alias.payload);
	drop(&z.payload);
	z = (test_slot){0};
	charge = 8;
	test_slot n = {1};
	double value = -0.0;
	memcpy((uint8_t *)&n + 8, &value, 8);
	assert(ADD(z, n, x, 5) == -1 && charge == 8);
	assert(ADD(z, n, x, 1) == 0 && charge == 12);
	check_join(&z, "0abc", 4);
	value = 1.5;
	memcpy((uint8_t *)&n + 8, &value, 8);
	assert(ADD(z, n, x, 5) == 0 && charge == 14);
	check_join(&z, "1.5abc", 6);
	value = 1.1;
	memcpy((uint8_t *)&n + 8, &value, 8);
	assert(ADD(z, n, x, 5) == -1 && charge == 14);
	check_join(&z, "1.5abc", 6);
	value = -9007199254740991.0;
	memcpy((uint8_t *)&n + 8, &value, 8);
	assert(ADD(z, x, n, 6) == 0 && charge == 28);
	check_join(&z, "abc-9007199254740991", 20);
	drop(&z.payload);
	const uint8_t *utf = (const uint8_t *)"\xf0\x9f\x98\x80";
	test_slot emoji = {3, small(utf, 4, 2, uvm_fnv1a(SEED, utf, 4))};
	charge = 4;
	assert(ADD(emoji, emoji, emoji, 0) == 0 && charge == 8);
	check_join(&emoji, "\xf0\x9f\x98\x80\xf0\x9f\x98\x80", 4);
	test_slot empty = {3, small((const uint8_t *)"", 0, 0, SEED)};
	test_slot other = {0};
	unsigned baseline = allocations;
	assert(ADD(other, empty, emoji, 0) == 0 && charge == 16);
	assert(ADD(emoji, emoji, empty, 0) == 0 && charge == 16);
	assert(allocations == baseline && other.payload.word == emoji.payload.word);
	assert(((uvm_str *)emoji.payload.word)->header.rc == 2);
	uvm_sref_release(&other.payload);
	drop(&emoji.payload);
	// Long decoded prefixes keep their deferred hash on unique append and
	// on copy-on-write. Payload changes also invalidate the plain JSON flag.
	const uint8_t *body = (const uint8_t *)"abcdefghijklmnopq";
	uint32_t prefix = uvm_fnv1a(SEED, body, 16);
	test_slot lazy = {3, record(body, 17, 17, prefix, UVM_HASH_PENDING | UVM_JSON_PLAIN)};
	charge = 25;
	uintptr_t initial = lazy.payload.word;
	assert(ADD(lazy, lazy, x, 0) == 0 && charge == 28 && lazy.payload.word == initial);
	assert(!(((uvm_str *)initial)->header.flags & UVM_JSON_PLAIN));
	test_slot shared = lazy;
	uvm_sref_retain(&shared.payload);
	charge += 20;
	assert(ADD(lazy, lazy, x, 0) == 0 && charge == 51 && lazy.payload.word != initial);
	uvm_sview long_view;
	uvm_sview_of(&long_view, &lazy.payload);
	assert(long_view.len == 23 && long_view.units == 23 && (long_view.flags & UVM_HASH_PENDING));
	assert(long_view.hash == prefix && !memcmp(long_view.bytes, "abcdefghijklmnopqabcabc", 23));
	assert(uvm_fnv1a(prefix, long_view.bytes + 16, 7) == uvm_fnv1a(SEED, long_view.bytes, 23));
	uvm_sview_of(&long_view, &shared.payload);
	assert(long_view.len == 20 && long_view.hash == prefix && (long_view.flags & UVM_HASH_PENDING));
	uintptr_t replaced = lazy.payload.word;
	((uvm_str *)replaced)->header.flags |= UVM_JSON_PLAIN;
	assert(ADD(lazy, y, x, 0) == 0 && charge == 36);
	assert(lazy.payload.word == replaced);
	assert(!(((uvm_str *)replaced)->header.flags & UVM_JSON_PLAIN));
	check_join(&lazy, "gammaabc", 8);
	drop(&lazy.payload);
	drop(&shared.payload);
	// Binary32 has its own tag and payload offset, even on the 64-bit host.
	// Exact short fractions stay native. Longer and non-finite spellings
	// must leave both the old owner and its quota intact for fallback.
	const float values[] = {-0.0f, 1.25f, -0.015625f, 999999.5f, 16777215.0f};
	const char *labels[] = {"abc0", "abc1.25", "abc-0.015625", "abc999999.5", "abc16777215"};
	uint8_t f[16] = {6, 9};
	z = (test_slot){0};
	charge = 3;
	for (uint32_t i = 0; i < sizeof(values) / sizeof(*values); ++i) {
		// Both primitive payloads (+4) and Number (+8) must format
		// into the permanent result without an intermediate string.
		for (uint32_t k = 0; k < 3; ++k) {
			const uint32_t kind = k == 0 ? 0 : 8 + k;
			uint8_t num[16] = {kind ? 6 : 1, kind};
			memset(num + 4, 0xcc, 12);
			double wide = values[i];
			if (kind == 9) memcpy(num + 4, &values[i], 4);
			else memcpy(num + (kind ? 4 : 8), &wide, 8);
			assert(!uvm_str_integer(&charge, &charge, (uint8_t *)&z, num, kind));
			assert(charge == strlen(labels[i]));
			check_join(&z, labels[i] + 3, (uint32_t)strlen(labels[i]) - 3);
			if (kind == 10) assert(!ADD(z, x, num, 82));
		}
		memcpy(f + 4, &values[i], 4);
		assert(!ADD(z, x, f, 74) && charge == 3 + strlen(labels[i]));
		check_join(&z, labels[i], (uint32_t)strlen(labels[i]));
	}
	uintptr_t saved = z.payload.word;
	const uint32_t declines[] = {0x3dcccccd, 1u, 0x7f800000, 0xff800000, 0x7fc00000, 0x4b800000};
	for (uint32_t i = 0; i < sizeof(declines) / sizeof(*declines); ++i) {
		memcpy(f + 4, &declines[i], 4);
		assert(uvm_str_integer(&charge, &charge, (uint8_t *)&z, f, 9) == -1);
		assert(ADD(z, f, x, 73) == -1 && charge == 14 && z.payload.word == saved);
		check_join(&z, "abc16777215", 11);
	}
	drop(&z.payload);

	// Small appends grow geometrically, and an in-place quota failure
	// leaves the last successfully appended text available to the caller.
	z = (test_slot){3, x.payload};
	charge = 3;
	unsigned before = allocations;
	for (unsigned i = 0; i < 23; ++i) {
		if (!(z.payload.word & 1u)) {
			uvm_str *old = (uvm_str *)z.payload.word;
			if (uvm_str_capacity(old->header.flags) < sizeof(uvm_str) + old->len + 3u) {
				expected_free = old;
				expected_flags = old->header.flags;
			}
		}
		assert(!ADD(z, z, x, 0) && !expected_free);
	}
	assert(allocations - before <= 2 && charge == 72);
	saved = z.payload.word;
	reject_growth = 1;
	assert(ADD(z, z, x, 0) == 2 && charge == 72 && z.payload.word == saved);
	reject_growth = 0;
	check_join(&z, "abcabcabcabcabcabcabcabcabcabcabcabcabcabcabcabcabcabcabcabcabcabcabcabc", 72);
	drop(&z.payload);
#undef ADD
}

int main(void) {
	strings();
	stores();
	additions();
	integer_text();
	char line[64];
	while (fgets(line, sizeof(line), stdin)) {
		uint8_t buf[22];
		memset(buf, 0xa5, sizeof(buf));
		uint32_t n;
		switch (line[0]) {
		case 'i': n = uvm_fmt_i32(buf + 1, (int32_t)strtoll(line + 1, NULL, 10)); break;
		case 'u': n = uvm_fmt_u32(buf + 1, (uint32_t)strtoull(line + 1, NULL, 10)); break;
		case 'I': n = uvm_fmt_i64(buf + 1, strtoll(line + 1, NULL, 10)); break;
		case 'U': n = uvm_fmt_u64(buf + 1, strtoull(line + 1, NULL, 10)); break;
		default: return 2;
		}
		assert(n > 0 && n <= 20 && buf[0] == 0xa5 && buf[n + 1] == 0xa5);
		fwrite(buf + 1, 1, n, stdout);
		putchar('\n');
	}
	return ferror(stdin) ? 1 : 0;
}

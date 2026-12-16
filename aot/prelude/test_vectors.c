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
	str->hash = pending ? ~hash : hash;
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
		pending[i] = record(bytes, n, units, hash, UVM_HASH_PENDING);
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

int main(void) {
	strings();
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

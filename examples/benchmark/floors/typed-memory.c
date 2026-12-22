// SilicTS packed bytes and changing keys, C11. Project license not selected.
#include "floor.h"
#include "typed-memory.inc"

typedef struct { int length; uint32_t hash; char bytes[]; } text_t;

static inline uint32_t integer_hash(num_t key) { return (uint32_t)key * 2654435769u; }

// The text keeps its hash after the first lookup.
static inline uint32_t text_hash(text_t *text) {
	if (!text->hash) {
		uint32_t hash = 2166136261u;
		for (int i = 0; i < text->length; i++) hash = (hash ^ (uint8_t)text->bytes[i]) * 16777619u;
		text->hash = hash ? hash : 1;
	}
	return text->hash * 2654435769u;
}

static inline int same_integer(num_t a, num_t b) { return a == b; }
static inline int same_text(const text_t *a, const text_t *b) {
	return a == b || (a->hash == b->hash && a->length == b->length && !memcmp(a->bytes, b->bytes, a->length));
}

// Insertion-ordered tables: dense entries behind an open-addressed index that
// is at most half full. A set is a map whose value stays unused.
#define ORDERED_MAP(name, key_t, hash, same) \
	typedef struct { key_t key; num_t value; } name##_entry_t; \
	typedef struct { name##_entry_t *entries; uint16_t *slots; int size, capacity; unsigned shift; } name##_t; \
	static inline name##_entry_t *name##_find(const name##_t *map, key_t key) { \
		if (!map->capacity) return NULL; \
		const uint32_t mask = 2u * map->capacity - 1; \
		for (uint32_t slot = hash(key) >> map->shift;; slot = (slot + 1) & mask) { \
			const int at = map->slots[slot]; \
			if (!at) return NULL; \
			if (same(map->entries[at - 1].key, key)) return &map->entries[at - 1]; \
		} \
	} \
	static void name##_index(name##_t *map, int at) { \
		const uint32_t mask = 2u * map->capacity - 1; \
		uint32_t slot = hash(map->entries[at].key) >> map->shift; \
		while (map->slots[slot]) slot = (slot + 1) & mask; \
		map->slots[slot] = (uint16_t)(at + 1); \
	} \
	static __attribute__((noinline)) void name##_grow(name##_t *map) { \
		map->capacity = map->capacity ? 2 * map->capacity : 4; \
		map->shift = (unsigned)__builtin_clz(2u * map->capacity) + 1; \
		map->entries = (name##_entry_t *)realloc(map->entries, map->capacity * sizeof(name##_entry_t)); \
		free(map->slots); \
		map->slots = (uint16_t *)calloc(2 * map->capacity, sizeof(uint16_t)); \
		if (!map->entries || !map->slots) abort(); \
		for (int at = 0; at < map->size; at++) name##_index(map, at); \
	} \
	static void name##_put(name##_t *map, key_t key, num_t value) { \
		name##_entry_t *found = name##_find(map, key); \
		if (found) { found->value = value; return; } \
		if (map->size == map->capacity) name##_grow(map); \
		map->entries[map->size].key = key; \
		map->entries[map->size].value = value; \
		name##_index(map, map->size++); \
	} \
	static void name##_close(name##_t *map) { free(map->entries); free(map->slots); }

ORDERED_MAP(numbers, num_t, integer_hash, same_integer)
ORDERED_MAP(texts, text_t *, text_hash, same_text)

static void integer_keys(int round) {
	numbers_t counts = {0};
	span_t t = start();
	for (num_t i = 0; i < UPDATES; i++) {
		const num_t key = ((i * 37 + round * 11) & 127) + round * 128;
		const numbers_entry_t *found = numbers_find(&counts, key);
		const num_t value = found ? found->value : 0;
		KEEP_MEMORY();
		numbers_put(&counts, key, value + i);
	}
	t = stop(t);
	int check = counts.size;
	for (int i = 0; i < counts.size; i++) check += (counts.entries[i].key & 7) * counts.entries[i].value;
	report_check(round, "map-int-update", t, UPDATES, check);
	numbers_close(&counts);

	numbers_t seen = {0};
	num_t hits = 0;
	t = start();
	for (num_t i = 0; i < UPDATES; i++) {
		const num_t key = ((i * 53 + round * 7) & 127) + round * 128;
		const int found = numbers_find(&seen, key) != NULL;
		KEEP_MEMORY();
		if (found) hits += i;
		else numbers_put(&seen, key, 0);
	}
	t = stop(t);
	report_check(round, "set-int-update", t, UPDATES, hits + seen.size);
	numbers_close(&seen);
}

static void string_keys(int round) {
	text_t *keys[KEYS];
	for (int i = 0; i < KEYS; i++) {
		keys[i] = (text_t *)allocate(sizeof(text_t) + 24);
		keys[i]->length = sprintf(keys[i]->bytes, "sensor/%d", round * 64 + i);
		keys[i]->hash = 0;
	}
	text_t **list = keys;
	KEEP(list);
	texts_t counts = {0};
	span_t t = start();
	for (num_t i = 0; i < UPDATES; i++) {
		text_t *key = list[(i * 37 + round * 11) & 63];
		const texts_entry_t *found = texts_find(&counts, key);
		const num_t value = found ? found->value : 0;
		KEEP_MEMORY();
		texts_put(&counts, key, value + i);
	}
	t = stop(t);
	int check = counts.size;
	for (int i = 0; i < counts.size; i++) {
		const text_t *key = counts.entries[i].key;
		check += (key->bytes[key->length - 1] & 7) * counts.entries[i].value;
	}
	report_check(round, "map-string-update", t, UPDATES, check);
	texts_close(&counts);

	texts_t seen = {0};
	num_t hits = 0;
	t = start();
	for (num_t i = 0; i < UPDATES; i++) {
		text_t *key = list[(i * 53 + round * 7) & 63];
		const int found = texts_find(&seen, key) != NULL;
		KEEP_MEMORY();
		if (found) hits += i;
		else texts_put(&seen, key, 0);
	}
	t = stop(t);
	report_check(round, "set-string-update", t, UPDATES, hits + seen.size);
	texts_close(&seen);
	for (int i = 0; i < KEYS; i++) free(keys[i]);
}

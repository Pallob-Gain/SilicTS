// SilicTS extended microbenchmarks, C11 reference. Project license not selected.
#include "floor.h"
#include "json.inc"
#include "device.inc"
#include "turns.inc"

typedef struct { num_t key, value; } entry_t;
typedef struct { num_t key; } item_t;

// Insertion-ordered hash tables. The entries are dense, and an open-addressed
// index at most half full holds their positions plus one. Entries are never
// removed here, so there are no tombstones.
#define ORDERED_TABLE(name, element_t) \
	typedef struct { element_t *entries; uint16_t *slots; int size, capacity; unsigned shift; } name##_t; \
	static void name##_open(name##_t *table) { memset(table, 0, sizeof *table); } \
	static void name##_close(name##_t *table) { free(table->entries); free(table->slots); } \
	static int name##_size(const name##_t *table) { return table->size; } \
	static const element_t *name##_entries(const name##_t *table) { return table->entries; } \
	static inline element_t *name##_find(const name##_t *table, num_t key) { \
		if (!table->capacity) return NULL; \
		const uint32_t mask = 2u * table->capacity - 1; \
		for (uint32_t slot = hash(key) >> table->shift;; slot = (slot + 1) & mask) { \
			const int at = table->slots[slot]; \
			if (!at) return NULL; \
			if (table->entries[at - 1].key == key) return &table->entries[at - 1]; \
		} \
	} \
	static void name##_index(name##_t *table, int at) { \
		const uint32_t mask = 2u * table->capacity - 1; \
		uint32_t slot = hash(table->entries[at].key) >> table->shift; \
		while (table->slots[slot]) slot = (slot + 1) & mask; \
		table->slots[slot] = (uint16_t)(at + 1); \
	} \
	static __attribute__((noinline)) void name##_grow(name##_t *table) { \
		table->capacity = table->capacity ? 2 * table->capacity : 4; \
		table->shift = (unsigned)__builtin_clz(2u * table->capacity) + 1; \
		table->entries = (element_t *)realloc(table->entries, table->capacity * sizeof(element_t)); \
		free(table->slots); \
		table->slots = (uint16_t *)calloc(2 * table->capacity, sizeof(uint16_t)); \
		if (!table->entries || !table->slots) abort(); \
		for (int at = 0; at < table->size; at++) name##_index(table, at); \
	} \
	static void name##_append(name##_t *table, element_t entry) { \
		if (table->size == table->capacity) name##_grow(table); \
		table->entries[table->size] = entry; \
		name##_index(table, table->size++); \
	}

static inline uint32_t hash(num_t key) {
	return (uint32_t)key * 2654435769u;
}

ORDERED_TABLE(map, entry_t)
ORDERED_TABLE(set, item_t)

static void map_put(map_t *map, num_t key, num_t value) {
	entry_t *found = map_find(map, key);
	const entry_t entry = {key, value};
	if (found) found->value = value;
	else map_append(map, entry);
}

static void set_put(set_t *set, num_t key) {
	const item_t item = {key};
	if (!set_find(set, key)) set_append(set, item);
}

#include "extended.inc"

static void retained_points(int round) {
	static point_t initial;
	point_t **retained = (point_t **)allocate(POINTS * sizeof *retained);
	for (int i = 0; i < POINTS; i++) retained[i] = &initial;
	KEEP(retained);
	span_t t = start();
	for (num_t i = 0; i < POINTS; i++) {
		point_t *point = (point_t *)allocate(sizeof *point);
		point->x = i;
		point->y = 1;
		point->z = 2;
		retained[i] = point;
	}
	KEEP_MEMORY();
	t = stop(t);
	num_t total = 0;
	for (int i = 0; i < POINTS; i++) total += retained[i]->x + retained[i]->y + retained[i]->z;
	expect(total, POINTS * (POINTS - 1) / 2 + 3 * POINTS, "class-escaping-store");
	require(retained[0] != retained[1], "class-escaping-store");
	report(round, "class-escaping-store", t, POINTS);
	for (int i = 0; i < POINTS; i++) free(retained[i]);
	free(retained);
}

static void parse_devices(int round, int length) {
	char *value = (char *)allocate(length + 1), *json = (char *)allocate(length + 32);
	memset(value, 'a', length);
	value[length] = 0;
	const int size = sprintf(json, "{\"id\":7,\"name\":\"%s\",\"on\":true}", value);
	const char *text = json;
	object_t *raw = NULL;
	span_t t = start();
	for (num_t i = 0; i < PARSES; i++) {
		KEEP(text);
		KEEP_MEMORY();
		object_t *next = parse_object(text, size);
		free_object(raw);
		raw = next;
	}
	t = stop(t);
	require(is_device(raw, 7, value, length, 1), "json-parse");
	report_size(round, "json-parse", size, "B", t, PARSES);
	free_object(raw);

	device_t *device = parse_device(text, size);
	t = start();
	for (num_t i = 0; i < PARSES; i++) {
		KEEP(text);
		KEEP_MEMORY();
		device_t *next = parse_device(text, size);
		free_device(device);
		device = next;
	}
	t = stop(t);
	require(same_device(device, 7, value, length, 1), "json-typed");
	report_size(round, "json-typed", size, "B", t, PARSES);
	free_device(device);
	free(json);
	free(value);
}

// A lazy cursor in memory. The barrier keeps each yield observable.
typedef struct { num_t index, limit; } sequence_t;

static inline int sequence_next(sequence_t *sequence, num_t *value) {
	KEEP_MEMORY();
	if (sequence->index >= sequence->limit) return 0;
	*value = sequence->index++;
	return 1;
}

static void generated(int round) {
	num_t sum = 0, value;
	span_t t = start();
	sequence_t sequence = {0, VALUES};
	sequence_t *cursor = &sequence;
	KEEP(cursor);
	while (sequence_next(cursor, &value)) sum += value;
	KEEP(sum);
	t = stop(t);
	expect(sum, VALUES * (VALUES - 1) / 2, "generator-for-of+forced");
	report(round, "generator-for-of+forced", t, VALUES);
}

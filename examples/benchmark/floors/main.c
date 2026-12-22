// SilicTS adaptive microbenchmarks, C11 reference. Project license not selected.
#include "floor.h"
#include "main.inc"
#include "json.inc"
#include "device.inc"

static span_t closure_call(int count) {
	const num_t n = count;
	// The closure owns one captured counter. The compiler may inline the call.
	struct { num_t captured; } add = {0};
	const span_t t = start();
	for (num_t i = 0; i < n; i++) {
		add.captured += i;
		KEEP(add.captured);
	}
	const span_t elapsed = stop(t);
	expect(add.captured, series(count), "closure-call");
	return elapsed;
}

typedef struct { int unused; } scaler_t;
static scaler_t scaler;

static num_t scaler_twice(const scaler_t *self, num_t value) {
	(void)self;
	return value * 2;
}

static span_t method_call(int count) {
	const num_t n = count;
	const scaler_t *target = &scaler;
	num_t sum = 0;
	const span_t t = start();
	for (num_t i = 0; i < n; i++) {
		sum += scaler_twice(target, i);
		KEEP(sum);
	}
	const span_t elapsed = stop(t);
	expect(sum, 2 * series(count), "method-call");
	return elapsed;
}

typedef struct { num_t *items; int length, capacity; } list_t;
static list_t stack;

static __attribute__((noinline)) void grow(list_t *list) {
	list->capacity = list->capacity ? 2 * list->capacity : 4;
	list->items = (num_t *)realloc(list->items, list->capacity * sizeof *list->items);
	if (!list->items) abort();
}

static span_t array_push_pop(int count) {
	const num_t n = count;
	list_t *list = &stack;
	KEEP(list);
	num_t sum = 0;
	const span_t t = start();
	for (num_t i = 0; i < n; i++) {
		if (list->length == list->capacity) grow(list);
		list->items[list->length++] = i;
		KEEP_MEMORY();
		sum += list->length ? list->items[--list->length] : 0;
		KEEP(sum);
	}
	const span_t elapsed = stop(t);
	require(list->length == 0, "array-push-pop");
	expect(sum, series(count), "array-push-pop");
	return elapsed;
}

static span_t array_for_of(int count) {
	const num_t passes = count / ARRAY_SIZE;
	const num_t *list = values;
	KEEP(list);
	num_t sum = 0;
	const span_t t = start();
	for (num_t pass = 0; pass < passes; pass++) {
		KEEP_MEMORY();
		for (const num_t *item = list; item != list + ARRAY_SIZE; item++) sum += *item;
		KEEP(sum);
	}
	const span_t elapsed = stop(t);
	expect(sum, count / ARRAY_SIZE * series(ARRAY_SIZE), "array-for-of");
	return elapsed;
}

static span_t array_map(void) {
	const num_t *input = values;
	KEEP(input);
	const span_t t = start();
	num_t *mapped = (num_t *)allocate(ARRAY_SIZE * sizeof *mapped);
	for (int index = 0; index < ARRAY_SIZE; index++) mapped[index] = input[index] * 2 + index;
	KEEP(mapped);
	KEEP_MEMORY();
	const span_t elapsed = stop(t);
	for (int i = 0; i < ARRAY_SIZE; i++) expect(mapped[i], 3 * i, "array-map-inclusive");
	free(mapped);
	return elapsed;
}

static text_t *word, *left, *right, *room;

static text_t *text_from(const char *source) {
	KEEP(source);
	const int length = (int)strlen(source);
	text_t *text = new_text(length);
	memcpy(text->bytes, source, length);
	text->hash = 2166136261u;
	for (int i = 0; i < length; i++) text->hash = (text->hash ^ (uint8_t)source[i]) * 16777619u;
	return text;
}

// The contents start on a word boundary. Compare whole words, then the tail.
static inline __attribute__((always_inline)) int equals(const text_t *text, const char *literal, int length) {
	if (text->length != length) return 0;
	const char *at = (const char *)__builtin_assume_aligned(text->bytes, 4);
	int i = 0;
	for (; i + 4 <= length; i += 4) if (memcmp(at + i, literal + i, 4)) return 0;
	for (; i < length; i++) if (at[i] != literal[i]) return 0;
	return 1;
}
#define EQUALS(text, literal) equals(text, literal, sizeof(literal) - 1)

// SilicTS compares the contents on every iteration of the next two loops.
static span_t string_equals(int count) {
	const num_t n = count;
	const text_t *target = word;
	num_t sum = 0;
	const span_t t = start();
	for (num_t i = 0; i < n; i++) {
		KEEP(target);
		if (EQUALS(target, "gamma")) sum += i;
		KEEP(sum);
	}
	const span_t elapsed = stop(t);
	expect(sum, series(count), "string-equals");
	return elapsed;
}

static span_t string_switch(int count) {
	const num_t n = count;
	const text_t *target = word;
	num_t sum = 0;
	const span_t t = start();
	for (num_t i = 0; i < n; i++) {
		KEEP(target);
		if (EQUALS(target, "alpha")) sum += 1;
		else if (EQUALS(target, "beta")) sum += 2;
		else if (EQUALS(target, "delta")) sum += 3;
		else if (EQUALS(target, "epsilon")) sum += 4;
		else if (EQUALS(target, "zeta")) sum += 5;
		else if (EQUALS(target, "gamma")) sum += i;
		KEEP(sum);
	}
	const span_t elapsed = stop(t);
	expect(sum, series(count), "string-switch-6");
	return elapsed;
}

static text_t *concat(const text_t *a, const text_t *b) {
	text_t *joined = new_text(a->length + b->length);
	memcpy(joined->bytes, a->bytes, a->length);
	memcpy(joined->bytes + a->length, b->bytes, b->length);
	return joined;
}

VARIANT_LOOP(string_concat) {
	const num_t n = count;
	const text_t *a = left, *b = right;
	num_t sum = 0;
	const span_t t = start();
	text_t *joined = forced ? NULL : concat(a, b);
	for (num_t i = 0; i < n; i++) {
		if (forced) {
			FORCE(a);
			text_t *next = concat(a, b);
			free(joined);
			joined = next;
		}
		sum += i;
		KEEP(sum);
	}
	const span_t elapsed = stop(t);
	expect(sum, series(count), "string-concat");
	require(EQUALS(joined, "helloworld"), "string-concat");
	free(joined);
	return elapsed;
}
VARIANTS(string_concat)

#define ROOM_SLOTS 16
static struct { const text_t *key; num_t value; } rooms[ROOM_SLOTS];

static num_t *room_value(const text_t *key) {
	for (uint32_t slot = key->hash;; slot++) {
		slot &= ROOM_SLOTS - 1;
		const text_t *found = rooms[slot].key;
		if (!found) return NULL;
		if (found == key || (found->hash == key->hash && found->length == key->length &&
			!memcmp(found->bytes, key->bytes, key->length))) return &rooms[slot].value;
	}
}

VARIANT_LOOP(map_get) {
	const num_t n = count;
	const text_t *key = room;
	num_t sum = 0;
	const span_t t = start();
	const num_t *found = room_value(key);
	const num_t value = found ? *found : 0;
	for (num_t i = 0; i < n; i++) {
		if (forced) {
			FORCE(key);
			found = room_value(key);
			sum += found ? *found : 0;
		} else sum += value;
		KEEP(sum);
	}
	const span_t elapsed = stop(t);
	expect(sum, 2 * (int64_t)count, "map-get");
	return elapsed;
}
VARIANTS(map_get)

VARIANT_LOOP(class_allocation) {
	const num_t n = count;
	point_t local = {0, 0, 0}, *latest = NULL;
	num_t sum = 0;
	const span_t t = start();
	for (num_t i = 0; i < n; i++) {
		if (forced) {
			point_t *next = (point_t *)allocate(sizeof *next);
			next->x = i;
			next->y = 1;
			next->z = 2;
			KEEP_MEMORY();
			free(latest);
			latest = next;
		} else {
			// Only the final instance is observable.
			local.x = i;
			local.y = 1;
			local.z = 2;
		}
		sum += i;
		KEEP(sum);
	}
	const span_t elapsed = stop(t);
	const point_t *last = forced ? latest : &local;
	expect(sum, series(count), "class-allocation");
	expect(last->x + last->y + last->z, count + 2, "class-allocation");
	free(latest);
	return elapsed;
}
VARIANTS(class_allocation)

VARIANT_LOOP(json_parse) {
	const num_t n = count;
	const char *text = device_text;
	num_t sum = 0;
	const span_t t = start();
	object_t *latest = parse_object(text, sizeof device_text - 1);
	for (num_t i = 0; i < n; i++) {
		if (forced) {
			FORCE(text);
			object_t *next = parse_object(text, sizeof device_text - 1);
			free_object(latest);
			latest = next;
		}
		sum += i;
		KEEP(sum);
	}
	const span_t elapsed = stop(t);
	expect(sum, series(count), "json-parse");
	require(is_device(latest, 7, "lamp", 4, 1), "json-parse");
	free_object(latest);
	return elapsed;
}
VARIANTS(json_parse)

VARIANT_LOOP(json_typed) {
	const num_t n = count;
	const char *text = device_text;
	num_t sum = 0;
	const span_t t = start();
	device_t *latest = parse_device(text, sizeof device_text - 1);
	for (num_t i = 0; i < n; i++) {
		if (forced) {
			FORCE(text);
			device_t *next = parse_device(text, sizeof device_text - 1);
			free_device(latest);
			latest = next;
		}
		sum += i;
		KEEP(sum);
	}
	const span_t elapsed = stop(t);
	expect(sum, series(count), "json-typed");
	require(same_device(latest, 7, "lamp", 4, 1), "json-typed");
	free_device(latest);
	return elapsed;
}
VARIANTS(json_typed)

static void prepare_entry(void) {
	static const char *const names[] = {"hall", "office", "kitchen", "garage", "porch", "attic", "cellar", "garden"};
	word = text_from("gamma");
	left = text_from("hello");
	right = text_from("world");
	room = text_from("kitchen");
	for (int i = 0; i < 8; i++) {
		const text_t *key = text_from(names[i]);
		uint32_t slot = key->hash & (ROOM_SLOTS - 1);
		while (rooms[slot].key) slot = (slot + 1) & (ROOM_SLOTS - 1);
		rooms[slot].key = key;
		rooms[slot].value = i;
	}
}

// SilicTS extended microbenchmarks, shared part of extended.c and extended.cpp.
// Project license not selected. The case names, operation counts and result
// checks are those of ../extended.ts. suites.md lists the differences.
//
// The entry supplies map_t, set_t, entry_t (key, value) and item_t (key):
//   map_open, map_close, map_put, map_find (NULL when missing), map_size,
//   map_entries (dense, in insertion order), and the same names with set_.
#define POINTS 256
#define PARSES 64
#define VALUES 128

static void report_size(int round, const char *name, int size, const char *unit, span_t elapsed, int operations) {
	char label[32];
	snprintf(label, sizeof label, "%s-%d%s", name, size, unit);
	report(round, label, elapsed, operations);
}

// One lazy step of map.keys(). The position survives between calls.
typedef struct { const map_t *map; int at; } keys_t;

static inline const num_t *next_key(keys_t *keys) {
	KEEP_MEMORY();
	return keys->at < map_size(keys->map) ? &map_entries(keys->map)[keys->at++].key : NULL;
}

static void iterate(int round, const map_t *map, const set_t *set, int size) {
	const num_t n = size;
	const int passes = 512 / size, expected = size * (size - 1) / 2;
	num_t total = 0;
	span_t t = start();
	for (num_t p = 0; p < passes; p++) {
		KEEP_MEMORY();
		const entry_t *entry = map_entries(map), *end = entry + map_size(map);
		for (; entry != end; entry++) total += entry->key + entry->value;
		KEEP(total);
	}
	t = stop(t);
	expect(total, passes * size * size, "map-for-of");
	report_size(round, "map-for-of", size, "", t, size * passes);

	total = 0;
	t = start();
	for (num_t p = 0; p < passes; p++) {
		KEEP_MEMORY();
		const item_t *item = set_entries(set), *end = item + set_size(set);
		for (; item != end; item++) total += item->key;
		KEEP(total);
	}
	t = stop(t);
	expect(total, passes * expected, "set-for-of");
	report_size(round, "set-for-of", size, "", t, size * passes);

	keys_t keys = {map, 0};
	total = 0;
	t = start();
	for (num_t i = 0; i < n; i++) {
		const num_t *key = next_key(&keys);
		total += key ? *key : 0;
	}
	KEEP(total);
	t = stop(t);
	expect(total, expected, "map-keys-next");
	require(!next_key(&keys), "map-keys-next");
	report_size(round, "map-keys-next", size, "", t, size);
}

static void collections(int round, int size) {
	const num_t n = size;
	const int passes = 512 / size, expected = size * (size - 1) / 2;
	map_t map;
	set_t set;
	map_open(&map);
	set_open(&set);

	// Include table growth and initial index construction.
	span_t t = start();
	for (num_t i = 0; i < n; i++) map_put(&map, i, i + 1);
	KEEP_MEMORY();
	t = stop(t);
	require(map_size(&map) == size, "map-set");
	report_size(round, "map-set", size, "", t, size);

	t = start();
	for (num_t i = 0; i < n; i++) set_put(&set, i);
	KEEP_MEMORY();
	t = stop(t);
	require(set_size(&set) == size, "set-add");
	report_size(round, "set-add", size, "", t, size);

	num_t total = 0;
	t = start();
	for (num_t p = 0; p < passes; p++) {
		KEEP_MEMORY();
		for (num_t i = 0; i < n; i++) {
			const entry_t *found = map_find(&map, i);
			total += found ? found->value : 0;
		}
		KEEP(total);
	}
	t = stop(t);
	expect(total, passes * (expected + size), "map-get");
	report_size(round, "map-get", size, "", t, size * passes);

	// Alternate a full pass of hits with a full pass of misses.
	total = 0;
	t = start();
	for (num_t p = 0; p < passes; p++) {
		KEEP_MEMORY();
		for (num_t i = 0; i < n * 2; i++) if (map_find(&map, i)) total++;
		KEEP(total);
	}
	t = stop(t);
	expect(total, size * passes, "map-has");
	report_size(round, "map-has", size, "", t, size * 2 * passes);

	total = 0;
	t = start();
	for (num_t p = 0; p < passes; p++) {
		KEEP_MEMORY();
		for (num_t i = 0; i < n * 2; i++) if (set_find(&set, i)) total++;
		KEEP(total);
	}
	t = stop(t);
	expect(total, size * passes, "set-has");
	report_size(round, "set-has", size, "", t, size * 2 * passes);

	iterate(round, &map, &set, size);
	map_close(&map);
	set_close(&set);
}

typedef struct { num_t x, y, z; } point_t;

// SilicTS replaces the sums of class-local-read and generator-for-of by
// constants, and its loops only count. Their plain rows do the same. The
// "+forced" rows add every value.
static inline __attribute__((always_inline)) void local_points(int round, const char *name, const int forced) {
	const int expected = POINTS * (POINTS - 1) / 2 + 3 * POINTS;
	num_t total = forced ? 0 : expected;
	span_t t = start();
	for (num_t i = 0; i < POINTS; i++) {
		if (forced) {
			const point_t point = {i, 1, 2};
			total += point.x + point.y + point.z;
			KEEP(total);
		} else KEEP_TURN();
	}
	KEEP(total);
	t = stop(t);
	expect(total, expected, name);
	report(round, name, t, POINTS);
}

// The compiled SilicTS loop steps four values at a time.
static void counted_sequence(int round) {
	num_t sum = VALUES * (VALUES - 1) / 2;
	span_t t = start();
	for (num_t i = 0; i < VALUES; i += 4) KEEP_TURN();
	KEEP(sum);
	t = stop(t);
	expect(sum, VALUES * (VALUES - 1) / 2, "generator-for-of");
	report(round, "generator-for-of", t, VALUES);
}

static void retained_points(int round);
static void parse_devices(int round, int length);
static void generated(int round);

static const char *suite(void) { return "extended"; }

static void prepare(void) {}

static void run_round(int round) {
	const int64_t started = micros();
	collections(round, 8);
	collections(round, 64);
	collections(round, 256);
	local_points(round, "class-local-read", 0);
	retained_points(round);
	parse_devices(round, 4);
	parse_devices(round, 100);
	parse_devices(round, 996);
	counted_sequence(round);
	report(round, "async-for-await", for_await(16, 120, "async-for-await"), 16);
	const int64_t elapsed = micros() - started;

	local_points(round, "class-local-read+forced", 1);
	generated(round);
	printf("BENCH %d round-ms %.9f\n", round, elapsed / 1000.0);
}

// SilicTS adaptive microbenchmarks, shared part of main.c and main.cpp.
// Project license not selected. The case names, operation counts and printed
// values are those of ../main.ts. suites.md lists the differences.
#ifndef TARGET_MICROS
#define TARGET_MICROS 50000
#endif
#define MAX_OPERATIONS 1048576
#define ARRAY_SIZE 256
#define SCAN_BYTES 192
#define PCM_BYTES 1024
#define LEVEL_SAMPLES 16

// A case that is invariant in the source has two rows. The compiled SilicTS
// loop moves that work out, so the plain row does the same. The "+forced" row
// repeats the operation on every iteration. A constant selects one of them.
#define VARIANTS(name) \
	static span_t name(int count) { return name##_loop(count, 0); } \
	static span_t name##_forced(int count) { return name##_loop(count, 1); }
#define VARIANT_LOOP(name) static inline __attribute__((always_inline)) span_t name##_loop(int count, const int forced)
#define FORCE(pointer) do { if (forced) { KEEP(pointer); KEEP_MEMORY(); } } while (0)

typedef struct { num_t x, y, z; } point_t;

static num_t values[ARRAY_SIZE], scratch[ARRAY_SIZE];
static point_t point = {1, 2, 3};
static num_t holder_count = 3;
static uint8_t bytes[ARRAY_SIZE];
static const char device_text[] = "{\"id\":7,\"name\":\"lamp\",\"on\":true}";

// Sum of 0 to count - 1.
static int64_t series(int count) {
	return (int64_t)count * (count - 1) / 2;
}

VARIANT_LOOP(empty_loop) {
	const num_t n = count;
	num_t sum = 0;
	const span_t t = start();
	for (num_t i = 0; i < n; i++) {
		sum += i;
		KEEP(sum);
		if (forced) KEEP_MEMORY();
	}
	const span_t elapsed = stop(t);
	expect(sum, series(count), "empty-loop");
	return elapsed;
}
VARIANTS(empty_loop)

static num_t twice(num_t value) {
	return value * 2;
}

static span_t direct_call(int count) {
	const num_t n = count;
	num_t sum = 0;
	const span_t t = start();
	for (num_t i = 0; i < n; i++) {
		sum += twice(i);
		KEEP(sum);
	}
	const span_t elapsed = stop(t);
	expect(sum, 2 * series(count), "direct-call");
	return elapsed;
}

VARIANT_LOOP(class_field_read) {
	const num_t n = count;
	const point_t *target = &point;
	KEEP(target);
	num_t sum = 0;
	const span_t t = start();
	for (num_t i = 0; i < n; i++) {
		FORCE(target);
		sum += target->x;
		KEEP(sum);
	}
	const span_t elapsed = stop(t);
	expect(sum, count, "class-field-read");
	return elapsed;
}
VARIANTS(class_field_read)

static span_t class_field_write(int count) {
	const num_t n = count;
	point_t *target = &point;
	KEEP(target);
	num_t sum = 0;
	const span_t t = start();
	for (num_t i = 0; i < n; i++) {
		target->y = i;
		KEEP_STORED(target->y);
		sum += i;
		KEEP(sum);
	}
	const span_t elapsed = stop(t);
	expect(sum, series(count), "class-field-write");
	expect(target->y, count - 1, "class-field-write");
	return elapsed;
}

VARIANT_LOOP(object_field_read) {
	const num_t n = count;
	const num_t *target = &holder_count;
	KEEP(target);
	num_t sum = 0;
	const span_t t = start();
	for (num_t i = 0; i < n; i++) {
		if (forced) {
			FORCE(target);
			sum += *target;
			KEEP(sum);
		} else KEEP_TURN();
	}
	// SilicTS multiplies the field by the count. Its loop has no addition left.
	if (!forced) sum = *target * n;
	KEEP(sum);
	const span_t elapsed = stop(t);
	expect(sum, 3 * (int64_t)count, "object-field-read");
	return elapsed;
}
VARIANTS(object_field_read)

// The array contents are opaque, so one barrier per pass keeps every load.
// The inner loop stays free for the compiler's zero-overhead loop.
static span_t array_index_read(int count) {
	const num_t passes = count / ARRAY_SIZE;
	const num_t *list = values;
	KEEP(list);
	num_t sum = 0;
	const span_t t = start();
	for (num_t pass = 0; pass < passes; pass++) {
		KEEP_MEMORY();
		for (num_t i = 0; i < ARRAY_SIZE; i++) sum += list[(int)i];
		KEEP(sum);
	}
	const span_t elapsed = stop(t);
	expect(sum, count / ARRAY_SIZE * series(ARRAY_SIZE), "array-index-read");
	return elapsed;
}

static span_t array_index_write(int count) {
	const num_t passes = count / ARRAY_SIZE;
	num_t *list = scratch;
	KEEP(list);
	num_t sum = 0;
	const span_t t = start();
	for (num_t pass = 0; pass < passes; pass++) {
		for (num_t i = 0; i < ARRAY_SIZE; i++) {
			list[(int)i] = pass;
			sum += i;
			KEEP(sum);
		}
		KEEP_MEMORY();
	}
	const span_t elapsed = stop(t);
	expect(sum, count / ARRAY_SIZE * series(ARRAY_SIZE), "array-index-write");
	for (int i = 0; i < ARRAY_SIZE; i++) expect(list[i], count / ARRAY_SIZE - 1, "array-index-write");
	return elapsed;
}

static span_t read_clock(int count) {
	const num_t n = count;
	num_t sum = 0;
#ifdef DOUBLE_NUMBERS
	double last = 0;
#else
	int64_t last = 0;
#endif
	const span_t t = start();
	for (num_t i = 0; i < n; i++) {
		last = micros();
		sum += i;
		KEEP(sum);
	}
	KEEP(last);
	const span_t elapsed = stop(t);
	expect(sum, series(count), "clock-read");
	require(last >= t.us && last <= t.us + elapsed.us, "clock-read");
	return elapsed;
}

static span_t buffer_index_read(int count) {
	const num_t passes = count / ARRAY_SIZE;
	const uint8_t *data = bytes;
	KEEP(data);
	num_t sum = 0;
	const span_t t = start();
	for (num_t pass = 0; pass < passes; pass++) {
		KEEP_MEMORY();
		for (num_t i = 0; i < ARRAY_SIZE; i++) sum += data[(int)i];
		KEEP(sum);
	}
	const span_t elapsed = stop(t);
	expect(sum, count / ARRAY_SIZE * series(ARRAY_SIZE), "buffer-index-read");
	return elapsed;
}

static inline int read_int16(const uint8_t *data, int offset) {
	return (int16_t)(data[offset] | data[offset + 1] << 8);
}

static inline void write_int16(uint8_t *data, int value, int offset) {
	data[offset] = (uint8_t)value;
	data[offset + 1] = (uint8_t)(value >> 8);
}

// SilicTS reads both bytes on every iteration here.
static span_t buffer_read_int16(int count) {
	const num_t n = count;
	const uint8_t *data = bytes;
	num_t sum = 0;
	const span_t t = start();
	for (num_t i = 0; i < n; i++) {
		KEEP(data);
		sum += read_int16(data, 4);
		KEEP(sum);
	}
	const span_t elapsed = stop(t);
	expect(sum, 1284 * (int64_t)count, "buffer-readInt16LE");
	return elapsed;
}

static uint8_t *samples(void) {
	uint8_t *data = (uint8_t *)allocate(PCM_BYTES + 64);
	for (int index = 0; index < PCM_BYTES + 64; index += 2)
		write_int16(data, ((index * 977) & 0x7fff) - 16384, index);
	KEEP(data);
	return data;
}

static span_t byte_scan(int count) {
	uint8_t *data = (uint8_t *)allocate(SCAN_BYTES);
	memset(data, 32, SCAN_BYTES);
	KEEP(data);
	const num_t n = SCAN_BYTES;
	num_t scanned = 0, pass = 0;
	const span_t t = start();
	while (scanned < count) {
		num_t run = 64 + (((int)pass * 37) & 63);
		if (run > count - scanned) run = count - scanned;
		data[(int)run] = 46;
		num_t i = 0;
		while (i < n && data[(int)i] == 32) i++;
		data[(int)run] = 32;
		KEEP_MEMORY();
		scanned += i;
		pass++;
	}
	const span_t elapsed = stop(t);
	expect(scanned, count, "byte-scan");
	free(data);
	return elapsed;
}

// The start offset and step repeat after sixteen passes.
static int64_t stepped_sum(int passes) {
	int64_t period = 0, partial = 0;
	for (int pass = 0; pass < 16; pass++) {
		const int step = 1 + ((pass * 2) & 6), first = (pass & 15) * 2;
		int64_t sum = 0;
		for (int i = 0; i < 64; i++) sum += (((first + i * step * 2) * 977) & 0x7fff) - 16384;
		period += sum;
		if (pass < passes % 16) partial += sum;
	}
	return passes / 16 * period + partial;
}

static span_t stepped_int16_sum(int count) {
	uint8_t *data = samples();
	const num_t passes = count / 64;
	num_t sum = 0;
	const span_t t = start();
	for (num_t pass = 0; pass < passes; pass++) {
		const num_t step = 1 + (((int)pass * 2) & 6);
		const num_t first = ((int)pass & 15) * 2;
		const num_t end = 64 * step;
		KEEP_MEMORY();
		for (num_t i = 0; i < end; i += step) sum += read_int16(data, (int)(first + i * 2));
		KEEP(sum);
	}
	const span_t elapsed = stop(t);
	expect(sum, stepped_sum(count / 64), "stepped-int16-sum");
	free(data);
	return elapsed;
}

static real_t level(const uint8_t *data, int first, int length) {
	const int size = length / 2;
	if (size < 1) return 0;
	const num_t step = size > LEVEL_SAMPLES ? (size / LEVEL_SAMPLES) | 1 : 1;
	num_t sum = 0, count = 0;
	for (num_t index = 0; index < size; index += step) {
		sum += read_int16(data, (int)(first + index * 2));
		count++;
	}
	const real_t mean = (real_t)sum / (real_t)count;
	real_t deviation = 0;
	for (num_t index = 0; index < size; index += step) {
		const real_t value = read_int16(data, (int)(first + index * 2)) - mean;
		deviation += value < 0 ? -value : value;
	}
	return deviation / (real_t)count;
}

// The sum of the first 64 calls in exact fractions. The benchmark floor test
// computes it again in JavaScript. Binary32 rounding stays well below 1.
#define LEVEL_CALLS 64
#ifndef LEVEL_SUM
#define LEVEL_SUM 545200.9939176037
#endif

static real_t level_total(uint8_t *data, int count) {
	real_t total = 0;
	for (num_t i = 0; i < count; i++) {
		const int first = ((int)i & 15) * 2;
		write_int16(data, (int)(((uint32_t)i * 40503u) & 0xffff) - 32768, first);
		KEEP_MEMORY();
		total += level(data, first, PCM_BYTES - ((int)i & 31) * 2);
	}
	return total;
}

static span_t pcm_level(int count) {
	uint8_t *data = samples();
	const span_t t = start();
	real_t total = level_total(data, count);
	KEEP(total);
	const span_t elapsed = stop(t);
	// Every deviation is below the 16-bit range and none of the windows is flat.
	require(total > count && total < 32768.0 * count, "pcm-level");
	free(data);
	return elapsed;
}

static span_t closure_call(int count);
static span_t method_call(int count);
static span_t array_push_pop(int count);
static span_t array_for_of(int count);
static span_t array_map(void);
static span_t string_equals(int count);
static span_t string_switch(int count);
static span_t string_concat(int count);
static span_t string_concat_forced(int count);
static span_t map_get(int count);
static span_t map_get_forced(int count);
static span_t class_allocation(int count);
static span_t class_allocation_forced(int count);
static span_t json_parse(int count);
static span_t json_parse_forced(int count);
static span_t json_typed(int count);
static span_t json_typed_forced(int count);
static void prepare_entry(void);

static const char *suite(void) { return "main"; }

static void prepare(void) {
	for (int i = 0; i < ARRAY_SIZE; i++) {
		values[i] = i;
		bytes[i] = (uint8_t)i;
	}
	prepare_entry();
	uint8_t *data = samples();
	const double error = level_total(data, LEVEL_CALLS) - LEVEL_SUM;
	require(error > -1 && error < 1, "pcm-level");
	free(data);
}

typedef struct { double us, clocks; } cost_t;

static cost_t per_operation(span_t elapsed, int count) {
	cost_t cost = {(double)elapsed.us / count, (double)elapsed.cycles / count};
	return cost;
}

// The same growth rule as measure() in the source.
static cost_t measure(span_t (*run)(int), int first) {
	int count = first;
	for (;;) {
		const span_t elapsed = run(count);
		if (elapsed.us >= TARGET_MICROS || count >= MAX_OPERATIONS) return per_operation(elapsed, count);
		int64_t grow = 100;
		if (elapsed.us > 0) grow = (TARGET_MICROS * INT64_C(6) / 5 + elapsed.us - 1) / elapsed.us;
		if (grow > 100) grow = 100;
		if (grow < 2) grow = 2;
		count = count * grow > MAX_OPERATIONS ? MAX_OPERATIONS : (int)(count * grow);
	}
}

static void inclusive(int round, const char *name, cost_t cost) {
	sample(round, name, cost.us, cost.clocks);
}

static void above(int round, const char *name, cost_t cost, cost_t loop) {
	sample(round, name, cost.us - loop.us, cost.clocks - loop.clocks);
}

static void run_round(int round) {
	const int64_t started = micros();
	const cost_t loop = measure(empty_loop, 16);
	inclusive(round, "empty-loop", loop);
	above(round, "direct-call", measure(direct_call, 16), loop);
	above(round, "closure-call", measure(closure_call, 16), loop);
	above(round, "method-call", measure(method_call, 16), loop);
	above(round, "class-field-read", measure(class_field_read, 16), loop);
	above(round, "class-field-write", measure(class_field_write, 16), loop);
	above(round, "object-field-read", measure(object_field_read, 16), loop);
	above(round, "array-index-read", measure(array_index_read, ARRAY_SIZE), loop);
	above(round, "array-index-write", measure(array_index_write, ARRAY_SIZE), loop);
	above(round, "array-push-pop", measure(array_push_pop, 16), loop);
	above(round, "array-for-of", measure(array_for_of, ARRAY_SIZE), loop);
	above(round, "string-equals", measure(string_equals, 16), loop);
	above(round, "string-switch-6", measure(string_switch, 16), loop);
	above(round, "string-concat", measure(string_concat, 16), loop);
	above(round, "map-get", measure(map_get, 16), loop);
	above(round, "buffer-index-read", measure(buffer_index_read, ARRAY_SIZE), loop);
	above(round, "buffer-readInt16LE", measure(buffer_read_int16, 16), loop);
	above(round, "class-allocation", measure(class_allocation, 16), loop);
	above(round, "json-parse", measure(json_parse, 16), loop);
	above(round, "json-typed", measure(json_typed, 16), loop);
	inclusive(round, "array-map-inclusive", per_operation(array_map(), ARRAY_SIZE));
	above(round, "clock-read", measure(read_clock, 16), loop);
	inclusive(round, "byte-scan", measure(byte_scan, ARRAY_SIZE));
	inclusive(round, "stepped-int16-sum", measure(stepped_int16_sum, ARRAY_SIZE));
	inclusive(round, "pcm-level", measure(pcm_level, 16));
	const int64_t elapsed = micros() - started;

	const cost_t forced = measure(empty_loop_forced, 16);
	inclusive(round, "empty-loop+forced", forced);
	above(round, "class-field-read+forced", measure(class_field_read_forced, 16), forced);
	above(round, "object-field-read+forced", measure(object_field_read_forced, 16), forced);
	above(round, "string-concat+forced", measure(string_concat_forced, 16), forced);
	above(round, "map-get+forced", measure(map_get_forced, 16), forced);
	above(round, "class-allocation+forced", measure(class_allocation_forced, 16), forced);
	above(round, "json-parse+forced", measure(json_parse_forced, 16), forced);
	above(round, "json-typed+forced", measure(json_typed_forced, 16), forced);
	printf("BENCH %d round-ms %.9f\n", round, elapsed / 1000.0);
}

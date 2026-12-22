// SilicTS adaptive microbenchmarks, C++17 reference. Project license not selected.
#include "floor.h"
#include "main.inc"
#include "json.inc"
#include "device.hpp"
#include <unordered_map>

static span_t closure_call(int count) {
	const num_t n = count;
	num_t captured = 0;
	const auto add = [&captured](num_t value) { captured += value; };
	const span_t t = start();
	for (num_t i = 0; i < n; i++) {
		add(i);
		KEEP(captured);
	}
	const span_t elapsed = stop(t);
	expect(captured, series(count), "closure-call");
	return elapsed;
}

struct Scaler {
	num_t twice(num_t value) const { return value * 2; }
};
static Scaler scaler;

static span_t method_call(int count) {
	const num_t n = count;
	const Scaler &target = scaler;
	num_t sum = 0;
	const span_t t = start();
	for (num_t i = 0; i < n; i++) {
		sum += target.twice(i);
		KEEP(sum);
	}
	const span_t elapsed = stop(t);
	expect(sum, 2 * series(count), "method-call");
	return elapsed;
}

static std::vector<num_t> stack;

static span_t array_push_pop(int count) {
	const num_t n = count;
	std::vector<num_t> *list = &stack;
	KEEP(list);
	num_t sum = 0;
	const span_t t = start();
	for (num_t i = 0; i < n; i++) {
		list->push_back(i);
		KEEP_MEMORY();
		if (!list->empty()) {
			sum += list->back();
			list->pop_back();
		}
		KEEP(sum);
	}
	const span_t elapsed = stop(t);
	require(list->empty(), "array-push-pop");
	expect(sum, series(count), "array-push-pop");
	return elapsed;
}

static std::vector<num_t> numbers;

static span_t array_for_of(int count) {
	const num_t passes = count / ARRAY_SIZE;
	const std::vector<num_t> *list = &numbers;
	KEEP(list);
	num_t sum = 0;
	const span_t t = start();
	for (num_t pass = 0; pass < passes; pass++) {
		KEEP_MEMORY();
		for (const num_t value : *list) sum += value;
		KEEP(sum);
	}
	const span_t elapsed = stop(t);
	expect(sum, count / ARRAY_SIZE * series(ARRAY_SIZE), "array-for-of");
	return elapsed;
}

static span_t array_map(void) {
	const std::vector<num_t> *input = &numbers;
	KEEP(input);
	const span_t t = start();
	std::vector<num_t> mapped;
	mapped.reserve(input->size());
	int index = 0;
	for (const num_t sample : *input) mapped.push_back(sample * 2 + index++);
	num_t *data = mapped.data();
	KEEP(data);
	KEEP_MEMORY();
	const span_t elapsed = stop(t);
	require(mapped.size() == ARRAY_SIZE, "array-map-inclusive");
	for (int i = 0; i < ARRAY_SIZE; i++) expect(data[i], 3 * i, "array-map-inclusive");
	return elapsed;
}

static std::string word, left, right, room;

// SilicTS compares the contents on every iteration of the next two loops.
static span_t string_equals(int count) {
	const num_t n = count;
	const std::string *target = &word;
	num_t sum = 0;
	const span_t t = start();
	for (num_t i = 0; i < n; i++) {
		KEEP(target);
		if (*target == "gamma") sum += i;
		KEEP(sum);
	}
	const span_t elapsed = stop(t);
	expect(sum, series(count), "string-equals");
	return elapsed;
}

static span_t string_switch(int count) {
	const num_t n = count;
	const std::string *target = &word;
	num_t sum = 0;
	const span_t t = start();
	for (num_t i = 0; i < n; i++) {
		KEEP(target);
		if (*target == "alpha") sum += 1;
		else if (*target == "beta") sum += 2;
		else if (*target == "delta") sum += 3;
		else if (*target == "epsilon") sum += 4;
		else if (*target == "zeta") sum += 5;
		else if (*target == "gamma") sum += i;
		KEEP(sum);
	}
	const span_t elapsed = stop(t);
	expect(sum, series(count), "string-switch-6");
	return elapsed;
}

VARIANT_LOOP(string_concat) {
	const num_t n = count;
	const std::string *a = &left, *b = &right;
	KEEP(a);
	KEEP(b);
	num_t sum = 0;
	const span_t t = start();
	std::string joined = *a + *b;
	for (num_t i = 0; i < n; i++) {
		if (forced) {
			FORCE(a);
			joined = *a + *b;
		}
		sum += i;
		KEEP(sum);
	}
	const span_t elapsed = stop(t);
	expect(sum, series(count), "string-concat");
	require(joined == "helloworld", "string-concat");
	return elapsed;
}
VARIANTS(string_concat)

static std::unordered_map<std::string, num_t> rooms;

VARIANT_LOOP(map_get) {
	const num_t n = count;
	const std::string *key = &room;
	KEEP(key);
	const auto lookup = [&key]() -> num_t {
		const auto found = rooms.find(*key);
		return found == rooms.end() ? 0 : found->second;
	};
	num_t sum = 0;
	const span_t t = start();
	const num_t value = lookup();
	for (num_t i = 0; i < n; i++) {
		if (forced) {
			FORCE(key);
			sum += lookup();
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
	point_t local = {0, 0, 0};
	std::unique_ptr<point_t> latest;
	num_t sum = 0;
	const span_t t = start();
	for (num_t i = 0; i < n; i++) {
		if (forced) {
			latest = std::unique_ptr<point_t>(new point_t{i, 1, 2});
			KEEP_MEMORY();
		} else local = {i, 1, 2};
		sum += i;
		KEEP(sum);
	}
	const span_t elapsed = stop(t);
	const point_t &last = forced ? *latest : local;
	expect(sum, series(count), "class-allocation");
	expect(last.x + last.y + last.z, count + 2, "class-allocation");
	return elapsed;
}
VARIANTS(class_allocation)

VARIANT_LOOP(json_parse) {
	const num_t n = count;
	const char *text = device_text;
	num_t sum = 0;
	const span_t t = start();
	auto latest = parse_object(text, sizeof device_text - 1);
	for (num_t i = 0; i < n; i++) {
		if (forced) {
			FORCE(text);
			latest = parse_object(text, sizeof device_text - 1);
		}
		sum += i;
		KEEP(sum);
	}
	const span_t elapsed = stop(t);
	expect(sum, series(count), "json-parse");
	require(is_device(*latest, 7, "lamp", true), "json-parse");
	return elapsed;
}
VARIANTS(json_parse)

VARIANT_LOOP(json_typed) {
	const num_t n = count;
	const char *text = device_text;
	num_t sum = 0;
	const span_t t = start();
	auto latest = parse_device(text, sizeof device_text - 1);
	for (num_t i = 0; i < n; i++) {
		if (forced) {
			FORCE(text);
			latest = parse_device(text, sizeof device_text - 1);
		}
		sum += i;
		KEEP(sum);
	}
	const span_t elapsed = stop(t);
	expect(sum, series(count), "json-typed");
	require(same_device(*latest, 7, "lamp", true), "json-typed");
	return elapsed;
}
VARIANTS(json_typed)

static void prepare_entry(void) {
	numbers.assign(values, values + ARRAY_SIZE);
	word = "gamma";
	left = "hello";
	right = "world";
	room = "kitchen";
	num_t index = 0;
	for (const char *name : {"hall", "office", "kitchen", "garage", "porch", "attic", "cellar", "garden"})
		rooms.emplace(name, index++);
}

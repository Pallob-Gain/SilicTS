// SilicTS extended microbenchmarks, C++20 reference. Project license not selected.
#include "floor.h"
#include "json.inc"
#include "device.hpp"
#include "turns.hpp"
#include <unordered_map>

struct entry_t { num_t key, value; };
struct item_t { num_t key; };

// Insertion-ordered tables: a standard hash index over a dense vector.
template <class Element> struct Ordered {
	std::unordered_map<num_t, int> index;
	std::vector<Element> entries;
};
using map_t = Ordered<entry_t>;
using set_t = Ordered<item_t>;

template <class Element> static inline const Element *find_in(const Ordered<Element> *table, num_t key) {
	const auto found = table->index.find(key);
	return found == table->index.end() ? nullptr : &table->entries[found->second];
}

static void map_open(map_t *) {}
static void set_open(set_t *) {}
static void map_close(map_t *) {}
static void set_close(set_t *) {}
static int map_size(const map_t *map) { return int(map->entries.size()); }
static int set_size(const set_t *set) { return int(set->entries.size()); }
static const entry_t *map_entries(const map_t *map) { return map->entries.data(); }
static const item_t *set_entries(const set_t *set) { return set->entries.data(); }
static inline const entry_t *map_find(const map_t *map, num_t key) { return find_in(map, key); }
static inline const item_t *set_find(const set_t *set, num_t key) { return find_in(set, key); }

static void map_put(map_t *map, num_t key, num_t value) {
	const auto [at, inserted] = map->index.try_emplace(key, map_size(map));
	if (inserted) map->entries.push_back({key, value});
	else map->entries[at->second].value = value;
}

static void set_put(set_t *set, num_t key) {
	if (set->index.try_emplace(key, set_size(set)).second) set->entries.push_back({key});
}

#include "extended.inc"

static void retained_points(int round) {
	std::vector<std::unique_ptr<point_t>> retained(POINTS);
	auto *slots = retained.data();
	KEEP(slots);
	span_t t = start();
	for (num_t i = 0; i < POINTS; i++) slots[int(i)] = std::unique_ptr<point_t>(new point_t{i, 1, 2});
	KEEP_MEMORY();
	t = stop(t);
	num_t total = 0;
	for (const auto &point : retained) total += point->x + point->y + point->z;
	expect(total, POINTS * (POINTS - 1) / 2 + 3 * POINTS, "class-escaping-store");
	require(retained[0] != retained[1], "class-escaping-store");
	report(round, "class-escaping-store", t, POINTS);
}

static void parse_devices(int round, int length) {
	const std::string value(length, 'a');
	const std::string json = "{\"id\":7,\"name\":\"" + value + "\",\"on\":true}";
	const char *text = json.c_str();
	const int size = int(json.size());
	std::unique_ptr<Object> raw;
	span_t t = start();
	for (num_t i = 0; i < PARSES; i++) {
		KEEP(text);
		KEEP_MEMORY();
		raw = parse_object(text, size);
	}
	t = stop(t);
	require(is_device(*raw, 7, value, true), "json-parse");
	report_size(round, "json-parse", size, "B", t, PARSES);
	raw.reset();

	auto device = parse_device(text, size);
	t = start();
	for (num_t i = 0; i < PARSES; i++) {
		KEEP(text);
		KEEP_MEMORY();
		device = parse_device(text, size);
	}
	t = stop(t);
	require(same_device(*device, 7, value, true), "json-typed");
	report_size(round, "json-typed", size, "B", t, PARSES);
}

class Sequence {
public:
	struct promise_type {
		num_t value;
		Sequence get_return_object() { return Sequence(std::coroutine_handle<promise_type>::from_promise(*this)); }
		std::suspend_always initial_suspend() noexcept { return {}; }
		std::suspend_always final_suspend() noexcept { return {}; }
		std::suspend_always yield_value(num_t next) { value = next; return {}; }
		void return_void() {}
		void unhandled_exception() { abort(); }
	};
	struct iterator {
		std::coroutine_handle<promise_type> handle;
		num_t operator*() const { return handle.promise().value; }
		void operator++() { handle.resume(); }
		bool operator!=(std::default_sentinel_t) const { return !handle.done(); }
	};
	Sequence(const Sequence &) = delete;
	~Sequence() { handle.destroy(); }
	iterator begin() { handle.resume(); return {handle}; }
	std::default_sentinel_t end() { return {}; }

private:
	explicit Sequence(std::coroutine_handle<promise_type> owned) : handle(owned) {}
	std::coroutine_handle<promise_type> handle;
};

static Sequence sequence(num_t limit) {
	for (num_t i = 0; i < limit; i++) co_yield i;
}

static void generated(int round) {
	num_t sum = 0;
	span_t t = start();
	for (const num_t value : sequence(VALUES)) sum += value;
	KEEP(sum);
	t = stop(t);
	expect(sum, VALUES * (VALUES - 1) / 2, "generator-for-of+forced");
	report(round, "generator-for-of+forced", t, VALUES);
}

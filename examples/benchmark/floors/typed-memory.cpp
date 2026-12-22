// SilicTS packed bytes and changing keys, C++17. Project license not selected.
#include "floor.h"
#include "typed-memory.inc"
#include <memory>
#include <string>
#include <unordered_map>
#include <vector>

// Insertion-ordered tables: a standard hash index over a dense vector.
template <class Key> struct Ordered {
	std::unordered_map<Key, int> index;
	std::vector<std::pair<Key, num_t>> entries;

	const num_t *find(const Key &key) const {
		const auto found = index.find(key);
		return found == index.end() ? nullptr : &entries[found->second].second;
	}
	void put(const Key &key, num_t value) {
		const auto [at, inserted] = index.try_emplace(key, int(entries.size()));
		if (inserted) entries.emplace_back(key, value);
		else entries[at->second].second = value;
	}
};

static void integer_keys(int round) {
	Ordered<num_t> counts;
	span_t t = start();
	for (num_t i = 0; i < UPDATES; i++) {
		const num_t key = ((int(i) * 37 + round * 11) & 127) + round * 128;
		const num_t *found = counts.find(key);
		const num_t value = found ? *found : 0;
		KEEP_MEMORY();
		counts.put(key, value + i);
	}
	t = stop(t);
	int check = int(counts.entries.size());
	for (const auto &[key, value] : counts.entries) check += (int(key) & 7) * int(value);
	report_check(round, "map-int-update", t, UPDATES, check);

	Ordered<num_t> seen;
	num_t hits = 0;
	t = start();
	for (num_t i = 0; i < UPDATES; i++) {
		const num_t key = ((int(i) * 53 + round * 7) & 127) + round * 128;
		const bool found = seen.find(key);
		KEEP_MEMORY();
		if (found) hits += i;
		else seen.put(key, 0);
	}
	t = stop(t);
	report_check(round, "set-int-update", t, UPDATES, int(hits) + int(seen.entries.size()));
}

static void string_keys(int round) {
	std::vector<std::string> keys;
	for (int i = 0; i < KEYS; i++) keys.push_back("sensor/" + std::to_string(round * 64 + i));
	Ordered<std::string> counts;
	span_t t = start();
	for (num_t i = 0; i < UPDATES; i++) {
		const std::string &key = keys[(int(i) * 37 + round * 11) & 63];
		const num_t *found = counts.find(key);
		const num_t value = found ? *found : 0;
		KEEP_MEMORY();
		counts.put(key, value + i);
	}
	t = stop(t);
	int check = int(counts.entries.size());
	for (const auto &[key, value] : counts.entries) check += (key.back() & 7) * int(value);
	report_check(round, "map-string-update", t, UPDATES, check);

	Ordered<std::string> seen;
	num_t hits = 0;
	t = start();
	for (num_t i = 0; i < UPDATES; i++) {
		const std::string &key = keys[(int(i) * 53 + round * 7) & 63];
		const bool found = seen.find(key);
		KEEP_MEMORY();
		if (found) hits += i;
		else seen.put(key, 0);
	}
	t = stop(t);
	report_check(round, "set-string-update", t, UPDATES, int(hits) + int(seen.entries.size()));
}

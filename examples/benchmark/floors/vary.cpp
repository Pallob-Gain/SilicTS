// SilicTS changing-input C++17 reference. Project license not selected.
#include "vary.h"
#include <string>
#include <unordered_map>
#include <vector>

static void stack_test(int round, int depth) {
	std::vector<double> stack;
	for (int i = 0; i < depth; ++i) stack.push_back(-1 - i);
	stack.push_back(0);
	VARY_STORED(stack.back());
	stack.pop_back();

	double sum = 0;
	const span_t t = start();
	for (counter_t i = 0; i < 1024; ++i) {
		stack.push_back(static_cast<int>(i * 7) ^ round);
		VARY_STORED(stack.back());
		sum += stack.back();
		stack.pop_back();
	}
	VARY_KEEP(sum);
	const span_t elapsed = stop(t);
	if (stack.size() != static_cast<size_t>(depth)) abort();
	for (int i = 0; i < depth; ++i) if (stack[i] != -1 - i) abort();
	stack_result(round, depth, elapsed, sum);
}

static void string_test(int round, int phase) {
	std::string messages[8];
	for (int i = 0; i < 8; ++i) messages[i] = std::string(prefix[i]) + suffix[i];
	const std::string target(targets[phase]);

	counter_t hits = 0;
	const span_t t = start();
	for (counter_t i = 0; i < 1024; ++i) {
		int index = static_cast<int>(i + round) & 7;
		VARY_OPAQUE(index);
		if (messages[index] == target) ++hits;
	}
	VARY_KEEP(hits);
	string_result(round, phase, stop(t), hits);
}

static void map_test(int round, int size) {
	std::unordered_map<double, double> map;
	for (int i = 0; i < size; ++i) map.emplace(i, i + round);
	const int passes = 512 / size;
	double sum = 0;
	const span_t t = start();
	for (counter_t p = 0; p < passes; ++p) {
		__asm__ __volatile__("" : : : "memory");
		for (const auto &[key, value] : map) sum += key + value;
	}
	VARY_KEEP(sum);
	const span_t elapsed = stop(t);
	if (sum != 512 * (size - 1 + round)) abort();
	report(round, "map-for-of-vary", elapsed, 512, static_cast<int>(sum));
}

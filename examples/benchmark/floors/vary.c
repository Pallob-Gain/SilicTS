// SilicTS changing-input C reference. Project license not selected.
#include "vary.h"
#include <string.h>

static void stack_test(int round, int depth) {
	int stack[65], count = 0;
	for (int i = 0; i < depth; ++i) stack[count++] = -1 - i;
	stack[count++] = 0;
	VARY_STORED(stack[count - 1]);
	--count;

	int sum = 0;
	const span_t t = start();
	for (int i = 0; i < 1024; ++i) {
		stack[count++] = (i * 7) ^ round;
		VARY_STORED(stack[count - 1]);
		sum += stack[--count];
	}
	VARY_KEEP(sum);
	const span_t elapsed = stop(t);
	if (count != depth) abort();
	for (int i = 0; i < depth; ++i) if (stack[i] != -1 - i) abort();
	stack_result(round, depth, elapsed, sum);
}

static void string_test(int round, int phase) {
	struct message { char text[7]; size_t length; } messages[8];
	for (int i = 0; i < 8; ++i) {
		const size_t first = strlen(prefix[i]), second = strlen(suffix[i]);
		if (first + second >= sizeof(messages[i].text)) abort();
		memcpy(messages[i].text, prefix[i], first);
		memcpy(messages[i].text + first, suffix[i], second + 1);
		messages[i].length = first + second;
	}
	const char *target = targets[phase];
	const size_t length = strlen(target);

	int hits = 0;
	const span_t t = start();
	for (int i = 0; i < 1024; ++i) {
		int index = (i + round) & 7;
		VARY_OPAQUE(index);
		const struct message *m = &messages[index];
		if (m->length == length && !memcmp(m->text, target, length)) ++hits;
	}
	VARY_KEEP(hits);
	string_result(round, phase, stop(t), hits);
}

static void map_test(int round, int size) {
	// Only iteration is timed. Dense entries give a lower bound on this work.
	static struct { int key, value; } entries[256];
	for (int i = 0; i < size; ++i) {
		entries[i].key = i;
		entries[i].value = i + round;
	}
	const int passes = 512 / size;
	int sum = 0;
	const span_t t = start();
	for (int p = 0; p < passes; ++p) {
		__asm__ __volatile__("" : : : "memory");
		for (int i = 0; i < size; ++i) sum += entries[i].key + entries[i].value;
	}
	VARY_KEEP(sum);
	const span_t elapsed = stop(t);
	if (sum != 512 * (size - 1 + round)) abort();
	report(round, "map-for-of-vary", elapsed, 512, sum);
}

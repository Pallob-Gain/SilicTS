// SilicTS changing-input benchmark harness. Project license not selected.
// Include from exactly one of vary.c and vary.cpp. See vary.md.
#if !defined(ESP_PLATFORM) && !defined(_WIN32) && !defined(_POSIX_C_SOURCE)
#define _POSIX_C_SOURCE 200809L
#endif
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include "label.h"

#ifdef ESP_PLATFORM
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#elif defined(_WIN32)
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#else
#include <time.h>
#endif

#if defined(__cplusplus) && defined(VARY_DOUBLE_COUNTERS)
typedef double counter_t;
#else
typedef int counter_t;
#endif
#ifdef __cplusplus
typedef double value_t;
typedef double clock_us_t;
#else
typedef int value_t;
typedef int64_t clock_us_t;
#endif

// Compiler barriers only. Keep a real store/load, opaque operand or live
// checksum where the optimizer could delete the work or move it past a timer.
#define VARY_STORED(x) __asm__ __volatile__("" : "+m"(x))
#define VARY_OPAQUE(x) __asm__ __volatile__("" : "+r"(x))
#define VARY_KEEP(x) __asm__ __volatile__("" : : "g"(x) : "memory")

static clock_us_t micros(void) {
#ifdef ESP_PLATFORM
	return esp_timer_get_time();
#elif defined(_WIN32)
	LARGE_INTEGER t, hz;
	if (!QueryPerformanceFrequency(&hz) || !QueryPerformanceCounter(&t)) abort();
	return t.QuadPart / hz.QuadPart * 1000000 + t.QuadPart % hz.QuadPart * 1000000 / hz.QuadPart;
#else
	struct timespec now;
	if (clock_gettime(CLOCK_MONOTONIC, &now)) abort();
	return now.tv_sec * INT64_C(1000000) + now.tv_nsec / 1000;
#endif
}

static uint32_t cycles(void) {
#ifdef ESP_PLATFORM
	uint32_t count;
	__asm__ __volatile__("rsr.ccount %0" : "=r"(count) : : "memory");
	return count;
#else
	return 0;
#endif
}

typedef struct {
	clock_us_t us;
	uint32_t ticks;
} span_t;

// Read CCOUNT after the timer on both ends, as floor.h does.
static span_t start(void) {
	span_t t;
	t.us = micros();
	t.ticks = cycles();
	return t;
}

static span_t stop(span_t t) {
	const clock_us_t end = micros();
	t.ticks = cycles() - t.ticks;
	t.us = end - t.us;
	return t;
}

static void report(int round, const char *name, span_t elapsed, int ops, int check) {
	printf("BENCH %d %s %.9f\n", round, name, (double)elapsed.us / ops);
#ifdef ESP_PLATFORM
	printf("CYC %d %s %.3f\n", round, name, (double)elapsed.ticks / ops);
#endif
	printf("CHECK %d %s %d\n", round, name, check);
}

static void clock_test(int round, int budget) {
	counter_t n = 0;
	const span_t t = start();
	while (micros() - t.us < budget) ++n;
	VARY_KEEP(n);
	const span_t elapsed = stop(t);
	if (elapsed.us < budget) abort();
	report(round, "clock-read-vary", elapsed, (int)n + 1, budget);
}

static const char *const prefix[] = {"sta", "sta", "con", "lo", "stat", "conf", "c", "i"};
static const char *const suffix[] = {"tus", "tut", "fig", "g", "us", "ig", "onfig", "d"};
static const char *const targets[] = {"status", "statut", "config"};

static void stack_result(int round, int depth, span_t elapsed, value_t sum) {
	int expected = 0;
	for (int i = 0; i < 1024; ++i) expected += (i * 7) ^ round;
	if (sum != expected) abort();
	report(round, "array-push-pop-vary", elapsed, 1024, (int)sum + depth);
}

static void string_result(int round, int phase, span_t elapsed, counter_t hits) {
	static const int matches[] = {256, 128, 384};
	if (hits != matches[phase]) abort();
	report(round, "string-equals-vary", elapsed, 1024, (int)hits);
}

// C and C++17 resume an explicit lazy cursor. Prevent replacing the whole
// sequence by the closed-form sum used in the check below.
typedef struct { counter_t index, limit; } sequence_t;

static int sequence_next(sequence_t *sequence, value_t *value) {
	if (sequence->index == sequence->limit) return 0;
	*value = sequence->index++;
	return 1;
}

static void generator_test(int round, int limit) {
	const int passes = 512 / limit;
	value_t sum = 0;
	const span_t t = start();
	for (counter_t p = 0; p < passes; ++p) {
		sequence_t state = {0, (counter_t)limit};
		sequence_t *sequence = &state;
		VARY_OPAQUE(sequence);
		value_t value;
		while (sequence_next(sequence, &value)) {
			__asm__ __volatile__("" : : : "memory");
			sum += value;
		}
	}
	VARY_KEEP(sum);
	const span_t elapsed = stop(t);
	if (sum != 256 * (limit - 1)) abort();
	report(round, "generator-for-of-vary", elapsed, 512, (int)sum);
}

static void stack_test(int round, int depth);
static void string_test(int round, int phase);
static void map_test(int round, int size);

#ifdef ESP_PLATFORM
#ifdef __cplusplus
extern "C"
#endif
void app_main(void) {
#else
int main(void) {
#endif
	static const int depths[] = {0, 3, 17, 64};
	static const int budgets[] = {2000, 4000, 8000, 16000};
	static const int sizes[] = {8, 64, 256};
	static const int lengths[] = {4, 16, 256};
	print_label("vary");
	for (int round = 1; round <= 27; ++round) {
		const int phase = (round - 1) % 3, slot = (round - 1) % 4;
		stack_test(round, depths[slot]);
		string_test(round, phase);
		clock_test(round, budgets[slot]);
		map_test(round, sizes[phase]);
		generator_test(round, lengths[phase]);
		printf("ROUNDEND %d\n", round);
#ifdef ESP_PLATFORM
		if (round != 27) vTaskDelay(pdMS_TO_TICKS(60));
#endif
	}
}

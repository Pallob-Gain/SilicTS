// SilicTS benchmark reference harness. Project license not selected.
// Include from exactly one entry per application. Build rules are in suites.md.
#if !defined(ESP_PLATFORM) && !defined(_WIN32) && !defined(_POSIX_C_SOURCE)
#define _POSIX_C_SOURCE 200809L
#endif
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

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

// Counters, sums, collection elements and record fields. The C and C++ integer
// builds use the widths of the SilicTS source. The other C++ build keeps all of
// them in binary64, as a program with one JavaScript number type would.
#if defined(__cplusplus) && defined(VARY_DOUBLE_COUNTERS)
#define DOUBLE_NUMBERS 1
typedef double num_t;
typedef double real_t;
#else
typedef int num_t;
typedef float real_t;
#endif

#define ROUNDS 27

// Compiler barriers only. KEEP makes a value opaque without storing it, so a
// loop cannot fold to a closed form and a pure operation cannot leave it.
#define KEEP(x) __asm__ __volatile__("" : "+rm"(x))
#define KEEP_STORED(x) __asm__ __volatile__("" : "+m"(x))
#define KEEP_MEMORY() __asm__ __volatile__("" : : : "memory")
// KEEP_TURN keeps an iteration whose work has moved out of the loop.
#define KEEP_TURN() __asm__ __volatile__("")

typedef struct { int64_t us; uint32_t cycles; } span_t;

static int64_t micros(void) {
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

static inline uint32_t cycles(void) {
#ifdef ESP_PLATFORM
	uint32_t count;
	__asm__ __volatile__("rsr.ccount %0" : "=r"(count) : : "memory");
	return count;
#else
	return 0;
#endif
}

// Both counts include one clock read, as the span between two SilicTS clock
// calls does. Read CCOUNT after the timer on both ends.
static inline span_t start(void) {
	span_t t;
	t.us = micros();
	t.cycles = cycles();
	return t;
}

static inline span_t stop(span_t t) {
	const int64_t end = micros();
	t.cycles = cycles() - t.cycles;
	t.us = end - t.us;
	return t;
}

static void require(int ok, const char *what) {
	if (ok) return;
	printf("Reference result differs in %s\n", what);
	fflush(stdout);
	abort();
}

static inline void *allocate(size_t size) {
	void *block = malloc(size);
	if (!block) abort();
	return block;
}

// Integer builds wrap at 32 bits like the source. Compare the low word there.
static inline void expect(num_t actual, int64_t expected, const char *what) {
#ifdef DOUBLE_NUMBERS
	require(actual == (double)expected, what);
#else
	require((uint32_t)actual == (uint32_t)expected, what);
#endif
}

static void sample(int round, const char *name, double us, double clocks) {
	printf("BENCH %d %s %.9f\n", round, name, us);
#ifdef ESP_PLATFORM
	printf("CYC %d %s %.4f\n", round, name, clocks);
#else
	(void)clocks;
#endif
}

static inline void report(int round, const char *name, span_t elapsed, int operations) {
	sample(round, name, (double)elapsed.us / operations, (double)elapsed.cycles / operations);
}

static inline void report_check(int round, const char *name, span_t elapsed, int operations, int check) {
	report(round, name, elapsed, operations);
	printf("CHECK %d %s %d\n", round, name, check);
}

// The suite supplies its name, untimed setup and one round of samples.
static const char *suite(void);
static void prepare(void);
static void run_round(int round);

#ifndef __cplusplus
#define LANGUAGE "c"
#elif defined(DOUBLE_NUMBERS)
#define LANGUAGE "cpp-double"
#else
#define LANGUAGE "cpp-int"
#endif

#ifdef ESP_PLATFORM
#ifdef __cplusplus
extern "C"
#endif
void app_main(void) {
#else
int main(void) {
#endif
	printf("REFERENCE %s %s\n", suite(), LANGUAGE);
	prepare();
	for (int round = 1; round <= ROUNDS; ++round) {
		run_round(round);
		printf("ROUNDEND %d\n", round);
#ifdef ESP_PLATFORM
		if (round != ROUNDS) vTaskDelay(pdMS_TO_TICKS(60));
#endif
	}
}

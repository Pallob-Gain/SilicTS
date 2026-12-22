// SilicTS NG5 string controls. Project license not selected.
// Shared by strings.c and strings.cpp, each a separate application.
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include "label.h"

#ifdef ESP_PLATFORM
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#else
#include <time.h>
#endif

#if defined(__cplusplus) && defined(VARY_DOUBLE_COUNTERS)
typedef double counter_t;
#else
typedef int counter_t;
#endif

// Empty assembly constrains the optimizer without adding calls or volatile
// reads to each operation. Materialize writes and consume results before stop.
#define KEEP_STRING(ptr) __asm__ __volatile__("" : : "r"(ptr) : "memory")
#define KEEP_SUM(value) __asm__ __volatile__("" : : "g"(value) : "memory")

typedef struct { int64_t us; uint32_t cycles; } span_t;

static int64_t micros(void) {
#ifdef ESP_PLATFORM
	return esp_timer_get_time();
#else
	return (int64_t)clock() * 1000000 / CLOCKS_PER_SEC;
#endif
}

static uint32_t cycles(void) {
#ifdef ESP_PLATFORM
	uint32_t c;
	__asm__ __volatile__("rsr.ccount %0" : "=r"(c) : : "memory");
	return c;
#else
	return 0;
#endif
}

// Read CCOUNT after the timer on both ends, as floor.h does.
static span_t start(void) {
	span_t t;
	t.us = micros();
	t.cycles = cycles();
	return t;
}

static span_t stop(span_t t) {
	const int64_t end = micros();
	t.cycles = cycles() - t.cycles;
	t.us = end - t.us;
	return t;
}

static void report(int round, const char *name, span_t elapsed, int check) {
	printf("BENCH %d %s %.9f\n", round, name, elapsed.us / 768.0);
#ifdef ESP_PLATFORM
	printf("CYC %d %s %.3f\n", round, name, elapsed.cycles / 768.0);
#endif
	printf("CHECK %d %s %d\n", round, name, check);
}

static void compare(int round, const char *name, const word_t *left, const word_t *right, int size, int expected) {
	counter_t cursor = round % size, hits = 0;
	const span_t t = start();
	for (counter_t i = 0; i < 768; ++i) {
		int index = (int)cursor;
		__asm__ __volatile__("" : "+r"(index));
		if (equal_word(&left[index], &right[index])) ++hits;
		if (++cursor == size) cursor = 0;
	}
	KEEP_SUM(hits);
	const span_t elapsed = stop(t);
	if (hits != expected) abort();
	report(round, name, elapsed, (int)hits);
}

static void comparisons(int round) {
	const word_t equal[] = {word("gam", "ma"), word("gamm", "a")};
	const word_t different[] = {word("gam", "mb"), word("gamm", "b")};
	const word_t literal[] = {word("gamma", ""), word("gamma", "")};
	const word_t hashes[] = {word("dsmmekes", ""), word("vamkpxtr", "")};
	const word_t swapped[] = {hashes[1], hashes[0]};
	const word_t left[] = {equal[0], different[0], hashes[0], equal[1], different[1], hashes[1]};
	const word_t right[] = {literal[0], literal[0], swapped[0], literal[1], literal[1], swapped[1]};
	compare(round, "string-equals-changing", left, right, 6, 256);
	compare(round, "string-equals-changing-equal", equal, literal, 2, 768);
	compare(round, "string-equals-changing-prefix", different, literal, 2, 0);
	compare(round, "string-equals-changing-collision", hashes, swapped, 2, 0);
}

static void builder_result(int round, span_t elapsed, int sum, const char *text, int length) {
	if (sum != 24 * (97 + (round & 1)) || length != 2 * (round % 32)) abort();
	for (int i = 0; i < length; ++i) if (text[i] != 97 + (i & 1)) abort();
	report(round, "string-builder", elapsed, sum + length);
}

static void label_result(int round, const char *name, span_t elapsed, int total, const char *label, int length) {
	int check = total * 100;
	for (int i = 0; i < length; ++i) check += label[i];
	report(round, name, elapsed, check);
}

static void builder(int round);
static void labels(int round);

#ifdef ESP_PLATFORM
#ifdef __cplusplus
extern "C"
#endif
void app_main(void) {
#else
int main(void) {
#endif
	print_label("strings");
	for (int round = 1; round <= 27; ++round) {
		comparisons(round);
		builder(round);
		labels(round);
		printf("ROUNDEND %d\n", round);
#ifdef ESP_PLATFORM
		if (round != 27) vTaskDelay(pdMS_TO_TICKS(60));
#endif
	}
}

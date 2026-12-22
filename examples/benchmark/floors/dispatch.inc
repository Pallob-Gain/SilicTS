// SilicTS NG5 message dispatch. Project license not selected.
// Build dispatch.c or dispatch.cpp separately as in strings.md. Input preparation
// replaces JSON decoding outside timing. VARY_DOUBLE_COUNTERS selects C++ double.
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

static int via_if(const message_t *m) {
	if (MATCH("text")) return 1;
	else if (MATCH("status")) return 2;
	else if (MATCH("image")) return 3;
	else if (MATCH("resource")) return 4;
	else if (MATCH("audio")) return 5;
	else if (MATCH("update")) return 6;
	else if (MATCH("progress")) return 7;
	else if (MATCH("error")) return 8;
	return 0;
}

static int via_switch(const message_t *m) {
	// These eight keys have distinct initials. Confirm the entire key on a hit.
	switch (m->type[0]) {
		case 't': return MATCH("text") ? 1 : 0;
		case 's': return MATCH("status") ? 2 : 0;
		case 'i': return MATCH("image") ? 3 : 0;
		case 'r': return MATCH("resource") ? 4 : 0;
		case 'a': return MATCH("audio") ? 5 : 0;
		case 'u': return MATCH("update") ? 6 : 0;
		case 'p': return MATCH("progress") ? 7 : 0;
		case 'e': return MATCH("error") ? 8 : 0;
		default: return 0;
	}
}

static int64_t micros(void) {
#ifdef ESP_PLATFORM
	return esp_timer_get_time();
#else
	return (int64_t)clock() * 1000000 / CLOCKS_PER_SEC;
#endif
}

#ifdef ESP_PLATFORM
static uint32_t cycles(void) {
	uint32_t c;
	__asm__ __volatile__("rsr.ccount %0" : "=r"(c) : : "memory");
	return c;
}
#endif

// Specialize the loop for the selected dispatch strategy at each call site.
static inline __attribute__((always_inline)) void measure(const message_t *messages, int round, int by_switch) {
	const char *name = by_switch ? "message-dispatch-switch" : "message-dispatch-if";
	counter_t cursor = round % 16, sum = 0;
	// Read CCOUNT after the timer on both ends, as floor.h does.
	const int64_t start = micros();
#ifdef ESP_PLATFORM
	const uint32_t first = cycles();
#endif
	for (counter_t i = 0; i < 768; ++i) {
		int index = (int)cursor;
		// Keep each lookup observable without a volatile read or call.
		__asm__ __volatile__("" : "+r"(index));
		const int id = by_switch ? via_switch(&messages[index]) : via_if(&messages[index]);
		sum += id * (index + 1);
		if (++cursor == 16) cursor = 0;
	}
	__asm__ __volatile__("" : : "g"(sum) : "memory");
	const int64_t end = micros();
#ifdef ESP_PLATFORM
	const uint32_t ticks = cycles() - first;
#endif
	const int64_t elapsed = end - start;
	if (sum != 31968) abort();
	printf("BENCH %d %s %.9f\n", round, name, elapsed / 768.0);
#ifdef ESP_PLATFORM
	printf("CYC %d %s %.3f\n", round, name, ticks / 768.0);
#endif
	printf("CHECK %d %s %d\n", round, name, (int)sum);
}

#ifdef ESP_PLATFORM
#ifdef __cplusplus
extern "C"
#endif
void app_main(void) {
#else
int main(void) {
#endif
	static const char *const keys[] = {
		"text", "status", "image", "resource", "audio", "update", "progress", "error",
		"image", "text", "error", "resource", "progress", "status", "update", "audio"
	};
	message_t messages[16];
	for (int i = 0; i < 16; ++i) prepare(&messages[i], keys[i]);
	print_label("dispatch");
	for (int round = 1; round <= 27; ++round) {
		measure(messages, round, 0);
		measure(messages, round, 1);
		printf("ROUNDEND %d\n", round);
#ifdef ESP_PLATFORM
		if (round != 27) vTaskDelay(pdMS_TO_TICKS(60));
#endif
	}
}

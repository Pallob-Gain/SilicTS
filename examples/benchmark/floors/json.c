// SilicTS JSON controls, C11 reference. Project license not selected.
// Encode and decode the device rows of json.ts. Every operation
// returns fresh storage that the next one frees, as an application keeping
// only its latest message would.
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "label.h"

#ifdef ESP_PLATFORM
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#else
#include <time.h>
#endif

#define COUNT 64
#define ROWS 16

typedef struct { int32_t id; bool on; size_t length; char *name; } device_t;
typedef struct { size_t length; char *bytes; } text_t;
typedef struct { int64_t us; uint32_t cycles; } span_t;
typedef uint32_t __attribute__((may_alias)) word_t;

// ESP-IDF disables the builtins behind the plain names. Short constant
// copies and comparisons should still compile to direct code.
#define COPY(to, from, size) __builtin_memcpy((to), (from), (size))

// Consume a result without adding a call or a volatile read.
#define KEEP(ptr) __asm__ __volatile__("" : : "r"(ptr) : "memory")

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

static span_t start(void) {
	span_t t;
	t.us = micros();
	t.cycles = cycles();
	return t;
}

static span_t stop(span_t t) {
	// Both counts include one clock read, as in floor.h.
	const int64_t end = micros();
	t.cycles = cycles() - t.cycles;
	t.us = end - t.us;
	return t;
}

static bool plain(unsigned char c) { return c >= 32 && c != '"' && c != '\\'; }

// Count the leading bytes that need no escape. Test aligned words together.
static size_t plain_run(const char *text, size_t length) {
	size_t i = 0;
	while (i < length && ((uintptr_t)(text + i) & 3)) {
		if (!plain((unsigned char)text[i])) return i;
		++i;
	}
	for (; i + 4 <= length; i += 4) {
		const word_t word = *(const word_t *)(const void *)(text + i);
		const uint32_t flags = ((word ^ 0x02020202u) - 0x21212121u) | ((word ^ 0x5c5c5c5cu) - 0x01010101u);
		if (flags & ~word & 0x80808080u) break;
	}
	while (i < length && plain((unsigned char)text[i])) ++i;
	return i;
}

static char *decimal(char *out, int32_t value) {
	char digits[10];
	uint32_t n = value < 0 ? 0u - (uint32_t)value : (uint32_t)value;
	int count = 0;
	if (value < 0) *out++ = '-';
	do { digits[count++] = (char)('0' + n % 10); n /= 10; } while (n);
	while (count) *out++ = digits[--count];
	return out;
}

// The slow path for one payload. Its output is at most six times its input.
static char *escape(char *out, const char *text, size_t length) {
	static const char hex[] = "0123456789abcdef";
	while (length) {
		const size_t run = plain_run(text, length);
		memcpy(out, text, run);
		out += run; text += run; length -= run;
		if (!length) break;
		const unsigned char c = (unsigned char)*text++;
		--length;
		*out++ = '\\';
		switch (c) {
			case '"': case '\\': *out++ = (char)c; break;
			case '\b': *out++ = 'b'; break;
			case '\f': *out++ = 'f'; break;
			case '\n': *out++ = 'n'; break;
			case '\r': *out++ = 'r'; break;
			case '\t': *out++ = 't'; break;
			default:
				COPY(out, "u00", 3);
				out[3] = hex[c >> 4]; out[4] = hex[c & 15];
				out += 5;
		}
	}
	return out;
}

// One allocation per message. Reserve the worst case only if it is needed.
__attribute__((noinline)) static text_t encode(const device_t *row) {
	const size_t run = plain_run(row->name, row->length);
	const size_t room = run == row->length ? run : run + 6 * (row->length - run);
	text_t text;
	char *out = text.bytes = malloc(room + 40);
	if (!out) abort();
	COPY(out, "{\"id\":", 6);
	out = decimal(out + 6, row->id);
	COPY(out, ",\"name\":\"", 9);
	out += 9;
	memcpy(out, row->name, run);
	out += run;
	if (run != row->length) out = escape(out, row->name + run, row->length - run);
	COPY(out, "\",\"on\":", 7);
	out += 7;
	if (row->on) { COPY(out, "true}", 5); out += 5; }
	else { COPY(out, "false}", 6); out += 6; }
	text.length = (size_t)(out - text.bytes);
	return text;
}

static void space(const char **at) {
	while (**at == ' ' || **at == '\n' || **at == '\r' || **at == '\t') ++*at;
}

static inline __attribute__((always_inline)) void take(const char **at, const char *token, size_t length) {
	space(at);
	if (__builtin_memcmp(*at, token, length)) abort();
	*at += length;
	space(at);
}

// Decode the fixed key order with full validation of every byte. The names
// in this control contain no escapes, so an escape is reported as an error.
__attribute__((noinline)) static device_t decode(const char *text, size_t length) {
	const char *at = text, *end = text + length;
	device_t row;
	take(&at, "{", 1);
	take(&at, "\"id\"", 4);
	take(&at, ":", 1);
	const bool negative = *at == '-';
	if (negative) ++at;
	uint32_t n = 0;
	const char *first = at;
	while (*at >= '0' && *at <= '9') {
		if (at - first == 9) abort();
		n = n * 10 + (uint32_t)(*at++ - '0');
	}
	if (at == first || (*first == '0' && at - first > 1)) abort();
	row.id = negative ? -(int32_t)n : (int32_t)n;
	take(&at, ",", 1);
	take(&at, "\"name\"", 6);
	take(&at, ":", 1);
	if (*at++ != '"') abort();
	row.length = plain_run(at, (size_t)(end - at));
	if (at + row.length >= end || at[row.length] != '"') abort();
	row.name = malloc(row.length + 1);
	if (!row.name) abort();
	memcpy(row.name, at, row.length);
	row.name[row.length] = 0;
	at += row.length + 1;
	take(&at, ",", 1);
	take(&at, "\"on\"", 4);
	take(&at, ":", 1);
	row.on = *at == 't';
	take(&at, row.on ? "true" : "false", row.on ? 4 : 5);
	take(&at, "}", 1);
	if (at != end) abort();
	return row;
}

static void report(int round, const char *name, span_t elapsed, uint32_t check) {
	printf("BENCH %d %s %.3f\n", round, name, elapsed.us / (double)COUNT);
#ifdef ESP_PLATFORM
	printf("CYC %d %s %.1f\n", round, name, elapsed.cycles / (double)COUNT);
#endif
	printf("CHECK %d %s %ld\n", round, name, (long)(int32_t)check);
}

static uint32_t checksum(uint32_t check, const char *text, size_t length) {
	for (size_t i = 0; i < length; ++i) check = check * 31 + (unsigned char)text[i];
	return check;
}

static void names(device_t *rows, int round, size_t length, const char *unit) {
	const size_t step = strlen(unit);
	for (int i = 0; i < ROWS; ++i) {
		char *text = malloc(length + 1);
		if (!text) abort();
		size_t at = 0;
		text[at++] = (char)(97 + (round + i) % 26);
		while (at + step <= length) { memcpy(text + at, unit, step); at += step; }
		while (at < length) text[at++] = 'z';
		text[at] = 0;
		rows[i] = (device_t){(round * 16 + i) * 37 - 900, i % 2 == 1, length, text};
	}
}

static void encode_rows(const char *name, int round, const device_t *rows) {
	text_t text = {0, NULL};
	uint32_t total = 0;
	const span_t t = start();
	for (int i = 0; i < COUNT; ++i) {
		const text_t next = encode(&rows[i & 15]);
		free(text.bytes);
		text = next;
		KEEP(text.bytes);
		total += (uint32_t)text.length;
	}
	const span_t elapsed = stop(t);
	report(round, name, elapsed, checksum(total, text.bytes, text.length));
	free(text.bytes);
}

static void encode_literals(const char *name, int round, const device_t *rows) {
	const int base = round * 100;
	text_t text = {0, NULL};
	uint32_t total = 0;
	const span_t t = start();
	for (int i = 0; i < COUNT; ++i) {
		const device_t row = {base + i, (i & 1) == 1, rows[i & 15].length, rows[i & 15].name};
		const text_t next = encode(&row);
		free(text.bytes);
		text = next;
		KEEP(text.bytes);
		total += (uint32_t)text.length;
	}
	const span_t elapsed = stop(t);
	report(round, name, elapsed, checksum(total, text.bytes, text.length));
	free(text.bytes);
}

static void decode_rows(const char *name, int round, const device_t *rows) {
	text_t input[ROWS];
	device_t row = {0, false, 0, NULL};
	uint32_t total = 0;
	for (int i = 0; i < ROWS; ++i) {
		input[i] = encode(&rows[i]);
		input[i].bytes = realloc(input[i].bytes, input[i].length + 1);
		if (!input[i].bytes) abort();
		input[i].bytes[input[i].length] = 0;
	}
	const span_t t = start();
	for (int i = 0; i < COUNT; ++i) {
		const device_t next = decode(input[i & 15].bytes, input[i & 15].length);
		free(row.name);
		row = next;
		KEEP(row.name);
		total += (uint32_t)row.id;
	}
	const span_t elapsed = stop(t);
	if (row.length != rows[15].length || memcmp(row.name, rows[15].name, row.length) || !row.on) abort();
	report(round, name, elapsed, checksum(total, row.name, row.length));
	free(row.name);
	for (int i = 0; i < ROWS; ++i) free(input[i].bytes);
}

static void release(device_t *rows) {
	for (int i = 0; i < ROWS; ++i) free(rows[i].name);
}

#ifdef ESP_PLATFORM
void app_main(void) {
#else
int main(void) {
#endif
	static const struct { size_t length; const char *unit, *encode, *decode; } sizes[] = {
		{4, "unit", "json-encode-32B", "json-decode-32B"},
		{100, "sensor-", "json-encode-128B", "json-decode-128B"},
		{996, "telemetry ", "json-encode-1024B", "json-decode-1024B"},
		{100, "say \"hi\"\n\tC:\\tmp ", "json-encode-escaped", NULL},
	};
	print_label("json");
	for (int round = 1; round <= 27; ++round) {
		device_t rows[ROWS];
		for (size_t i = 0; i < sizeof sizes / sizeof *sizes; ++i) {
			names(rows, round, sizes[i].length, sizes[i].unit);
			encode_rows(sizes[i].encode, round, rows);
			release(rows);
		}
		names(rows, round, sizes[0].length, sizes[0].unit);
		encode_literals("json-encode-literal", round, rows);
		release(rows);
		for (size_t i = 0; i < 3; ++i) {
			names(rows, round, sizes[i].length, sizes[i].unit);
			decode_rows(sizes[i].decode, round, rows);
			release(rows);
		}
		printf("ROUNDEND %d\n", round);
#ifdef ESP_PLATFORM
		if (round != 27) vTaskDelay(pdMS_TO_TICKS(60));
#endif
	}
#ifndef ESP_PLATFORM
	return 0;
#endif
}

// SilicTS NG5 string controls, C11 reference. Project license not selected.
#include <string.h>
#include <stdlib.h>

typedef struct { size_t length; char bytes[8]; } word_t;

static word_t word(const char *a, const char *b) {
	word_t s;
	__asm__ __volatile__("" : "+r"(a));
	const size_t first = strlen(a), last = strlen(b);
	s.length = first + last;
	if (s.length > sizeof s.bytes) abort();
	memcpy(s.bytes, a, first);
	memcpy(s.bytes + first, b, last);
	return s;
}

static int equal_word(const word_t *a, const word_t *b) {
	return a->length == b->length && memcmp(a->bytes, b->bytes, a->length) == 0;
}

#include "strings.inc"

static void builder(int round) {
	char text[80];
	int length = 0, sum = 0;
	const int sample = round & 63;
	for (int i = 0; i < round % 32; ++i) {
		memcpy(text + length, "ab", 2);
		length += 2;
	}
	const span_t t = start();
	for (int i = 0; i < 768; ++i) {
		memcpy(text + length, "ab", 2);
		length += 2;
		KEEP_STRING(text);
		if (length == 64) {
			sum += text[sample];
			length = 0;
		}
	}
	KEEP_SUM(sum);
	builder_result(round, stop(t), sum, text, length);
}

// All inputs are in 0..999. The label is length-delimited.
static int decimal(char *out, int x) {
	int n = 0;
	if (x >= 100) out[n++] = '0' + x / 100;
	if (x >= 10) out[n++] = '0' + x / 10 % 10;
	out[n++] = '0' + x % 10;
	return n;
}

static void labels(int round) {
	const int first = round * 37 % 1000, end = first + 768;
	char label[16];
	int total = 0, length = 0;
	span_t t = start();
	for (int i = first; i < end; ++i) {
		memcpy(label, "v=", 2);
		length = 2 + decimal(label + 2, i % 1000);
		KEEP_STRING(label);
		total += length;
	}
	KEEP_SUM(total);
	label_result(round, "label-format-int", stop(t), total, label, length);

	total = 0;
	t = start();
	for (int i = first; i < end; ++i) {
		// Only integral and half-integral values occur. Match JS spelling.
		length = snprintf(label, sizeof label, "v=%.1f", i * 0.5);
		if (length < 5 || length >= (int)sizeof label) abort();
		if (label[length - 1] == '0') length -= 2;
		KEEP_STRING(label);
		total += length;
	}
	KEEP_SUM(total);
	label_result(round, "label-format-double", stop(t), total, label, length);
}

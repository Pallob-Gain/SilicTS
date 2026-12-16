// SilicTS NG5 string controls, C++17 reference. Project license not selected.
#include <charconv>
#include <string>

using word_t = std::string;

static word_t word(const char *a, const char *b) {
	__asm__ __volatile__("" : "+r"(a));
	return std::string(a) + b;
}

static bool equal_word(const word_t *a, const word_t *b) {
	return *a == *b;
}

#include "strings.inc"

static void builder(int round) {
	std::string text;
	counter_t sum = 0;
	const int sample = round & 63;
	for (int i = 0; i < round % 32; ++i) text += "ab";
	const span_t t = start();
	for (counter_t i = 0; i < 768; ++i) {
		text += "ab";
		KEEP_STRING(text.data());
		if (text.size() == 64) {
			sum += text[sample];
			text.clear();
		}
	}
	KEEP_SUM(sum);
	builder_result(round, stop(t), static_cast<int>(sum), text.data(), static_cast<int>(text.size()));
}

template<bool Fractional>
static void format(int round, const char *name) {
	const int first = round * 37 % 1000, end = first + 768;
	char label[16];
	counter_t total = 0;
	int length = 0;
	const span_t t = start();
	for (counter_t i = first; i < end; ++i) {
		label[0] = 'v';
		label[1] = '=';
		std::to_chars_result result;
		if constexpr (Fractional) {
			result = std::to_chars(label + 2, label + sizeof label, i * 0.5, std::chars_format::fixed);
		} else {
			result = std::to_chars(label + 2, label + sizeof label, static_cast<int>(i) % 1000);
		}
		if (result.ec != std::errc{}) abort();
		length = static_cast<int>(result.ptr - label);
		KEEP_STRING(label);
		total += length;
	}
	KEEP_SUM(total);
	label_result(round, name, stop(t), static_cast<int>(total), label, length);
}

static void labels(int round) {
	format<false>(round, "label-format-int");
	format<true>(round, "label-format-double");
}

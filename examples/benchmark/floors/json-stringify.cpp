// SilicTS typed JSON writer, C++17 reference. Project license not selected.
#include "floor.h"
#include "json-stringify.inc"
#include <memory>
#include <string>
#include <vector>

struct Sensor { num_t id; std::string name; bool on; };

static std::string stringify(const Sensor &row) {
	char digits[11];
	const int id = int(write_integer(digits, int(row.id)) - digits);
	const int length = int(row.name.size()), name = quoted_length(row.name.data(), length);
	std::string text(sizeof("{\"id\":,\"name\":,\"on\":}") - 1 + id + name + (row.on ? 4 : 5), '\0');
	char *out = PUT(&text[0], "{\"id\":");
	memcpy(out, digits, id);
	out = PUT(out + id, ",\"name\":");
	out = write_quoted(out, row.name.data(), length, name);
	out = PUT(out, ",\"on\":");
	out = row.on ? PUT(out, "true}") : PUT(out, "false}");
	require(out == text.data() + text.size(), "stringify");
	return text;
}

static void measure(int round, const char *name, const char *before, const char *after) {
	std::vector<std::unique_ptr<Sensor>> rows;
	for (int i = 0; i < ROWS; i++) {
		const int id = round * ROWS + i;
		rows.push_back(std::unique_ptr<Sensor>(new Sensor{num_t(id), before + std::to_string(id) + after, i % 2 == 1}));
	}
	std::string text;
	num_t size = 0;
	span_t t = start();
	for (num_t i = 0; i < ROWS; i++) {
		text = stringify(*rows[int(i)]);
		KEEP_MEMORY();
		size += text.size();
	}
	t = stop(t);
	report_check(round, name, t, ROWS, checksum(text.data(), int(text.size()), size));
}

static void run_round(int round) {
	measure(round, "stringify-plain", "unit-", "");
	measure(round, "stringify-escaped", "unit \"", "\"\n");
}

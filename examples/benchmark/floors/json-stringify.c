// SilicTS typed JSON writer, C11 reference. Project license not selected.
#include "floor.h"
#include "json-stringify.inc"

typedef struct { int length; char bytes[]; } text_t;
typedef struct { num_t id; text_t *name; uint8_t on; } sensor_t;

// One exact allocation for each result, like an immutable string.
static text_t *stringify(const sensor_t *row) {
	char digits[11];
	const int id = (int)(write_integer(digits, row->id) - digits);
	const int name = quoted_length(row->name->bytes, row->name->length);
	const int size = (int)sizeof("{\"id\":,\"name\":,\"on\":}") - 1 + id + name + (row->on ? 4 : 5);
	text_t *text = (text_t *)allocate(sizeof(text_t) + size);
	text->length = size;
	char *out = PUT(text->bytes, "{\"id\":");
	memcpy(out, digits, id);
	out = PUT(out + id, ",\"name\":");
	out = write_quoted(out, row->name->bytes, row->name->length, name);
	out = PUT(out, ",\"on\":");
	out = row->on ? PUT(out, "true}") : PUT(out, "false}");
	require(out == text->bytes + size, "stringify");
	return text;
}

static void measure(int round, const char *name, const char *format) {
	sensor_t rows[ROWS];
	for (int i = 0; i < ROWS; i++) {
		const int id = round * ROWS + i;
		text_t *unit = (text_t *)allocate(sizeof(text_t) + 32);
		unit->length = sprintf(unit->bytes, format, id);
		rows[i] = (sensor_t){id, unit, i % 2 == 1};
	}
	const sensor_t *row = rows;
	KEEP(row);
	text_t *text = NULL;
	num_t size = 0;
	span_t t = start();
	for (num_t i = 0; i < ROWS; i++) {
		text_t *next = stringify(&row[i]);
		KEEP(next);
		free(text);
		text = next;
		size += text->length;
	}
	t = stop(t);
	report_check(round, name, t, ROWS, checksum(text->bytes, text->length, size));
	free(text);
	for (int i = 0; i < ROWS; i++) free(rows[i].name);
}

static void run_round(int round) {
	measure(round, "stringify-plain", "unit-%d");
	measure(round, "stringify-escaped", "unit \"%d\"\n");
}

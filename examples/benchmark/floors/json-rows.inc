// SilicTS changing JSON rows, shared by json-rows.c and json-rows.cpp.
// Project license not selected. See ../json-rows.ts and controls.md.
#define ROWS 32

static const char *suite(void) { return "json-rows"; }
static void prepare(void) {}

typedef struct { char text[64]; int length; } line_t;

static void build_rows(int round, line_t *ordered, line_t *rotated) {
	for (int i = 0; i < ROWS; i++) {
		const int id = round * ROWS + i;
		const char *on = i % 2 ? "true" : "false";
		ordered[i].length = sprintf(ordered[i].text, "{\"id\":%d,\"name\":\"unit-%d\",\"on\":%s}", id, id, on);
		rotated[i].length = i % 2 ? sprintf(rotated[i].text, "{\"name\":\"unit-%d\",\"on\":%s,\"id\":%d}", id, on, id) :
			sprintf(rotated[i].text, "%s", ordered[i].text);
	}
}

static int checksum(int id, const char *name, int length, int on) {
	int check = id * 2 + on;
	for (int i = 0; i < length; i++) check += name[i] * (i + 1);
	return check;
}

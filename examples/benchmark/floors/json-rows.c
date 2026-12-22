// SilicTS changing JSON rows, C11 reference. Project license not selected.
#include "floor.h"
#include "json.inc"
#include "device.inc"
#include "json-rows.inc"

static void raw(int round, const char *name, const line_t *rows) {
	object_t *row = NULL;
	span_t t = start();
	for (num_t i = 0; i < ROWS; i++) {
		object_t *next = parse_object(rows[i].text, rows[i].length);
		KEEP(next);
		free_object(row);
		row = next;
	}
	t = stop(t);
	const member_t *id = MEMBER(row, "id"), *unit = MEMBER(row, "name"), *on = MEMBER(row, "on");
	require(id && id->kind == JSON_INTEGER && unit && unit->kind == JSON_STRING && on && on->kind == JSON_BOOLEAN, name);
	report_check(round, name, t, ROWS, checksum(id->as.integer, unit->as.text->bytes, unit->as.text->length, on->as.integer));
	free_object(row);
}

static void run_round(int round) {
	static line_t ordered[ROWS], rotated[ROWS];
	build_rows(round, ordered, rotated);
	raw(round, "raw-rotated", rotated);
	raw(round, "raw-ordered", ordered);
	device_t *device = NULL;
	span_t t = start();
	for (num_t i = 0; i < ROWS; i++) {
		device_t *next = parse_device(ordered[i].text, ordered[i].length);
		KEEP(next);
		free_device(device);
		device = next;
	}
	t = stop(t);
	report_check(round, "typed-ordered", t, ROWS, checksum(device->id, device->name->bytes, device->name->length, device->on));
	free_device(device);
}

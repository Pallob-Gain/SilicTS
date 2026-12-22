// SilicTS changing JSON rows, C++17 reference. Project license not selected.
#include "floor.h"
#include "json.inc"
#include "device.hpp"
#include "json-rows.inc"

static void raw(int round, const char *name, const line_t *rows) {
	std::unique_ptr<Object> row;
	span_t t = start();
	for (num_t i = 0; i < ROWS; i++) {
		const line_t &line = rows[int(i)];
		row = parse_object(line.text, line.length);
		KEEP_MEMORY();
	}
	t = stop(t);
	const Value *id = find_member(*row, "id"), *unit = find_member(*row, "name"), *on = find_member(*row, "on");
	require(id && std::get_if<num_t>(id) && unit && std::get_if<std::string>(unit) && on && std::get_if<bool>(on), name);
	const std::string &text = *std::get_if<std::string>(unit);
	report_check(round, name, t, ROWS, checksum(int(*std::get_if<num_t>(id)), text.data(), int(text.size()), *std::get_if<bool>(on)));
}

static void run_round(int round) {
	static line_t ordered[ROWS], rotated[ROWS];
	build_rows(round, ordered, rotated);
	raw(round, "raw-rotated", rotated);
	raw(round, "raw-ordered", ordered);
	std::unique_ptr<Device> device;
	span_t t = start();
	for (num_t i = 0; i < ROWS; i++) {
		const line_t &line = ordered[int(i)];
		device = parse_device(line.text, line.length);
		KEEP_MEMORY();
	}
	t = stop(t);
	report_check(round, "typed-ordered", t, ROWS, checksum(int(device->id), device->name.data(), int(device->name.size()), device->on));
}

// SilicTS escaping records and interface dispatch, C++17. Project license not selected.
#include "floor.h"
#include "records.inc"
#include <memory>
#include <string>
#include <vector>

struct Position { num_t x, y; };
struct Entry { num_t id; std::string name; std::unique_ptr<Position> position; };

static std::unique_ptr<Entry> new_entry(num_t id, const std::string &name, num_t x, num_t y) {
	return std::unique_ptr<Entry>(new Entry{id, name, std::unique_ptr<Position>(new Position{x, y})});
}

static std::vector<std::unique_ptr<Entry>> kept;

static void prepare() {
	for (int i = 0; i < KEPT; i++) kept.push_back(new_entry(0, "initial", 0, 0));
}

static void create(int round) {
	std::vector<std::string> names;
	for (int i = 0; i < 16; i++) names.push_back("entry-" + std::to_string(round * 16 + i));
	span_t t = start();
	for (num_t i = 0; i < CREATES; i++) {
		const int at = int(i);
		kept[at & (KEPT - 1)] = new_entry(i + round, names[at & 15], i * 2, round);
		KEEP_MEMORY();
	}
	t = stop(t);
	num_t check = 0;
	for (int i = 0; i < KEPT; i++) {
		const Entry &entry = *kept[i];
		check += entry.id + num_t(entry.name.size()) * (i + 1) + entry.name[6] + entry.position->x + entry.position->y;
	}
	report_check(round, "record-create-nested", t, CREATES, int(check));
}

static void read_entries(int round) {
	int index = round & (KEPT - 1);
	num_t sum = 0;
	span_t t = start();
	for (num_t i = 0; i < READS; i++) {
		KEEP_MEMORY();
		const Entry &entry = *kept[index];
		sum += entry.id + num_t(entry.name.size()) + entry.position->x;
		index = (index + 5) & (KEPT - 1);
	}
	KEEP(sum);
	t = stop(t);
	report_check(round, "record-read-nested", t, READS, int(sum));
}

struct Shape {
	virtual ~Shape() = default;
	virtual num_t measure(num_t k) const = 0;
};
struct Line final : Shape {
	num_t length;
	explicit Line(num_t n) : length(n) {}
	num_t measure(num_t k) const override { return length + k; }
};
struct Square final : Shape {
	num_t side;
	explicit Square(num_t n) : side(n) {}
	num_t measure(num_t k) const override { return side * side - k; }
};
struct Box final : Shape {
	num_t width, height;
	Box(num_t w, num_t h) : width(w), height(h) {}
	num_t measure(num_t k) const override { return (width + height) * 2 + k * 3; }
};

static void dispatch(int round) {
	std::vector<std::unique_ptr<Shape>> shapes;
	for (int i = 0; i < SHAPES; i++) {
		const int kind = (i + (i >> 2) + round) % 3;
		if (kind == 0) shapes.push_back(std::make_unique<Line>(i + round));
		else if (kind == 1) shapes.push_back(std::make_unique<Square>(i + 1));
		else shapes.push_back(std::make_unique<Box>(i, round));
	}
	num_t index = 0, sum = 0;
	span_t t = start();
	for (num_t i = 0; i < CALLS; i++) {
		KEEP_MEMORY();
		sum += shapes[int(index)]->measure(int(i) & 7);
		if (++index == SHAPES) index = 0;
	}
	KEEP(sum);
	t = stop(t);
	report_check(round, "interface-dispatch", t, CALLS, int(sum));
}

static void run_round(int round) {
	create(round);
	read_entries(round);
	dispatch(round);
}

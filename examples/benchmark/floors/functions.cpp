// SilicTS ordinary application code, C++17. Project license not selected.
// See ../functions.ts and controls.md. No function is inlined into its
// caller, so a list, text or object crosses a real call as in the source.
#include "floor.h"
#include <algorithm>
#include <cmath>
#include <iterator>
#include <numeric>
#include <optional>
#include <string>
#include <unordered_map>
#include <vector>

#define APART __attribute__((noinline))
#define COUNT 256
#define PASSES 4

static const char *suite(void) { return "functions"; }

struct Point { float x, y; };
struct Item { int id; std::string name; bool on; };
enum class Mode { idle, run, stop };

class Pid {
	float sum = 0, last = 0;
	const float kp, ki, kd;
public:
	Pid(float p, float i, float d) : kp(p), ki(i), kd(d) {}
	void reset() { sum = 0; last = 0; }
	APART float step(float error, float dt) {
		sum += error * dt;
		const float out = kp * error + ki * sum + kd * (error - last) / dt;
		last = error;
		return std::max(-100.0f, std::min(100.0f, out));
	}
};

class Ring {
	std::vector<int16_t> data = std::vector<int16_t>(64);
	int head = 0, size = 0;
public:
	void reset() { head = 0; size = 0; }
	APART void push(int value) {
		data[head] = int16_t(value);
		head = (head + 1) % 64;
		if (size < 64) size++;
	}
	APART float mean() const {
		int sum = 0;
		for (int i = 0; i < size; i++) sum += data[i];
		return size ? float(sum) / float(size) : 0;
	}
};

static int turn = 0, shared_sum = 0;
static Mode mode = Mode::idle;
static std::string text, csv;
static std::vector<int> ints, order;
static std::vector<float> floats;
static std::vector<Point> points;
static std::vector<Item> items;
static std::vector<std::optional<int>> holes;
static std::vector<std::string> names;
static std::vector<std::vector<float>> grid;
static std::vector<uint8_t> bytes(COUNT);
static std::unordered_map<std::string, int> ages;
static Pid controller(1.25f, 0.125f, 0.0625f);
static Ring ring;

static void prepare() {
	for (int i = 0; i < COUNT; i++) {
		ints.push_back(i * 7 % 97);
		order.push_back(i * 2);
		floats.push_back(float(i) * 0.5f);
		points.push_back({float(i), 0.5f});
		items.push_back({i, i % 3 ? "left" : "right", i % 2 == 0});
		holes.push_back(i % 4 ? std::optional<int>(i) : std::nullopt);
		bytes[i] = uint8_t(i * 31);
	}
	for (int i = 0; i < 16; i++) {
		std::vector<float> row;
		for (int j = 0; j < 16; j++) row.push_back(float(i * 2 + j));
		grid.push_back(std::move(row));
		names.push_back("key" + std::to_string(i));
	}
}

static void change() {
	text.clear();
	csv.clear();
	for (int i = 0; i < COUNT; i++) {
		text += (i + turn) % 5 == 2 ? ' ' : 'a';
		if (i < 64) csv += (i ? "," : "") + std::to_string(i * 7 + turn);
	}
	ints[turn] = turn * 3;
	order[turn * 4] = turn;
	floats[turn] = float(turn) * 2;
	points[turn].x = float(turn) * 4;
	items[turn * 2].name = turn % 2 ? "left" : "none";
	holes[turn * 4] = turn;
	bytes[turn] = uint8_t(turn);
	grid[turn % 16][turn % 7] = float(turn) * 3;
	for (const auto &name : names) ages[name] = int(name.size()) + turn;
	controller.reset();
	ring.reset();
	shared_sum = 0;
	mode = Mode::idle;
}

APART static int char_code(const std::string &t) {
	int n = 0;
	for (size_t i = 0; i < t.size(); i++) if (t[i] == 32) n++;
	return n;
}
APART static int char_of(const std::string &t) {
	int n = 0;
	for (const char c : t) if (c == 'a') n++;
	return n;
}
APART static int char_index(const std::string &t) {
	int n = 0;
	for (size_t i = 0; i < t.size(); i++) if (t.at(i) == 'a') n++;
	return n;
}
APART static int char_search(const std::string &t) {
	int n = 0;
	for (size_t at = t.find(' '); at != std::string::npos; at = t.find(' ', at + 1)) n += int(at);
	return n;
}
APART static int char_build(int count) {
	std::string s;
	for (int i = 0; i < count; i++) s += char(65 + (i + turn) % 26);
	return int(s.size()) * 1000 + s[count - 1];
}
APART static int format(int count) {
	int n = 0;
	for (int i = 0; i < count; i++) n += int(("v=" + std::to_string(i + turn) + " t=" + std::to_string(i * 10)).size());
	return n;
}
APART static int slices(const std::string &t) {
	int n = 0;
	for (int i = 0; i < 64; i++) if (t.substr(i, 4) == "aaaa") n++;
	return n;
}
static std::vector<std::string> split(const std::string &t, char separator) {
	std::vector<std::string> parts;
	size_t from = 0;
	for (size_t at; (at = t.find(separator, from)) != std::string::npos; from = at + 1) parts.push_back(t.substr(from, at - from));
	parts.push_back(t.substr(from));
	return parts;
}
APART static int split_parse(const std::string &t) {
	int sum = 0;
	for (const auto &part : split(t, ',')) sum += int(strtol(part.c_str(), nullptr, 10));
	return sum;
}
APART static int joined(const std::vector<std::string> &list) {
	std::string out;
	for (size_t i = 0; i < list.size(); i++) {
		if (i) out += ',';
		out += list[i];
	}
	return int(out.size());
}

APART static int list_of(const std::vector<int> &list) {
	int sum = 0;
	for (const int x : list) sum += x;
	return sum;
}
APART static float list_index(const std::vector<float> &list) {
	float sum = 0;
	for (size_t i = 0; i < list.size(); i++) sum += list.at(i);
	return sum;
}
APART static float points_of(const std::vector<Point> &list) {
	float sum = 0;
	for (const auto &p : list) sum += p.x * p.y;
	return sum;
}
APART static int items_of(const std::vector<Item> &list) {
	int sum = 0;
	for (const auto &item : list) if (item.on && item.name == "left") sum += item.id;
	return sum;
}
APART static int optional_of(const std::vector<std::optional<int>> &list) {
	int sum = 0;
	for (const auto &x : list) sum += x ? *x : 1;
	return sum;
}
APART static int sort(std::vector<int> &list) {
	for (int i = 1; i < int(list.size()); i++) {
		const int x = list[i];
		int j = i - 1;
		while (j >= 0 && list[j] > x) { list[j + 1] = list[j]; j--; }
		list[j + 1] = x;
	}
	return list[0] + list[128] * 1000;
}
APART static float matrix(const std::vector<std::vector<float>> &m) {
	float sum = 0;
	for (int i = 0; i < 16; i++) for (int j = 0; j < 16; j++) sum += m[i][j] * m[j][i];
	return sum;
}
APART static int crc(const std::vector<uint8_t> &data) {
	uint32_t c = 0xffffffff;
	for (const uint8_t byte : data) {
		c ^= byte;
		for (int k = 0; k < 8; k++) c = c & 1 ? (c >> 1) ^ 0xedb88320 : c >> 1;
	}
	return int(c >> 8);
}
APART static int for_each(const std::vector<int> &list) {
	int sum = 0;
	std::for_each(list.begin(), list.end(), [&](int x) { sum += x; });
	return sum;
}
APART static int reduce(const std::vector<int> &list) { return std::accumulate(list.begin(), list.end(), 0); }
APART static int filter(const std::vector<int> &list) {
	std::vector<int> out;
	std::copy_if(list.begin(), list.end(), std::back_inserter(out), [](int x) { return x > 40; });
	return int(out.size());
}
APART static int find_index(const std::vector<int> &list) {
	const auto at = std::find_if(list.begin(), list.end(), [](int x) { return x == 1000; });
	return at == list.end() ? -1 : int(at - list.begin());
}
APART static int some(const std::vector<int> &list) {
	return std::any_of(list.begin(), list.end(), [](int x) { return x > 1000; });
}
APART static int push_list(int count) {
	std::vector<int> list;
	for (int i = 0; i < count; i++) {
		list.push_back(i * i);
		KEEP_MEMORY();
	}
	return int(list.size());
}
APART static int map_string(const std::vector<std::string> &keys) {
	int sum = 0;
	for (int r = 0; r < 16; r++) for (const auto &key : keys) {
		const auto found = ages.find(key);
		sum += found == ages.end() ? 0 : found->second;
	}
	return sum;
}

APART static int state(int count) {
	int n = 0;
	for (int i = 0; i < count; i++) {
		switch (mode) {
			case Mode::idle: mode = Mode::run; break;
			case Mode::run: mode = Mode::stop; n++; break;
			default: mode = Mode::idle;
		}
		KEEP_STORED(mode);
	}
	return n;
}
APART static int module_add(int count) {
	for (int i = 0; i < count; i++) {
		shared_sum += i;
		KEEP_STORED(shared_sum);
	}
	return shared_sum;
}
APART static int pid_step(int count) {
	float value = 0;
	for (int i = 0; i < count; i++) value = controller.step(float(10 + turn) - value, 0.25f);
	return int(value * 1000);
}
APART static int ring_push(int count) {
	for (int i = 0; i < count; i++) ring.push(i + turn);
	return 1;
}
APART static int ring_mean() {
	float sum = 0;
	for (int i = 0; i < 4; i++) {
		sum += ring.mean();
		KEEP_MEMORY();
	}
	return int(sum);
}
APART static int sine(int count) {
	float sum = 0;
	for (int i = 0; i < count; i++) {
		KEEP(i);
		sum += sinf(float(i) * 0.1f) + 1;
	}
	return int(sum);
}
APART static int floor_abs(int count) {
	float sum = 0;
	for (int i = 0; i < count; i++) {
		KEEP(i);
		sum += floorf(float(i) * 0.3f) + fabsf(float(i - 20));
	}
	return int(sum);
}
APART static int try_catch(int count) {
	int sum = 0;
	for (int i = 0; i < count; i++) {
#ifdef __cpp_exceptions
		try {
			if (i == 1000) throw i;
			sum += i;
		} catch (int) { sum--; }
#else
		sum += i == 1000 ? -1 : i;
#endif
		KEEP(sum);
	}
	return sum;
}
APART static int wide_sum(int count) {
	int64_t sum = 0;
	for (int i = 0; i < count; i++) {
		sum += int64_t(i) * i;
		KEEP_STORED(sum);
	}
	return int(sum);
}

template <typename Run> static void measure(const char *name, int operations, Run run) {
	int check = run();
	const span_t t = start();
	for (int i = 0; i < PASSES; i++) {
		check += run();
		KEEP_MEMORY();
	}
	const span_t elapsed = stop(t);
	report_check(turn, name, elapsed, operations * PASSES, check);
}

static void run_round(int round) {
	turn = round;
	change();
	measure("char-code", COUNT, [] { return char_code(text); });
	measure("char-of", COUNT, [] { return char_of(text); });
	measure("char-index", COUNT, [] { return char_index(text); });
	measure("char-search", 51, [] { return char_search(text); });
	measure("char-build", 64, [] { return char_build(64); });
	measure("format-ints", 64, [] { return format(64); });
	measure("slice", 64, [] { return slices(text); });
	measure("split-parse", 64, [] { return split_parse(csv); });
	measure("join", 16, [] { return joined(names); });
	measure("list-of", COUNT, [] { return list_of(ints); });
	measure("list-index", COUNT, [] { return int(list_index(floats)); });
	measure("points-of", COUNT, [] { return int(points_of(points)); });
	measure("items-of", COUNT, [] { return items_of(items); });
	measure("optional-of", COUNT, [] { return optional_of(holes); });
	measure("matrix-cell", COUNT, [] { return int(matrix(grid)); });
	measure("crc-byte", COUNT, [] { return crc(bytes); });
	measure("for-each", COUNT, [] { return for_each(ints); });
	measure("reduce", COUNT, [] { return reduce(ints); });
	measure("filter", COUNT, [] { return filter(ints); });
	measure("find-index", COUNT, [] { return find_index(ints); });
	measure("some", COUNT, [] { return some(ints); });
	measure("push-list", COUNT, [] { return push_list(COUNT); });
	measure("map-string", COUNT, [] { return map_string(names); });
	measure("sort", COUNT, [] { return sort(order); });
	measure("state-string", COUNT, [] { return state(COUNT); });
	measure("module-add", COUNT, [] { return module_add(COUNT); });
	measure("pid-step", COUNT, [] { return pid_step(COUNT); });
	measure("ring-push", COUNT, [] { return ring_push(COUNT); });
	measure("ring-mean", COUNT, [] { return ring_mean(); });
	measure("sine", COUNT, [] { return sine(COUNT); });
	measure("floor-abs", COUNT, [] { return floor_abs(COUNT); });
	measure("try-catch", COUNT, [] { return try_catch(COUNT); });
	measure("wide-sum", COUNT, [] { return wide_sum(COUNT); });
}

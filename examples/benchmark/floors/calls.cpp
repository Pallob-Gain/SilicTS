// SilicTS calls between functions, C++17. Project license not selected.
// See ../calls.ts and controls.md. The compiler may inline a small callee, as
// SilicTS does. A large one keeps its call.
#include "floor.h"
#include <array>
#include <functional>
#include <memory>
#include <string>
#include <utility>
#include <vector>

#define APART __attribute__((noinline))
#define COUNT 256
#define PASSES 4

static const char *suite(void) { return "calls"; }

struct Point { int x, y; };
struct Task { int gain; std::function<int(int)> run; };

static int turn = 0, calls = 0;
static uint32_t seed = 1;
static Point place = {0, 0};

class Meter {
public:
	int total = 0, peak = 0;
	void add(int n) { total += n; if (n > peak) peak = n; }
	APART int track(int n) {
		const int before = total;
		total = (total * 5 + n) & 0xffff;
		if (total > peak) peak = total;
		if (total < before) peak -= 3;
		if (n % 3 == 0) total ^= 21; else if (n % 3 == 1) total += 9; else total -= 4;
		if (total < 0) total = 0;
		return total + (peak & 7);
	}
};
class Counter {
	int total = 0;
	void add(int n) { total += n; }
public:
	void reset() { total = 0; }
	APART int fill(int count) {
		for (int i = 0; i < count; i++) { add(i & 3); KEEP_STORED(total); }
		return total;
	}
};
class Histogram {
	std::vector<int> bins = std::vector<int>(16);
public:
	void reset() { for (int &bin : bins) bin = 0; }
	void add(int n) { bins[n & 15]++; }
	int read(int n) const { return bins.at(n); }
};
class Shape {
public:
	virtual ~Shape() = default;
	virtual int area() const = 0;
};
class Square : public Shape {
	const int side;
public:
	explicit Square(int n) : side(n) {}
	int area() const override { calls++; return side * side; }
};
class Strip : public Shape {
	const int length;
public:
	explicit Strip(int n) : length(n) {}
	int area() const override { return length * 2; }
};
class Ring : public Shape {
	const int outer, inner;
public:
	Ring(int a, int b) : outer(a), inner(b) {}
	int area() const override { return 3 * (outer * outer - inner * inner); }
};

static Meter meter;
static Counter counter;
static Histogram histogram;
static std::vector<std::unique_ptr<Shape>> shapes;
static std::vector<std::string> words;
static std::vector<Point> points;
static std::vector<std::function<int(int)>> steps;
static Task task;

static void prepare() {
	steps = {[](int n) { return n + 1; }, [](int n) { return n * 2; }, [](int n) { calls++; return n - 3; }, [](int n) { return n ^ 5; }};
	task = {3, [](int n) { calls++; return n + 7; }};
	for (int i = 0; i < 16; i++) {
		if (i % 3 == 0) shapes.push_back(std::make_unique<Square>(i));
		else if (i % 3 == 1) shapes.push_back(std::make_unique<Strip>(i));
		else shapes.push_back(std::make_unique<Ring>(i, i - 1));
		words.push_back("word" + std::to_string(i));
		points.push_back({i, 16 - i});
	}
}

static void change() {
	calls = 0;
	seed = uint32_t(turn);
	place = {turn, 1};
	meter.total = turn;
	meter.peak = 0;
	counter.reset();
	histogram.reset();
	points[turn % 16].x = turn;
	task.gain = turn;
}

static int note(int n) { calls++; return n + turn; }
APART static int random_of(int n) {
	calls++;
	uint32_t h = seed ^ uint32_t(n);
	h ^= h << 13;
	h ^= h >> 17;
	h ^= h << 5;
	if (h & 1) h += 0x9e3779b9; else h ^= 0x85ebca6b;
	h ^= h >> 16;
	h *= 0xc2b2ae35;
	h ^= h >> 13;
	if (h == 0) h = 1;
	seed = h;
	return int(h & 255);
}
APART static int fib(int n) { calls++; return n < 2 ? n : fib(n - 1) + fib(n - 2); }
APART static int weigh(const Point &p, int n) {
	calls++;
	int w = p.x * 3 + p.y;
	if (n & 1) w += p.x; else w -= p.y;
	if (n & 2) w = w * 2 + p.x;
	if (n & 4) w ^= p.y;
	if (w > 100) w -= 100;
	if (w < 0) w = -w;
	return w + (n & p.x);
}
APART static int measure_word(const std::string &word, int n) {
	calls++;
	const int length = int(word.size());
	int size = length + n;
	if (n & 1) size += length * 2; else size -= 1;
	if (n & 2) size ^= length;
	if (n & 4) size += 3;
	if (size > 200) size -= length;
	if (size < 0) size = -size;
	return size + (n & 7);
}
static Point point_at(int n) { calls++; return {n + turn, n * 2}; }
APART static Point path_at(int n) {
	calls++;
	int x = n + turn, y = n * 2;
	if (n & 1) x += y; else y += x;
	if (n & 2) x ^= 3;
	if (n & 4) y -= x;
	if (x > 300) x -= 300;
	if (y < 0) y = -y;
	return {x, y};
}
static std::pair<int, int> divide(int n, int by) { return {n / by, n % by}; }
static int between(int value, int low = 0, int high = 100) { return value < low ? low : value > high ? high : value; }

// Each store stays, so that a loop cannot become one addition.
APART static int module_small(int count) {
	int sum = 0;
	for (int i = 0; i < count; i++) { sum += note(i); KEEP_STORED(calls); }
	return sum + calls;
}
APART static int module_large(int count) {
	int sum = 0;
	for (int i = 0; i < count; i++) sum += random_of(i);
	return sum + calls;
}
APART static int method_small(int count) {
	for (int i = 0; i < count; i++) { meter.add(i); KEEP_STORED(meter.total); }
	return meter.total + meter.peak;
}
APART static int method_large(int count) {
	int sum = 0;
	for (int i = 0; i < count; i++) sum += meter.track(i);
	return sum;
}
APART static int view_field(int count) {
	for (int i = 0; i < count; i++) { histogram.add(i + turn); KEEP_MEMORY(); }
	return histogram.read(3);
}
APART static int record_argument(int count) {
	int sum = 0;
	for (int i = 0; i < count; i++) sum += weigh(points[i & 15], i);
	return sum;
}
APART static int text_argument(int count) {
	int sum = 0;
	for (int i = 0; i < count; i++) sum += measure_word(words[i & 15], i);
	return sum;
}
APART static int record_result(int count) {
	int sum = 0;
	for (int i = 0; i < count; i++) {
		const auto [x, y] = point_at(i);
		sum += x - y;
		KEEP_STORED(calls);
	}
	return sum;
}
APART static int record_large(int count) {
	int sum = 0;
	for (int i = 0; i < count; i++) sum += path_at(i).y;
	return sum;
}
APART static int record_kept(int count) {
	for (int i = 0; i < count; i++) { place = point_at((i + place.x) & 63); KEEP_STORED(place); }
	return place.x + place.y;
}
APART static int tuple_result(int count) {
	int sum = 0;
	for (int i = 0; i < count; i++) {
		const auto [q, r] = divide(i + turn, 7);
		sum += q * r;
		KEEP(sum);
	}
	return sum;
}
APART static int default_argument(int count) {
	int sum = 0;
	for (int i = 0; i < count; i++) { sum += between(i - turn, 10); KEEP(sum); }
	return sum;
}
APART static int classes(int count) {
	int sum = 0;
	for (int i = 0; i < count; i++) sum += shapes[i & 15]->area();
	return sum;
}
APART static int callback_list(int count) {
	int sum = turn;
	for (int i = 0; i < count; i++) sum = steps[i & 3](sum) & 0xfff;
	return sum;
}
APART static int callback_field(int count) {
	int sum = 0;
	for (int i = 0; i < count; i++) sum += task.run(i) + task.gain;
	return sum;
}
APART static int local_function(int count) {
	int sum = 0, odd = 0;
	const auto add = [&](int n) { sum += n; if (n & 1) odd++; };
	for (int i = 0; i < count; i++) { add(i + turn); KEEP(sum); }
	return sum + odd;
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
	measure("module-small", COUNT, [] { return module_small(COUNT); });
	measure("module-large", COUNT, [] { return module_large(COUNT); });
	measure("recursive", 465, [] { return fib(12); });
	measure("method-small", COUNT, [] { return method_small(COUNT); });
	measure("method-large", COUNT, [] { return method_large(COUNT); });
	measure("method-private", COUNT, [] { return counter.fill(COUNT); });
	measure("view-field", COUNT, [] { return view_field(COUNT); });
	measure("record-argument", COUNT, [] { return record_argument(COUNT); });
	measure("text-argument", COUNT, [] { return text_argument(COUNT); });
	measure("record-result", COUNT, [] { return record_result(COUNT); });
	measure("record-large", COUNT, [] { return record_large(COUNT); });
	measure("record-kept", COUNT, [] { return record_kept(COUNT); });
	measure("tuple-result", COUNT, [] { return tuple_result(COUNT); });
	measure("default-argument", COUNT, [] { return default_argument(COUNT); });
	measure("three-classes", COUNT, [] { return classes(COUNT); });
	measure("callback-list", COUNT, [] { return callback_list(COUNT); });
	measure("callback-field", COUNT, [] { return callback_field(COUNT); });
	measure("local-function", COUNT, [] { return local_function(COUNT); });
}

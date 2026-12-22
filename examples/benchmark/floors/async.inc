// SilicTS async iteration, shared part of async.c and async.cpp.
// Project license not selected. The case names and stream lengths are those of
// ../async.ts. Report only: suites.md says what the references leave out.
static const char *suite(void) { return "async"; }

static void prepare(void) {}

static void run_round(int round) {
	const span_t empty = for_await(0, 0, "async-first-us");
	const span_t brief = for_await(16, 120, "async-short-us");
	const span_t steady = for_await(512, 130816, "async-steady-us");
	report(round, "async-first-us", empty, 1);
	report(round, "async-short-us", brief, 16);
	report(round, "async-steady-us", steady, 512);
}

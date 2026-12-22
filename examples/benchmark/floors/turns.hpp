// SilicTS turn queue for the C++20 async references. Project license not selected.
// for await over an async next(). Every item settles one coroutine and resumes
// the consumer from the queue, never from inside next().
#include <coroutine>

static constexpr unsigned jobs_limit = 16;
static std::coroutine_handle<> jobs[jobs_limit];
static unsigned first_job, last_job;

static void post(std::coroutine_handle<> job) {
	if (last_job - first_job == jobs_limit) abort();
	jobs[last_job++ % jobs_limit] = job;
}

static void run_jobs() {
	while (first_job != last_job) {
		const auto job = jobs[first_job++ % jobs_limit];
		KEEP_MEMORY();
		job.resume();
	}
}

// Starts at once and always resumes its waiter in a later turn, as an async
// function does. The owner of the object frees the coroutine frame.
template <class T> class Async {
public:
	struct promise_type {
		T value{};
		bool settled = false;
		std::coroutine_handle<> waiter;
		Async get_return_object() { return Async(std::coroutine_handle<promise_type>::from_promise(*this)); }
		std::suspend_never initial_suspend() noexcept { return {}; }
		std::suspend_always final_suspend() noexcept { return {}; }
		void return_value(T result) {
			value = result;
			settled = true;
			if (waiter) post(waiter);
		}
		void unhandled_exception() { abort(); }
	};
	Async(const Async &) = delete;
	~Async() { handle.destroy(); }
	bool settled() const { return handle.promise().settled; }
	bool await_ready() const noexcept { return false; }
	void await_suspend(std::coroutine_handle<> waiter) {
		if (settled()) post(waiter);
		else handle.promise().waiter = waiter;
	}
	T await_resume() const { return handle.promise().value; }

private:
	explicit Async(std::coroutine_handle<promise_type> owned) : handle(owned) {}
	std::coroutine_handle<promise_type> handle;
};

struct Result { bool done; num_t value; };

struct Stream {
	num_t index, limit;
	Async<Result> next() {
		if (index == limit) co_return Result{true, 0};
		co_return Result{false, index++};
	}
};

struct Consumed { num_t sum; span_t span; };

static Async<Consumed> consume(Stream &stream) {
	num_t sum = 0;
	const span_t t = start();
	for (;;) {
		const Result result = co_await stream.next();
		if (result.done) break;
		sum += result.value;
	}
	co_return Consumed{sum, stop(t)};
}

static span_t for_await(int count, int expected, const char *name) {
	Stream stream = {0, num_t(count)};
	const auto consumer = consume(stream);
	run_jobs();
	require(consumer.settled(), name);
	const Consumed consumed = consumer.await_resume();
	expect(consumed.sum, expected, name);
	expect(stream.index, count, name);
	return consumed.span;
}

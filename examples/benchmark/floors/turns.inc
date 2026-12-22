// SilicTS turn queue for the C async references. Project license not selected.
// for await over an async next(). Every item settles one promise and resumes
// the consumer from the queue, never from inside next().
typedef void (*resume_t)(void *frame);
typedef struct { resume_t resume; void *frame; } job_t;
#define JOBS 16
static job_t jobs[JOBS];
static unsigned first_job, last_job;

static void post(resume_t resume, void *frame) {
	if (last_job - first_job == JOBS) abort();
	const job_t job = {resume, frame};
	jobs[last_job++ % JOBS] = job;
}

static void run_jobs(void) {
	while (first_job != last_job) {
		const job_t job = jobs[first_job++ % JOBS];
		KEEP_MEMORY();
		job.resume(job.frame);
	}
}

typedef struct { int done; num_t value; } result_t;
typedef struct { int settled; result_t result; resume_t resume; void *frame; } promise_t;

static void settle(promise_t *promise, result_t result) {
	promise->result = result;
	promise->settled = 1;
	if (promise->resume) post(promise->resume, promise->frame);
}

static void await_promise(promise_t *promise, resume_t resume, void *frame) {
	promise->resume = resume;
	promise->frame = frame;
	if (promise->settled) post(resume, frame);
}

typedef struct { num_t index, limit; } stream_t;

static void next_item(stream_t *stream, promise_t *promise) {
	promise->settled = 0;
	promise->resume = NULL;
	result_t result = {1, 0};
	if (stream->index != stream->limit) {
		result.done = 0;
		result.value = stream->index++;
	}
	settle(promise, result);
}

typedef struct {
	enum { STARTED, WAITING, FINISHED } state;
	stream_t stream;
	promise_t pending;
	num_t sum;
	span_t span;
} consumer_t;

static void consume(void *frame) {
	consumer_t *self = (consumer_t *)frame;
	switch (self->state) {
		case STARTED:
			self->state = WAITING;
			self->span = start();
			break;
		case WAITING:
			if (self->pending.result.done) {
				self->span = stop(self->span);
				self->state = FINISHED;
				return;
			}
			self->sum += self->pending.result.value;
			break;
		case FINISHED: abort();
	}
	next_item(&self->stream, &self->pending);
	await_promise(&self->pending, consume, self);
}

static span_t for_await(int count, int expected, const char *name) {
	consumer_t consumer = {STARTED, {0, count}, {0, {0, 0}, NULL, NULL}, 0, {0, 0}};
	consumer_t *frame = &consumer;
	KEEP(frame);
	consume(frame);
	run_jobs();
	require(consumer.state == FINISHED, name);
	expect(consumer.sum, expected, name);
	expect(consumer.stream.index, count, name);
	return consumer.span;
}

// SilicTS packed bytes and changing keys, shared by typed-memory.c and
// typed-memory.cpp. Project license not selected. See ../typed-memory.ts and
// controls.md. The entry supplies integer_keys and string_keys.
#define SIZE 1024
#define UPDATES 512
#define KEYS 64

static const char *suite(void) { return "typed-memory"; }

static uint8_t *source, *target;

static void prepare(void) {
	source = (uint8_t *)allocate(SIZE);
	target = (uint8_t *)allocate(SIZE);
}

static int checksum(void) {
	int check = 0;
	for (int i = 0; i < SIZE; i++) check += target[i] * ((i & 15) + 1);
	return check;
}

static void bytes(int round) {
	uint8_t *from = source, *to = target;
	KEEP(from);
	KEEP(to);
	for (int i = 0; i < SIZE; i++) from[i] = (uint8_t)(i * 31 + round);
	span_t t = start();
	for (num_t pass = 0; pass < 64; pass++) {
		from[(int)(pass * 3)] = (uint8_t)(int)(pass + round);
		KEEP_MEMORY();
		memcpy(to, from, SIZE);
		KEEP_MEMORY();
	}
	t = stop(t);
	report_check(round, "u8-set-1024", t, 64, checksum());

	// The barrier keeps one byte per iteration, as the source writes it. GCC
	// would otherwise call memcpy here and repeat the case above.
	t = start();
	for (num_t pass = 0; pass < 8; pass++) {
		from[(int)(pass * 5)] = (uint8_t)(int)(pass * 7 + round);
		for (num_t i = 0; i < SIZE; i++) {
			uint8_t value = from[(int)i];
			KEEP(value);
			to[(int)i] = value;
		}
		KEEP_MEMORY();
	}
	t = stop(t);
	report_check(round, "u8-copy-loop-1024", t, 8, checksum());

	num_t sum = 0;
	t = start();
	for (num_t pass = 0; pass < 8; pass++) {
		from[(int)(pass * 7)] = (uint8_t)(int)(pass * 11 + round);
		KEEP_MEMORY();
		for (num_t i = 0; i < SIZE; i++) sum += from[(int)i];
		KEEP(sum);
	}
	t = stop(t);
	report_check(round, "u8-sum-1024", t, 8, (int)sum);
}

static void integer_keys(int round);
static void string_keys(int round);

static void run_round(int round) {
	bytes(round);
	integer_keys(round);
	string_keys(round);
}

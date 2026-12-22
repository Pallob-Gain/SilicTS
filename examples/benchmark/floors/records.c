// SilicTS escaping records and interface dispatch, C11. Project license not selected.
#include "floor.h"
#include "records.inc"

// Immutable text with one owner count. A record holds one owner.
typedef struct { int owners, length; char bytes[]; } text_t;
typedef struct { num_t x, y; } position_t;
typedef struct { num_t id; text_t *name; position_t *position; } entry_t;

static text_t *new_text(const char *source) {
	const int length = (int)strlen(source);
	text_t *text = (text_t *)allocate(sizeof(text_t) + length);
	text->owners = 1;
	text->length = length;
	memcpy(text->bytes, source, length);
	return text;
}

static inline void release_text(text_t *text) {
	if (!--text->owners) free(text);
}

static inline entry_t *new_entry(num_t id, text_t *name, num_t x, num_t y) {
	position_t *position = (position_t *)allocate(sizeof *position);
	position->x = x;
	position->y = y;
	entry_t *entry = (entry_t *)allocate(sizeof *entry);
	entry->id = id;
	name->owners++;
	entry->name = name;
	entry->position = position;
	return entry;
}

static inline void free_entry(entry_t *entry) {
	release_text(entry->name);
	free(entry->position);
	free(entry);
}

static entry_t *kept[KEPT];

static void prepare(void) {
	text_t *initial = new_text("initial");
	for (int i = 0; i < KEPT; i++) kept[i] = new_entry(0, initial, 0, 0);
	release_text(initial);
}

static void create(int round) {
	text_t *names[16];
	for (int i = 0; i < 16; i++) {
		char name[24];
		sprintf(name, "entry-%d", round * 16 + i);
		names[i] = new_text(name);
	}
	text_t **name = names;
	KEEP(name);
	span_t t = start();
	for (num_t i = 0; i < CREATES; i++) {
		entry_t *entry = new_entry(i + round, name[i & 15], i * 2, round), **slot = &kept[i & (KEPT - 1)];
		free_entry(*slot);
		*slot = entry;
		KEEP_MEMORY();
	}
	t = stop(t);
	num_t check = 0;
	for (int i = 0; i < KEPT; i++) {
		const entry_t *entry = kept[i];
		check += entry->id + entry->name->length * (i + 1) + entry->name->bytes[6] + entry->position->x + entry->position->y;
	}
	report_check(round, "record-create-nested", t, CREATES, check);
	for (int i = 0; i < 16; i++) release_text(names[i]);
}

static void read_entries(int round) {
	num_t index = round & (KEPT - 1), sum = 0;
	span_t t = start();
	for (num_t i = 0; i < READS; i++) {
		KEEP_MEMORY();
		const entry_t *entry = kept[index];
		sum += entry->id + entry->name->length + entry->position->x;
		index = (index + 5) & (KEPT - 1);
	}
	KEEP(sum);
	t = stop(t);
	report_check(round, "record-read-nested", t, READS, sum);
}

// Each shape begins with its method, so a call needs one load and one jump.
typedef struct shape shape_t;
struct shape { num_t (*measure)(const shape_t *shape, num_t k); num_t a, b; };

static num_t line(const shape_t *shape, num_t k) { return shape->a + k; }
static num_t square(const shape_t *shape, num_t k) { return shape->a * shape->a - k; }
static num_t box(const shape_t *shape, num_t k) { return (shape->a + shape->b) * 2 + k * 3; }

static void dispatch(int round) {
	shape_t *shapes[SHAPES];
	for (int i = 0; i < SHAPES; i++) {
		const int kind = (i + (i >> 2) + round) % 3;
		shapes[i] = (shape_t *)allocate(sizeof(shape_t));
		*shapes[i] = kind == 0 ? (shape_t){line, i + round, 0} : kind == 1 ? (shape_t){square, i + 1, 0} : (shape_t){box, i, round};
	}
	shape_t **list = shapes;
	KEEP(list);
	num_t index = 0, sum = 0;
	span_t t = start();
	for (num_t i = 0; i < CALLS; i++) {
		KEEP_MEMORY();
		const shape_t *shape = list[index];
		sum += shape->measure(shape, i & 7);
		if (++index == SHAPES) index = 0;
	}
	KEEP(sum);
	t = stop(t);
	report_check(round, "interface-dispatch", t, CALLS, sum);
	for (int i = 0; i < SHAPES; i++) free(shapes[i]);
}

static void run_round(int round) {
	create(round);
	read_entries(round);
	dispatch(round);
}

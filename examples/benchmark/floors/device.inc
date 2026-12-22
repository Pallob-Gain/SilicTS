// SilicTS JSON objects for the C references. Project license not selected.
// An immutable string with the hash that its first Map lookup would cache.
typedef struct { int length; uint32_t hash; char bytes[]; } text_t;

static text_t *new_text(int length) {
	text_t *text = (text_t *)allocate(sizeof(text_t) + length);
	text->length = length;
	text->hash = 0;
	return text;
}

static text_t *read_text(reader_t *r) {
	const slice_t s = read_string(r);
	text_t *text = new_text(s.length);
	text->length = copy_string(text->bytes, s);
	return text;
}

static int text_is(const text_t *text, const char *bytes, int length) {
	return text->length == length && !memcmp(text->bytes, bytes, length);
}

typedef enum { JSON_NULL, JSON_BOOLEAN, JSON_INTEGER, JSON_STRING } kind_t;
typedef struct {
	text_t *key;
	kind_t kind;
	union { int integer; text_t *text; } as;
} member_t;
#define MEMBERS 8
typedef struct { int size; member_t members[]; } object_t;

static void free_member(member_t *member) {
	free(member->key);
	if (member->kind == JSON_STRING) free(member->as.text);
}

static void free_object(object_t *object) {
	if (!object) return;
	for (int i = 0; i < object->size; i++) free_member(&object->members[i]);
	free(object);
}

static member_t read_member(reader_t *r) {
	member_t member = {read_text(r), JSON_NULL, {0}};
	take(r, ':');
	switch (next_token(r)) {
		case '"': member.kind = JSON_STRING; member.as.text = read_text(r); break;
		case 't': read_word(r, "true", 4); member.kind = JSON_BOOLEAN; member.as.integer = 1; break;
		case 'f': read_word(r, "false", 5); member.kind = JSON_BOOLEAN; break;
		case 'n': read_word(r, "null", 4); break;
		default: member.kind = JSON_INTEGER; member.as.integer = read_integer(r);
	}
	return member;
}

// Properties keep their order. A repeated key replaces the earlier value.
static object_t *parse_object(const char *text, int length) {
	reader_t r = {text, text + length};
	member_t members[MEMBERS];
	int size = 0;
	take(&r, '{');
	if (next_token(&r) == '}') r.at++;
	else for (;;) {
		member_t member = read_member(&r);
		int at = 0;
		while (at < size && !text_is(members[at].key, member.key->bytes, member.key->length)) at++;
		if (at == MEMBERS) abort();
		if (at < size) free_member(&members[at]);
		else size++;
		members[at] = member;
		if (next_token(&r) == ',') { r.at++; continue; }
		take(&r, '}');
		break;
	}
	if (next_token(&r)) abort();
	object_t *object = (object_t *)allocate(sizeof(object_t) + size * sizeof(member_t));
	object->size = size;
	memcpy(object->members, members, size * sizeof(member_t));
	return object;
}

static const member_t *find_member(const object_t *object, const char *key, int length) {
	for (int i = 0; i < object->size; i++)
		if (text_is(object->members[i].key, key, length)) return &object->members[i];
	return NULL;
}
#define MEMBER(object, name) find_member(object, name, sizeof(name) - 1)

static inline int is_device(const object_t *object, int id, const char *name, int length, int on) {
	const member_t *a = MEMBER(object, "id"), *b = MEMBER(object, "name"), *c = MEMBER(object, "on");
	return a && a->kind == JSON_INTEGER && a->as.integer == id &&
		b && b->kind == JSON_STRING && text_is(b->as.text, name, length) &&
		c && c->kind == JSON_BOOLEAN && c->as.integer == on;
}

typedef struct { num_t id; text_t *name; uint8_t on; } device_t;

static void free_device(device_t *device) {
	if (!device) return;
	free(device->name);
	free(device);
}

static device_t *parse_device(const char *text, int length) {
	reader_t r = {text, text + length};
	device_t *device = (device_t *)allocate(sizeof *device);
	device->name = NULL;
	int seen = 0;
	take(&r, '{');
	do {
		const slice_t key = read_string(&r);
		take(&r, ':');
		const char token = next_token(&r);
		if (KEY_IS(key, "id")) {
			device->id = read_integer(&r);
			seen |= 1;
		} else if (KEY_IS(key, "name")) {
			free(device->name);
			device->name = read_text(&r);
			seen |= 2;
		} else if (KEY_IS(key, "on")) {
			device->on = token == 't';
			if (device->on) read_word(&r, "true", 4);
			else read_word(&r, "false", 5);
			seen |= 4;
		} else abort();
	} while (next_token(&r) == ',' && r.at++);
	take(&r, '}');
	if (seen != 7 || next_token(&r)) abort();
	return device;
}

static inline int same_device(const device_t *device, int id, const char *name, int length, int on) {
	return device->id == id && text_is(device->name, name, length) && device->on == on;
}

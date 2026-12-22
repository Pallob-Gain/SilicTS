// SilicTS bounded JSON reader for the references. Project license not selected.
// One flat object of at most eight members. Values are strings, 32-bit integers,
// booleans and null. Other valid JSON aborts, so a changed row cannot pass here.
typedef struct { const char *at, *end; } reader_t;
typedef struct { const char *bytes; int length, escaped; } slice_t;

static inline char next_token(reader_t *r) {
	while (r->at < r->end && (*r->at == ' ' || *r->at == '\t' || *r->at == '\n' || *r->at == '\r')) r->at++;
	return r->at < r->end ? *r->at : 0;
}

static inline void take(reader_t *r, char expected) {
	if (next_token(r) != expected) abort();
	r->at++;
}

// Control characters are invalid JSON. Test four aligned bytes at once.
static slice_t read_string(reader_t *r) {
	take(r, '"');
	slice_t s = {r->at, 0, 0};
	const char *at = r->at;
	for (;;) {
		if (((uintptr_t)at & 3) == 0) {
			while (r->end - at >= 4) {
				uint32_t w;
				memcpy(&w, __builtin_assume_aligned(at, 4), 4);
				const uint32_t quote = w ^ 0x22222222u, slash = w ^ 0x5c5c5c5cu;
				if ((((quote - 0x01010101u) & ~quote) | ((slash - 0x01010101u) & ~slash) |
					((w - 0x20202020u) & ~w)) & 0x80808080u) break;
				at += 4;
			}
		}
		if (at >= r->end || (unsigned char)*at < 0x20) abort();
		if (*at == '"') break;
		if (*at == '\\') {
			s.escaped = 1;
			if (++at >= r->end || (unsigned char)*at < 0x20) abort();
		}
		at++;
	}
	s.length = (int)(at - s.bytes);
	r->at = at + 1;
	return s;
}

static int read_integer(reader_t *r) {
	const int negative = *r->at == '-';
	if (negative) r->at++;
	const char *first = r->at;
	int64_t value = 0;
	while (r->at < r->end && *r->at >= '0' && *r->at <= '9') {
		value = value * 10 + (*r->at++ - '0');
		if (value > INT64_C(2147483648)) abort();
	}
	if (r->at == first || (*first == '0' && r->at - first > 1)) abort();
	if (r->at < r->end && (*r->at == '.' || *r->at == 'e' || *r->at == 'E')) abort();
	if (negative) value = -value;
	else if (value == INT64_C(2147483648)) abort();
	return (int)value;
}

static inline void read_word(reader_t *r, const char *word, int length) {
	if (r->end - r->at < length || memcmp(r->at, word, length)) abort();
	r->at += length;
}

// Copies the contents and resolves the short escapes. Returns the new length.
static int copy_string(char *out, slice_t s) {
	if (!s.escaped) {
		memcpy(out, s.bytes, s.length);
		return s.length;
	}
	static const char from[] = "\"\\/bfnrt", to[] = "\"\\/\b\f\n\r\t";
	char *begin = out;
	for (int i = 0; i < s.length; i++) {
		char c = s.bytes[i];
		if (c == '\\') {
			const char *found = strchr(from, s.bytes[++i]);
			if (!found) abort();
			c = to[found - from];
		}
		*out++ = c;
	}
	return (int)(out - begin);
}

#define KEY_IS(key, name) ((key).length == (int)sizeof(name) - 1 && !memcmp((key).bytes, name, sizeof(name) - 1))

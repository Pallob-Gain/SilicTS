// SilicTS typed JSON writer, shared by json-stringify.c and json-stringify.cpp.
// Project license not selected. See ../json-stringify.ts and controls.md.
#define ROWS 32

static const char *suite(void) { return "json-stringify"; }
static void prepare(void) {}

static int checksum(const char *text, int length, num_t size) {
	int check = (int)size * 1000;
	for (int i = 0; i < length; i++) check += text[i] * ((i & 7) + 1);
	return check;
}

// Decimal digits without the general formatter. Returns the end.
static inline char *write_integer(char *out, int value) {
	char digits[11];
	int count = 0;
	uint32_t rest = value < 0 ? 0u - (uint32_t)value : (uint32_t)value;
	if (value < 0) *out++ = '-';
	do digits[count++] = (char)('0' + rest % 10); while (rest /= 10);
	while (count) *out++ = digits[--count];
	return out;
}

// The short escape, or 'u' for another control character, or 0.
static inline char escape_of(char c) {
	switch (c) {
		case '"': case '\\': return c;
		case '\b': return 'b';
		case '\f': return 'f';
		case '\n': return 'n';
		case '\r': return 'r';
		case '\t': return 't';
		default: return (unsigned char)c < 0x20 ? 'u' : 0;
	}
}

static inline int quoted_length(const char *text, int length) {
	int size = length + 2;
	for (int i = 0; i < length; i++) {
		const char escape = escape_of(text[i]);
		if (escape) size += escape == 'u' ? 5 : 1;
	}
	return size;
}

static inline char *write_quoted(char *out, const char *text, int length, int size) {
	*out++ = '"';
	if (size == length + 2) {
		memcpy(out, text, length);
		out += length;
	} else for (int i = 0; i < length; i++) {
		const char escape = escape_of(text[i]);
		if (!escape) { *out++ = text[i]; continue; }
		*out++ = '\\';
		*out++ = escape;
		if (escape != 'u') continue;
		*out++ = '0';
		*out++ = '0';
		*out++ = (char)('0' + (text[i] >> 4));
		*out++ = "0123456789abcdef"[text[i] & 15];
	}
	*out++ = '"';
	return out;
}
#define PUT(out, literal) (memcpy(out, literal, sizeof(literal) - 1), (out) + sizeof(literal) - 1)

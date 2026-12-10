/* SilicTS bounded HTTP header blocks. Project license not yet selected. */
#include "uvm_network_http.h"
#include <stdlib.h>
#include <string.h>
#include <stdio.h>

static int token_character(unsigned char c) {
    return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') ||
        (c && strchr("!#$%&'*+-.^_`|~", c));
}
static int valid_name(const char *name) {
    if (!*name) return 0;
    for (; *name; name++)
        if (!token_character((unsigned char)*name)) return 0;
    return 1;
}
static const char *next_string(const char *text) { return text + strlen(text) + 1; }
/* ASCII-only case folding; header names never depend on the C locale. */
static int same_name(const char *a, const char *b) {
    for (;; a++, b++) {
        unsigned char x = (unsigned char)*a, y = (unsigned char)*b;
        if (x >= 'A' && x <= 'Z') x += 32;
        if (y >= 'A' && y <= 'Z') y += 32;
        if (x != y) return 0;
        if (!x) return 1;
    }
}

const char *uvm_http_header(const char *block, unsigned count, const char *name) {
    if (!block) return NULL;
    const char *cursor = next_string(block);
    for (unsigned i = 0; i < count; i++) {
        const char *value = next_string(cursor);
        if (!strcmp(cursor, name)) return value;
        cursor = next_string(value);
    }
    return NULL;
}

char *uvm_http_copy_headers(const char *path, const char *bytes, size_t length, unsigned count, unsigned *pairs) {
    *pairs = 0;
    if (!path || !bytes || length > 4097 || count > 64) return NULL;
    size_t prefix = strlen(path);
    /* Each "Name: value" line shrinks to "name\0value\0", so the raw length
     * bounds the copy. */
    char *block = malloc(prefix + 1 + length + 1);
    if (!block) return NULL;
    memcpy(block, path, prefix + 1);
    char *out = block + prefix + 1;
    const char *cursor = bytes, *end = bytes + length;
    for (unsigned i = 0; i < count; i++) {
        while (cursor < end && !*cursor) cursor++;
        if (cursor == end) goto bad;
        const char *terminator = memchr(cursor, 0, (size_t)(end - cursor));
        if (!terminator) goto bad;
        const char *colon = memchr(cursor, ':', (size_t)(terminator - cursor));
        if (!colon) goto bad;
        char *name = out;
        for (const char *p = cursor; p < colon; p++) {
            unsigned char c = (unsigned char)*p;
            *out++ = (char)(c >= 'A' && c <= 'Z' ? c + ('a' - 'A') : c);
        }
        *out++ = 0;
        if (!valid_name(name) || uvm_http_header(block, i, name)) goto bad;
        const char *value = colon + 1, *tail = terminator;
        while (value < tail && (*value == ' ' || *value == '\t')) value++;
        while (tail > value && (tail[-1] == ' ' || tail[-1] == '\t')) tail--;
        /* First milestone accepts ASCII headers; arbitrary UTF-8 form data is
         * carried in the bounded body, not ambiguous raw header bytes. */
        for (const unsigned char *p = (const unsigned char *)value; p < (const unsigned char *)tail; p++)
            if ((*p < 32 && *p != '\t') || *p > 126) goto bad;
        memcpy(out, value, (size_t)(tail - value));
        out += tail - value;
        *out++ = 0;
        cursor = terminator + 1;
    }
    *pairs = count;
    return block;
bad:
    free(block);
    return NULL;
}

int uvm_http_validate_request(const char *block, unsigned count, size_t content_length) {
    if (!block) return 400;
    const char *host = uvm_http_header(block, count, "host");
    const char *length = uvm_http_header(block, count, "content-length");
    const char *transfer = uvm_http_header(block, count, "transfer-encoding");
    if (transfer && length) return 400;
    if (transfer) return 501;
    if (!host || !*host) return 400;
    if (content_length > 16384) return 413;
    if (length) {
        if (!*length) return 400;
        size_t parsed = 0;
        for (const char *value = length; *value; value++) {
            if (*value < '0' || *value > '9') return 400;
            if (parsed > 16384) return 413;
            parsed = parsed * 10 + (unsigned)(*value - '0');
        }
        if (parsed > 16384) return 413;
        if (parsed != content_length) return 400;
    } else if (content_length) return 400;
    return 0;
}

int uvm_http_split_response_headers(char *block) {
    if (!block) return -1;
    char *in = block, *out = block;
    int count = 0;
    while (*in) {
        if (++count > 32) return -1;
        char *end = strstr(in, "\r\n");
        char *colon = end ? memchr(in, ':', (size_t)(end - in)) : NULL;
        if (!colon || colon[1] != ' ') return -1;
        *colon = 0;
        if (!valid_name(in) || same_name(in, "content-length") || same_name(in, "transfer-encoding") ||
            same_name(in, "connection")) return -1;
        size_t name = (size_t)(colon - in);
        memmove(out, in, name + 1);
        out += name + 1;
        const char *value = colon + 2;
        size_t size = (size_t)(end - value);
        /* A lone CR or LF would split the response; "\r\n" ends the line. */
        if (memchr(value, '\r', size) || memchr(value, '\n', size)) return -1;
        memmove(out, value, size);
        out[size] = 0;
        out += size + 1;
        in = end + 2;
    }
    if (out < in) *out = 0;
    return count;
}

int uvm_http_empty_response(const char *status, unsigned count, char *output, size_t capacity) {
    if (!status || !output || !capacity) return -1;
    int size = snprintf(output, capacity, "HTTP/1.1 %s\r\n", status);
    if (size < 0 || (size_t)size >= capacity) return -1;
    const char *entry = next_string(status);
    for (unsigned i = 0; i < count; i++) {
        const char *value = next_string(entry);
        int written = snprintf(output + size, capacity - (size_t)size, "%s: %s\r\n", entry, value);
        if (written < 0 || (size_t)written >= capacity - (size_t)size) return -1;
        size += written;
        entry = next_string(value);
    }
    if ((size_t)size + 2 >= capacity) return -1;
    output[size++] = '\r';
    output[size++] = '\n';
    output[size] = 0;
    return size;
}

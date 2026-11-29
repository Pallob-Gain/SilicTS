/* SilicTS bounded HTTP request validation. Project license not yet selected. */
#include "uvm_network_http.h"
#include <stdlib.h>
#include <string.h>
#include <ctype.h>
#include <stdio.h>

static int valid_name(const char *name) {
    if (!*name) return 0;
    for (; *name; name++) {
        unsigned char c = (unsigned char)*name;
        if (!(c >= 'a' && c <= 'z') && !(c >= '0' && c <= '9') &&
            !strchr("!#$%&'*+-.^_`|~", c)) return 0;
    }
    return 1;
}

cJSON *uvm_http_copy_headers(const char *bytes, size_t length, unsigned count) {
    if (!bytes || length > 4097 || count > 64) return NULL;
    const char *cursor = bytes, *end = bytes + length;
    cJSON *headers = cJSON_CreateObject();
    if (!headers) return NULL;
    for (unsigned i = 0; i < count; i++) {
        while (cursor < end && !*cursor) cursor++;
        if (cursor == end) goto bad;
        const char *terminator = memchr(cursor, 0, (size_t)(end - cursor));
        if (!terminator) goto bad;
        size_t size = (size_t)(terminator - cursor);
        char *line = malloc(size + 1);
        if (!line) goto bad;
        memcpy(line, cursor, size); line[size] = 0; cursor = terminator + 1;
        char *colon = strchr(line, ':');
        if (!colon) { free(line); goto bad; }
        *colon++ = 0;
        for (char *p = line; *p; p++) {
            unsigned char c = (unsigned char)*p;
            if (c >= 'A' && c <= 'Z') *p = (char)(c + ('a' - 'A'));
        }
        while (*colon == ' ' || *colon == '\t') colon++;
        char *tail = colon + strlen(colon);
        while (tail > colon && (tail[-1] == ' ' || tail[-1] == '\t')) *--tail = 0;
        int valid = valid_name(line) && !cJSON_GetObjectItemCaseSensitive(headers, line);
        /* First milestone accepts ASCII headers; arbitrary UTF-8 form data is
         * carried in the bounded body, not ambiguous raw header bytes. */
        for (const unsigned char *p = (const unsigned char *)colon; *p; p++)
            if ((*p < 32 && *p != '\t') || *p > 126) valid = 0;
        if (!valid || !cJSON_AddStringToObject(headers, line, colon)) { free(line); goto bad; }
        free(line);
    }
    return headers;
bad:
    cJSON_Delete(headers);
    return NULL;
}

int uvm_http_validate_request(const cJSON *headers, size_t content_length) {
    if (!cJSON_IsObject(headers)) return 400;
    const cJSON *host = cJSON_GetObjectItemCaseSensitive(headers, "host");
    const cJSON *length = cJSON_GetObjectItemCaseSensitive(headers, "content-length");
    const cJSON *transfer = cJSON_GetObjectItemCaseSensitive(headers, "transfer-encoding");
    if (transfer && length) return 400;
    if (transfer) return 501;
    if (!cJSON_IsString(host) || !*host->valuestring) return 400;
    if (content_length > 16384) return 413;
    if (length) {
        if (!cJSON_IsString(length) || !*length->valuestring) return 400;
        size_t parsed = 0;
        for (const char *value = length->valuestring; *value; value++) {
            if (*value < '0' || *value > '9') return 400;
            if (parsed > 16384) return 413;
            parsed = parsed * 10 + (unsigned)(*value - '0');
        }
        if (parsed > 16384) return 413;
        if (parsed != content_length) return 400;
    } else if (content_length) return 400;
    return 0;
}

int uvm_http_empty_response(const char *status, const cJSON *headers, char *output, size_t capacity) {
    if (!status || !output || !capacity) return -1;
    int size = snprintf(output, capacity, "HTTP/1.1 %s\r\n", status);
    if (size < 0 || (size_t)size >= capacity) return -1;
    const cJSON *entry;
    cJSON_ArrayForEach(entry, headers) {
        if (!entry->string || !cJSON_IsString(entry)) return -1;
        int count = snprintf(output + size, capacity - (size_t)size, "%s: %s\r\n", entry->string, entry->valuestring);
        if (count < 0 || (size_t)count >= capacity - (size_t)size) return -1;
        size += count;
    }
    if ((size_t)size + 2 >= capacity) return -1;
    output[size++] = '\r'; output[size++] = '\n'; output[size] = 0;
    return size;
}

/* SilicTS bounded HTTP header blocks. Project license not yet selected.
 * A header block is one allocation: a prefix string (the request path or the
 * response status) followed by count "name\0value\0" pairs. No JSON or tree
 * is built; lookups walk the bounded block. */
#pragma once
#include <stddef.h>
/* Copies IDF's NUL-delimited raw request lines after the path, lowercasing
 * names. NULL for malformed, duplicate, non-ASCII or excessive headers. */
char *uvm_http_copy_headers(const char *path, const char *bytes, size_t length, unsigned count, unsigned *pairs);
/* The value of a lowercase header name, or NULL when absent. */
const char *uvm_http_header(const char *block, unsigned count, const char *name);
/* Zero means valid; otherwise the HTTP error status to return. */
int uvm_http_validate_request(const char *block, unsigned count, size_t content_length);
/* Splits "name: value\r\n" lines in place into "name\0value\0" pairs. Returns
 * the pair count, or -1 for malformed, reserved or more than 32 headers. */
int uvm_http_split_response_headers(char *block);
/* HEAD/204/304 need an explicit empty response without invented framing. */
int uvm_http_empty_response(const char *status, unsigned count, char *output, size_t capacity);

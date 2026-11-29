/* SilicTS bounded HTTP request validation. Project license not yet selected. */
#pragma once
#include <stddef.h>
#include "cJSON.h"
cJSON *uvm_http_copy_headers(const char *bytes, size_t length, unsigned count);
/* Zero means valid; otherwise the HTTP error status to return. */
int uvm_http_validate_request(const cJSON *headers, size_t content_length);
/* HEAD/204/304 need an explicit empty response without invented framing. */
int uvm_http_empty_response(const char *status, const cJSON *headers, char *output, size_t capacity);

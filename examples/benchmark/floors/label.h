// SilicTS benchmark reference label. Project license not selected.
// The first line of a capture names the port and variant that printed it.
#pragma once
#include <stdio.h>

#ifndef __cplusplus
#define LANGUAGE "c"
#elif defined(VARY_DOUBLE_COUNTERS)
#define LANGUAGE "cpp-double"
#else
#define LANGUAGE "cpp-int"
#endif

static inline void print_label(const char *name) {
	printf("REFERENCE %s %s\n", name, LANGUAGE);
}

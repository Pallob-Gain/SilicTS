// SilicTS synchronous native callbacks. Project license not selected.
#include "library.h"

int32_t twice(int32_t input, int32_t (*transform)(int32_t)) {
	const int32_t first = transform(input);
	return transform(first);
}

void visitSamples(void (*visit)(int32_t)) {
	// Stand-in for two signed sensor readings. Both calls finish before return.
	visit(-7);
	visit(12);
}

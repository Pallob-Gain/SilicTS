// SilicTS synchronous native callbacks. Project license not selected.
#include "library.h"

int32_t twice(int32_t input, int32_t (*transform)(int32_t, void*), void* context) {
	// Pass the borrowed context back unchanged on each call.
	const int32_t first = transform(input, context);
	return transform(first, context);
}

void visitSamples(void (*visit)(int32_t, void*), void* context) {
	// Stand-in for two signed sensor readings. Both calls finish before return.
	visit(-7, context);
	visit(12, context);
}

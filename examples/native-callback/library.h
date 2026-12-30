// SilicTS synchronous native callbacks. Project license not selected.
#pragma once
#include <stdint.h>

int32_t twice(int32_t input, int32_t (*transform)(int32_t, void*), void* context);
void visitSamples(void (*visit)(int32_t, void*), void* context);

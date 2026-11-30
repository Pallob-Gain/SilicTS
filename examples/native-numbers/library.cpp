// SilicTS exact-width native example. Project license not yet selected.
#include "library.h"
#include <cstring>
uint64_t add64(uint64_t left, uint64_t right) { return left + right; }
int64_t signed64(int64_t value) { return value; }
float step32(float value, float increment) { return value + increment; }
uint32_t bits32(float value) { uint32_t result; std::memcpy(&result, &value, sizeof(result)); return result; }
uint8_t echo8(uint8_t value) { return value; }
int16_t echo16(int16_t value) { return value; }

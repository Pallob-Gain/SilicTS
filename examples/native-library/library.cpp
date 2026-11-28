// uVM native binding example. Project license not yet selected.
#include "library.h"
#include <cstring>

double add(double left, double right) { return left + right; }
int32_t textLength(const char* value) { return static_cast<int32_t>(std::strlen(value)); }
bool isPositive(double value) { return value > 0; }
uint8_t byteValue(uint8_t value) { return value; }
const char* borrowedText() { return "requires an ownership recipe"; }

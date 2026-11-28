// uVM native binding example. Project license not yet selected.
#pragma once
#include <stdint.h>

double add(double left, double right);
int32_t textLength(const char* value);
bool isPositive(double value);
uint8_t byteValue(uint8_t value);

// Deliberately unsupported: ownership of returned storage is unspecified.
const char* borrowedText();
//loop test in native
int32_t loopTest(int32_t count);
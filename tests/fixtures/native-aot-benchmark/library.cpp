// SilicTS native arithmetic benchmark reference. Project license not yet selected.
#include "library.h"
#include <cmath>

#ifdef ESP_PLATFORM
extern "C" void uvm_scheduler_yield(void);
static void yieldToHost() { uvm_scheduler_yield(); }
#else
#include <chrono>
#include <thread>
static void yieldToHost() { std::this_thread::sleep_for(std::chrono::milliseconds(1)); }
#endif

// Use double for the loop index and remainder too: this baseline matches TS number,
// rather than obtaining an advantage by silently switching to fixed-width integers.
double nativeChecksum(double seed, double iterations) {
    double value = seed;
    for (double i = 0; i < iterations; i += 1) {
        value = std::fmod(value * 17 + i, 65521);
    }
    return value;
}

double nativeYieldingChecksum(double seed, double iterations, double every) {
    double value = seed;
    for (double i = 0; i < iterations; i += 1) {
        value = std::fmod(value * 17 + i, 65521);
        if (std::fmod(i, every) == 0) yieldToHost();
    }
    return value;
}

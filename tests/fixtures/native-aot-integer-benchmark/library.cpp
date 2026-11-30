// SilicTS proven-integer C++ reference. Project license not yet selected.
#include "library.h"

#ifdef ESP_PLATFORM
extern "C" void uvm_scheduler_yield(void);
static void yieldToHost() { uvm_scheduler_yield(); }
#else
#include <chrono>
#include <thread>
static void yieldToHost() { std::this_thread::sleep_for(std::chrono::milliseconds(1)); }
#endif

uint32_t nativeChecksum32(bool alternate) {
    uint32_t value = alternate ? 23 : 17;
    for (uint32_t i = 0; i < 20000; i++) {
        value = (value * 17 + i) % 65521;
    }
    return value;
}

uint32_t nativeYieldingChecksum32(bool alternate) {
    uint32_t value = alternate ? 23 : 17;
    for (uint32_t i = 0; i < 20000; i++) {
        value = (value * 17 + i) % 65521;
        if (i % 1000 == 0) yieldToHost();
    }
    return value;
}

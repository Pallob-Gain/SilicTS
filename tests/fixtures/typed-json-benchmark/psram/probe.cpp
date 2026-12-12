// SilicTS ES3C28P JSON benchmark. Project license not selected.
// Direct ABI 1 entries avoid the temporary std::string in a C-string adapter.
#include "uvm_native.h"
#include "esp_heap_caps.h"
#include "esp_memory_utils.h"

namespace {
constexpr uint32_t internal = MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT;
constexpr uint32_t external = MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT;
size_t internalFree, externalFree, externalUsed;
bool measuring;

int result(uvm_native_call *call, size_t value) {
    call->result = {1, static_cast<double>(value), nullptr, 0};
    return 0;
}

size_t transientUsage(size_t initial, uint32_t caps) {
    const size_t low = heap_caps_get_minimum_free_size(caps);
    return initial > low ? initial - low : 0;
}
} // namespace

extern "C" int uvm_library_json_probe_beginWindow(uvm_native_call *call) {
    if (!call || call->abi_version != 1 || call->argument_count != 1 ||
        !call->arguments || measuring) return 1;
    const auto &text = call->arguments[0];
    if (text.kind != 3 || !text.data || !text.len || text.len > 65536) return 1;
    // Check both ends of the borrowed contiguous byte span. Do not retain it.
    const auto *last = text.data + text.len - 1;
    const bool psram = esp_ptr_external_ram(text.data) && esp_ptr_external_ram(last);
    const bool dram = esp_ptr_in_dram(text.data) && esp_ptr_in_dram(last);
    if (heap_caps_monitor_local_minimum_free_size_start() != ESP_OK) return 1;
    measuring = true;
    internalFree = heap_caps_get_free_size(internal);
    externalFree = heap_caps_get_free_size(external);
    return result(call, psram ? 2 : dram ? 1 : 0);
}

extern "C" int uvm_library_json_probe_endWindow(uvm_native_call *call) {
    if (!call || call->abi_version != 1 || call->argument_count || !measuring) return 1;
    const size_t delta = transientUsage(internalFree, internal);
    externalUsed = transientUsage(externalFree, external);
    measuring = false;
    if (heap_caps_monitor_local_minimum_free_size_stop() != ESP_OK) return 1;
    return result(call, delta);
}

extern "C" int uvm_library_json_probe_externalPeak(uvm_native_call *call) {
    if (!call || call->abi_version != 1 || call->argument_count || measuring) return 1;
    return result(call, externalUsed);
}

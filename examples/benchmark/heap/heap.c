// SilicTS heap probe for the growth control. Project license not selected.
#include "heap.h"

#ifdef ESP_PLATFORM
#include "esp_heap_caps.h"

static uint32_t before[2];

static uint32_t caps(bool external) {
	return (external ? MALLOC_CAP_SPIRAM : MALLOC_CAP_INTERNAL) | MALLOC_CAP_8BIT;
}

static uint32_t used(bool external, size_t free_bytes) {
	return before[external] > free_bytes ? before[external] - (uint32_t)free_bytes : 0;
}

void heapProbeStart(void) {
	heap_caps_monitor_local_minimum_free_size_start();
	before[0] = heap_caps_get_free_size(caps(false));
	before[1] = heap_caps_get_free_size(caps(true));
}

void heapProbeStop(void) { heap_caps_monitor_local_minimum_free_size_stop(); }

uint32_t heapProbePeak(bool external) { return used(external, heap_caps_get_minimum_free_size(caps(external))); }

uint32_t heapProbeHeld(bool external) { return used(external, heap_caps_get_free_size(caps(external))); }

uint32_t heapProbeLargest(bool external) { return heap_caps_get_largest_free_block(caps(external)); }
#else
// A desktop heap has no such counters. The program still runs and checks its totals.
void heapProbeStart(void) {}
void heapProbeStop(void) {}
uint32_t heapProbePeak(bool external) { (void)external; return 0; }
uint32_t heapProbeHeld(bool external) { (void)external; return 0; }
uint32_t heapProbeLargest(bool external) { (void)external; return 0; }
#endif

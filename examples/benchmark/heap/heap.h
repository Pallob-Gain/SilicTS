// SilicTS heap probe for the growth control. Project license not selected.
// Byte counts relate to the latest start. `external` selects PSRAM. Otherwise
// the count covers byte-accessible internal memory.
#pragma once
#include <stdbool.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

void heapProbeStart(void);
void heapProbeStop(void);
// The most memory in use at any moment since the start. Every heap region
// keeps its own minimum, so several internal regions can only overstate it.
uint32_t heapProbePeak(bool external);
// Memory still in use now.
uint32_t heapProbeHeld(bool external);
uint32_t heapProbeLargest(bool external);

#ifdef __cplusplus
}
#endif

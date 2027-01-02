/* ES8311 output levels. MIT licensed. */
#pragma once
#include <stdint.h>

/* Volume 1..100 maps to -49.5..0 dB, plus the codec's hardware gain.
 * A zero level always mutes, even with gain enabled. */
static inline float es8311_volume_db(uint32_t percent, uint32_t gain_db) {
    return percent ? ((float)percent - 100.0f) * 0.5f + (float)gain_db : -96.0f;
}

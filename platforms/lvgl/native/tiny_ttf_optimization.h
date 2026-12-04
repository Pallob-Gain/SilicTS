/* SilicTS native font rasterizer speed policy. Project license not selected.
 * Scope speed optimization to this translation unit instead of the whole GUI.
 * Preserve IEEE floating-point behavior: deliberately do not enable fast-math.
 */
#if defined(ESP_PLATFORM) && defined(__GNUC__) && !defined(__clang__)
#pragma GCC optimize ("O3")
#endif

/* Every pinned stb_truetype floor/ceil operand is already a float. Flooring or
 * ceiling it at float precision produces the same integer as promotion to
 * double, while avoiding software double conversions on single-precision MCUs.
 * Keep sqrt/pow/trigonometry unchanged; their precision choices are different.
 */
#include <math.h>
#define STBTT_ifloor(value) ((int)floorf(value))
#define STBTT_iceil(value) ((int)ceilf(value))

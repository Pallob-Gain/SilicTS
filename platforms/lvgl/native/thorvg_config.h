/* SilicTS uses only pinned ThorVG path rasterization, never document loaders. */
#include "src/libs/thorvg/config.h"
#undef THORVG_SVG_LOADER_SUPPORT
#undef THORVG_LOTTIE_LOADER_SUPPORT

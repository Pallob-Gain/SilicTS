// SilicTS native library target API. MIT licensed.
#ifndef SILICTS_H_INCLUDED
#define SILICTS_H_INCLUDED

// The same definitions are supplied during Clang discovery and compilation.
// Only the active chip, platform, vendor and architecture flags are defined.
// Use #if defined(SILICTS_PLATFORM_ESP_IDF), or #if SILICTS_HAS_I2C.
// SILICTS_HOST is 1 for desktop libraries, including the simulator.
#if !defined(SILICTS_DETAIL_CHIP) || !defined(SILICTS_DETAIL_PLATFORM)
#error "Build this library through SilicTS to select a native target"
#endif

#define SILICTS_TARGET_API_VERSION 1
#define SILICTS_CHIP_NAME SILICTS_DETAIL_CHIP
#define SILICTS_PLATFORM_NAME SILICTS_DETAIL_PLATFORM
#define SILICTS_VENDOR_NAME SILICTS_DETAIL_VENDOR
#define SILICTS_ARCH_NAME SILICTS_DETAIL_ARCH

// Only a selected driver translation unit receives this definition. Other
// native libraries can include SilicTS.h without pulling in vendor SDKs.
#ifdef SILICTS_DETAIL_DRIVER_HEADER
#include SILICTS_DETAIL_DRIVER_HEADER
#endif

#endif

/* SilicTS ESP-IDF SPI controller compatibility. MIT licensed. */
#pragma once
#include "driver/spi_master.h"

/* The compiler and verifier reject controller 3 on devices with one user
 * bus. The IDF invalid-host sentinel prevents accidental access to SPI2
 * if a native client nevertheless supplies that controller number. */
#if SOC_SPI_PERIPH_NUM > 2
#define UVM_SPI_3 SPI3_HOST
#else
#define UVM_SPI_3 SPI_HOST_MAX
#endif

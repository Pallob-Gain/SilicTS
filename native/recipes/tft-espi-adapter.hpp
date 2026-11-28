// uVM TFT_eSPI resource ownership adapter. Project license not yet selected.
#pragma once
#include <TFT_eSPI.h>
#include <driver/gpio.h>

// Arduino's FSPI enumeration differs from TFT_eSPI's raw register selector.
// USE_FSPI_PORT selects SPI2 registers explicitly on ESP32-S3 + Arduino 3.
static_assert(SPI_PORT == 2, "TFT_eSPI must select the ESP32-S3 SPI2 register block");
static_assert(SPI_USER_REG(SPI_PORT) >= 0x60000000, "TFT_eSPI SPI registers must have a valid peripheral base");

class UvmTftDisplay : public TFT_eSPI {
	bool initialized = false;
public:
	void init() {
		TFT_eSPI::init();
		initialized = true;
	}
	~UvmTftDisplay() {
		if (!initialized) return;
		// Complete transactions and release the actual instance owned by TFT_eSPI.
		writecommand(TFT_DISPOFF);
		endWrite();
		getSPIinstance().end();
		gpio_reset_pin(static_cast<gpio_num_t>(TFT_MOSI));
		gpio_reset_pin(static_cast<gpio_num_t>(TFT_SCLK));
		gpio_reset_pin(static_cast<gpio_num_t>(TFT_CS));
		gpio_reset_pin(static_cast<gpio_num_t>(TFT_DC));
		gpio_reset_pin(static_cast<gpio_num_t>(TFT_RST));
	}
};

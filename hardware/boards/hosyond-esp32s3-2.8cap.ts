/*
 * Hosyond ESP32-S3 2.8" Capacitive Touch Display Board

# Hardware specifications
Parameter	Specification
Original model	ES3C28P
MCU	ESP32-S3 N16R8
CPU	Dual-core Xtensa LX7, 240 MHz
Flash	16 MB
PSRAM	8 MB Octal SPI
Internal SRAM	512 KB
Display size	2.8 inches
Resolution	240 × 320
Display type	IPS TFT
LCD controller	ILI9341V
LCD interface	4-wire SPI
Color format	RGB565 / RGB666
Touch controller	FT6336G
Touch interface	I²C
Native USB	Supported
Audio codec	ES8311
Audio amplifier	FM8002E
Microphone	Onboard MEMS
MicroSD interface	4-bit SDIO
Battery support	3.7 V lithium battery
Battery charging	Onboard
Wi-Fi	2.4 GHz 802.11 b/g/n
Bluetooth	BLE 5.0


# LCD GPIO mapping — ILI9341V
I verified the following connections against the manufacturer's actual circuit schematic and pin allocation table.
LCD signal	ESP32-S3 GPIO	Description
CS	10	Chip select, active LOW
SCK	12	SPI clock
MOSI	11	SPI data output
MISO	13	SPI data input
DC / RS	46	Command/data selection
RESET	CHIP_PU	Shared with ESP32 reset
BL	45	Backlight PWM, active HIGH

#Touchscreen GPIO mapping — FT6336G
Signal	ESP32-S3 GPIO
SDA	16
SCL	15
RESET	18
INTERRUPT	17
I²C address	0x38
Maximum simultaneous touches	2

#Other peripheral connections
Peripheral	Signal	GPIO
MicroSD	CLK	38
MicroSD	CMD	40
MicroSD	D0	39
MicroSD	D1	41
MicroSD	D2	48
MicroSD	D3	47
USB	D−	19
USB	D+	20
UART	TX	43
UART	RX	44
RGB LED	WS2812 data	42
Battery	Voltage ADC	9
Audio amplifier	Enable (active LOW)	1
BOOT button	Input	0
Expansion	Free GPIOs	2, 3, 14, 21
 */

// SilicTS board data transcribed from the user-supplied specification above.
// Project license not yet selected. Physical validation is still required.
import type { BoardDefinition } from '@silicts/hardware/definitions';

export default {
	id: 'hosyond-esp32s3-2.8cap',
	name: 'Hosyond ES3C28P 2.8-inch capacitive display',
	chip: 'esp32s3',
	module: 'ESP32-S3-N16R8',
	revision: '1',
	firmware: { flashSizeMiB: 16, consoleUart: { port: 0, tx: 43, rx: 44, baudRate: 115200 } },
	exposedPins: [0, 1, 2, 3, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48],
	reservedPins: {
		'0': 'BOOT strapping button',
		'19': 'Native USB D-',
		'20': 'Native USB D+',
	},
	pins: {
		DISPLAY_CS: 10, DISPLAY_SCK: 12, DISPLAY_MOSI: 11, DISPLAY_MISO: 13,
		DISPLAY_DC: 46, DISPLAY_BACKLIGHT: 45,
		TOUCH_SDA: 16, TOUCH_SCL: 15, TOUCH_RESET: 18, TOUCH_INTERRUPT: 17,
		SD_CLK: 38, SD_CMD: 40, SD_D0: 39, SD_D1: 41, SD_D2: 48, SD_D3: 47,
		UART_TX: 43, UART_RX: 44, RGB_LED: 42, BATTERY_ADC: 9, AUDIO_ENABLE: 1,
		BUTTON: 0, GPIO2: 2, GPIO3: 3, GPIO14: 14, GPIO21: 21,
	},
	drives: {
		flash: { type: 'flash', filesystem: 'fatfs', partition: { label: 'storage', offset: 0x800000, size: 0x200000 } },
		sd: { type: 'sdcard', filesystem: 'fatfs', connection: {
			kind: 'sdmmc', port: 1, width: 4, frequencyHz: 20000000,
			pins: { clk: 38, cmd: 40, d0: 39, d1: 41, d2: 48, d3: 47 },
		} },
	},
	defaultDisplay: {
		driver: 'ili9341',
		width: 320, height: 240, rotation: 90,
		backlightPin: 45,
		// Native portrait calibration. Validate RGB bars and all touch corners on hardware.
		orientation: { mirrorX: true, mirrorY: false, colorOrder: 'rgb', invertColor: true },
		bus: { kind: 'spi', port: 2, pins: { sck: 12, mosi: 11, miso: 13 }, frequencyHz: 0 },
		connection: { kind: 'spi', cs: 10, dc: 46, reset: null, frequencyHz: 20000000, mode: 0 },
	},
	defaultTouch: {
		driver: 'ft6336g', port: 0, sda: 16, scl: 15, reset: 18, interrupt: 17, address: 0x38,
		// The sensor is already aligned; LCD mirrorX is an independent correction.
		orientation: { swapXY: false, mirrorX: false, mirrorY: false },
	},
} satisfies BoardDefinition;

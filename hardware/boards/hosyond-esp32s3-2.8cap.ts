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
/*
# Hardware specifications
Parameter	Specification
Original model	ESP32-4848S040C_I
MCU	ESP32-S3
CPU frequency	240 MHz
Flash	16 MB
PSRAM	8 MB Octal SPI
Internal SRAM	512 KB
Display size	4.0 inches
Resolution	480 × 480
LCD type	IPS TFT
LCD driver	Sitronix ST7701S
LCD data interface	16-bit parallel RGB565
LCD configuration interface	3-wire SPI (9-bit commands/data)
Touch controller	Goodix GT911
Touch interface	I²C
Backlight	PWM controlled
Storage	MicroSD card
USB interface	USB-to-UART via CH340C
Supply voltage	5 V


#Complete LCD GPIO mapping
I cross-checked these connections against Espressif's board configuration and the manufacturer's schematic-based pinout. 
GitHub+1

RGB565 parallel data interface
RGB565 bit	Color signal	LCD pin	ESP32-S3 GPIO
D0	B0	DB1	4
D1	B1	DB2	5
D2	B2	DB3	6
D3	B3	DB4	7
D4	B4	DB5	15
D5	G0	DB6	8
D6	G1	DB7	20
D7	G2	DB8	3
D8	G3	DB9	46
D9	G4	DB10	9
D10	G5	DB11	10
D11	R0	DB13	11
D12	R1	DB14	12
D13	R2	DB15	13
D14	R3	DB16	14
D15	R4	DB17	0

RGB control signals
Signal	GPIO	Function
HSYNC	16	Horizontal synchronization
VSYNC	17	Vertical synchronization
DE	18	Data enable
PCLK	21	Pixel clock
BL	38	Backlight PWM
RESET	—	Hardware RC reset

ST7701S configuration interface
Signal	GPIO
SPI CS	39
SPI SCK	48
SPI SDA / MOSI	47
SPI MISO	Not connected
D/C	Embedded in 9-bit SPI transmission

GT911 capacitive touch controller
Signal	GPIO
I²C SDA	19
I²C SCL	45
Interrupt	Not connected to MCU
Reset	Hardware RC reset
I²C address	0x5D expected; 0x14 alternative

Other peripherals
Peripheral	Signal	GPIO
SD card	CS	42
SD card	MOSI	47
SD card	MISO	41
SD card	SCK	48
I²S audio	BCLK	1
I²S audio	LRCLK	2
I²S audio	DATA	40
UART0	TX	43
UART0	RX	44
*/
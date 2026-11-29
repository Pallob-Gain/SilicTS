// SilicTS physical reference firmware demonstration. Project license not selected.
import { gpio, spi, uart } from '@silicts/hardware';
import { target } from '@silicts/target';
import { createDisplay } from '@silicts/display';
import { createTouch } from '@silicts/touch';
import { View, Text, Image, Button, state, render } from '@silicts/ui';
import chip from '../assets/assets/chip.png';

const led = gpio.output({ pin: target.pins.STATUS_LED, initial: false });
const serial = uart.open({
	port: 'UART1',
	pins: { tx: target.pins.UART_TX, rx: target.pins.UART_RX },
	baudRate: 115200,
});
// Explicit wiring demonstrates the physical reference SPI setup.
const bus = spi.open({
	port: 'SPI2',
	pins: { sck: target.pins.DISPLAY_SCK, mosi: target.pins.DISPLAY_MOSI },
});
const touch = createTouch({});
const display = createDisplay({
	width: 320, height: 240, touch,
	connection: { bus, cs: target.pins.DISPLAY_CS, dc: target.pins.DISPLAY_DC, reset: target.pins.DISPLAY_RESET },
});

serial.onData(buffer => {
	serial.write(buffer);
	led.write(!led.read());
	console.log('UART1 echoed', buffer.length, 'bytes');
});

function FirmwareDemo() {
	const count = state(0);
	return (
		<View style={{ flex: 1, padding: 16, gap: 12, backgroundColor: '#101820', color: '#eaf2f7' }}>
			<View style={{ flexDirection: 'row', gap: 12, alignItems: 'center' }}>
				<Image source={chip} style={{ width: 40, height: 40 }} />
				<Text style={{ fontSize: 24 }}>SilicTS on ESP32-S3</Text>
			</View>
			<Text style={{ fontSize: 16 }}>LVGL + GPIO + UART</Text>
			<Text style={{ fontSize: 16 }}>Interactions: {count.value}</Text>
			<Button onClick={() => count.value++}>Increase</Button>
			<Button onClick={() => { throw new Error('Firmware panic demonstration'); }}>Test panic / reset</Button>
		</View>
	);
}

serial.write('SilicTS physical UART1 echo ready\r\n');
console.log('Reference GPIO7 LED, UART1 TX17/RX18, ST7789 SPI2 ready');
render(FirmwareDemo, { display });

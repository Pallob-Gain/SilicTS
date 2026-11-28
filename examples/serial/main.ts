// SilicTS serial echo application. Project license not yet selected.
import { uart } from '@silicts/hardware';
import { target } from '@silicts/target';

const serial = uart.open({
	port: 'UART1',
	pins: { tx: target.pins.UART_TX, rx: target.pins.UART_RX },
	baudRate: 115200,
});

serial.onData(buffer => {
	serial.write(buffer);
	console.log('Serial echo received', buffer.length, 'bytes');
});

serial.write('SilicTS serial ready\r\n');
console.log('UART1 echo ready. Connect using the simulator Serial tab.');

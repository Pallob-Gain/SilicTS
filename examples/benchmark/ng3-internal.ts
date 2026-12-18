// SilicTS NG3 control-word probe in internal RAM. Project license not selected.
import { uart } from '@silicts/hardware';
import { target } from '@silicts/target';
import { ready, spin } from './ng3-loop';

const serial = uart.open({
	port: 'UART1',
	pins: { tx: target.pins.UART_TX, rx: target.pins.UART_RX },
	baudRate: 115200,
});
serial.onData(buffer => { if (buffer.length === 1) spin(); });
ready();

// SilicTS NG3 control-word probe with threading in PSRAM. Project license not selected.
import { state } from '@silicts/core';
import { uart } from '@silicts/hardware';
import { target } from '@silicts/target';
import { failWorker } from './ng3-worker';
import { ready, spin } from './ng3-loop';

const serial = uart.open({
	port: 'UART1',
	pins: { tx: target.pins.UART_TX, rx: target.pins.UART_RX },
	baudRate: 115200,
});
const workerRequested = state(false);
serial.onData(buffer => {
	if (buffer.length === 1) spin();
	if (buffer.length === 2 && buffer[0] === 1 && buffer[1] === 2) workerRequested.value = true;
});
// The host arms the worker only after the final remount. A slow USB
// connection must never start the worker during the control trials.
setInterval(() => {
	if (workerRequested.value) {
		failWorker();
		spin();
	}
}, 1000);
ready();

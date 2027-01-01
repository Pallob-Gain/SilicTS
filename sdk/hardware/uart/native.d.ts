// uVM UART declaration identity. Project license not yet selected.
import type { Uart, SerialBuffer } from '../types';

export interface UartOptions {
	port: 'UART0' | 'UART1' | 'UART2';
	pins: { tx: u8; rx: u8 };
	baudRate?: u32;
	dataBits?: 5 | 6 | 7 | 8;
	parity?: 'none' | 'odd' | 'even';
	stopBits?: 1 | 2;
}

/** Open a UART on TX and RX pins. The default is 115200 baud, eight data bits, no parity and one stop bit. Check the firmware console assignment. */
export function open(options: UartOptions): Uart;
export function read(serial: Uart): u8 | null;
export function write(serial: Uart, value: u8 | string | SerialBuffer | ArrayBuffer | ArrayBufferView): void;

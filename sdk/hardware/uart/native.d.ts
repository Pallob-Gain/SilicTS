// uVM UART declaration identity. Project license not yet selected.
import type { Uart, SerialBuffer } from '../types';

export interface UartOptions {
	port: 'UART0' | 'UART1' | 'UART2';
	pins: { tx: number; rx: number };
	baudRate?: number;
	dataBits?: 5 | 6 | 7 | 8;
	parity?: 'none' | 'odd' | 'even';
	stopBits?: 1 | 2;
}

/** Static resource setup linked to this module's trusted build definition. */
export function open(options: UartOptions): Uart;
export function read(serial: Uart): number | null;
export function write(serial: Uart, value: number | string | SerialBuffer | ArrayBuffer | ArrayBufferView): void;

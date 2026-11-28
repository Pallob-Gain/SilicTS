// uVM I2C declaration identity. Project license not yet selected.
import type { I2cBus, SerialBuffer } from '../types';

export interface I2cOptions {
	port: 'I2C0' | 'I2C1';
	pins: { sda: number; scl: number };
	frequencyHz?: number;
}

/** Static resource setup linked to this module's trusted build definition. */
export function open(options: I2cOptions): I2cBus;
export function write(bus: I2cBus, address: number, data: SerialBuffer | ArrayBuffer | ArrayBufferView): boolean;
export function read(bus: I2cBus, address: number, length: number): SerialBuffer | null;
export function writeRead(bus: I2cBus, address: number, data: SerialBuffer | ArrayBuffer | ArrayBufferView, length: number): SerialBuffer | null;

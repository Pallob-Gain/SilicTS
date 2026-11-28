// uVM I2C declaration identity. Project license not yet selected.
import type { I2cBus } from '../types';

export interface I2cOptions {
	port: 'I2C0' | 'I2C1';
	pins: { sda: number; scl: number };
	frequencyHz?: number;
}

/** Static resource setup linked to this module's trusted build definition. */
export function open(options: I2cOptions): I2cBus;

// uVM display types. Project license not yet selected.
import type { SpiBus, I2cBus } from '../hardware/types';

export interface Display { readonly __display: unique symbol }
export interface SpiConnection {
	bus: SpiBus;
	cs?: number;
	dc: number;
	reset?: number;
	frequencyHz?: number;
	mode?: 0 | 1 | 2 | 3;
}
export interface I2cConnection { bus: I2cBus; address: number; reset?: number }
export type DisplayOptions = { width: number; height: number } & (
	{ driver: 'virtual'; connection?: never } |
	{ driver: 'st7789'; connection?: SpiConnection } |
	{ driver: 'ssd1306'; connection?: I2cConnection }
);

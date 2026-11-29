// SilicTS touch controller types. Project license not yet selected.
import type { I2cBus } from '../hardware/types';

/** Static input controller attached by createDisplay({ ..., touch }). */
export interface Touch { readonly __touch: unique symbol }
export interface TouchI2cConnection {
	bus: I2cBus;
	/** FT6336G defaults to address 0x38. */
	address?: number;
	reset?: number;
	interrupt?: number;
}
export type TouchOptions =
	/** Board default, or an inactive controller on a board without touch. */
	{ driver?: undefined; connection?: TouchI2cConnection } |
	{ driver: 'ft6336g'; connection?: TouchI2cConnection } |
	{ driver: 'virtual' | 'none'; connection?: never };

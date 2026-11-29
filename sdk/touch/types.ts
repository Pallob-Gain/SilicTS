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
/** Physical sensor calibration, independent of LCD mounting corrections. */
export interface TouchOrientation {
	/** Swap raw axes before mirroring and the display's application rotation. */
	swapXY?: boolean;
	/** Mirror the calibrated native portrait X axis, after an optional swap. */
	mirrorX?: boolean;
	/** Mirror the calibrated native portrait Y axis, after an optional swap. */
	mirrorY?: boolean;
}
export type TouchOptions =
	/** Board default, or an inactive controller on a board without touch. */
	{ driver?: undefined; connection?: TouchI2cConnection; orientation?: TouchOrientation } |
	{ driver: 'ft6336g'; connection?: TouchI2cConnection; orientation?: TouchOrientation } |
	{ driver: 'virtual' | 'none'; connection?: never; orientation?: never };

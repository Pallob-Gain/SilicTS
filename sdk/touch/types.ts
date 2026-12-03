// SilicTS touch controller types. Project license not yet selected.
import type { I2cBus } from '../hardware/types';

/** Static input controller attached by createDisplay({ ..., touch }). */
export interface Touch { readonly __touch: unique symbol }
export interface TouchI2cConnection {
	bus: I2cBus;
	/** Omitted address uses the selected driver's default (FT6336G: 0x38). */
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
export interface TouchOptions {
	/** Installed driver ID or local manifest path; omitted uses the board default. */
	driver?: string;
	/** Driver-owned constraints are checked during compilation. */
	connection?: TouchI2cConnection;
	orientation?: TouchOrientation;
}

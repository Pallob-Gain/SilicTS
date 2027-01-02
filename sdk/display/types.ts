// uVM display types. Project license not yet selected.
import type { SpiBus, I2cBus } from '../hardware/types';
import type { Touch } from '../touch/types';

export interface Display {
	readonly __display: unique symbol;
	/** Compiled logical width after applying board defaults and explicit options. */
	getWidth(): u16;
	/** Compiled logical height after applying board defaults and explicit options. */
	getHeight(): u16;
	/** Compiled clockwise rotation; independent of simulator window/preview sizing. */
	getRotation(): 0 | 90 | 180 | 270;
}
export interface SpiConnection {
	bus: SpiBus;
	cs?: u8;
	dc: u8;
	reset?: u8;
	frequencyHz?: u32;
	mode?: 0 | 1 | 2 | 3;
}
export interface I2cConnection { bus: I2cBus; address: u8; reset?: u8 }
export type DisplayOptions = {
	/** Final logical viewport dimensions; omitted values use the onboard display defaults. */
	width?: u16;
	height?: u16;
	/** Simulator outline. Defaults to the board's edge or 'rect'. 'rounded' draws a centered circle. */
	edge?: 'rect' | 'rounded' | 'fillet';
	/** Positive fillet radius in logical pixels, up to half the shorter side. Defaults to the board radius or 10% of that side. */
	cornerRadius?: f64;
	/** Clockwise degrees from calibrated upright; omitted values use the board default. */
	rotation?: 0 | 90 | 180 | 270;
	/** Native panel X-axis correction before rotation; overrides the board default, including false. */
	mirrorX?: boolean;
	/** Native panel Y-axis correction before rotation; overrides the board default, including false. */
	mirrorY?: boolean;
	/** Set both native-axis mirrors; individual mirrorX/mirrorY options take precedence. Does not swap axes. */
	mirrorXY?: boolean;
	/** Optional controller whose coordinates follow this display's orientation. */
	touch?: Touch;
	/** Installed driver ID or local manifest path. Omitted selects the board default. */
	driver?: string;
	/** The selected driver manifest validates transport, geometry, and constraints at build time. */
	connection?: SpiConnection | I2cConnection;
};

// uVM display types. Project license not yet selected.
import type { SpiBus, I2cBus } from '../hardware/types';
import type { Touch } from '../touch/types';

export interface Display {
	readonly __display: unique symbol;
	/** Compiled logical width after applying board defaults and explicit options. */
	getWidth(): number;
	/** Compiled logical height after applying board defaults and explicit options. */
	getHeight(): number;
	/** Compiled clockwise rotation; independent of simulator window/preview sizing. */
	getRotation(): 0 | 90 | 180 | 270;
}
export interface SpiConnection {
	bus: SpiBus;
	cs?: number;
	dc: number;
	reset?: number;
	frequencyHz?: number;
	mode?: 0 | 1 | 2 | 3;
}
export interface I2cConnection { bus: I2cBus; address: number; reset?: number }
export type DisplayOptions = {
	/** Final logical viewport dimensions; omitted values use the onboard display defaults. */
	width?: number;
	height?: number;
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
} & (
	/** Omitted driver selects the target board's default display. */
	{ driver?: undefined; connection?: SpiConnection | I2cConnection } |
	{ driver: 'virtual'; connection?: never } |
	{ driver: 'st7789'; connection?: SpiConnection } |
	{ driver: 'ili9341'; connection?: SpiConnection } |
	{ driver: 'ssd1306'; connection?: I2cConnection }
);

// uVM display declaration identity. Project license not yet selected.
import type { Display, DisplayOptions } from './types';

/** Use createDisplay() to select the board’s display defaults. For an external panel, supply the driver, connection and logical dimensions after rotation. Attach optional touch here before calling render. */
export function createDisplay(options?: DisplayOptions): Display;

/** Set the mounted display's backlight percentage (0..100); unsupported hardware fails explicitly. */
export function setBrightness(percent: f32): void;

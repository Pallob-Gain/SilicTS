// uVM display declaration identity. Project license not yet selected.
import type { Display, DisplayOptions } from './types';

/** Static setup; omitted options use the selected board's display defaults. */
export function createDisplay(options?: DisplayOptions): Display;

/** Set the mounted display's backlight percentage (0..100); unsupported hardware fails explicitly. */
export function setBrightness(percent: number): void;

// SilicTS music player display: the board's default landscape viewport with
// its touch controller (320x240 on ES3C28P and the desktop simulator).
import { createDisplay } from '@silicts/display';
import { createTouch } from '@silicts/touch';

export const touch = createTouch();
export const display = createDisplay({ touch });

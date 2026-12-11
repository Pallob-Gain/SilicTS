// SilicTS voice assistant display: the board's default landscape viewport (320x240 on
// ES3C28P and the desktop simulator) with its touch controller. Project license
// not selected.
import { createDisplay } from '@silicts/display';
import { createTouch } from '@silicts/touch';

export const touch = createTouch();
export const display = createDisplay({ touch });

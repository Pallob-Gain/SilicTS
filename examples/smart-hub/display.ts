import { createDisplay } from '@silicts/display';
import { createTouch } from '@silicts/touch';

export const touch = createTouch();
export const display = createDisplay({ touch });
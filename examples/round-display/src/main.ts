// SilicTS round display bring-up. Project license not yet selected.
import { createDisplay } from '@silicts/display';
import { createTouch } from '@silicts/touch';
import { render } from '@silicts/ui';
import { App } from './app';

const touch = createTouch();
const display = createDisplay({ touch });
render(App, { display });
console.log('Round display ready:', display.getWidth(), display.getHeight(), display.getRotation());

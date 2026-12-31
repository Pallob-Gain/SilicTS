// SilicTS Touch Counter. Project license not selected.
import { createDisplay } from '@silicts/display';
import { createTouch } from '@silicts/touch';
import { render } from '@silicts/ui';
import { App } from './app';

// Use the selected target's display size and touch wiring.
const touch = createTouch();
const display = createDisplay({ touch });
render(App, { display });

// SilicTS Touch Counter. Starter code under MIT. See LICENSE-SilicTS.txt.
import { createDisplay } from '@silicts/display';
import { createTouch } from '@silicts/touch';
import { render } from '@silicts/ui';
import { App } from './app';

// Use the selected target's display size and touch wiring.
const touch = createTouch();
const display = createDisplay({ touch });
render(App, { display });

// SilicTS Smart Hub bootstrap. Project license not yet selected.
import { createDisplay } from '@silicts/display';
import { render } from '@silicts/ui';
import { App } from './app';

const display = createDisplay({ driver: 'virtual', width: 800, height: 480 });
render(App, { display });
console.log('Hearth Smart Hub ready — all readings and controls are simulated.');

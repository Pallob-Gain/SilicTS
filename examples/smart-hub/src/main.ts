// SilicTS Smart Hub bootstrap. Project license not yet selected.
import { render } from '@silicts/ui';
import { App } from './app';
import { display } from './display';

render(App, { display });
console.log('Hearth Smart Hub ready — all readings and controls are simulated.');

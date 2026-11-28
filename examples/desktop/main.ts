// SilicTS hardware-independent desktop counter preview. No project license selected.
import { createDisplay } from '@silicts/display';
import { render } from '@silicts/ui';
import { App } from '../counter/app';

const display = createDisplay({ driver: 'virtual', width: 320, height: 240 });
render(App, { display });

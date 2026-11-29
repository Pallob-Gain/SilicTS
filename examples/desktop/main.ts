// SilicTS hardware-independent desktop counter preview. No project license selected.
import { createDisplay } from '@silicts/display';
import { createTouch } from '@silicts/touch';
import { render } from '@silicts/ui';
import { App } from '../counter/app';

const touch = createTouch({});
const display = createDisplay({ width: 320, height: 240, touch });
render(App, { display });

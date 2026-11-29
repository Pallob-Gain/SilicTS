// SilicTS TSX adaptation of the LVGL Widgets demo. See THIRD_PARTY_NOTICES.md.
import { render } from '@silicts/ui';
import { App } from './app';
import { display } from './display';


render(App, { display });
console.log('Widgets demo ready: Profile, Analytics and Shop');

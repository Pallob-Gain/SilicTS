// uVM system SDK binding contribution. Project license not yet selected.
import { fileURLToPath } from 'node:url';

const source = relative => fileURLToPath(new URL(relative, import.meta.url));
const native = source('./native.d.ts');
const types = source('./types.ts');

export const SDK_MODULES = Object.freeze({ '@uvm/system': source('./index.ts') });
export const NATIVE_BINDINGS = Object.freeze([
	{ source: native, export: 'getMicroseconds', id: 'uvm.clock.microseconds', version: 1,
		parameters: [], result: 'number', effect: 'clock' },
	{ source: native, export: 'yieldExecution', id: 'uvm.scheduler.yield', version: 1,
		parameters: [], result: 'void', effect: 'scheduler' },
	{ source: native, export: 'start', id: 'uvm.watchdog.start', version: 1,
		parameters: ['number'], options: ['timeoutMs'], result: 'watchdog', effect: 'watchdog' },
	{ source: native, export: 'feed', id: 'uvm.watchdog.feed', version: 1,
		parameters: ['watchdog'], result: 'void', effect: 'watchdog',
		methods: [{ source: types, type: 'Watchdog', member: 'feed' }] },
	{ source: native, export: 'stop', id: 'uvm.watchdog.stop', version: 1,
		parameters: ['watchdog'], result: 'void', effect: 'watchdog',
		methods: [{ source: types, type: 'Watchdog', member: 'stop' }] },
]);
